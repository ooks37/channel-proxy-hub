// Cline (cline.bot) first-class ZYAPI channel pod.
// Auth: WorkOS Device Code OAuth (client_01K3A541FN8TA3EPPHTD2325AR) -> POST /api/v1/auth/register
//       + automatic /api/v1/auth/refresh, or direct Cline API Key (app.cline.bot).
// Upstream: OpenAI-compatible gateway at https://api.cline.bot/api/v1/chat/completions
//           (covers Cline Free models, ClinePass models, and usage-billed models).
// Quota: USD balance & ClinePass usage limits via /users/me, /users/:id/balance, /users/me/plan/usage-limits.

import crypto from 'node:crypto';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const CLINE_API_BASE = 'https://api.cline.bot/api/v1';
export const CLINE_WORKOS_CLIENT_ID = 'client_01K3A541FN8TA3EPPHTD2325AR';
export const CLINE_WORKOS_DEVICE_URL = 'https://api.workos.com/user_management/authorize/device';
export const CLINE_WORKOS_TOKEN_URL = 'https://api.workos.com/user_management/authenticate';
export const CLINE_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const CLINE_DEFAULT_VERSION = '4.1.30';

export function buildClineClientHeaders(taskId = '') {
    const ver = getDynamicClientVersion('cline', CLINE_DEFAULT_VERSION);
    return {
        'HTTP-Referer': 'https://cline.bot',
        'X-Title': 'Cline',
        'User-Agent': `Cline/${ver}`,
        'X-IS-MULTIROOT': 'false',
        'X-CLIENT-TYPE': 'vscode',
        'X-CLIENT-VERSION': ver,
        'X-PLATFORM': 'vscode',
        'X-PLATFORM-VERSION': ver,
        'X-CORE-VERSION': ver,
        ...(taskId ? { 'X-Task-ID': taskId } : {}),
    };
}

