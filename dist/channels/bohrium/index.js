import crypto from 'node:crypto';
import {
    openAiChatToAnthropicBody,
    sanitizeNativeResponsesBody,
    sanitizeThirdPartyAnthropicBeta,
    sanitizeThirdPartyAnthropicBody,
} from '../../core/protocol/canonical.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import {
    BOHRIUM_ACADEMIC_WRITING_PHOTONS,
    BOHRIUM_CLUB_BASE,
    BOHRIUM_DESKTOP_LOGIN_URL,
    BOHRIUM_GATEWAY_BASE,
    BOHRIUM_INTL_LOGIN_URL,
    BOHRIUM_INVITE_ACTIVITY_ID,
    BOHRIUM_INVITE_PATH,
    BOHRIUM_PLATFORM_BASE,
    BOHRIUM_PORTAL_BASE,
    BOHRIUM_SB_CLOUD_BASE,
    BOHRIUM_WEBSITE_BASE,
    bindBohriumInviteRef,
    buildPlatformHeaders,
    buildPortalHeaders,
    claimBohriumAcademicWritingReward,
    claimBohriumDesktopRegisterPhotons,
    completeBohriumDailyTasks,
    completeBohriumInviteActivity,
    completeBohriumNoviceTasks,
    decodeBohriumJwt,
    failureTextOf,
    fetchBohriumInviteDetail,
    fetchBohriumInviteRef,
    fetchBohriumQuotaSnapshot,
    isBusinessOk,
    numOrNull,
    sanitizeBohriumText,
} from './rewards.js';

export {
    BOHRIUM_ACADEMIC_WRITING_PHOTONS,
    BOHRIUM_CLUB_BASE,
    BOHRIUM_DESKTOP_LOGIN_URL,
    BOHRIUM_GATEWAY_BASE,
    BOHRIUM_INTL_LOGIN_URL,
    BOHRIUM_INVITE_ACTIVITY_ID,
    BOHRIUM_INVITE_PATH,
    BOHRIUM_PLATFORM_BASE,
    BOHRIUM_PORTAL_BASE,
    BOHRIUM_SB_CLOUD_BASE,
    BOHRIUM_WEBSITE_BASE,
    bindBohriumInviteRef,
    claimBohriumAcademicWritingReward,
    claimBohriumDesktopRegisterPhotons,
    completeBohriumDailyTasks,
    completeBohriumInviteActivity,
    completeBohriumNoviceTasks,
    decodeBohriumJwt,
    fetchBohriumInviteDetail,
    fetchBohriumInviteRef,
    fetchBohriumQuotaSnapshot,
    sanitizeBohriumText,
};

export const BOHRIUM_DEFAULT_KEY_NAME = 'cph-photon';
export const BOHRIUM_SIGMA_CHAT_URL = `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2`;
export const BOHRIUM_SIGMA_MODELS_URL = `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2`;

const BOHRIUM_ALLOWED_HOSTS = new Set([
    'open.bohrium.com',
    'www.bohrium.com',
    'token.bohrium.com',
    'coding-plan.dp.tech',
]);

const BOHRIUM_SEED_SPECS = [
    ['deepseek-v4-flash-0731', 'DeepSeek V4 Flash 0731', ['chat', 'responses'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['deepseek-v4-pro-0813', 'DeepSeek V4 Pro 0813', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash 1017', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['doubao-seed-2.1-lite', 'Doubao Seed 2.1 Lite', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 256000, out: 32768 }],
    ['doubao-seed-2.1-pro', 'Doubao Seed 2.1 Pro', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 256000, out: 32768 }],
    ['doubao-seed-2.1-turbo', 'Doubao Seed 2.1 Turbo', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 256000, out: 32768 }],
    ['glm-5.1', 'GLM-5.1', ['chat', 'responses'], { reasoning: true, vision: false, ctx: 200000, out: 32768 }],
    ['glm-5.2', 'GLM-5.2', ['chat', 'responses'], { reasoning: true, vision: false, ctx: 200000, out: 32768 }],
    ['glm-5.3', 'GLM-5.3', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 200000, out: 32768 }],
    ['glm-5.3-flash', 'GLM-5.3 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 200000, out: 32768 }],
    ['glm-5.4', 'GLM-5.4', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 200000, out: 32768 }],
    ['hy4', 'HY4', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['hy4-flash', 'HY4 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['kimi-k2.6', 'Kimi K2.6', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 262144, out: 32768 }],
    ['kimi-k3', 'Kimi K3', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 262144, out: 32768 }],
    ['kimi-k3.1-pro', 'Kimi K3.1 Pro', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 262144, out: 32768 }],
    ['kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 262144, out: 32768 }],
    ['mimo-v2.6-flash', 'MiMo V2.6 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['mimo-v2.6-pro', 'MiMo V2.6 Pro', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['minimax-m2.7', 'MiniMax M2.7', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 204800, out: 32768 }],
    ['minimax-m3', 'MiniMax M3', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 204800, out: 32768 }],
    ['minimax-m3.1-flash', 'MiniMax M3.1 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: false, ctx: 204800, out: 32768 }],
    ['qwen3.6-35b-a3b', 'Qwen3.6 35B A3B', ['chat', 'responses'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
    ['qwen3.7-max', 'Qwen3.7 Max', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 131072, out: 32768 }],
    ['qwen3.7-plus', 'Qwen3.7 Plus', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 131072, out: 32768 }],
    ['qwen3.8-27b', 'Qwen3.8 27B', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 131072, out: 32768 }],
    ['qwen3.8-flash', 'Qwen3.8 Flash', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 131072, out: 32768 }],
    ['qwen3.8-max', 'Qwen3.8 Max', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 131072, out: 32768 }],
    ['qwen4-max', 'Qwen4 Max', ['chat', 'responses', 'messages'], { reasoning: true, vision: true, ctx: 256000, out: 32768 }],
    ['step-5', 'Step-5', ['chat'], { reasoning: true, vision: false, ctx: 131072, out: 32768 }],
];

const MODEL_PROTOCOLS_BY_LOWER = new Map();
export const BOHRIUM_DEFAULT_MODELS = BOHRIUM_SEED_SPECS.map(([id, displayName, protocols, caps]) => {
    MODEL_PROTOCOLS_BY_LOWER.set(id.toLowerCase(), protocols);
    return {
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [`bohrium/${id}`, `bohr/${id}`],
        capabilities: {
            chat: true,
            vision: Boolean(caps.vision),
            tools: true,
            reasoning: Boolean(caps.reasoning),
            protocols,
            maxInputTokens: caps.ctx,
            maxOutputTokens: caps.out,
        },
    };
});

const RATE_ALIASES = Object.freeze({ deepseekv4pro: 'deepseek-v4-pro-0813' });

