// Meta One / Muse Code first-class ZYAPI channel pod.
// Auth: Meta OIDC Device Code (https://auth.meta.com/oidc/device/authorization/) -> dca:... token
//       -> mints Model API key (LLM|...) via POST https://api.meta.ai/muse-code/key.
//       Also accepts pasting LLM|... API key, dca:... access token, or ~/.config/muse/auth.json.
// Upstream: OpenAI Responses API at https://api.meta.ai/v1/responses.
// Models: Dynamic discovery via GET https://api.meta.ai/muse-code/models.
// Quota: 5h & 7d rolling windows via subs_usage returned by POST /muse-code/key.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';
import { openAiChatToResponsesBody, codexStableUuid } from '../codex/body.js';
import { parseBase64DataUrl } from '../../core/protocol/multipart.js';

export const MUSE_AUTH_ORIGIN = 'https://auth.meta.com';
export const MUSE_API_ORIGIN = 'https://api.meta.ai';
export const MUSE_DEFAULT_BASE_URL = `${MUSE_API_ORIGIN}/v1`;
export const MUSE_CLIENT_ID = '1031625952748946';
export const MUSE_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const MUSE_API_VERSION = '1.0.0';
export const MUSE_CLIENT_SURFACE = 'tbh:cli';
export const MUSE_DEFAULT_VERSION = '1.5.5';
export const MUSE_LAUNCHER_UA = 'muse-code/launcher-ps-3';

export function getMuseClientVersion() {
    return getDynamicClientVersion('muse', MUSE_DEFAULT_VERSION);
}

export function getMuseApiVersion() {
    return getDynamicRuntimeVersion('muse', 'api_version', MUSE_API_VERSION);
}

const MUSE_ALLOWED_TOOLS = new Set([
    'function',
    'web_search',
    'web_search_preview',
    'web_search_preview_2025_03_11',
    'file_search',
    'code_interpreter',
    'computer_use_preview',
    'mcp',
    'image_generation',
]);

const EFFORTS_MAX = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORTS_XHIGH = ['minimal', 'low', 'medium', 'high', 'xhigh'];

const MUSE_IMAGE_MODEL = {
    modelId: 'muse-image',
    upstreamId: 'muse-spark-1.3',
    displayName: 'Meta Muse · 原生生图 / 改图 (Responses)',
    aliases: ['muse/image', 'muse-spark-image'],
    capabilities: {
        chat: false,
        image: true,
        imageGeneration: true,
        imageEditing: true,
        vision: true,
        tools: false,
        reasoning: false,
        protocols: ['images'],
        description: '通过 Meta Muse /v1/responses 内置 image_generation 工具生成与编辑图片',
    },
};

export const MUSE_DEFAULT_MODELS = [
    ...[
        ['muse-wonder-1.0', 'Muse Wonder 1.0 (1M)', EFFORTS_MAX, 1007997, 128000],
        ['muse-wonder-1.0-contributor', 'Muse Wonder 1.0 Contributor (1M)', EFFORTS_MAX, 1007997, 128000],
        ['muse-wonder-full-1.0', 'Muse Wonder Full 1.0 (1M)', EFFORTS_MAX, 1007997, 128000],
        ['muse-spark-1.3', 'Muse Spark 1.3 (1M)', EFFORTS_MAX, 1048576, 128000],
        ['muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor (1M)', EFFORTS_MAX, 1048576, 128000],
        ['muse-spark-1.2', 'Muse Spark 1.2 (1M)', EFFORTS_XHIGH, 1048576, 65536],
        ['muse-spark-1.2-contributor', 'Muse Spark 1.2 Contributor (1M)', EFFORTS_XHIGH, 1048576, 65536],
    ].map(([id, displayName, efforts, maxInputTokens, maxOutputTokens]) => ({
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [`muse/${id}`],
        capabilities: {
            chat: true,
            vision: true,
            tools: true,
            reasoning: true,
            protocols: ['chat', 'responses', 'messages'],
            maxInputTokens,
            maxOutputTokens,
            reasoningEfforts: efforts,
        },
    })),
    MUSE_IMAGE_MODEL,
];