export const CLINE_DEFAULT_MODELS = [
    ['cline-free/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash (Free)', true, false, 131072, 32768],
    ['cline-free/mimo-v2.6-flash', 'MiMo V2.6 Flash (Free)', true, false, 131072, 32768],
    ['cline-free/muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor (Free)', true, true, 1000000, 65536],
    ['cline-pass/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash (ClinePass)', true, true, 131072, 32768],
    ['cline-pass/glm-5.3', 'GLM-5.3 (ClinePass)', true, false, 200000, 32768],
    ['cline-pass/kimi-k3', 'Kimi K3 (ClinePass)', true, true, 262144, 32768],
    ['anthropic/claude-sonnet-4.6', 'Claude Sonnet 4.6 (Cline)', true, true, 200000, 64000],
    ['anthropic/claude-opus-4.6', 'Claude Opus 4.6 (Cline)', true, true, 200000, 64000],
    ['openai/gpt-5.2', 'GPT-5.2 (Cline)', true, true, 272000, 64000],
].map(([id, displayName, reasoning, vision, maxInputTokens, maxOutputTokens]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`cline/${id}`],
    capabilities: {
        chat: true,
        vision,
        tools: true,
        reasoning,
        protocols: ['chat', 'messages', 'responses'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

function formatClineBearer(creds) {
    if (creds.apiKey) return String(creds.apiKey).trim();
    const raw = String(creds.accessToken || '').trim();
    if (!raw) return '';
    return raw.startsWith('workos:') ? raw : `workos:${raw}`;
}

export function parseClineAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let apiKey = String(src.apiKey || src.api_key || '').trim();
    let accessToken = String(src.accessToken || src.access_token || '').trim();
    let refreshToken = String(src.refreshToken || src.refresh_token || '').trim();
    let uid = String(src.uid || src.userId || '').trim();
    let email = String(src.email || '').trim();
    let expiresAt = Number(src.expiresAt || src.expires || 0) || 0;

    const jsonText = [src.sessionJson, src.session_json, src.token, src.apiKey].find((x) => typeof x === 'string' && x.trim().startsWith('{'));
    if (jsonText) {
        try {
            const p = JSON.parse(jsonText.trim());
            const d = p?.data && typeof p.data === 'object' ? p.data : p;
            if (!apiKey) apiKey = String(d.apiKey || d.key || '').trim();
            if (!accessToken) accessToken = String(d.accessToken || d.access || d.access_token || '').trim();
            if (!refreshToken) refreshToken = String(d.refreshToken || d.refresh || d.refresh_token || '').trim();
            if (!uid) uid = String(d.userId || d.uid || d.user?.id || '').trim();
            if (!email) email = String(d.email || d.user?.email || '').trim();
            if (Number(d.expiresAt || d.expires) > 0) expiresAt = Number(d.expiresAt || d.expires);
        } catch {}
    }
    if (apiKey && (apiKey.startsWith('workos:') || refreshToken)) {
        if (!accessToken) accessToken = apiKey.replace(/^workos:/i, '');
        if (apiKey.startsWith('workos:')) apiKey = '';
    }
    return {
        hasCredential: Boolean(apiKey || accessToken || refreshToken),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(accessToken ? { accessToken: accessToken.replace(/^workos:/i, '') } : {}),
            ...(refreshToken ? { refreshToken } : {}),
            ...(uid ? { uid } : {}),
            ...(email ? { email } : {}),
            ...(expiresAt > 0 ? { expiresAt } : {}),
        },
        uid,
        email,
    };
}

export async function initClineDeviceLogin(doRequest) {
    const res = await doRequest({
        method: 'POST',
        url: CLINE_WORKOS_DEVICE_URL,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ client_id: CLINE_WORKOS_CLIENT_ID }).toString(),
        timeoutMs: 18_000,
    });
    const d = res.data || {};
    if (res.status < 200 || res.status >= 300 || !d.device_code || !d.verification_uri) {
        throw new Error(`Cline 发起 WorkOS 设备授权失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const intervalSec = Math.max(2, Number(d.interval) || 5);
    const expiresInSec = Math.min(900, Math.max(60, Number(d.expires_in) || 300));
    return {
        deviceCode: String(d.device_code),
        userCode: String(d.user_code || ''),
        authUrl: String(d.verification_uri_complete || d.verification_uri),
        intervalMs: intervalSec * 1000,
        expiresAt: Date.now() + expiresInSec * 1000,
    };
}

export async function pollClineDeviceLogin(doRequest, deviceCode) {
    const res = await doRequest({
        method: 'POST',
        url: CLINE_WORKOS_TOKEN_URL,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
            grant_type: CLINE_DEVICE_GRANT,
            device_code: String(deviceCode || ''),
            client_id: CLINE_WORKOS_CLIENT_ID,
        }).toString(),
        timeoutMs: 18_000,
    });
    const j = res.data && typeof res.data === 'object' ? res.data : {};
    if (j.error === 'authorization_pending') return { status: 'pending' };
    if (j.error === 'slow_down') return { status: 'slow_down' };
    if (j.error === 'expired_token') return { status: 'expired', error: 'Cline 设备授权码已过期' };
    if (j.error === 'access_denied') return { status: 'failed', error: '用户拒绝了 Cline 授权' };
    if (j.error) return { status: 'failed', error: `Cline 授权失败: ${j.error_description || j.error}` };
    if (res.status >= 500 || res.status === 429) return { status: 'pending' };
    if (!j.access_token) return { status: 'pending' };

    const regRes = await doRequest({
        method: 'POST',
        url: `${CLINE_API_BASE}/auth/register`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...buildClineClientHeaders(),
        },
        body: { accessToken: String(j.access_token), refreshToken: String(j.refresh_token || '') },
        timeoutMs: 25_000,
    });
    if (regRes.status < 200 || regRes.status >= 300) {
        return { status: 'failed', error: `Cline 注册会话失败 (HTTP ${regRes.status})` };
    }
    const d = regRes.data?.data && typeof regRes.data.data === 'object' ? regRes.data.data : (regRes.data || {});
    const accessToken = String(d.accessToken || j.access_token).trim();
    const refreshToken = String(d.refreshToken || j.refresh_token || '').trim();
    const expMs = Date.parse(String(d.expiresAt || '')) || (Date.now() + 50 * 60_000);
    return {
        status: 'approved',
        accessToken,
        refreshToken,
        expiresAt: expMs,
        uid: String(d.user?.id || d.userId || '').trim(),
        email: String(d.user?.email || d.email || '').trim(),
    };
}

export async function refreshClineCredentials(doRequest, creds = {}) {
    const refresh = String(creds.refreshToken || '').trim();
    if (!refresh) throw new Error('Cline 账号缺少 refreshToken，无法自动续期');
    const res = await doRequest({
        method: 'POST',
        url: `${CLINE_API_BASE}/auth/refresh`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...buildClineClientHeaders(),
        },
        body: { refreshToken: refresh, grantType: 'refresh_token' },
        timeoutMs: 20_000,
    });
    const d = res.data?.data && typeof res.data.data === 'object' ? res.data.data : (res.data || {});
    if (res.status < 200 || res.status >= 300 || !d.accessToken) {
        const err = new Error(`Cline 令牌续期失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const expMs = Date.parse(String(d.expiresAt || '')) || (Date.now() + 50 * 60_000);
    return {
        ...creds,
        accessToken: String(d.accessToken).trim().replace(/^workos:/i, ''),
        refreshToken: String(d.refreshToken || refresh).trim(),
        expiresAt: expMs,
        lastRefreshAt: Date.now(),
    };
}

function classifyClineError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?token|expired/.test(lower)) return 'token_expired';
    if (status === 429 || /insufficient|credit|balance|quota|rate.?limit/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createClineChannel(transport) {
    return {
        meta: {
            id: 'cline',
            name: 'Cline',
            edition: 'ClinePass & Free',
            region: 'intl',
            description: 'Cline（cline.bot）多模型网关：WorkOS 设备码或 API Key 接入，支持 Cline 免费模型 (cline-free/*)、ClinePass 与按量模型，自动续期与余额查询',
            defaultEndpoint: CLINE_API_BASE,
            defaultMaxConcurrency: 4,
            supportAutoRefresh: true,
            defaultModels: CLINE_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'Cline WorkOS 设备码登录（推荐）', description: '调用 Cline 官方 WorkOS 设备授权，浏览器确认后自动注册会话并启用自动续期' },
                { id: 'token', label: '粘贴 Cline API Key / OAuth JSON', description: '粘贴 app.cline.bot 生成的 API Key 或 WorkOS OAuth 凭据 JSON' },
            ],
            authFields: [
                { key: 'apiKey', label: 'Cline API Key', type: 'password', required: false },
                { key: 'refreshToken', label: 'OAuth Refresh Token（可选）', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '查询 Cline 余额与限额',
                    description: '读取 Cline 账户美元余额及 ClinePass 周期限额',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 Cline WorkOS 设备码一键登录，或直接粘贴 Cline API Key',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const bearer = formatClineBearer(creds);
            if (!bearer) throw new Error('Cline 账号缺少 API Key 或 OAuth 访问令牌');
            const upstreamModel = String(req.upstreamModel || req.model || 'cline-free/deepseek-v4.1-flash').replace(/^cline\//i, '').trim();
            const taskId = String(req.stickyKey || crypto.randomUUID());
            return {
                method: 'POST',
                url: `${CLINE_API_BASE}/chat/completions`,
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${bearer}`,
                    ...buildClineClientHeaders(taskId),
                },
                body: { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
                responseAdapter: 'unwrap-data-envelope',
            };
        },

        classifyUpstreamError: classifyClineError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            return refreshClineCredentials((o) => transport.requestJson(account, o), account.credentials || {});
        },

        async syncModels(account) {
            const headers = { Accept: 'application/json', ...buildClineClientHeaders() };
            const [recRes, cloudRes] = await Promise.all([
                transport.requestJson(account, { method: 'GET', url: `${CLINE_API_BASE}/ai/cline/recommended-models`, headers, timeoutMs: 12_000 }).catch(() => null),
                transport.requestJson(account, { method: 'GET', url: `${CLINE_API_BASE}/ai/cline/models`, headers, timeoutMs: 12_000 }).catch(() => null),
            ]);
            const seen = new Set();
            const out = [];
            const pushModel = (id, name, ctx, vision) => {
                if (!id || seen.has(id)) return;
                seen.add(id);
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: name || id,
                    aliases: [`cline/${id}`],
                    capabilities: {
                        chat: true,
                        vision: Boolean(vision),
                        tools: true,
                        reasoning: /claude|o\d|gpt-5|gpt-6|deepseek|glm|kimi|mimo|muse|grok/i.test(id),
                        protocols: ['chat', 'messages', 'responses'],
                        maxInputTokens: Number(ctx) || 131072,
                        maxOutputTokens: 32768,
                    },
                });
            };
            const recData = recRes?.data?.data || recRes?.data || {};
            for (const grp of ['free', 'clinePass', 'recommended']) {
                for (const item of Array.isArray(recData[grp]) ? recData[grp] : []) {
                    const id = typeof item === 'string' ? item.trim() : String(item?.id || item?.model || '').trim();
                    if (!id) continue;
                    const suffix = grp === 'free' ? ' (Free)' : (grp === 'clinePass' ? ' (ClinePass)' : '');
                    pushModel(id, `${String(item?.display_name || item?.name || id)}${suffix}`, item?.context_length, false);
                }
            }
            const cloudList = Array.isArray(cloudRes?.data?.data) ? cloudRes.data.data : (Array.isArray(cloudRes?.data) ? cloudRes.data : []);
            for (const item of cloudList.slice(0, 80)) {
                const id = String(item?.id || '').trim();
                if (!id) continue;
                const mods = Array.isArray(item?.architecture?.input_modalities) ? item.architecture.input_modalities : [];
                pushModel(id, String(item?.name || item?.display_name || id), item?.context_length || item?.top_provider?.context_length, mods.includes('image'));
            }
            return out.length > 0 ? out : CLINE_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            if (activityId !== 'get_balance') return { ok: false, message: `未知活动: ${activityId}` };
            const creds = account.credentials || {};
            const bearer = formatClineBearer(creds);
            if (!bearer) return { ok: false, message: '缺少 Cline 凭据' };
            const headers = { Accept: 'application/json', Authorization: `Bearer ${bearer}`, ...buildClineClientHeaders() };
            const meRes = await transport.requestJson(account, { method: 'GET', url: `${CLINE_API_BASE}/users/me`, headers, timeoutMs: 15_000 });
            if (meRes.status < 200 || meRes.status >= 300) {
                return { ok: false, message: `查询 Cline 用户信息失败 (HTTP ${meRes.status})` };
            }
            const me = meRes.data?.data || meRes.data || {};
            const uid = String(me.id || me.userId || creds.uid || '').trim();
            const [balRes, limRes] = await Promise.all([
                uid ? transport.requestJson(account, { method: 'GET', url: `${CLINE_API_BASE}/users/${encodeURIComponent(uid)}/balance`, headers, timeoutMs: 15_000 }).catch(() => null) : null,
                transport.requestJson(account, { method: 'GET', url: `${CLINE_API_BASE}/users/me/plan/usage-limits`, headers, timeoutMs: 15_000 }).catch(() => null),
            ]);
            const balObj = balRes?.data?.data || balRes?.data || {};
            const rawBal = Number(balObj.balance);
            const usd = Number.isFinite(rawBal) && rawBal >= 0 ? Math.round((rawBal / 1e6) * 10000) / 10000 : null;
            const limits = Array.isArray(limRes?.data?.data?.limits) ? limRes.data.data.limits : (Array.isArray(limRes?.data?.limits) ? limRes.data.limits : []);
            const packages = [];
            const parts = [];
            const planName = String(me.plan || me.planName || me.tier || 'Cline').trim();
            parts.push(`套餐 ${planName}`);
            if (usd != null) {
                parts.push(`余额 $${usd.toFixed(2)}`);
                packages.push({ name: 'USD 余额', remain: usd, total: usd, used: 0 });
            }
            for (const l of limits) {
                const usedPct = Math.min(100, Math.max(0, Math.round(Number(l?.percentUsed ?? 0))));
                const expMs = Date.parse(String(l?.resetsAt || '')) || null;
                packages.push({ name: String(l?.type || '限额窗口'), remain: 100 - usedPct, total: 100, used: usedPct, ...(expMs ? { expiryAt: expMs } : {}) });
                parts.push(`${l?.type || '窗口'}已用 ${usedPct}%`);
            }
            return {
                ok: true,
                message: `Cline 通道正常 · ${parts.join(' · ')}`,
                quotaUpdate: {
                    remainKnown: usd != null,
                    remain: usd,
                    planName,
                    packages,
                    nearestExpiryAt: packages.find((p) => p.expiryAt)?.expiryAt ?? null,
                },
                ...(uid && uid !== creds.uid ? { credentialPatch: { uid, ...(me.email ? { email: String(me.email) } : {}) } } : {}),
            };
        },
    };
}