function normalizeModelToken(v) {
    return String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function resolveBohriumBaseUrl(creds = {}) {
    const raw = String(creds?.baseUrl || creds?.endpoint || '').trim();
    if (!raw) return BOHRIUM_GATEWAY_BASE;
    try {
        const u = new URL(raw);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return BOHRIUM_GATEWAY_BASE;
        const host = u.hostname.toLowerCase();
        const isLocal = process.env.NODE_ENV === 'test' && (host === '127.0.0.1' || host === 'localhost');
        if (!BOHRIUM_ALLOWED_HOSTS.has(host) && !isLocal) return BOHRIUM_GATEWAY_BASE;
        return raw.replace(/\/+$/, '');
    } catch {
        return BOHRIUM_GATEWAY_BASE;
    }
}

export function extractBohriumApiKey(raw) {
    const m = /\b(cpa_[A-Za-z0-9_-]{8,})\b/.exec(String(raw ?? ''));
    return m ? m[1] : '';
}

export function extractBohriumToken(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    if (text.startsWith('{') || text.startsWith('[')) {
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) {
                for (const entry of parsed) {
                    if (!entry || typeof entry !== 'object') continue;
                    if (String(entry.name || '').toLowerCase() === 'brmtoken' && entry.value) {
                        return decodeURIComponent(String(entry.value).trim());
                    }
                    const rc = String(entry.raw_cookie ?? entry.cookie ?? '');
                    const m = /(?:^|[;\s])brmToken\s*=\s*([^;\s]+)/i.exec(rc);
                    if (m) return decodeURIComponent(m[1].trim());
                    const nested = extractBohriumToken(entry.brmToken || entry.refresh || entry.panelToken || entry.token);
                    if (nested) return nested;
                }
                return '';
            }
            if (parsed && typeof parsed === 'object') {
                for (const candidate of [
                    parsed.brmToken,
                    parsed.brm_token,
                    parsed.panelToken,
                    parsed.refresh,
                    parsed.refreshToken,
                    parsed.token,
                    parsed.access_token,
                    parsed.cookie,
                    parsed.cookieHeader,
                    parsed.metadata?.panelToken,
                ]) {
                    const found = extractBohriumToken(candidate);
                    if (found) return found;
                }
            }
            return '';
        } catch {
            // fall through to regex
        }
    }
    const cleaned = text.replace(/^cookie\s*:\s*/i, '');
    const cookieMatch = /(?:^|[;\s])brmToken\s*=\s*([^;\s]+)/i.exec(cleaned);
    if (cookieMatch) {
        try {
            return decodeURIComponent(cookieMatch[1].trim());
        } catch {
            return cookieMatch[1].trim();
        }
    }
    if (/^eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}$/.test(cleaned)) {
        return cleaned;
    }
    const jwtInText = /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})\b/.exec(cleaned);
    if (jwtInText) return jwtInText[1];
    return '';
}

export function parseBohriumSessionInput(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : { sessionJson: String(raw || '') };
    const candidates = [
        src.sessionJson,
        src.session_json,
        src.cookieHeader,
        src.cookie,
        src.brmToken,
        src.brm_token,
        src.refreshToken,
        src.refresh,
        src.token,
        src.accessToken,
        src.apiKey,
        src.api_key,
    ];

    let brmToken = '';
    let apiKey = '';
    let uid = String(src.uid || src.userId || '').trim();
    let orgId = String(src.orgId || '').trim();
    let nickname = String(src.nickname || src.displayName || src.accountId || '').trim();
    let keyId = String(src.keyId || '').trim();

    for (const c of candidates) {
        if (!c || typeof c !== 'string') continue;
        if (!brmToken) brmToken = extractBohriumToken(c);
        if (!apiKey) apiKey = extractBohriumApiKey(c);
        if (c.trim().startsWith('{')) {
            try {
                const obj = JSON.parse(c.trim());
                if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                    if (!apiKey) apiKey = extractBohriumApiKey(obj.apiKey || obj.api_key || obj.access || obj.key);
                    if (!uid && (obj.uid || obj.userId || obj.user_id)) uid = String(obj.uid || obj.userId || obj.user_id).trim();
                    if (!orgId && (obj.orgId || obj.org_id)) orgId = String(obj.orgId || obj.org_id).trim();
                    if (!nickname && (obj.nickname || obj.accountId || obj.email)) nickname = String(obj.nickname || obj.accountId || obj.email).trim();
                    if (!keyId && obj.keyId) keyId = String(obj.keyId).trim();
                }
            } catch {
                // ignore
            }
        }
    }

    const decoded = brmToken ? decodeBohriumJwt(brmToken) : null;
    if (!uid && decoded?.userId != null) uid = String(decoded.userId);
    if (!orgId && decoded?.orgId != null) orgId = String(decoded.orgId);

    const upstreamProtocol = ['auto', 'openai-chat', 'anthropic-messages', 'openai-responses'].includes(String(src.upstreamProtocol || '').trim())
        ? String(src.upstreamProtocol).trim()
        : 'auto';
    const inviteRef = String(src.inviteRef || src.inviteCode || src.ref || '').trim();

    const credentials = {
        ...(brmToken ? { brmToken } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(keyId ? { keyId } : {}),
        ...(uid ? { uid } : {}),
        ...(orgId ? { orgId } : {}),
        ...(nickname ? { nickname } : {}),
        ...(decoded?.expMs ? { expiresAt: decoded.expMs } : {}),
        ...(inviteRef ? { bindInviteRef: inviteRef } : {}),
        ...(src.baseUrl ? { baseUrl: resolveBohriumBaseUrl(src) } : {}),
        upstreamProtocol,
        paymentMethod: String(src.paymentMethod || 'photon_only').trim() || 'photon_only',
    };

    return {
        hasCredential: Boolean(brmToken || apiKey),
        hasBrmToken: Boolean(brmToken),
        hasApiKey: Boolean(apiKey),
        uid,
        orgId,
        nickname,
        credentials,
    };
}

