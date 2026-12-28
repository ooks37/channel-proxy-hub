// Nous Portal (OAuth Device Flow) first-class ZYAPI channel pod.
// Auth: RFC 8628 Device Authorization at https://portal.nousresearch.com/api/oauth/device/code
//       (client_id: hermes-cli, scope: inference:invoke) + rotating refresh_token via x-nous-refresh-token.
// Upstream: OpenAI-compatible Chat Completions at https://inference-api.nousresearch.com/v1.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const NOUS_PORTAL_BASE = 'https://portal.nousresearch.com';
export const NOUS_INFERENCE_BASE = 'https://inference-api.nousresearch.com/v1';
export const NOUS_WELCOME_BASE = 'https://welcome-api.nousresearch.com/v1';
export const NOUS_CLIENT_ID = 'hermes-cli';
export const NOUS_SCOPE = 'inference:invoke';
export const NOUS_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export const NOUS_DEFAULT_MODELS = [
    ['Hermes-4-70B', 'Hermes 4 70B', true, 131072, 32768],
    ['Hermes-4-405B', 'Hermes 4 405B', true, 131072, 32768],
    ['DeepHermes-3-Mistral-24B-Preview', 'DeepHermes 3 Mistral 24B', true, 32768, 16384],
].map(([id, displayName, reasoning, maxInputTokens, maxOutputTokens]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`nous/${id}`, `nous-portal/${id}`],
    capabilities: {
        chat: true,
        vision: false,
        tools: true,
        reasoning,
        protocols: ['chat', 'messages', 'responses'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

export function normalizeNousInferenceUrl(raw) {
    const s = String(raw || '').trim().replace(/\/+$/, '');
    if (s === NOUS_INFERENCE_BASE || s === NOUS_WELCOME_BASE) return s;
    if (process.env.NODE_ENV === 'test' && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(s)) return s;
    return NOUS_INFERENCE_BASE;
}

export function decodeNousJwt(token) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length !== 3) return {};
        return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) || {};
    } catch {
        return {};
    }
}

export function parseNousAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let accessToken = String(src.accessToken || src.access_token || src.token || '').trim();
    let refreshToken = String(src.refreshToken || src.refresh_token || '').trim();
    let baseUrl = String(src.baseUrl || src.inference_base_url || '').trim();
    let expiresAt = Number(src.expiresAt || src.expires || 0) || 0;

    const jsonText = [src.sessionJson, src.session_json, src.token, src.accessToken].find((x) => typeof x === 'string' && x.trim().startsWith('{'));
    if (jsonText) {
        try {
            const p = JSON.parse(jsonText.trim());
            accessToken = String(p.access || p.accessToken || p.access_token || accessToken || '').trim();
            if (typeof p.refresh === 'string' && p.refresh.trim().startsWith('{')) {
                const m = JSON.parse(p.refresh.trim());
                refreshToken = String(m.token || refreshToken || '').trim();
                baseUrl = String(m.baseURL || m.baseUrl || baseUrl || '').trim();
            } else {
                refreshToken = String(p.refresh || p.refreshToken || p.refresh_token || refreshToken || '').trim();
            }
            if (p.baseUrl || p.baseURL || p.inference_base_url) baseUrl = String(p.baseUrl || p.baseURL || p.inference_base_url);
            if (Number(p.expires || p.expiresAt) > 0) expiresAt = Number(p.expires || p.expiresAt);
        } catch {}
    }
    accessToken = accessToken.replace(/^bearer\s+/i, '').trim();
    const claims = accessToken ? decodeNousJwt(accessToken) : {};
    if (!expiresAt && Number(claims.exp) > 0) expiresAt = Number(claims.exp) * 1000;
    return {
        hasCredential: Boolean(accessToken || refreshToken),
        credentials: {
            ...(accessToken ? { accessToken } : {}),
            ...(refreshToken ? { refreshToken } : {}),
            ...(expiresAt > 0 ? { expiresAt } : {}),
            ...(claims.sub ? { uid: String(claims.sub) } : {}),
            baseUrl: normalizeNousInferenceUrl(baseUrl),
        },
        uid: String(claims.sub || ''),
    };
}