function str(obj, key) {
    const v = obj?.[key];
    return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function normalizeMuseBaseUrl(raw) {
    const s = typeof raw === 'string' && raw.trim() ? raw.trim().replace(/\/+$/, '') : MUSE_DEFAULT_BASE_URL;
    if (!/^https?:\/\//i.test(s)) return MUSE_DEFAULT_BASE_URL;
    return s.endsWith('/v1') ? s : `${s}/v1`;
}

function originOf(baseUrl) {
    try {
        return new URL(baseUrl || MUSE_DEFAULT_BASE_URL).origin;
    } catch {
        return MUSE_API_ORIGIN;
    }
}

export function buildMuseHeaders(apiKey, modelId = '', sessionId = '') {
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(apiKey || '').trim()}`,
        'x-api-version': getMuseApiVersion(),
        'x-client-id': MUSE_CLIENT_SURFACE,
        'User-Agent': `muse-build/${getMuseClientVersion()}`,
    };
    if (typeof modelId === 'string' && modelId.endsWith('-contributor')) {
        headers['x-tbh-contributor-mode'] = '1';
    }
    if (sessionId) {
        headers['x-tbh-session-id'] = sessionId;
        headers['x-meta-ai-gateway-session-id'] = sessionId;
    }
    return headers;
}

export function parseMuseAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let apiKey = str(src, 'apiKey') || str(src, 'api_key');
    let accessToken = str(src, 'accessToken') || str(src, 'access_token') || str(src, 'dcaToken') || str(src, 'dca_token');
    let email = str(src, 'email') || str(src, 'user_email');
    let fullName = str(src, 'fullName') || str(src, 'user_full_name');
    let tierName = str(src, 'tierName') || str(src, 'subs_tier_name');
    let baseUrl = str(src, 'baseUrl') || str(src, 'api_base_url') || str(src, 'endpoint');

    const blobs = [src.sessionJson, src.session_json, src.token, src.apiKey, src.accessToken].filter((x) => typeof x === 'string' && x.trim());
    for (const blob of blobs) {
        const t = blob.trim();
        if (t.startsWith('{')) {
            try {
                const parsed = JSON.parse(t);
                const meta = parsed?.providers?.meta && typeof parsed.providers.meta === 'object' ? parsed.providers.meta : parsed;
                if (meta && typeof meta === 'object') {
                    if (!apiKey) apiKey = str(meta, 'api_key') || str(meta, 'apiKey') || str(meta, 'key');
                    if (!accessToken) accessToken = str(meta, 'access_token') || str(meta, 'accessToken') || str(meta, 'dca_token') || str(meta, 'dcaToken');
                    if (!email) email = str(meta, 'user_email') || str(meta, 'email');
                    if (!fullName) fullName = str(meta, 'user_full_name') || str(meta, 'fullName');
                    if (!tierName) tierName = str(meta, 'subs_tier_name') || str(meta, 'tierName');
                    if (!baseUrl) baseUrl = str(meta, 'api_base_url') || str(meta, 'baseUrl') || str(meta, 'base_url');
                    if (typeof parsed.refresh === 'string' && parsed.refresh.trim().startsWith('{')) {
                        try {
                            const extra = JSON.parse(parsed.refresh);
                            if (!apiKey) apiKey = str(extra, 'apiKey') || str(extra, 'api_key');
                            if (!accessToken) accessToken = str(extra, 'accessToken') || str(extra, 'access_token');
                            if (!email) email = str(extra, 'email');
                            if (!tierName) tierName = str(extra, 'tierName');
                            if (!baseUrl) baseUrl = str(extra, 'baseUrl');
                        } catch {}
                    }
                    if (!apiKey && str(parsed, 'access').startsWith('LLM|')) apiKey = str(parsed, 'access');
                    if (!accessToken && str(parsed, 'access').startsWith('dca:')) accessToken = str(parsed, 'access');
                }
            } catch {
                // ignore malformed JSON
            }
        } else if (t.startsWith('dca:') && !accessToken) {
            accessToken = t;
        } else if (t.startsWith('LLM|') && !apiKey) {
            apiKey = t;
        }
    }

    if (apiKey && apiKey.startsWith('dca:')) {
        if (!accessToken) accessToken = apiKey;
        apiKey = '';
    }
    if (accessToken && accessToken.startsWith('LLM|')) {
        if (!apiKey) apiKey = accessToken;
        accessToken = '';
    }

    const uidMatch = /^LLM\|(\d+)\|/.exec(apiKey || '');
    const uid = uidMatch ? uidMatch[1] : '';

    return {
        hasCredential: Boolean(apiKey || accessToken),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(accessToken ? { accessToken } : {}),
            ...(email ? { email } : {}),
            ...(fullName ? { fullName } : {}),
            ...(tierName ? { tierName } : {}),
            ...(uid ? { uid } : {}),
            baseUrl: normalizeMuseBaseUrl(baseUrl),
        },
        email,
        fullName,
        uid,
    };
}

export async function initMuseDeviceLogin(doRequest, authOrigin = MUSE_AUTH_ORIGIN) {
    const res = await doRequest({
        method: 'POST',
        url: `${authOrigin.replace(/\/+$/, '')}/oidc/device/authorization/`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': MUSE_LAUNCHER_UA,
        },
        body: new URLSearchParams({ client_id: MUSE_CLIENT_ID }).toString(),
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`Meta Muse 发起设备授权失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const d = res.data || {};
    const deviceCode = str(d, 'device_code');
    const userCode = str(d, 'user_code');
    const rawUrl = str(d, 'verification_uri_complete') || str(d, 'verification_uri');
    const authUrl = rawUrl.startsWith('http://') ? `https://${rawUrl.slice(7)}` : rawUrl;
    if (!deviceCode || !userCode || !authUrl) {
        throw new Error('Meta Muse 设备授权响应缺少 device_code / user_code / verification_uri');
    }
    const intervalSec = Math.max(2, Number(d.interval) || 5);
    const expiresInSec = Math.min(1800, Math.max(60, Number(d.expires_in) || 900));
    return {
        deviceCode,
        userCode,
        authUrl,
        intervalMs: intervalSec * 1000,
        expiresAt: Date.now() + expiresInSec * 1000,
    };
}

export async function pollMuseDeviceLogin(doRequest, deviceCode, authOrigin = MUSE_AUTH_ORIGIN) {
    const res = await doRequest({
        method: 'POST',
        url: `${authOrigin.replace(/\/+$/, '')}/oidc/device/token/`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': MUSE_LAUNCHER_UA,
        },
        body: new URLSearchParams({
            grant_type: MUSE_DEVICE_GRANT,
            device_code: String(deviceCode || ''),
            client_id: MUSE_CLIENT_ID,
        }).toString(),
        timeoutMs: 20_000,
    });
    const body = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status >= 200 && res.status < 300) {
        const accessToken = str(body, 'access_token');
        if (!accessToken) return { status: 'failed', error: 'Meta 授权响应缺少 access_token' };
        return { status: 'approved', accessToken };
    }
    const errCode = str(body, 'error');
    if (errCode === 'authorization_pending') return { status: 'pending' };
    if (errCode === 'slow_down') return { status: 'slow_down' };
    if (errCode === 'access_denied') return { status: 'failed', error: '用户拒绝了 Meta Muse 授权' };
    if (errCode === 'expired_token') return { status: 'expired', error: 'Meta Muse 设备授权码已过期' };
    if (!errCode && (res.status >= 500 || res.status === 429)) return { status: 'pending' };
    return { status: 'failed', error: `Meta 授权轮询失败 (HTTP ${res.status}${errCode ? `: ${errCode}` : ''})` };
}