export async function refreshBohriumToken(doReq, currentToken) {
    const token = String(currentToken || '').trim();
    if (!token) throw new Error('Bohrium 账号缺少 brmToken，无法续期');
    const res = await doReq({
        method: 'POST',
        url: `${BOHRIUM_WEBSITE_BASE}/platform-gateway/v1/account/refresh_token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            Cookie: `brmToken=${token}`,
            'X-Bohrium-Platform': 'web',
            Origin: BOHRIUM_WEBSITE_BASE,
        },
        body: { businessLine: 'bohrium', token },
        timeoutMs: 18_000,
    });
    if (res.status === 401 || res.status === 403) {
        const err = new Error(`Bohrium brmToken 已失效 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
        err.httpStatus = res.status;
        throw err;
    }
    if (!isBusinessOk(res)) {
        throw new Error(`Bohrium brmToken 续期失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
    }
    const data = res.data?.data ?? res.data ?? {};
    const nextToken = String(data.token ?? data.access_token ?? data.brmToken ?? data.accessToken ?? '').trim();
    if (!nextToken) {
        throw new Error('Bohrium 续期接口未返回新 brmToken');
    }
    const decoded = decodeBohriumJwt(nextToken);
    return {
        brmToken: nextToken,
        expiresAt: decoded?.expMs || (Date.now() + 90 * 86400_000),
    };
}

export async function ensureBohriumGatewayKey(doReq, token, { baseUrl = BOHRIUM_GATEWAY_BASE, preferredKeyId = '', autoCreate = true } = {}) {
    if (!token) throw new Error('Bohrium 缺少 brmToken，无法自动读取或创建仅光子 API Key');
    const cleanBase = resolveBohriumBaseUrl({ baseUrl });

    const listRes = await doReq({
        method: 'GET',
        url: `${BOHRIUM_PORTAL_BASE}/portal-api/api-keys`,
        headers: buildPortalHeaders(token),
        timeoutMs: 15_000,
    });
    if (listRes.status === 401 || listRes.status === 403) {
        const err = new Error(`Bohrium 门户认证失败 (HTTP ${listRes.status}): ${failureTextOf(listRes.data, listRes.rawText)}`);
        err.httpStatus = listRes.status;
        throw err;
    }
    const keyRows = isBusinessOk(listRes) && Array.isArray(listRes.data?.data)
        ? listRes.data.data.filter((e) => e && typeof e.id === 'string')
        : (Array.isArray(listRes.data) ? listRes.data.filter((e) => e && typeof e.id === 'string') : []);

    const picked = (preferredKeyId && keyRows.find((e) => e.id === preferredKeyId))
        || keyRows.find((e) => e.name === BOHRIUM_DEFAULT_KEY_NAME)
        || keyRows.find((e) => e.name === 'magpie')
        || keyRows.find((e) => String(e.payment_method || '').toLowerCase() === 'photon_only')
        || keyRows[0]
        || null;

    let apiKey = '';
    let keyId = '';
    let paymentMethod = 'photon_only';

    if (picked) {
        const revRes = await doReq({
            method: 'POST',
            url: `${BOHRIUM_PORTAL_BASE}/portal-api/api-keys/${encodeURIComponent(picked.id)}/reveal`,
            headers: buildPortalHeaders(token, { 'Content-Type': 'application/json' }),
            body: {},
            timeoutMs: 15_000,
        });
        if (isBusinessOk(revRes)) {
            const payload = revRes.data?.data ?? revRes.data;
            if (typeof payload?.key === 'string' && payload.key.trim()) {
                apiKey = payload.key.trim();
                keyId = picked.id;
                paymentMethod = String(picked.payment_method || 'photon_only');
            }
        }
    }

    if (!apiKey && autoCreate) {
        let agreements = [];
        try {
            const cfgRes = await doReq({
                method: 'GET',
                url: `${BOHRIUM_PORTAL_BASE}/portal-config`,
                headers: { Accept: 'application/json' },
                timeoutMs: 12_000,
            });
            const rawAg = cfgRes.data?.payg_agreements ?? cfgRes.data?.data?.payg_agreements;
            if (Array.isArray(rawAg)) {
                agreements = rawAg.map((e) => ({ key: String(e.key), version: String(e.version) }));
            }
        } catch {
            // proceed with empty agreements if portal-config temporarily unavailable
        }
        const createRes = await doReq({
            method: 'POST',
            url: `${BOHRIUM_PORTAL_BASE}/portal-api/api-keys`,
            headers: buildPortalHeaders(token, { 'Content-Type': 'application/json' }),
            body: {
                name: BOHRIUM_DEFAULT_KEY_NAME,
                payment_method: 'photon_only',
                agreements,
            },
            timeoutMs: 15_000,
        });
        if (!isBusinessOk(createRes)) {
            throw new Error(`创建 Bohrium 仅光子 API Key 失败 (HTTP ${createRes.status}): ${failureTextOf(createRes.data, createRes.rawText)}`);
        }
        const created = createRes.data?.data ?? createRes.data;
        if (typeof created?.key !== 'string' || !created.key.trim()) {
            throw new Error('Bohrium 创建 API Key 未返回明文 Key');
        }
        apiKey = created.key.trim();
        keyId = String(created.id ?? '');
        paymentMethod = 'photon_only';
    }

    const [verifyRes, overviewRes] = await Promise.allSettled([
        apiKey
            ? doReq({
                method: 'GET',
                url: `${cleanBase}/models`,
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
                timeoutMs: 15_000,
            })
            : Promise.resolve({ status: 200 }),
        doReq({
            method: 'GET',
            url: `${BOHRIUM_PORTAL_BASE}/portal-api/overview`,
            headers: buildPortalHeaders(token),
            timeoutMs: 12_000,
        }),
    ]);

    if (apiKey && verifyRes.status === 'fulfilled' && verifyRes.value.status === 401) {
        throw new Error(`Bohrium 模型网关 Key 校验失败 (HTTP 401): ${failureTextOf(verifyRes.value.data, verifyRes.value.rawText)}`);
    }

    let uid = '';
    let orgId = '';
    let nickname = '';
    if (overviewRes.status === 'fulfilled' && isBusinessOk(overviewRes.value)) {
        const ov = overviewRes.value.data?.data ?? overviewRes.value.data ?? {};
        if (ov.user_id != null) uid = String(ov.user_id);
        if (ov.org_id != null) orgId = String(ov.org_id);
        nickname = String(ov.nickname ?? ov.name ?? ov.email ?? '').trim();
    }
    if (!uid) {
        const dec = decodeBohriumJwt(token);
        if (dec?.userId != null) uid = String(dec.userId);
        if (dec?.orgId != null) orgId = String(dec.orgId);
    }

    return {
        apiKey,
        keyId,
        paymentMethod,
        uid,
        orgId,
        nickname,
        availableKeyCount: keyRows.length,
    };
}

export async function bootstrapBohriumAccount(doReq, inputCreds = {}) {
    const parsed = parseBohriumSessionInput(inputCreds);
    const next = { ...parsed.credentials };
    const token = String(next.brmToken || '').trim();
    const baseUrl = resolveBohriumBaseUrl(next);

    if (token && !next.apiKey) {
        try {
            const ensured = await ensureBohriumGatewayKey(doReq, token, { baseUrl });
            if (ensured.apiKey) next.apiKey = ensured.apiKey;
            if (ensured.keyId) next.keyId = ensured.keyId;
            if (ensured.paymentMethod) next.paymentMethod = ensured.paymentMethod;
            if (ensured.uid) next.uid = ensured.uid;
            if (ensured.orgId) next.orgId = ensured.orgId;
            if (ensured.nickname) next.nickname = ensured.nickname;
        } catch (err) {
            if (!next.apiKey && err?.httpStatus === 401) throw err;
            // Best-effort: account still keeps brmToken & can use Sigma fallback or retry key creation later
        }
    } else if (token && (!next.uid || !next.nickname)) {
        try {
            const ovRes = await doReq({
                method: 'GET',
                url: `${BOHRIUM_PORTAL_BASE}/portal-api/overview`,
                headers: buildPortalHeaders(token),
                timeoutMs: 10_000,
            });
            if (isBusinessOk(ovRes)) {
                const ov = ovRes.data?.data ?? ovRes.data ?? {};
                if (ov.user_id != null && !next.uid) next.uid = String(ov.user_id);
                if (ov.org_id != null && !next.orgId) next.orgId = String(ov.org_id);
                if (ov.nickname && !next.nickname) next.nickname = String(ov.nickname).trim();
            }
        } catch {
            // optional
        }
    }

    // Bind user-supplied invite code if provided (never uses hardcoded third-party codes)
    if (token && next.bindInviteRef) {
        const bindRes = await bindBohriumInviteRef(doReq, token, next.bindInviteRef);
        if (bindRes.ok) {
            next.inviteBoundRef = next.bindInviteRef;
            delete next.bindInviteRef;
        }
    }

    if (token && !next.inviteCode) {
        try {
            const refInfo = await fetchBohriumInviteRef(doReq, token);
            if (refInfo.inviteCode) {
                next.inviteCode = refInfo.inviteCode;
                next.referralShareUrl = refInfo.shareUrl;
                next.referralRewardedCount = refInfo.invitedCount;
                next.referralEarnedPoints = refInfo.totalInviteReward;
                next.referralUpdatedAt = Date.now();
            }
        } catch {
            // optional
        }
    }

    return {
        credentials: next,
        displayName: next.nickname || (next.uid ? `Bohrium-${next.uid}` : (next.apiKey ? `Bohrium-${next.apiKey.slice(4, 10)}` : '')),
    };
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default') return '';
    if (s === 'none' || s === 'off' || s === 'disabled') return 'none';
    if (s === 'max') return 'high';
    if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(s)) return s;
    return s;
}

function openAiChatToResponsesBody(chatBody, model, stream) {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const input = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string' && m.content.trim()) {
                sysParts.push(m.content);
            } else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim()) sysParts.push(txt);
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
            } else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) {
                        parts.push({ type: 'output_text', text: p.text });
                    }
                }
            }
            if (parts.length > 0) input.push({ type: 'message', role: 'assistant', content: parts });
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
        } else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (p?.type === 'text' && typeof p.text === 'string') {
                    content.push({ type: 'input_text', text: p.text });
                } else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    if (imgUrl) content.push({ type: 'input_image', image_url: String(imgUrl) });
                }
            }
        }
        if (content.length > 0) input.push({ type: 'message', role: 'user', content });
    }
    if (input.length === 0) {
        input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] });
    }
    const out = { model, input, stream: Boolean(stream) };
    if (sysParts.length > 0) out.instructions = sysParts.join('\n\n');
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0) out.max_output_tokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null) out.temperature = chatBody.temperature;
    if (chatBody.top_p != null) out.top_p = chatBody.top_p;
    const eff = normalizeOpenAiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    if (eff && eff !== 'none') out.reasoning = { effort: eff, summary: 'auto' };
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
    return out;
}

export function resolveBohriumProtocol(model, rawProtocol, explicitProtocol = 'auto') {
    const pref = String(explicitProtocol || 'auto').trim().toLowerCase();
    if (pref === 'openai-chat' || pref === 'anthropic-messages' || pref === 'openai-responses') {
        return pref;
    }
    const m = String(model || '').trim().toLowerCase();
    const supported = MODEL_PROTOCOLS_BY_LOWER.get(m) || ['chat', 'responses', 'messages'];
    if (rawProtocol === 'anthropic' && supported.includes('messages')) {
        return 'anthropic-messages';
    }
    if (rawProtocol === 'responses' && supported.includes('responses')) {
        return 'openai-responses';
    }
    return 'openai-chat';
}

export function createBohriumChannel(transport) {
    const refreshInFlight = new Map();

    async function runWithTokenRefresh(account, fn) {
        const doReq = (opts) => transport.requestJson(account, opts);
        let creds = { ...(account.credentials || {}) };
        let token = String(creds.brmToken || '').trim();
        let changed = false;

        if (!token) {
            throw new Error('当前 Bohrium 账号为纯 API Key 模式，缺少 brmToken，无法执行网页端礼包/任务/余额查询');
        }

        const doRefresh = async () => {
            const refreshed = await refreshBohriumToken(doReq, token);
            token = refreshed.brmToken;
            creds = { ...creds, brmToken: refreshed.brmToken, expiresAt: refreshed.expiresAt };
            changed = true;
            return true;
        };

        try {
            const result = await fn({ doReq, creds, token });
            return { result, creds, changed };
        } catch (err) {
            if (err?.httpStatus === 401) {
                try {
                    await doRefresh();
                    const result = await fn({ doReq, creds, token });
                    return { result, creds, changed };
                } catch {
                    throw err;
                }
            }
            throw err;
        }
    }

    const pod = {
        meta: {
            id: 'bohrium',
            name: 'Bohrium (玻尔·科学空间)',
            shortName: '玻尔科学空间',
            region: 'cn',
            badge: 'open.bohrium.com',
            description: '深势科技 玻尔·科学空间（Bohrium）独立反代专区：原生 OpenAI Chat / Responses / Anthropic Messages 三协议模型网关（自动创建仅光子 cpa_ Key，无 Key 自动回退 Sigma 通道）、云端同代理浏览器登录 / brmToken / Cookie / Key 导入、JWT 自动续期、每日 5 项社区任务自动点亮、学术写作升级 +20,000 光子、桌面端首登 +10,000 光子、新手 7 项礼包、受邀活跃档补齐与专属邀请码一键复制。',
            defaultEndpoint: BOHRIUM_GATEWAY_BASE,
            defaultMaxConcurrency: 8,
            defaultCheckinCron: '8 9 * * *',
            defaultClaimCron: '14 9 * * *',
            loginModes: [
                {
                    id: 'browser',
                    label: '云端同代理浏览器登录（推荐 · 手机/微信/邮箱/CARSI 高校/国际 Google）',
                    description: '在隔离云端浏览器打开玻尔官方桌面登录页，登录完成后自动捕获 brmToken、自动创建/读取仅光子 cpa_ 模型网关 Key，并自动触发学术写作 +20,000 光子、桌面首登 +10,000 光子与新手礼包。',
                },
                {
                    id: 'token',
                    label: '导入 brmToken / Cookie / Magpie JSON / 桌面 .cookies / cpa_ Key',
                    description: '粘贴 brmToken JWT、浏览器 Cookie、Magpie 导出 JSON、玻尔桌面 .cookies 数组（自动换取仅光子 Key 并支持全部礼包与余额查询），或直接粘贴 cpa_ 网关 Key。',
                },
            ],
            authFields: [
                { key: 'sessionJson', label: 'brmToken / Cookie / JSON（推荐，支持每日任务、礼包领取与光子查询）', type: 'textarea', required: false, placeholder: '粘贴 brmToken JWT、Cookie: brmToken=...、Magpie JSON 或 .cookies 数组' },
                { key: 'apiKey', label: '模型网关 API Key（可选，cpa_ 开头；有 brmToken 时自动获取/创建仅光子 Key）', type: 'password', required: false, placeholder: 'cpa_...' },
                { key: 'inviteRef', label: '绑定邀请码（选填 · 新号或90天回流号绑定后做活跃可获 10,000 光子）', type: 'text', required: false, placeholder: '留空不绑定' },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议路由',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动按客户端原生协议适配（Anthropic→/messages · Responses→/responses · 其余→/chat/completions）', value: 'auto' },
                        { label: '固定 OpenAI Chat (/chat/completions)', value: 'openai-chat' },
                        { label: '固定 Anthropic Messages (/messages · Bearer 鉴权)', value: 'anthropic-messages' },
                        { label: '固定 OpenAI Responses (/responses)', value: 'openai-responses' },
                    ],
                },
            ],
            activities: [
                {
                    id: 'daily_checkin',
                    name: '每日任务签到（5 项自动领取与点亮）',
                    description: '自动领取 club.bohrium.com 当日 5 项社区任务（Web 端/客户端/文献阅读/学术写作/App 端），通过 query-events + 客户端回退自动点亮并刷新光子余额',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'academic_writing_reward',
                    name: '学术写作升级礼包 (+20,000 光子)',
                    description: '检测并一键领取玻尔学术写作升级赠送 20,000 光子（单账号一次性，已领自动幂等跳过）',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'desktop_register_gift',
                    name: '桌面端首登注册礼包 (+10,000 光子)',
                    description: '检测 scix-desktop 渠道首登资格并调用 receive_photon 领取 10,000 光子，前后对比光子余额确认到账',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'novice_tasks',
                    name: '新手成长任务礼包（7 项 · 200 光子 + 7天 Plus）',
                    description: '读取 novice_task_membership 7 项新手任务，自动上报动作并按需执行真实业务接口回退以解锁阶段奖励',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'invite_activity',
                    name: '邀请有礼活跃档补齐 (5,000 + 5,000 光子)',
                    description: '对已绑定邀请关系（status=bound）的受邀账号自动补齐有效对话次数以触发 1 次 / 6 次里程碑奖励',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'get_invite_info',
                    name: '获取专属邀请码与分享链接',
                    description: '读取账号专属邀请码（activityId=2）、邀请链接、已邀请人数与累计邀请奖励，并缓存在账号卡片支持一键复制',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '光子余额 / 套餐 / 光子包明细查询',
                    description: '聚合查询本月套餐光子、额外光子、光子包到期时间、会员等级与邀请进度，同步 FEFO 临期调度',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: BOHRIUM_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const creds = account?.credentials || {};
            const apiKey = String(creds.apiKey || creds.access || '').trim();
            const brmToken = String(creds.brmToken || creds.refresh || '').trim();
            if (!apiKey && !brmToken) {
                throw new Error(`Bohrium 账号 ${account?.name || account?.id} 缺少 cpa_ API Key 与 brmToken`);
            }

            const rawModel = String(req.upstreamModel || req.model || 'deepseek-v4.1-flash-1214')
                .trim()
                .replace(/^(?:bohrium|bohr)\//i, '');
            const model = rawModel || 'deepseek-v4.1-flash-1214';

            // Fallback to Sigma LLM JWT endpoint if account only has brmToken and no cpa_ key yet
            if (!apiKey && brmToken) {
                const body = { ...req.body, model, stream: Boolean(req.stream) };
                if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                    body.max_tokens = body.max_completion_tokens;
                }
                for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'metadata', 'output_config', 'context_management', 'thinking']) {
                    delete body[drop];
                }
                if (Array.isArray(body.messages)) {
                    body.messages = sanitizeToolHistory(
                        body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m)),
                    ).messages;
                }
                return {
                    url: BOHRIUM_SIGMA_CHAT_URL,
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${brmToken}`,
                        'Content-Type': 'application/json',
                        Accept: req.stream ? 'text/event-stream' : 'application/json',
                        'X-Bohrium-Platform': 'web',
                    },
                    body,
                    upstreamProtocol: 'openai-chat',
                    disguiseReport: `Bohrium Sigma Fallback [openai-chat → ${model}]`,
                };
            }

            const baseUrl = resolveBohriumBaseUrl(creds);
            const upstreamProto = resolveBohriumProtocol(model, req.rawProtocol, creds.upstreamProtocol);
            const endpointPath = upstreamProto === 'anthropic-messages'
                ? '/messages'
                : upstreamProto === 'openai-responses'
                    ? '/responses'
                    : '/chat/completions';
            const url = `${baseUrl}${endpointPath}`;

            // CRITICAL: Bohrium model-gateway requires Authorization: Bearer <cpa_key> even on /messages (rejects x-api-key)
            const headers = {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: req.stream ? 'text/event-stream' : 'application/json',
            };

            let body;
            if (upstreamProto === 'anthropic-messages') {
                headers['anthropic-version'] = '2023-06-01';
                const cleanBeta = sanitizeThirdPartyAnthropicBeta(req.clientHeaders?.['anthropic-beta']);
                if (cleanBeta) headers['anthropic-beta'] = cleanBeta;
                const useNative = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                body = useNative
                    ? { ...req.rawBody, model, stream: Boolean(req.stream) }
                    : { ...openAiChatToAnthropicBody({ ...req.body, model }, model), stream: Boolean(req.stream) };
                if (useNative && req.applyReasoningOverrideToRaw) {
                    const sEff = String(req.body?.reasoning_effort || '').trim().toLowerCase();
                    if (sEff === 'none' || sEff === 'off' || sEff === 'disabled') {
                        body.thinking = { type: 'disabled' };
                    } else if (sEff) {
                        const budgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32000, max: 32000 };
                        const budget = budgetMap[sEff] ?? 10240;
                        body.thinking = { type: 'enabled', budget_tokens: budget };
                        delete body.temperature;
                        delete body.top_p;
                        delete body.top_k;
                        const curMax = Number(body.max_tokens ?? 0);
                        if (!Number.isFinite(curMax) || curMax <= budget) body.max_tokens = budget + 4096;
                    }
                }
                body = sanitizeThirdPartyAnthropicBody(body, { model, clientBeta: req.clientHeaders?.['anthropic-beta'] });
                if (body.thinking && typeof body.thinking === 'object' && Number(body.thinking.budget_tokens) > 32000) {
                    body.thinking = { ...body.thinking, budget_tokens: 32000 };
                }
            } else if (upstreamProto === 'openai-responses') {
                const useNative = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                if (useNative) {
                    body = sanitizeNativeResponsesBody(req.rawBody, {
                        allowNativeCompactionTrigger: false,
                        stripPreviousResponseId: Boolean(req.isFailoverAttempt || !req.stickyHit),
                    });
                    body.model = model;
                    body.stream = Boolean(req.stream);
                    if (req.applyReasoningOverrideToRaw) {
                        const normEff = normalizeOpenAiReasoningEffort(req.body?.reasoning_effort);
                        if (normEff === 'none') delete body.reasoning;
                        else if (normEff) body.reasoning = { ...(typeof body.reasoning === 'object' && body.reasoning ? body.reasoning : {}), effort: normEff };
                    }
                } else {
                    body = openAiChatToResponsesBody(req.body, model, req.stream);
                }
            } else {
                body = { ...req.body, model, stream: Boolean(req.stream) };
                if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                    body.max_tokens = body.max_completion_tokens;
                }
                for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'metadata', 'output_config', 'context_management', 'thinking']) {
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
                    if (body.reasoning_effort === undefined && typeof body.reasoning.effort === 'string' && body.reasoning.effort.trim()) {
                        body.reasoning_effort = body.reasoning.effort.trim();
                    }
                    delete body.reasoning;
                }
                if (body.reasoning_effort !== undefined) {
                    const normEff = normalizeOpenAiReasoningEffort(body.reasoning_effort);
                    if (normEff && normEff !== 'none') body.reasoning_effort = normEff;
                    else delete body.reasoning_effort;
                }
                if (req.stream && !body.stream_options) {
                    body.stream_options = { include_usage: true };
                }
            }

            return {
                url,
                method: 'POST',
                headers,
                body,
                upstreamProtocol: upstreamProto,
                disguiseReport: `Bohrium Model Gateway [${upstreamProto} → ${model}]`,
            };
        },

        classifyUpstreamError(status, body) {
            const code = String(body?.error?.code || body?.code || '').trim().toLowerCase();
            const txt = typeof body === 'string' ? body.toLowerCase() : JSON.stringify(body || {}).toLowerCase();
            if (status === 401 || code === '4100403' || /4100403|invalid[ _-]?(?:api[ _-]?key|token)|api[ _-]?key[ _-]?validation[ _-]?failed|token\s*(?:is\s*)?expired|login expired|登录(?:态|状态)?(?:已)?(?:过期|失效)|未登录/.test(txt)) {
                return 'token_expired';
            }
            if (status === 529) return 'concurrency_limited';
            if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|审核/.test(txt)) {
                return 'content_blocked';
            }
            if (status === 402 ||
                status === 429 ||
                (!isContextLengthError(status, txt) &&
                    /(?:insufficient|exhausted)[ _-]?(?:photon|balance|quota|credit|budget)|(?:photon|balance|quota|credit)[ _-]?(?:insufficient|exhausted)|quota[ _-]?exceeded|rate.?limit|too many requests|光子不足|余额不足|额度不足|欠费|请求过于频繁|限流/.test(txt))) {
                return 'quota_limited';
            }
            if (status >= 500 || status === 408) return 'transient';
            if (status === 403) return 'quota_limited';
            return 'fatal';
        },

        getUpstreamCooldownMs(status, body, headers) {
            return parseUpstreamQuotaCooldownMs(status, body, headers);
        },

        async refreshCredentials(account, opts = {}) {
            const key = account?.id || 'default';
            if (refreshInFlight.has(key)) return refreshInFlight.get(key);
            const job = (async () => {
                const doReq = (reqOpts) => transport.requestJson(account, reqOpts);
                let nextCreds = { ...(account?.credentials || {}) };
                let token = String(nextCreds.brmToken || '').trim();
                const baseUrl = resolveBohriumBaseUrl(nextCreds);

                if (token) {
                    const dec = decodeBohriumJwt(token);
                    const expMs = Number(nextCreds.expiresAt || dec?.expMs || 0);
                    const shouldRenewJwt = Boolean(opts.force || !expMs || expMs - Date.now() <= 7 * 86400_000);
                    if (shouldRenewJwt) {
                        try {
                            const renewed = await refreshBohriumToken(doReq, token);
                            token = renewed.brmToken;
                            nextCreds = { ...nextCreds, brmToken: renewed.brmToken, expiresAt: renewed.expiresAt };
                        } catch (err) {
                            if (err?.httpStatus === 401 || err?.httpStatus === 403) throw err;
                        }
                    }

                    // Ensure we have a valid photon_only cpa_ API key
                    if (!nextCreds.apiKey || opts.force) {
                        try {
                            const ensured = await ensureBohriumGatewayKey(doReq, token, {
                                baseUrl,
                                preferredKeyId: nextCreds.keyId || '',
                            });
                            if (ensured.apiKey) nextCreds.apiKey = ensured.apiKey;
                            if (ensured.keyId) nextCreds.keyId = ensured.keyId;
                            if (ensured.paymentMethod) nextCreds.paymentMethod = ensured.paymentMethod;
                            if (ensured.uid) nextCreds.uid = ensured.uid;
                            if (ensured.orgId) nextCreds.orgId = ensured.orgId;
                            if (ensured.nickname) nextCreds.nickname = ensured.nickname;
                        } catch (err) {
                            if (!nextCreds.apiKey && (err?.httpStatus === 401 || err?.httpStatus === 403)) throw err;
                        }
                    }
                } else if (!nextCreds.apiKey) {
                    throw new Error('Bohrium 账号缺少 brmToken 与 cpa_ API Key，请重新登录');
                }

                return {
                    credentials: nextCreds,
                    expiresAt: nextCreds.expiresAt || undefined,
                };
            })().finally(() => {
                refreshInFlight.delete(key);
            });
            refreshInFlight.set(key, job);
            return job;
        },

        async syncModels(account) {
            const doReq = (opts) => transport.requestJson(account, opts);
            const creds = account?.credentials || {};
            let apiKey = String(creds.apiKey || '').trim();
            const token = String(creds.brmToken || '').trim();
            const baseUrl = resolveBohriumBaseUrl(creds);

            if (!apiKey && token) {
                try {
                    const ensured = await ensureBohriumGatewayKey(doReq, token, { baseUrl });
                    apiKey = ensured.apiKey || '';
                } catch {
                    // fall back to Sigma models below
                }
            }

            const [gatewayRes, sigmaRes] = await Promise.allSettled([
                apiKey
                    ? doReq({
                        method: 'GET',
                        url: `${baseUrl}/models`,
                        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
                        timeoutMs: 15_000,
                    })
                    : Promise.resolve(null),
                token
                    ? doReq({
                        method: 'GET',
                        url: BOHRIUM_SIGMA_MODELS_URL,
                        headers: buildPlatformHeaders(token),
                        timeoutMs: 12_000,
                    })
                    : Promise.resolve(null),
            ]);

            // Build multiplier lookup from Sigma catalog
            const multiplierMap = new Map();
            const sigmaRows = sigmaRes.status === 'fulfilled' && sigmaRes.value?.status >= 200 && sigmaRes.value?.status < 300 && Array.isArray(sigmaRes.value.data?.data)
                ? sigmaRes.value.data.data
                : [];
            for (const row of sigmaRows) {
                const pres = row?.presentation ?? {};
                if (pres.visible === false) continue;
                const mult = Number(pres.usageMultiplier);
                if (!Number.isFinite(mult) || mult <= 0) continue;
                const keys = [row?.id, pres.name, row?.name, RATE_ALIASES[normalizeModelToken(pres.name)]];
                for (const k of keys) {
                    const norm = normalizeModelToken(k);
                    if (norm) multiplierMap.set(norm, mult);
                }
            }

            const gwRows = gatewayRes.status === 'fulfilled' && gatewayRes.value?.status >= 200 && gatewayRes.value?.status < 300 && Array.isArray(gatewayRes.value.data?.data)
                ? gatewayRes.value.data.data
                : [];

            if (gwRows.length === 0) {
                return BOHRIUM_DEFAULT_MODELS;
            }

            const out = [];
            const seen = new Set();
            for (const row of gwRows) {
                const id = String(row?.id || '').trim();
                if (!id || seen.has(id.toLowerCase())) continue;
                const protocols = Array.isArray(row?.protocols) ? row.protocols.map(String) : ['chat'];
                // Expose chat/responses/messages models in the LLM proxy catalog
                if (!protocols.some((p) => p === 'chat' || p === 'responses' || p === 'messages')) continue;
                seen.add(id.toLowerCase());
                MODEL_PROTOCOLS_BY_LOWER.set(id.toLowerCase(), protocols);

                const gw = row?.gateway ?? {};
                const inputMods = Array.isArray(gw.modalities?.input) ? gw.modalities.input : [];
                const vision = row?.supports_image_in === true || inputMods.includes('image');
                const reasoning = row?.supports_reasoning === true || gw.reasoning?.supported === true;
                const tools = gw.capabilities?.tool_call !== false;
                const ctx = numOrNull(row?.context_length ?? row?.max_input_tokens) ?? 131072;
                const maxOut = numOrNull(row?.max_tokens) ?? 32768;
                const displayName = String(row?.display_name || row?.name || id);
                const mult = multiplierMap.get(normalizeModelToken(id)) ?? multiplierMap.get(normalizeModelToken(displayName)) ?? null;
                const effortLevels = Array.isArray(gw.reasoning?.effort?.levels) ? gw.reasoning.effort.levels.map(String) : undefined;

                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName,
                    aliases: [`bohrium/${id}`, `bohr/${id}`],
                    capabilities: {
                        chat: true,
                        vision,
                        tools,
                        reasoning,
                        protocols,
                        ...(effortLevels && effortLevels.length > 0 ? { reasoningEfforts: effortLevels } : {}),
                        ...(mult !== null ? { credits: `${mult}x`, usageMultiplier: mult } : {}),
                        maxInputTokens: Math.trunc(ctx),
                        maxOutputTokens: Math.trunc(maxOut),
                    },
                });
            }

            return out.length > 0 ? out : BOHRIUM_DEFAULT_MODELS;
        },

        async fetchReferralCode(account) {
            const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token }) => {
                return fetchBohriumInviteRef(doReq, token);
            });
            const nextCreds = {
                ...creds,
                ...(result.inviteCode ? { inviteCode: result.inviteCode } : {}),
                ...(result.shareUrl ? { referralShareUrl: result.shareUrl } : {}),
                referralRewardedCount: result.invitedCount,
                referralEarnedPoints: result.totalInviteReward,
                referralUpdatedAt: Date.now(),
            };
            const inviteeNote = result.invitee?.status === 'bound'
                ? ` · 受邀进度 ${result.invitee.completedCount}/${result.invitee.needCount || 6}（受邀已得 ${result.invitee.rewardNum} 光子）`
                : '';
            const msg = result.inviteCode
                ? `专属邀请码：${result.inviteCode} · 链接：${result.shareUrl} · 已邀请 ${result.invitedCount}/${result.maxInvites} 人（累计 +${result.totalInviteReward} 光子）${inviteeNote}`
                : '暂未获取到 Bohrium 专属邀请码';
            return {
                ok: Boolean(result.inviteCode),
                success: Boolean(result.inviteCode),
                message: msg,
                referral: {
                    inviteCode: result.inviteCode,
                    shareUrl: result.shareUrl,
                    codes: result.inviteCode ? [result.inviteCode] : [],
                    rewardedCount: result.invitedCount,
                    maxInvites: result.maxInvites,
                    earnedPoints: result.totalInviteReward,
                    invitee: result.invitee,
                },
                credentialsUpdate: nextCreds,
                updatedCredentials: nextCreds,
                ...(changed ? {} : {}),
                raw: result,
            };
        },

        async executeActivity(activityId, account) {
            if (activityId === 'daily_checkin' || activityId === 'checkin') {
                return pod.checkin(account);
            }

            if (activityId === 'academic_writing_reward') {
                const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token }) => {
                    const claim = await claimBohriumAcademicWritingReward(doReq, token);
                    const quota = await fetchBohriumQuotaSnapshot(doReq, token).catch(() => null);
                    return { claim, quota };
                });
                const remainTxt = result.quota?.quotaUpdate?.remainKnown ? ` · 当前光子 ${result.quota.quotaUpdate.remain}` : '';
                return {
                    ok: result.claim.ok,
                    success: result.claim.ok,
                    alreadyClaimed: Boolean(result.claim.alreadyClaimed),
                    claimedPoints: result.claim.amount || 0,
                    message: `${result.claim.message}${remainTxt}`,
                    ...(result.quota?.quotaUpdate ? { quotaUpdate: result.quota.quotaUpdate } : {}),
                    ...(changed ? { credentialsUpdate: creds, updatedCredentials: creds } : {}),
                    raw: result.claim,
                };
            }

            if (activityId === 'desktop_register_gift') {
                const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token }) => {
                    const claim = await claimBohriumDesktopRegisterPhotons(doReq, token);
                    const quota = await fetchBohriumQuotaSnapshot(doReq, token).catch(() => null);
                    return { claim, quota };
                });
                const remainTxt = result.quota?.quotaUpdate?.remainKnown ? ` · 当前光子 ${result.quota.quotaUpdate.remain}` : '';
                return {
                    ok: result.claim.ok,
                    success: result.claim.ok,
                    alreadyClaimed: Boolean(result.claim.alreadyClaimed),
                    claimedPoints: result.claim.amount || 0,
                    message: `${result.claim.message}${remainTxt}`,
                    ...(result.quota?.quotaUpdate ? { quotaUpdate: result.quota.quotaUpdate } : {}),
                    ...(changed ? { credentialsUpdate: creds, updatedCredentials: creds } : {}),
                    raw: result.claim,
                };
            }

            if (activityId === 'novice_tasks') {
                const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token }) => {
                    const novice = await completeBohriumNoviceTasks(doReq, token);
                    const quota = await fetchBohriumQuotaSnapshot(doReq, token).catch(() => null);
                    return { novice, quota };
                });
                const remainTxt = result.quota?.quotaUpdate?.remainKnown ? ` · 当前光子 ${result.quota.quotaUpdate.remain}` : '';
                return {
                    ok: result.novice.ok,
                    success: result.novice.ok,
                    alreadyClaimed: Boolean(result.novice.alreadyClaimed),
                    claimedPoints: result.novice.claimedPhotons || 0,
                    message: `${result.novice.message}${remainTxt}`,
                    ...(result.quota?.quotaUpdate ? { quotaUpdate: result.quota.quotaUpdate } : {}),
                    ...(changed ? { credentialsUpdate: creds, updatedCredentials: creds } : {}),
                    raw: result.novice,
                };
            }

            if (activityId === 'invite_activity') {
                const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token, creds: cur }) => {
                    const inv = await completeBohriumInviteActivity(doReq, token, cur);
                    const quota = await fetchBohriumQuotaSnapshot(doReq, token).catch(() => null);
                    return { inv, quota };
                });
                const remainTxt = result.quota?.quotaUpdate?.remainKnown ? ` · 当前光子 ${result.quota.quotaUpdate.remain}` : '';
                return {
                    ok: result.inv.ok,
                    success: result.inv.ok,
                    alreadyClaimed: Boolean(result.inv.alreadyClaimed),
                    claimedPoints: result.inv.claimedPhotons || 0,
                    message: `${result.inv.message}${remainTxt}`,
                    ...(result.quota?.quotaUpdate ? { quotaUpdate: result.quota.quotaUpdate } : {}),
                    ...(changed ? { credentialsUpdate: creds, updatedCredentials: creds } : {}),
                    raw: result.inv,
                };
            }

            if (activityId === 'get_invite_info' || activityId === 'get_referral_code') {
                return pod.fetchReferralCode(account);
            }

            if (activityId === 'get_balance' || activityId === 'probe_balance') {
                const creds0 = account?.credentials || {};
                if (!String(creds0.brmToken || '').trim()) {
                    // API Key-only connectivity check
                    const doReq = (opts) => transport.requestJson(account, opts);
                    const apiKey = String(creds0.apiKey || '').trim();
                    const res = await doReq({
                        method: 'GET',
                        url: `${resolveBohriumBaseUrl(creds0)}/models`,
                        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
                        timeoutMs: 12_000,
                    });
                    if (res.status < 200 || res.status >= 300) {
                        throw new Error(`Bohrium API Key 探活失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
                    }
                    const count = Array.isArray(res.data?.data) ? res.data.data.length : 0;
                    return {
                        ok: true,
                        success: true,
                        message: `纯 API Key 模式连通正常（可用 ${count} 个模型；补充 brmToken 可查光子余额与领取礼包）`,
                        quotaUpdate: { remain: 0, remainKnown: false, total: 0, used: 0, unit: '光子', packages: [] },
                    };
                }

                const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token }) => {
                    return fetchBohriumQuotaSnapshot(doReq, token);
                });
                const q = result.quotaUpdate;
                let nextCreds = creds;
                let refChanged = false;
                if (result.inviteCode && (nextCreds.inviteCode !== result.inviteCode || nextCreds.referralShareUrl !== result.shareUrl)) {
                    nextCreds = {
                        ...nextCreds,
                        inviteCode: result.inviteCode,
                        referralShareUrl: result.shareUrl,
                        referralRewardedCount: result.invite?.invitedCount ?? nextCreds.referralRewardedCount ?? 0,
                        referralEarnedPoints: result.invite?.totalInviteReward ?? nextCreds.referralEarnedPoints ?? 0,
                        referralUpdatedAt: Date.now(),
                    };
                    refChanged = true;
                }
                const memTag = result.membership?.level ? ` · 会员 ${result.membership.level}` : '';
                const invTag = result.invite ? ` · 邀请 ${result.invite.invitedCount}/${result.invite.maxInvites}` : '';
                const pkgSummary = Array.isArray(q.packages) && q.packages.length > 0
                    ? `（${q.packages.slice(0, 3).map((p) => `${p.name} ${p.remain}`).join(' / ')}）`
                    : '';
                return {
                    ok: true,
                    success: true,
                    message: q.remainKnown
                        ? `Bohrium 可用光子 ${q.remain}${pkgSummary}${memTag}${invTag}`
                        : `Bohrium 账号状态正常${memTag}${invTag}`,
                    quotaUpdate: q,
                    ...(changed || refChanged ? { credentialsUpdate: nextCreds, updatedCredentials: nextCreds } : {}),
                    raw: { membership: result.membership, invite: result.invite },
                };
            }

            return { ok: false, success: false, message: `Bohrium 不支持的活动动作: ${activityId}` };
        },

        async checkin(account) {
            const { result, creds, changed } = await runWithTokenRefresh(account, async ({ doReq, token, creds: cur }) => {
                const daily = await completeBohriumDailyTasks(doReq, token, cur);
                // Opportunistically claim academic writing 20k upgrade gift if not yet marked done
                let extraParts = [];
                let bonusPhotons = 0;
                if (!cur.academicWritingClaimed) {
                    try {
                        const aw = await claimBohriumAcademicWritingReward(doReq, token);
                        if (aw.outcome === 'received') {
                            bonusPhotons += aw.amount || 0;
                            extraParts.push(`学术写作 +${aw.amount} 光子`);
                        }
                        if (aw.outcome === 'received' || aw.outcome === 'done') {
                            cur = { ...cur, academicWritingClaimed: true };
                        }
                    } catch {
                        // non-fatal
                    }
                }
                const quota = await fetchBohriumQuotaSnapshot(doReq, token).catch(() => null);
                return { daily, extraParts, bonusPhotons, quota, nextCreds: cur };
            });

            const q = result.quota?.quotaUpdate;
            const remainTxt = q?.remainKnown ? ` · 当前光子 ${q.remain}` : '';
            const extraTxt = result.extraParts.length > 0 ? ` · 顺带领取: ${result.extraParts.join('、')}` : '';
            const totalClaimed = (result.daily.claimedPhotons || 0) + (result.bonusPhotons || 0);
            const finalCreds = result.nextCreds || creds;
            const credModified = changed || finalCreds !== creds;

            return {
                ok: true,
                success: true,
                alreadyClaimed: Boolean(result.daily.alreadyClaimed) && result.bonusPhotons === 0,
                claimedPoints: totalClaimed,
                message: `Bohrium 每日任务：${result.daily.message}${extraTxt}${remainTxt}`,
                ...(q ? { quotaUpdate: q } : {}),
                ...(credModified ? { credentialsUpdate: finalCreds, updatedCredentials: finalCreds } : {}),
                raw: { daily: result.daily },
            };
        },
    };

    return pod;
}