export async function initNousDeviceLogin(doRequest, portalBase = NOUS_PORTAL_BASE) {
    const res = await doRequest({
        method: 'POST',
        url: `${portalBase.replace(/\/+$/, '')}/api/oauth/device/code`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ client_id: NOUS_CLIENT_ID, scope: NOUS_SCOPE }).toString(),
        timeoutMs: 20_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status < 200 || res.status >= 300 || !b.device_code || !b.user_code || !b.verification_uri) {
        throw new Error(`Nous Portal 发起设备授权失败 (HTTP ${res.status}): ${String(b.error_description || b.error || res.rawText || '').slice(0, 180)}`);
    }
    const intervalSec = Math.max(3, Number(b.interval) || 5);
    const expiresInSec = Math.min(1800, Math.max(60, Number(b.expires_in) || 600));
    return {
        deviceCode: String(b.device_code),
        userCode: String(b.user_code),
        authUrl: String(b.verification_uri_complete || b.verification_uri),
        intervalMs: intervalSec * 1000,
        expiresAt: Date.now() + expiresInSec * 1000,
    };
}

export async function pollNousDeviceLogin(doRequest, deviceCode, portalBase = NOUS_PORTAL_BASE) {
    const res = await doRequest({
        method: 'POST',
        url: `${portalBase.replace(/\/+$/, '')}/api/oauth/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
            grant_type: NOUS_DEVICE_GRANT,
            client_id: NOUS_CLIENT_ID,
            device_code: String(deviceCode || ''),
        }).toString(),
        timeoutMs: 20_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status >= 200 && res.status < 300 && b.access_token) {
        const accessToken = String(b.access_token).trim();
        const claims = decodeNousJwt(accessToken);
        const expIn = Number(b.expires_in) || 3600;
        const expMs = Number(claims.exp) > 0 ? Math.min(Date.now() + expIn * 1000, Number(claims.exp) * 1000) : Date.now() + expIn * 1000;
        return {
            status: 'approved',
            accessToken,
            refreshToken: String(b.refresh_token || '').trim(),
            expiresAt: expMs,
            baseUrl: normalizeNousInferenceUrl(b.inference_base_url),
            uid: String(claims.sub || ''),
        };
    }
    const err = String(b.error || '').trim();
    if (err === 'authorization_pending') return { status: 'pending' };
    if (err === 'slow_down') return { status: 'slow_down' };
    if (err === 'access_denied') return { status: 'failed', error: '用户拒绝了 Nous Portal 授权' };
    if (err === 'expired_token') return { status: 'expired', error: 'Nous Portal 设备授权码已过期' };
    if (res.status >= 500 || res.status === 429) return { status: 'pending' };
    return { status: 'failed', error: `Nous Portal 授权失败: ${err || `HTTP ${res.status}`}` };
}

export async function refreshNousCredentials(doRequest, creds = {}, portalBase = NOUS_PORTAL_BASE) {
    const refresh = String(creds.refreshToken || '').trim();
    if (!refresh) throw new Error('Nous Portal 缺少 refreshToken，无法自动续期');
    const res = await doRequest({
        method: 'POST',
        url: `${portalBase.replace(/\/+$/, '')}/api/oauth/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-nous-refresh-token': refresh,
        },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: NOUS_CLIENT_ID,
        }).toString(),
        timeoutMs: 20_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status < 200 || res.status >= 300 || !b.access_token) {
        const err = new Error(`Nous Portal 令牌续期失败 (HTTP ${res.status}): ${b.error || String(res.rawText || '').slice(0, 160)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const accessToken = String(b.access_token).trim();
    const claims = decodeNousJwt(accessToken);
    const expIn = Number(b.expires_in) || 3600;
    const expMs = Number(claims.exp) > 0 ? Math.min(Date.now() + expIn * 1000, Number(claims.exp) * 1000) : Date.now() + expIn * 1000;
    return {
        ...creds,
        accessToken,
        refreshToken: String(b.refresh_token || refresh).trim(),
        expiresAt: expMs,
        baseUrl: normalizeNousInferenceUrl(b.inference_base_url || creds.baseUrl),
        ...(claims.sub ? { uid: String(claims.sub) } : {}),
        lastRefreshAt: Date.now(),
    };
}

function classifyNousError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /invalid_token|expired|unauthorized/.test(lower)) return 'token_expired';
    if (status === 429 || /rate.?limit|quota|too many requests/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createNousChannel(transport) {
    return {
        meta: {
            id: 'nous',
            name: 'Nous Portal',
            edition: 'OAuth',
            region: 'intl',
            description: 'Nous Research Portal (Hermes CLI OAuth 设备码授权)：原生 OpenAI 兼容接口 + 轮换刷新 JWT + 实时模型发现',
            defaultEndpoint: NOUS_INFERENCE_BASE,
            defaultMaxConcurrency: 4,
            supportAutoRefresh: true,
            defaultModels: NOUS_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'Nous Portal 设备码登录（推荐）', description: '调用官方 portal.nousresearch.com 设备授权流，自动获取推理 JWT 并轮换续期' },
                { id: 'token', label: '粘贴 OAuth JSON / Access Token', description: '粘贴 Nous Portal OAuth JSON 或 accessToken / refreshToken' },
            ],
            authFields: [
                { key: 'accessToken', label: 'Access Token (JWT)', type: 'password', required: true },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '探测 Nous Portal 连通与令牌状态',
                    description: '校验推理 JWT 有效期并探活可用模型数',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 Nous Portal 设备码一键授权，或直接粘贴 OAuth JSON / Access Token',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const accessToken = String(creds.accessToken || '').trim();
            if (!accessToken) throw new Error('Nous Portal 账号缺少 accessToken');
            const baseUrl = normalizeNousInferenceUrl(creds.baseUrl);
            const upstreamModel = String(req.upstreamModel || req.model || 'Hermes-4-70B').replace(/^(?:nous|nous-portal)\//i, '').trim();
            const isEmbeddings = req.endpointPath === '/v1/embeddings';
            return {
                method: 'POST',
                url: `${baseUrl}${isEmbeddings ? '/embeddings' : '/chat/completions'}`,
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                },
                body: isEmbeddings
                    ? { ...(req.rawBody || req.body || {}), model: upstreamModel }
                    : { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyNousError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            return refreshNousCredentials((o) => transport.requestJson(account, o), account.credentials || {});
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            const accessToken = String(creds.accessToken || '').trim();
            if (!accessToken) return NOUS_DEFAULT_MODELS;
            const baseUrl = normalizeNousInferenceUrl(creds.baseUrl);
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${baseUrl}/models`,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`Nous Portal 模型同步失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const out = list
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => {
                    const id = m.id.trim();
                    return {
                        modelId: id,
                        upstreamId: id,
                        displayName: String(m.name || id),
                        aliases: [`nous/${id}`, `nous-portal/${id}`],
                        capabilities: {
                            chat: true,
                            vision: false,
                            tools: true,
                            reasoning: /hermes|reason|think|r1/i.test(id),
                            protocols: ['chat', 'messages', 'responses'],
                            maxInputTokens: Number(m.context_length || m.max_context_length) || 131072,
                            maxOutputTokens: Number(m.max_output_tokens) || 32768,
                        },
                    };
                });
            return out.length > 0 ? out : NOUS_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            if (activityId !== 'get_balance') return { ok: false, message: `未知活动: ${activityId}` };
            const models = await this.syncModels(account);
            const expAt = Number(account.credentials?.expiresAt || 0);
            const expHint = expAt > Date.now() ? `JWT 剩余 ${Math.round((expAt - Date.now()) / 60_000)} 分钟` : '自动刷新就绪';
            return {
                ok: true,
                message: `Nous Portal 连通正常 · 可用模型 ${models.length} 个 · ${expHint}`,
                quotaUpdate: {
                    remainKnown: false,
                    planName: 'Nous Portal OAuth',
                },
            };
        },
    };
}