export async function mintMuseApiKey(doRequest, accessToken, apiOrigin = MUSE_API_ORIGIN) {
    const tok = String(accessToken || '').trim();
    if (!tok) throw new Error('Muse Code 缺少 dca: 访问令牌，无法签发 LLM API Key');
    const res = await doRequest({
        method: 'POST',
        url: `${apiOrigin.replace(/\/+$/, '')}/muse-code/key`,
        headers: {
            Authorization: `Bearer ${tok}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'x-api-version': getMuseApiVersion(),
            'User-Agent': `muse-build/${getMuseClientVersion()}`,
        },
        body: {},
        timeoutMs: 20_000,
    });
    const body = res.data && typeof res.data === 'object' ? res.data : null;
    if (res.status < 200 || res.status >= 300) {
        const code = body?.code ?? body?.error?.code;
        const detail = str(body, 'detail') || str(body, 'title') || str(body?.error, 'message') || String(res.rawText || '').slice(0, 180);
        if (code === 'MODEL_API__ONBOARDING_REQUIRED' || code === 4705001) {
            throw new Error('该 Meta 账号尚未完成 Model API 引导，请先访问 https://dev.meta.ai 开通后重试');
        }
        if (code === 4705002 || detail.includes('no_payg')) {
            throw new Error('Muse Code 需要订阅或绑定支付方式，请前往 https://accountscenter.meta.com/muse_code/ 开通');
        }
        const err = new Error(`Meta 签发 Muse Key 失败 (HTTP ${res.status}${detail ? `: ${detail}` : ''})`);
        err.httpStatus = res.status;
        throw err;
    }
    const apiKey = str(body, 'api_key');
    if (!apiKey) {
        if (body?.require_payment) {
            throw new Error(`Muse Code 需要订阅或支付方式：${str(body, 'action_url') || 'https://accountscenter.meta.com/muse_code/'}`);
        }
        throw new Error('Meta /muse-code/key 未返回 api_key');
    }
    return {
        apiKey,
        baseUrl: normalizeMuseBaseUrl(str(body, 'base_url') || MUSE_DEFAULT_BASE_URL),
        email: str(body, 'user_email'),
        fullName: str(body, 'user_full_name'),
        subsActive: body?.is_subs_active === true,
        tierId: str(body, 'subs_tier_id'),
        tierName: str(body, 'subs_tier_name'),
        requirePayment: body?.require_payment === true,
        subsUsage: body?.subs_usage && typeof body.subs_usage === 'object' ? body.subs_usage : null,
    };
}

function functionOfCustomTool(t) {
    const fmt = t?.format && typeof t.format === 'object' ? t.format : {};
    const grammar = fmt.type === 'grammar' && typeof fmt.definition === 'string' ? fmt.definition.trim() : '';
    const desc = [
        typeof t.description === 'string' ? t.description.trim() : '',
        'Pass the tool raw input as the single string argument `input`.',
        grammar ? `Input grammar (${str(fmt, 'syntax') || 'grammar'}):\n${grammar}` : '',
    ].filter(Boolean).join('\n\n');
    return {
        type: 'function',
        name: t.name,
        description: desc,
        parameters: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Raw tool input.' } },
            required: ['input'],
            additionalProperties: false,
        },
        strict: false,
    };
}

export function rewriteMuseResponsesBody(rawBody, upstreamModel) {
    const out = { ...(rawBody || {}), model: upstreamModel };
    if (Array.isArray(out.tools)) {
        out.tools = out.tools
            .map((t) => (t && typeof t === 'object' && t.type === 'custom' && typeof t.name === 'string' && t.name ? functionOfCustomTool(t) : t))
            .filter((t) => t && typeof t === 'object' && MUSE_ALLOWED_TOOLS.has(t.type))
            .map((t) => {
                if ('external_web_access' in t) {
                    const copy = { ...t };
                    delete copy.external_web_access;
                    return copy;
                }
                return t;
            });
        if (out.tools.length === 0) {
            delete out.tools;
            delete out.tool_choice;
        }
    }
    if ('tool_choice' in out) {
        if (out.tool_choice === 'none') {
            delete out.tools;
            delete out.tool_choice;
        } else if (!Array.isArray(out.tools) || out.tools.length === 0) {
            delete out.tool_choice;
        } else if (out.tool_choice !== 'auto') {
            out.tool_choice = 'auto';
        }
    }
    if (Array.isArray(out.input)) {
        const nextInput = [];
        for (const it of out.input) {
            if (!it || typeof it !== 'object') {
                nextInput.push(it);
                continue;
            }
            if (it.type === 'agent_message' && !Object.hasOwn(it, 'encrypted_content') && Array.isArray(it.content) && it.content.length > 0) {
                nextInput.push({ type: 'message', role: 'user', content: it.content });
                continue;
            }
            if (it.type === 'custom_tool_call') {
                nextInput.push({
                    type: 'function_call',
                    call_id: it.call_id,
                    name: it.name,
                    arguments: JSON.stringify({ input: typeof it.input === 'string' ? it.input : '' }),
                    ...(typeof it.status === 'string' ? { status: it.status } : {}),
                });
                continue;
            }
            if (it.type === 'custom_tool_call_output') {
                nextInput.push({ type: 'function_call_output', call_id: it.call_id, output: it.output });
                continue;
            }
            if (it.type === 'reasoning') {
                if (typeof it.encrypted_content !== 'string' || !it.encrypted_content) continue;
                if ('content' in it && it.content === null) {
                    const clean = { ...it };
                    delete clean.content;
                    nextInput.push(clean);
                    continue;
                }
            }
            nextInput.push(it);
        }
        out.input = nextInput;
    }
    if (!out.reasoning || typeof out.reasoning !== 'object') {
        out.reasoning = { effort: 'high' };
    } else if (!out.reasoning.effort) {
        out.reasoning = { ...out.reasoning, effort: 'high' };
    }
    const inc = Array.isArray(out.include) ? [...out.include] : [];
    if (!inc.includes('reasoning.encrypted_content')) inc.push('reasoning.encrypted_content');
    out.include = inc;
    delete out.client_metadata;
    delete out.store;
    if (out.stream === undefined) out.stream = true;
    return out;
}

export function quotaUpdateFromMuseMint(minted) {
    const planName = minted?.tierName || (minted?.subsActive ? 'Muse Code' : 'Muse Free');
    const packages = [];
    const parts = [`套餐 ${planName}`];
    let maxUsed = null;
    const toMs = (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
        const d = Date.parse(String(v || ''));
        return Number.isFinite(d) && d > 0 ? d : null;
    };
    const su = minted?.subsUsage && typeof minted.subsUsage === 'object' ? minted.subsUsage : null;
    if (su?.window && typeof su.window === 'object') {
        const used = Math.max(0, Math.min(100, Math.round(Number(su.window.used_percent ?? 0))));
        const mins = Number(su.window.window_duration_mins) || 300;
        const label = mins % 60 === 0 ? `${mins / 60}小时窗口` : `${mins}分钟窗口`;
        const expiryAt = toMs(su.window.resets_at);
        parts.push(`${label}已用 ${used}%`);
        maxUsed = maxUsed == null ? used : Math.max(maxUsed, used);
        packages.push({ name: label, remain: 100 - used, total: 100, used, ...(expiryAt ? { expiryAt } : {}) });
    }
    if (su?.weekly && typeof su.weekly === 'object') {
        const used = Math.max(0, Math.min(100, Math.round(Number(su.weekly.used_percent ?? 0))));
        const expiryAt = toMs(su.weekly.resets_at);
        parts.push(`7天窗口已用 ${used}%`);
        maxUsed = maxUsed == null ? used : Math.max(maxUsed, used);
        packages.push({ name: '7天窗口', remain: 100 - used, total: 100, used, ...(expiryAt ? { expiryAt } : {}) });
    }
    const remainKnown = maxUsed != null;
    const remainVal = remainKnown ? 100 - maxUsed : null;
    return {
        message: `Muse Code 通道正常 · ${parts.join(' · ')}`,
        quotaUpdate: {
            remainKnown,
            remain: remainVal,
            remainCredits: remainVal,
            total: remainKnown ? 100 : null,
            used: remainKnown ? maxUsed : null,
            planName,
            packages,
            nearestExpiryAt: packages.find((p) => p.expiryAt)?.expiryAt ?? null,
        },
    };
}

function classifyMuseError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /invalid_api_key|unauthorized|token.*expired|authentication_error/.test(lower)) return 'token_expired';
    if (status === 429 || /rate_limit|quota|too many requests|usage_limit/.test(lower)) return 'quota_limited';
    if (status === 403 && /attestation|permission|disabled|suspended|no_payg|payment/.test(lower)) return 'fatal';
    if (status === 403) return 'token_expired';
    if (/content.?policy|safety|refused/.test(lower)) return 'content_blocked';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createMuseChannel(transport) {
    return {
        meta: {
            id: 'muse',
            name: 'Meta Muse Code',
            edition: 'Meta One',
            region: 'intl',
            description: 'Meta One / Muse Code 订阅直连（OIDC 设备码或 LLM| Key）：1M 上下文 muse-wonder-1.0 / muse-spark-1.3，原生 Responses API + 5h/7d 额度追踪',
            defaultEndpoint: MUSE_DEFAULT_BASE_URL,
            defaultMaxConcurrency: 8,
            supportAutoRefresh: true,
            defaultModels: MUSE_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'Meta OIDC 设备码授权（推荐）', description: '调用官方 auth.meta.com 设备码流，打开链接确认验证码后自动签发 LLM| Model API Key 并追踪 5h/7d 额度' },
                { id: 'token', label: '粘贴 LLM| Key / dca: Token / auth.json', description: '支持粘贴 ~/.config/muse/auth.json 全文、dca: 访问令牌或静态 LLM| Model API Key' },
            ],
            authFields: [
                { key: 'apiKey', label: 'Meta Model API Key (LLM|…)', type: 'password', required: false },
                { key: 'accessToken', label: 'Meta OAuth Access Token (dca:…)', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '查询 Muse Code 订阅额度',
                    description: '通过 /muse-code/key 读取 5 小时与 7 天额度窗口及套餐状态',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 Meta OIDC 设备码一键授权，或直接粘贴 LLM|… Key、dca:… Token 或 ~/.config/muse/auth.json',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            let apiKey = str(creds, 'apiKey');
            const accessToken = str(creds, 'accessToken');
            const baseUrl = normalizeMuseBaseUrl(creds.baseUrl || creds.endpoint);
            if (!apiKey && accessToken) {
                const minted = await mintMuseApiKey((o) => transport.requestJson(account, o), accessToken, originOf(baseUrl));
                apiKey = minted.apiKey;
            }
            if (!apiKey) {
                throw new Error('Muse Code 账号缺少 apiKey (LLM|...) 或 accessToken (dca:...)');
            }
            const upstreamModel = String(req.upstreamModel || req.model || 'muse-spark-1.3').replace(/^muse\//i, '').trim();
            const isImgProto = req.protocol === 'images' || req.protocol === 'images-edits' || req.protocol === 'images-variations';
            if (isImgProto) {
                const effectiveModel = upstreamModel === 'muse-image' || upstreamModel === 'muse-spark-image'
                    ? 'muse-spark-1.3'
                    : upstreamModel;
                const content = [];
                if (req.protocol === 'images-edits' || req.protocol === 'images-variations') {
                    const mpFiles = Array.isArray(req.multipartParts)
                        ? req.multipartParts.filter((p) => p && p.isFile && p.buffer && (p.name === 'image' || p.name === 'image[]'))
                        : [];
                    if (mpFiles.length > 0) {
                        for (const f of mpFiles) {
                            content.push({ type: 'input_image', image_url: `data:${f.contentType || 'image/png'};base64,${f.buffer.toString('base64')}` });
                        }
                    }
                    else {
                        const rawImgs = Array.isArray(req.body?.image) ? req.body.image : (req.body?.image ? [req.body.image] : []);
                        for (const rawImg of rawImgs) {
                            const s = String(rawImg || '').trim();
                            if (parseBase64DataUrl(s) || /^https?:\/\//i.test(s)) {
                                content.push({ type: 'input_image', image_url: s });
                            }
                        }
                    }
                }
                const promptText = String(req.body?.prompt || (req.protocol === 'images-variations' ? 'Create an artistic variation of this image.' : 'Generate an image')).trim();
                content.push({ type: 'input_text', text: promptText });
                const imgTool = {
                    type: 'image_generation',
                    ...(req.body?.size ? { size: String(req.body.size) } : {}),
                    ...(req.body?.quality ? { quality: String(req.body.quality) } : {}),
                    ...(req.body?.output_format ? { output_format: String(req.body.output_format) } : {}),
                };
                const imgResponsesBody = rewriteMuseResponsesBody({
                    model: effectiveModel,
                    input: [{ type: 'message', role: 'user', content }],
                    tools: [imgTool],
                    tool_choice: 'auto',
                    stream: true,
                }, effectiveModel);
                const sessionId = codexStableUuid(`muse:${account.id}:${req.stickyKey || 'image'}`);
                return {
                    method: 'POST',
                    url: `${baseUrl}/responses`,
                    headers: buildMuseHeaders(apiKey, effectiveModel, sessionId),
                    body: imgResponsesBody,
                    upstreamProtocol: 'openai-responses',
                    forceUpstreamStream: true,
                    responseAdapter: 'stream-to-openai-image',
                    disguiseReport: `Meta Muse Image Generation (${effectiveModel} · Responses image_generation)`,
                };
            }
            if (req.protocol === 'videos' || req.protocol === 'videos-generations') {
                const method = String(req.httpMethod || 'POST').toUpperCase();
                const sub = String(req.upstreamSubpath || '');
                const pathPrefix = req.protocol === 'videos-generations' ? '/videos/generations' : '/videos';
                const headers = buildMuseHeaders(apiKey, upstreamModel);
                if (method === 'GET' || method === 'DELETE') {
                    delete headers['Content-Type'];
                    headers.Accept = '*/*';
                }
                return {
                    method,
                    url: `${baseUrl}${pathPrefix}${sub}`,
                    headers,
                    body: method === 'GET' || method === 'DELETE' ? undefined : { ...(req.body || {}), ...(upstreamModel ? { model: upstreamModel } : {}) },
                    upstreamProtocol: 'openai-chat',
                    rawPassthrough: true,
                    disguiseReport: `Meta Muse Videos (${pathPrefix}${sub})`,
                };
            }
            const rawBody = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object'
                ? req.rawBody
                : openAiChatToResponsesBody(req.body || {}, upstreamModel);
            const body = rewriteMuseResponsesBody(rawBody, upstreamModel);
            if (req.stream !== undefined) body.stream = Boolean(req.stream);
            const sessionId = String(body.prompt_cache_key || codexStableUuid(`muse:${account.id}:${req.stickyKey || 'default'}`));
            return {
                method: 'POST',
                url: `${baseUrl}/responses`,
                headers: buildMuseHeaders(apiKey, upstreamModel, sessionId),
                body,
                upstreamProtocol: 'openai-responses',
            };
        },

        classifyUpstreamError: classifyMuseError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 7 * 86400_000);
            return status === 429 ? 10 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            const creds = account.credentials || {};
            const accessToken = str(creds, 'accessToken');
            if (!accessToken) {
                throw new Error('Muse Code 账号仅配置了静态 API Key，无 dca: OAuth 令牌可重新签发');
            }
            const baseUrl = normalizeMuseBaseUrl(creds.baseUrl || creds.endpoint);
            const minted = await mintMuseApiKey((o) => transport.requestJson(account, o), accessToken, originOf(baseUrl));
            const nextCreds = {
                ...creds,
                apiKey: minted.apiKey,
                baseUrl: minted.baseUrl || baseUrl,
                ...(minted.email ? { email: minted.email } : {}),
                ...(minted.fullName ? { fullName: minted.fullName } : {}),
                ...(minted.tierName ? { tierName: minted.tierName } : {}),
                refreshedAt: Date.now(),
                lastRefreshAt: Date.now(),
            };
            return { credentials: nextCreds };
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            let apiKey = str(creds, 'apiKey');
            const baseUrl = normalizeMuseBaseUrl(creds.baseUrl || creds.endpoint);
            if (!apiKey && str(creds, 'accessToken')) {
                const minted = await mintMuseApiKey((o) => transport.requestJson(account, o), creds.accessToken, originOf(baseUrl));
                apiKey = minted.apiKey;
            }
            if (!apiKey) return MUSE_DEFAULT_MODELS;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${originOf(baseUrl)}/muse-code/models`,
                headers: buildMuseHeaders(apiKey),
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`Muse Code 模型目录拉取失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const models = [];
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                const id = str(item, 'id');
                if (!id || id.includes('voice-transcribe') || id.startsWith('sam-')) continue;
                const meta = item.metadata?.['muse-code'] && typeof item.metadata['muse-code'] === 'object' ? item.metadata['muse-code'] : null;
                if (meta?.is_hidden === true) continue;
                const outMods = Array.isArray(meta?.modalities?.output) ? meta.modalities.output : ['text'];
                const hasText = outMods.includes('text');
                const hasImage = outMods.includes('image') || /image|imagen|emu|imagine/i.test(id);
                const hasVideo = outMods.includes('video') || /video|movie-?gen/i.test(id);
                if (!hasText && !hasImage && !hasVideo) continue;
                const inMods = Array.isArray(meta?.modalities?.input) ? meta.modalities.input : ['text', 'image'];
                const variants = meta?.variants && typeof meta.variants === 'object' ? Object.keys(meta.variants) : EFFORTS_MAX;
                models.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: str(meta, 'name') || id,
                    aliases: [`muse/${id}`],
                    capabilities: {
                        chat: hasText,
                        vision: inMods.includes('image') || meta?.attachment !== false,
                        tools: hasText && meta?.tool_call !== false,
                        reasoning: hasText && meta?.reasoning !== false,
                        ...(hasImage ? { image: true, imageGeneration: true } : {}),
                        ...(hasVideo ? { video: true, videoGeneration: true } : {}),
                        protocols: hasText ? ['chat', 'responses', 'messages', ...(hasImage ? ['images'] : [])] : (hasVideo ? ['videos'] : ['images']),
                        maxInputTokens: Number(meta?.limit?.context) || 1007997,
                        maxOutputTokens: Number(meta?.limit?.output) || 128000,
                        reasoningEfforts: variants,
                    },
                });
            }
            if (models.length > 0 && !models.some((m) => m.modelId === MUSE_IMAGE_MODEL.modelId)) {
                models.push({ ...MUSE_IMAGE_MODEL, capabilities: { ...MUSE_IMAGE_MODEL.capabilities, syncedAt: Date.now() } });
            }
            return models.length > 0 ? models : MUSE_DEFAULT_MODELS;
        },

        async executeActivity(arg1, arg2) {
            const isStandard = typeof arg1 === 'string';
            const activityId = isStandard ? arg1 : (typeof arg2 === 'string' ? arg2 : '');
            const account = isStandard ? arg2 : arg1;
            if (activityId !== 'get_balance') {
                const label = typeof activityId === 'string' && activityId ? activityId : JSON.stringify(arg1 && typeof arg1 === 'object' ? Object.keys(arg1) : arg1);
                return { success: false, ok: false, message: `未知活动: ${label}` };
            }
            const creds = account?.credentials || {};
            const baseUrl = normalizeMuseBaseUrl(creds.baseUrl || creds.endpoint);
            const accessToken = str(creds, 'accessToken');
            if (accessToken) {
                const minted = await mintMuseApiKey((o) => transport.requestJson(account, o), accessToken, originOf(baseUrl));
                const q = quotaUpdateFromMuseMint(minted);
                const updatedCredentials = {
                    ...creds,
                    apiKey: minted.apiKey,
                    baseUrl: minted.baseUrl || baseUrl,
                    ...(minted.email ? { email: minted.email } : {}),
                    ...(minted.fullName ? { fullName: minted.fullName } : {}),
                    ...(minted.tierName ? { tierName: minted.tierName } : {}),
                    refreshedAt: Date.now(),
                };
                return {
                    success: true,
                    ok: true,
                    message: q.message,
                    quotaUpdate: q.quotaUpdate,
                    updatedCredentials,
                    data: minted,
                };
            }
            const apiKey = str(creds, 'apiKey');
            if (!apiKey) return { success: false, ok: false, message: '缺少 Muse Code 凭据' };
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${originOf(baseUrl)}/muse-code/models`,
                headers: buildMuseHeaders(apiKey),
                timeoutMs: 15_000,
            });
            if (res.status >= 200 && res.status < 300) {
                return {
                    success: true,
                    ok: true,
                    message: 'Muse Code 静态 API Key 有效（完整 5h/7d 额度窗口需使用 OIDC 设备码登录或提供 dca: Token）',
                    quotaUpdate: { remainKnown: false, planName: creds.tierName || 'API Key' },
                };
            }
            return { success: false, ok: false, message: `Muse Code Key 验证失败 (HTTP ${res.status})` };
        },
    };
}
