import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const QODER_CLIENT_ID = 'ecaf4a7a-5e5b-4659-9a95-7a1570012a41';
export const QODER_OAUTH_SOURCE_TYPE = 'QwenCode';
export const QODER_COSY_CLIENT_TYPE = '13';
export const QODER_COSY_VERSION_CN = '1.2.9';
export const QODER_COSY_VERSION_INTL = '1.2.9';
export const QODER_COSY_VERSION = QODER_COSY_VERSION_INTL;
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export function getQoderCosyVersion(region) {
    return getDynamicClientVersion('qoder', region === 'cn' ? QODER_COSY_VERSION_CN : QODER_COSY_VERSION_INTL);
}
export function buildQoderUserAgent(region) {
    // The official Qoder CLI is a Node.js program: its HTTP stack (undici fetch)
    // emits the default `node` User-Agent. There is no `QoderCLI/x.y.z` UA in
    // 1.1.109/1.1.111 bundles (only an error-message brand string).
    void region;
    return 'node';
}
function deriveQoderConversationSessionId(req) {
    const explicit = String(req?.clientHeaders?.['x-session-id'] || req?.clientHeaders?.['x-session-affinity'] || '').trim();
    if (explicit)
        return explicit;
    const msgs = Array.isArray(req?.body?.messages) ? req.body.messages : [];
    const parts = [];
    for (const m of msgs) {
        if (!m || typeof m !== 'object') continue;
        const role = String(m.role || '');
        if (role === 'system' || role === 'developer') {
            parts.push(typeof m.content === 'string' ? m.content.slice(0, 512) : JSON.stringify(m.content || '').slice(0, 512));
        }
        else if (role === 'user') {
            parts.push(typeof m.content === 'string' ? m.content.slice(0, 512) : JSON.stringify(m.content || '').slice(0, 512));
            break;
        }
    }
    if (parts.length > 0) {
        const h = crypto.createHash('sha256').update(parts.join('|\n|')).digest('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    }
    return crypto.randomUUID();
}
export const QODER_AGENT_ID = 'agent_common';
export const QODER_SESSION_TYPE = 'qcode';
export const QODER_DEFAULT_TOKEN_TTL_MS = 30 * 86400_000;

export function getQoderRegionConfig(region) {
    if (region === 'cn') {
        const websiteBaseUrl = (process.env.QODER_CN_WEBSITE_BASE_URL || 'https://qoder.cn').replace(/\/+$/, '');
        const openApiBaseUrl = (process.env.QODER_CN_OPENAPI_BASE_URL || 'https://gateway.qoder.com.cn').replace(/\/+$/, '');
        const gatewayBaseUrl = (process.env.QODER_CN_GATEWAY_BASE_URL || 'https://gateway.qoder.com.cn/qsvr').replace(/\/+$/, '');
        return {
            region: 'cn',
            qoderRegionKey: 'cn',
            id: 'qoder-cn',
            name: 'Qoder 国内版',
            shortName: 'Qoder 国内',
            badge: 'qoder.cn',
            websiteBaseUrl,
            openApiBaseUrl,
            gatewayBaseUrl,
            defaultRoute: (process.env.QODER_CN_DEFAULT_ROUTE || 'auto').trim() || 'auto',
            defaultCheckinCron: '32 9 * * *',
            defaultClaimCron: '36 9 * * *',
        };
    }
    const websiteBaseUrl = (process.env.QODER_INTL_WEBSITE_BASE_URL || 'https://qoder.com').replace(/\/+$/, '');
    const openApiBaseUrl = (process.env.QODER_INTL_OPENAPI_BASE_URL || 'https://api.qoder.sh').replace(/\/+$/, '');
    const gatewayBaseUrl = (process.env.QODER_INTL_GATEWAY_BASE_URL || 'https://api.qoder.sh/qsvr').replace(/\/+$/, '');
    return {
        region: 'intl',
        qoderRegionKey: 'global',
        id: 'qoder-intl',
        name: 'Qoder 国际版',
        shortName: 'Qoder 国际',
        badge: 'qoder.com',
        websiteBaseUrl,
        openApiBaseUrl,
        gatewayBaseUrl,
        defaultRoute: (process.env.QODER_INTL_DEFAULT_ROUTE || 'auto').trim() || 'auto',
        defaultCheckinCron: '34 9 * * *',
        defaultClaimCron: '38 9 * * *',
    };
}

export const QODER_DEFAULT_MODELS = [
    {
        id: 'auto',
        name: 'Qoder Auto',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
        maxInputTokens: 256_000,
        maxOutputTokens: 32_768,
    },
    {
        id: 'ultimate',
        name: 'Qoder Ultimate',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
        maxInputTokens: 256_000,
        maxOutputTokens: 64_000,
    },
    {
        id: 'performance',
        name: 'Qoder Performance',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
        maxInputTokens: 256_000,
        maxOutputTokens: 32_768,
    },
    {
        id: 'efficient',
        name: 'Qoder Efficient',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
        maxInputTokens: 256_000,
        maxOutputTokens: 32_768,
    },
    {
        id: 'lite',
        name: 'Qoder Lite',
        supportsReasoning: true,
        supportsImages: false,
        supportsToolCall: true,
        maxInputTokens: 128_000,
        maxOutputTokens: 16_384,
    },
];

// Strictly separate per-region remote model catalog cache
const regionCatalogCache = {
    cn: { items: [], updatedAt: 0 },
    intl: { items: [], updatedAt: 0 },
};

export function stripQoderBearer(raw) {
    return String(raw || '').trim().replace(/^Bearer\s+/i, '').trim();
}

export function isQoderPatToken(raw) {
    const clean = stripQoderBearer(raw);
    return /^pt-/i.test(clean);
}

export function buildQoderRegionHeaders(region, targetUrl) {
    if (region !== 'intl') {
        return {};
    }
    const cfg = getQoderRegionConfig('intl');
    if (!targetUrl) {
        return { 'X-Qoder-Region': '2' };
    }
    try {
        const origin = new URL(targetUrl).origin;
        if (origin === cfg.openApiBaseUrl || origin === 'https://api.qoder.sh') {
            return { 'X-Qoder-Region': '2' };
        }
        return {};
    }
    catch {
        return { 'X-Qoder-Region': '2' };
    }
}

export function buildQoderIdentityHeaders(region, targetUrl, accessToken, hasJsonBody = false) {
    const headers = {
        Accept: 'application/json',
        'User-Agent': buildQoderUserAgent(region),
        ...buildQoderRegionHeaders(region, targetUrl),
    };
    if (hasJsonBody) {
        headers['Content-Type'] = 'application/json';
    }
    const clean = accessToken ? stripQoderBearer(accessToken) : '';
    if (clean) {
        headers.Authorization = `Bearer ${clean}`;
    }
    return headers;
}

export function buildQoderGatewayHeaders(region, targetUrl, accessToken, options = {}) {
    const clean = stripQoderBearer(accessToken);
    const headers = {
        Accept: options.accept || 'application/json',
        'User-Agent': buildQoderUserAgent(region),
        'Cosy-ClientType': QODER_COSY_CLIENT_TYPE,
        'Cosy-Version': getQoderCosyVersion(region),
        // Official Windows CLI sends the arch token x86_64 (not x64) and reports win32.
        'Cosy-MachineOS': 'x86_64_win32',
        'X-Request-Id': options.requestId || crypto.randomUUID(),
        ...buildQoderRegionHeaders(region, targetUrl),
    };
    if (options.contentType) {
        headers['Content-Type'] = options.contentType;
    }
    if (clean) {
        headers.Authorization = `Bearer ${clean}`;
    }
    if (options.sessionId) {
        headers['X-Session-Id'] = options.sessionId;
    }
    if (options.requestSetId) {
        headers['X-Request-Set-Id'] = options.requestSetId;
    }
    return headers;
}

export function createQoderPkcePair() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

export function buildQoderAuthUrl(region, challenge, nonce, clientId = QODER_CLIENT_ID) {
    const cfg = getQoderRegionConfig(region);
    const params = new URLSearchParams({
        sourceType: QODER_OAUTH_SOURCE_TYPE,
        challenge,
        challenge_method: 'S256',
        nonce,
        client_id: clientId,
    });
    return `${cfg.websiteBaseUrl}/device/selectAccounts?${params.toString()}`;
}

const QODER_MIN_VALID_TS_MS = Date.UTC(2020, 0, 1);
const QODER_MAX_VALID_TS_MS = Date.UTC(2100, 0, 1);
export function parseQoderTimestampMs(rawExpiresAt, rawExpiresIn, now = Date.now()) {
    const toMs = (n) => (n >= 1e11 ? n : n >= 1e8 ? n * 1000 : n);
    const validMs = (ms) => (Number.isFinite(ms) && ms >= QODER_MIN_VALID_TS_MS && ms <= QODER_MAX_VALID_TS_MS ? Math.trunc(ms) : undefined);
    if (rawExpiresAt !== undefined && rawExpiresAt !== null && rawExpiresAt !== '') {
        if (typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
            const ok = validMs(toMs(rawExpiresAt));
            if (ok !== undefined)
                return ok;
        }
        const s = String(rawExpiresAt).trim();
        if (s) {
            const num = Number(s);
            if (Number.isFinite(num) && num > 0) {
                const ok = validMs(toMs(num));
                if (ok !== undefined)
                    return ok;
            }
            const parsed = Date.parse(s);
            const ok = validMs(parsed);
            if (ok !== undefined)
                return ok;
        }
    }
    const sec = Number(rawExpiresIn);
    if (Number.isFinite(sec) && sec > 0) {
        return Math.trunc(now + sec * 1000);
    }
    return undefined;
}

export function decodeQoderJwt(token) {
    const parts = stripQoderBearer(token).split('.');
    if (parts.length < 2) {
        return {};
    }
    try {
        const raw = Buffer.from(parts[1], 'base64url').toString('utf-8');
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            return {};
        }
        const exp = Number(obj.exp);
        const expiresAt = Number.isFinite(exp) && exp > 0 ? Math.trunc(exp > 1e12 ? exp : exp * 1000) : undefined;
        const userId = obj.user_id ?? obj.uid ?? obj.sub;
        const cleanUid = userId != null && String(userId).trim() ? String(userId).trim() : undefined;
        const email = typeof obj.email === 'string' && obj.email.trim() ? obj.email.trim() : undefined;
        const userName = typeof obj.name === 'string' && obj.name.trim()
            ? obj.name.trim()
            : typeof obj.username === 'string' && obj.username.trim()
                ? obj.username.trim()
                : undefined;
        return { userId: cleanUid, email, userName, expiresAt };
    }
    catch {
        return {};
    }
}

export function parseQoderUserInfo(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    const org = data.organization && typeof data.organization === 'object' && !Array.isArray(data.organization)
        ? data.organization
        : null;
    const pickStr = (obj, keys) => {
        if (!obj)
            return undefined;
        for (const k of keys) {
            const v = obj[k];
            if (typeof v === 'string' && v.trim())
                return v.trim();
            if (typeof v === 'number' && Number.isFinite(v))
                return String(v);
        }
        return undefined;
    };
    const uid = pickStr(data, ['id', 'user_id', 'uid', 'userId']) || '';
    const name = pickStr(data, ['name', 'username', 'user_name', 'userName']);
    const nickName = pickStr(data, ['nick_name', 'nickName']);
    const email = pickStr(data, ['email']);
    const organizationId = pickStr(data, ['orgId', 'organization_id', 'organizationId']) ??
        pickStr(org, ['org_id', 'orgId', 'id']);
    const organizationName = pickStr(data, ['orgName', 'organization_name', 'organizationName']) ??
        pickStr(org, ['org_name', 'orgName', 'name']);
    const userType = pickStr(data, ['user_type', 'userType']);
    if (!uid && !name && !nickName && !email) {
        return null;
    }
    return {
        uid,
        ...(name ? { name } : {}),
        ...(nickName ? { nickName } : {}),
        ...(email ? { email } : {}),
        ...(organizationId ? { organizationId } : {}),
        ...(organizationName ? { organizationName } : {}),
        ...(userType ? { userType } : {}),
    };
}

export async function fetchQoderUserInfo(doRequest, region, accessToken) {
    const cfg = getQoderRegionConfig(region);
    const url = `${cfg.openApiBaseUrl}/api/v1/userinfo`;
    try {
        const res = await doRequest({
            method: 'GET',
            url,
            headers: buildQoderIdentityHeaders(region, url, accessToken, false),
            timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
            return { ok: true, status: res.status, profile: parseQoderUserInfo(res.data), raw: res.data };
        }
        return { ok: false, status: res.status, raw: res.data, rawText: res.rawText };
    }
    catch (err) {
        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
            throw err;
        }
        return { ok: false, status: 0, error: err?.message || String(err) };
    }
}

export async function exchangeQoderPat(doRequest, region, personalToken, machineId) {
    const cfg = getQoderRegionConfig(region);
    const cleanPat = stripQoderBearer(personalToken);
    if (!cleanPat) {
        throw new Error('缺少 Qoder Personal Access Token (pt-...)');
    }
    const url = `${cfg.openApiBaseUrl}/api/v1/jobToken/exchange`;
    const body = {
        personal_token: cleanPat,
        ...(machineId ? { machine_id: machineId } : {}),
    };
    const res = await doRequest({
        method: 'POST',
        url,
        headers: buildQoderIdentityHeaders(region, url, undefined, true),
        body,
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
        const errMsg = res.data?.errorMessage || res.data?.message || res.rawText?.slice(0, 180) || `HTTP ${res.status}`;
        throw new Error(`Qoder PAT 换取 JobToken 失败 (HTTP ${res.status}): ${errMsg}`);
    }
    const d = res.data;
    const token = stripQoderBearer(String(d.token || d.device_token || d.access_token || ''));
    if (!token) {
        throw new Error('Qoder PAT 换取 JobToken 成功但未返回 access token');
    }
    const now = Date.now();
    const refreshToken = stripQoderBearer(String(d.refresh_token || d.refreshToken || ''));
    const expiresAt = parseQoderTimestampMs(d.expires_at ?? d.expiresAt, d.expires_in ?? d.expiresIn, now) ??
        decodeQoderJwt(token).expiresAt ??
        now + QODER_DEFAULT_TOKEN_TTL_MS;
    const refreshTokenExpiresAt = parseQoderTimestampMs(
        d.refresh_token_expires_at ?? d.refreshTokenExpiresAt,
        d.refresh_token_expires_in ?? d.refreshTokenExpiresIn,
        now
    );
    return {
        accessToken: token,
        refreshToken,
        expiresAt,
        ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
    };
}

export async function refreshQoderToken(doRequest, region, credentials = {}, fingerprint = {}) {
    const cfg = getQoderRegionConfig(region);
    const rawRefresh = stripQoderBearer(credentials.refreshToken || credentials.refresh_token || '');
    const refreshToken = isQoderPatToken(rawRefresh) ? '' : rawRefresh;
    const personalToken = stripQoderBearer(
        credentials.personalToken ||
        credentials.personal_token ||
        (isQoderPatToken(credentials.accessToken) ? credentials.accessToken : '') ||
        (isQoderPatToken(rawRefresh) ? rawRefresh : '')
    );
    const machineId = String(credentials.machineId || credentials.machine_id || fingerprint?.machineId || '').trim();
    // Qoder device OAuth refresh tokens always carry the `drt-` prefix; honor that explicitly
    const isDeviceRefresh = /^drt-/i.test(refreshToken);
    const isJobKind = !isDeviceRefresh && (credentials.authKind === 'job' || credentials.authKind === 'pat' || Boolean(personalToken));
    const parseRefreshPayload = (d, fallbackRefresh) => {
        const nextAccess = stripQoderBearer(String(d?.device_token || d?.token || d?.access_token || ''));
        if (!nextAccess)
            return null;
        const now = Date.now();
        const nextRefresh = stripQoderBearer(String(d?.refresh_token || d?.refreshToken || '')) || fallbackRefresh;
        const expiresAt = parseQoderTimestampMs(d?.expires_at ?? d?.expiresAt, d?.expires_in ?? d?.expiresIn, now) ??
            decodeQoderJwt(nextAccess).expiresAt ??
            now + QODER_DEFAULT_TOKEN_TTL_MS;
        const refreshTokenExpiresAt = parseQoderTimestampMs(
            d?.refresh_token_expires_at ?? d?.refreshTokenExpiresAt,
            d?.refresh_token_expires_in ?? d?.refreshTokenExpiresIn,
            now
        );
        return {
            accessToken: nextAccess,
            refreshToken: nextRefresh,
            expiresAt,
            ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
        };
    };

    if (refreshToken) {
        const endpointPath = isJobKind ? '/api/v1/jobToken/refresh' : '/api/v1/deviceToken/refresh';
        const url = `${cfg.openApiBaseUrl}${endpointPath}`;
        const body = isJobKind
            ? { refresh_token: refreshToken, ...(machineId ? { machine_id: machineId } : {}) }
            : { refresh_token: refreshToken };
        const res = await doRequest({
            method: 'POST',
            url,
            headers: buildQoderIdentityHeaders(region, url, undefined, true),
            body,
            timeoutMs: 30_000,
        });
        if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
            const parsed = parseRefreshPayload(res.data, refreshToken);
            if (parsed) {
                return { ...parsed, authKind: isJobKind ? 'job' : 'oauth' };
            }
        }
        // Transient upstream errors (5xx / 429 / 408) must throw a retryable error instead of returning null,
        // otherwise ChannelScheduler counts them toward permanent revocation strikes and quarantines healthy accounts.
        if (res.status >= 500 || res.status === 429 || res.status === 408 || res.status === 0) {
            throw new Error(`Qoder 续期暂遇上游波动 (HTTP ${res.status || 'network'})，已保留原凭据`);
        }
        // Fallback: if jobToken/refresh failed or 401/400 and we still hold personalToken (pt-), re-exchange
        if (personalToken) {
            const exchanged = await exchangeQoderPat(doRequest, region, personalToken, machineId);
            return { ...exchanged, authKind: 'job', personalToken };
        }
        const rawErr = String(res.data?.error_description || res.data?.message || res.data?.msg || res.rawText || '').slice(0, 120);
        if (res.status === 401 || res.status === 403 || /invalid_grant|expired|revoked|invalid.?token/i.test(rawErr)) {
            throw new Error(`Qoder refresh token invalid/expired (HTTP ${res.status}): ${rawErr}`);
        }
        throw new Error(`Qoder 续期未确认 (HTTP ${res.status}): ${rawErr || '未知错误'}`);
    }

    if (personalToken) {
        const exchanged = await exchangeQoderPat(doRequest, region, personalToken, machineId);
        return { ...exchanged, authKind: 'job', personalToken };
    }
    return null;
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default')
        return '';
    if (s === 'off' || s === 'disabled' || s === 'none')
        return 'none';
    if (s === 'max' || s === 'xhigh')
        return 'high';
    if (s === 'minimal')
        return 'low';
    return s;
}

function scrubForeignQoderText(text) {
    if (typeof text !== 'string' || !text)
        return text;
    return text
        .replace(/You are Claude Code[^.\n]*\.?/gi, 'You are Qoder CLI, an interactive coding assistant.')
        .replace(/You are (?:a coding agent running in )?the Codex CLI[^.\n]*\.?/gi, 'You are Qoder CLI, an interactive coding assistant.');
}

function stripQoderModelPrefix(region, rawModel) {
    const cfg = getQoderRegionConfig(region);
    const trimmed = String(rawModel || '').trim();
    if (!trimmed)
        return '';
    for (const prefix of [`${cfg.id}/`, 'qoder-cn/', 'qoder-intl/', 'qoder/']) {
        if (trimmed.toLowerCase().startsWith(prefix)) {
            return trimmed.slice(prefix.length).trim();
        }
    }
    return trimmed;
}

export function resolveQoderRouteModel(region, rawModel) {
    const cfg = getQoderRegionConfig(region);
    const stripped = stripQoderModelPrefix(region, rawModel);
    if (!stripped)
        return cfg.defaultRoute;
    const lower = stripped.toLowerCase();
    for (const entry of regionCatalogCache[region].items) {
        if (entry.id.toLowerCase() === lower || entry.name.toLowerCase() === lower) {
            return entry.id;
        }
    }
    for (const entry of QODER_DEFAULT_MODELS) {
        if (entry.id.toLowerCase() === lower || entry.name.toLowerCase() === lower) {
            return entry.id;
        }
    }
    return stripped;
}

function sanitizeResponseContentArray(arr) {
    if (!Array.isArray(arr))
        return arr;
    return arr.map((item) => {
        if (!item || typeof item !== 'object')
            return item;
        const copy = { ...item };
        delete copy.prompt_cache_breakpoint;
        return copy;
    });
}

/**
 * Exact 1:1 OpenAI Chat -> Qoder Responses API (`I5i` + `/api/v1/responses?AgentId=agent_common`) translator.
 */
export function openAiChatToQoderResponsesBody(chatBody, model, degraded = false) {
    const raw = chatBody && typeof chatBody === 'object' ? chatBody : {};
    const messages = Array.isArray(raw.messages) ? sanitizeToolHistory(raw.messages).messages : [];
    const sysParts = [];
    const input = [];

    for (const m of messages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (degraded)
                continue;
            if (typeof m.content === 'string') {
                const txt = scrubForeignQoderText(m.content);
                if (txt.trim())
                    sysParts.push(txt);
            }
            else if (Array.isArray(m.content)) {
                const txt = m.content
                    .filter((p) => p && typeof p.text === 'string')
                    .map((p) => scrubForeignQoderText(p.text))
                    .join('\n');
                if (txt.trim())
                    sysParts.push(txt);
            }
            continue;
        }
        if (role === 'tool') {
            let toolOut = '';
            if (typeof m.content === 'string') {
                toolOut = m.content;
            }
            else if (Array.isArray(m.content)) {
                const textOnly = m.content.every((p) => p && typeof p === 'object' && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text'));
                if (textOnly) {
                    toolOut = m.content.map((p) => String(p.text ?? '')).join('\n');
                }
                else {
                    toolOut = m.content.map((p) => {
                        if (p && typeof p === 'object' && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text')) {
                            return { type: 'input_text', text: String(p.text ?? '') };
                        }
                        if (p && typeof p === 'object' && (p.type === 'image_url' || p.type === 'input_image')) {
                            const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                            if (u)
                                return { type: 'input_image', image_url: String(u), detail: 'auto' };
                        }
                        return p;
                    });
                }
            }
            else {
                toolOut = JSON.stringify(m.content ?? '');
            }
            input.push({
                type: 'function_call_output',
                call_id: String(m.tool_call_id || `call_${crypto.randomBytes(4).toString('hex')}`),
                output: toolOut,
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
                    if (imgUrl) {
                        content.push({ type: 'input_image', image_url: String(imgUrl), detail: 'auto' });
                    }
                }
            }
        }
        if (content.length > 0) {
            input.push({
                type: 'message',
                role: 'user',
                content: content.length === 1 && content[0].type === 'input_text' ? content[0].text : content,
            });
        }
    }

    const rawMeta = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? raw.metadata : {};
    const safeMeta = {};
    let metaCount = 0;
    for (const [mk, mv] of Object.entries(rawMeta)) {
        if (metaCount >= 15 || !mk || mk === 'session_type')
            continue;
        if (typeof mv === 'string' && mv.length <= 512) {
            safeMeta[mk] = mv;
            metaCount++;
        }
    }
    const out = {
        model,
        input: sanitizeResponseContentArray(input),
        stream: true,
        store: false,
        include: ['reasoning.encrypted_content'],
        metadata: {
            ...safeMeta,
            session_type: QODER_SESSION_TYPE,
        },
    };
    if (sysParts.length > 0) {
        out.instructions = sysParts.join('\n\n');
    }
    const maxOut = Number(raw.max_completion_tokens ?? raw.max_tokens);
    if (Number.isFinite(maxOut) && maxOut > 0) {
        out.max_output_tokens = Math.trunc(maxOut);
    }
    const eff = normalizeOpenAiReasoningEffort(raw.reasoning_effort ?? raw.reasoning?.effort);
    if (eff && eff !== 'none') {
        out.reasoning = { effort: eff };
    }
    if (Array.isArray(raw.tools) && raw.tools.length > 0) {
        out.tools = raw.tools.map((t) => {
            if (t?.type === 'function' && t.function) {
                return {
                    type: 'function',
                    name: t.function.name,
                    ...(t.function.description ? { description: t.function.description } : {}),
                    parameters: t.function.parameters || { type: 'object', properties: {} },
                    strict: false,
                };
            }
            if (t && typeof t === 'object' && t.type === 'function') {
                return {
                    ...t,
                    parameters: t.parameters || { type: 'object', properties: {} },
                    strict: false,
                };
            }
            return t;
        });
        out.parallel_tool_calls = false;
    }
    if (raw.tool_choice !== undefined) {
        if (raw.tool_choice &&
            typeof raw.tool_choice === 'object' &&
            raw.tool_choice.type === 'function' &&
            raw.tool_choice.function?.name) {
            out.tool_choice = { type: 'function', name: String(raw.tool_choice.function.name) };
        }
        else {
            out.tool_choice = raw.tool_choice;
        }
    }
    return out;
}

const QODER_QUOTA_HINTS = [
    'quota',
    'insufficient',
    'credit',
    'rate limit',
    'rate_limit',
    'too many requests',
    '10605',
    '额度',
    '积分',
    '余额',
    '套餐',
    '超限',
    '限流',
];

const QODER_AUTH_HINTS = [
    'token_invalid',
    'invalid token',
    'token expired',
    'token_expired',
    'unauthorized',
    'invalid_grant',
    'missing authorization',
    'authentication',
    '登录过期',
    '登录已过期',
    '登录失效',
    '令牌过期',
    '令牌失效',
    '凭证过期',
    '凭证失效',
    '未登录',
];

export function classifyQoderUpstreamError(status, body) {
    const rec = body && typeof body === 'object' ? body : null;
    const rawCode = String(rec?.code ?? rec?.error?.code ?? rec?.errorCode ?? '').trim();
    const msg = String(rec?.message || rec?.errorMessage || rec?.error?.message || (typeof body === 'string' ? body : '')).toLowerCase();
    if (status === 401 || rawCode === 'TOKEN_INVALID' || QODER_AUTH_HINTS.some((h) => msg.includes(h))) {
        return 'token_expired';
    }
    if (status === 529) {
        return 'concurrency_limited';
    }
    if (status === 406 || (status === 400 && /content.?filter|content.?policy|datainspectionfailed|safety|guardrail|敏感|违规/i.test(msg))) {
        return 'content_blocked';
    }
    const isContextOrParamErr = isContextLengthError(status, msg) ||
        (status === 400 && /context.?length|max_tokens|too.?long|token.?limit|input.?length|prompt.?too.?long/i.test(msg));
    if (status === 429 ||
        status === 402 ||
        (status === 403 && rawCode === '10605') ||
        rawCode === '122' ||
        (!isContextOrParamErr && QODER_QUOTA_HINTS.some((h) => msg.includes(h)))) {
        return 'quota_limited';
    }
    if (status === 403) {
        return 'token_expired';
    }
    if (status >= 500 || status === 408) {
        return 'transient';
    }
    return 'fatal';
}

export function getQoderCooldownMs(status, body, headers) {
    const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
    if (parsed !== undefined) {
        return parsed;
    }
    const rec = body && typeof body === 'object' ? body : null;
    const rawCode = String(rec?.code ?? rec?.error?.code ?? '').trim();
    if (rawCode === '122') {
        return 15 * 60_000;
    }
    if (status === 403 && rawCode === '10605') {
        return 90_000;
    }
    return undefined;
}

export function parseQoderCatalogResponse(region, rawData) {
    const rawList = Array.isArray(rawData?.qcode)
        ? rawData.qcode
        : Array.isArray(rawData?.data?.qcode)
            ? rawData.data.qcode
            : Array.isArray(rawData?.models)
                ? rawData.models
                : Array.isArray(rawData?.data)
                    ? rawData.data
                    : [];
    const out = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object')
            continue;
        const key = String(item.key || item.id || '').trim();
        if (!key || item.enable === false)
            continue;
        const displayName = String(item.display_name || item.displayName || '').trim() || key;
        const maxInput = Number.isSafeInteger(item.max_input_tokens) && item.max_input_tokens > 0
            ? item.max_input_tokens
            : Number.isSafeInteger(item.default_context_window) && item.default_context_window > 0
                ? item.default_context_window
                : undefined;
        let maxInputFromConfig = maxInput;
        if (item.context_config && typeof item.context_config === 'object') {
            const counts = Object.values(item.context_config)
                .map((c) => Number(c?.token_count ?? 0))
                .filter((n) => Number.isSafeInteger(n) && n > 0);
            if (counts.length > 0) {
                maxInputFromConfig = Math.max(...counts, maxInputFromConfig || 0);
            }
        }
        const maxOutput = Number.isSafeInteger(item.max_output_tokens) && item.max_output_tokens > 0
            ? item.max_output_tokens
            : undefined;
        const pf = Number(item.price_factor);
        const promoActive = Boolean(item.promotion?.active);
        const promoFactor = Number(item.promotion?.discount_factor);
        let credits;
        if (item.is_free === true || pf === 0) {
            credits = 'Free';
        } else if (promoActive && Number.isFinite(promoFactor) && promoFactor > 0 && Number.isFinite(pf) && pf > 0) {
            const eff = Math.round(pf * promoFactor * 1000) / 1000;
            credits = `x${eff}`;
        } else if (Number.isFinite(pf) && pf > 0) {
            credits = `x${pf}`;
        }
        const effortsObj = item.thinking_config?.enabled?.efforts;
        const reasoningEfforts = effortsObj && typeof effortsObj === 'object' ? Object.keys(effortsObj) : undefined;
        out.push({
            id: key,
            name: displayName,
            supportsReasoning: item.is_reasoning !== undefined ? Boolean(item.is_reasoning) : true,
            supportsImages: Boolean(item.is_vl),
            supportsToolCall: true,
            ...(credits ? { credits } : {}),
            ...(reasoningEfforts && reasoningEfforts.length ? { reasoningEfforts } : {}),
            ...(maxInputFromConfig ? { maxInputTokens: maxInputFromConfig } : {}),
            ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
        });
    }
    if (out.length > 0) {
        regionCatalogCache[region] = { items: out, updatedAt: Date.now() };
    }
    return out;
}

export function getQoderAccountAccessToken(account) {
    return stripQoderBearer(
        account?.credentials?.accessToken ||
        account?.credentials?.token ||
        account?.credentials?.access_token ||
        account?.credentials?.jwt ||
        ''
    );
}

// ── 每日签到（campaign 领取链路，抓包结论来自参考实现 qoder/checkin.rs）──
// GET {sash-openapi}/sash/api/v1/me/campaigns?forceRefresh=true 找
// actionType == "CLAIM_BENEFIT" 且 claimStatus == "CLAIMABLE" 的活动，
// 再 POST .../{campaignId}/claim 领取。奖励落在 addOnQuota（credits）。
// 顶层的 claimable 标志不能当判据（领完仍是 true）；legacy daily-check-in
// 两个地区均已停用。最小头束、无签名；cosy-clienttype 必须是 10（桌面
// QoderWork 形态）—— 13（IDE 形态）实测活动列表为空。UA 抓包就是 "Qoder"。
const QODER_SASH_CLIENT_TYPE = '10';
const QODER_SASH_USER_AGENT = 'Qoder';
const QODER_CAMPAIGNS_PATH = '/sash/api/v1/me/campaigns';
const QODER_SASH_OPENAPI = { cn: 'https://openapi.qoder.com.cn', intl: 'https://openapi.qoder.sh' };
const QODER_SENTINEL_MAX_EXPIRY_MS = 4102444800000; // 2100-01-01 (filters 9999-12-31 permanent sentinels)

function filterQoderRealExpiryMs(ts) {
    return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && ts < QODER_SENTINEL_MAX_EXPIRY_MS ? ts : null;
}

export function buildQoderSashHeaders(accessToken, region = 'cn') {
    const clean = stripQoderBearer(accessToken);
    return {
        authorization: `Bearer ${clean}`,
        'cosy-clienttype': QODER_SASH_CLIENT_TYPE,
        accept: 'application/json',
        'accept-language': region === 'intl' ? 'en-US,en;q=0.9,zh-CN;q=0.8' : 'zh-CN',
        'user-agent': QODER_SASH_USER_AGENT,
        ...(region === 'intl' ? { 'x-qoder-region': '2' } : {}),
    };
}

export async function fetchQoderQuotaSnapshot(doReq, region, token) {
    const cfg = getQoderRegionConfig(region);
    let planName;
    let total = null;
    let used = null;
    let remain = null;
    let nearestExpiryAt = null;
    const planUrl = `${cfg.openApiBaseUrl}/api/v2/user/plan`;
    const quotaUrl = `${cfg.openApiBaseUrl}/api/v2/quota/usage`;
    const [planRes, qRes] = await Promise.all([
        doReq({
            method: 'GET',
            url: planUrl,
            headers: buildQoderIdentityHeaders(region, planUrl, token, false),
            timeoutMs: 12_000,
        }).catch(() => null),
        doReq({
            method: 'GET',
            url: quotaUrl,
            headers: buildQoderIdentityHeaders(region, quotaUrl, token, false),
            timeoutMs: 12_000,
        }).catch(() => null),
    ]);
    if (planRes && planRes.status >= 200 && planRes.status < 300 && planRes.data && typeof planRes.data === 'object') {
        planName = String(planRes.data.plan_tier_name || planRes.data.planTierName || planRes.data.plan_name || '').trim() || undefined;
        const endDate = filterQoderRealExpiryMs(parseQoderTimestampMs(planRes.data.end_date ?? planRes.data.endDate, undefined));
        if (endDate) nearestExpiryAt = endDate;
    }
    if (qRes && qRes.status >= 200 && qRes.status < 300 && qRes.data && typeof qRes.data === 'object') {
        const qd = qRes.data;
        const uq = qd.user_quota || qd.userQuota || {};
        const aq = qd.add_on_quota || qd.addOnQuota || {};
        const oq = qd.org_resource_package || qd.orgResourcePackage || qd.shared_quota || qd.sharedQuota || {};
        const nums = [uq, aq, oq].filter((x) => x && typeof x === 'object');
        let sumRemain = 0;
        let sumTotal = 0;
        let sumUsed = 0;
        let hasAnyNum = false;
        for (const x of nums) {
            if (x.remaining != null && Number.isFinite(Number(x.remaining))) {
                sumRemain += Number(x.remaining);
                hasAnyNum = true;
            }
            if (x.total != null && Number.isFinite(Number(x.total))) {
                sumTotal += Number(x.total);
                hasAnyNum = true;
            }
            if (x.used != null && Number.isFinite(Number(x.used))) {
                sumUsed += Number(x.used);
            }
        }
        if (hasAnyNum) {
            remain = Math.round(sumRemain * 100) / 100;
            total = sumTotal > 0 ? Math.round(sumTotal * 100) / 100 : null;
            used = sumUsed > 0 ? Math.round(sumUsed * 100) / 100 : (total != null ? Math.max(0, total - remain) : null);
        }
        const qExp = filterQoderRealExpiryMs(parseQoderTimestampMs(qd.expires_at ?? qd.expiresAt, undefined));
        if (qExp && (!nearestExpiryAt || qExp < nearestExpiryAt)) {
            nearestExpiryAt = qExp;
        }
    }
    const quotaUpdate = remain !== null
        ? {
            remain,
            remainKnown: true,
            remainCredits: remain,
            ...(total !== null ? { total } : {}),
            ...(used !== null ? { used } : {}),
            ...(planName ? { planName } : {}),
            nearestExpiryAt,
            updatedAt: Date.now(),
        }
        : (planName || nearestExpiryAt
            ? {
                remainKnown: false,
                ...(planName ? { planName } : {}),
                nearestExpiryAt,
                updatedAt: Date.now(),
            }
            : null);
    return { planName, total, used, remain, nearestExpiryAt, quotaUpdate };
}

function extractQoderCampaignTitle(row) {
    const placements = Array.isArray(row?.placements) ? row.placements : [];
    for (const p of placements) {
        const title = String(p?.content?.zh?.title || p?.content?.en?.title || '').trim();
        if (title) return title;
    }
    return String(row?.campaignKey || row?.campaignId || '').trim();
}

export async function claimQoderDailyCheckin(transport, account, region, token, refreshFn = null) {
    const effRegion = region === 'intl' ? 'intl' : 'cn';
    const base = QODER_SASH_OPENAPI[effRegion];
    const doReq = (req) => transport.requestJson(account, req);
    let curToken = String(token || '').trim();
    let refreshedCredentials = null;
    const attachMeta = (payload, quotaSnap = null) => ({
        ...payload,
        ...(refreshedCredentials ? { updatedCredentials: refreshedCredentials } : {}),
        ...(quotaSnap?.quotaUpdate ? { quotaUpdate: quotaSnap.quotaUpdate } : {}),
    });
    const tryRefresh = async () => {
        if (typeof refreshFn !== 'function') return false;
        try {
            const fresh = await refreshFn(account);
            const nextTok = fresh?.credentials
                ? stripQoderBearer(fresh.credentials.accessToken || fresh.credentials.access_token || '')
                : '';
            if (nextTok && !isQoderPatToken(nextTok)) {
                curToken = nextTok;
                refreshedCredentials = fresh.credentials;
                return true;
            }
        }
        catch {
            // fall through with original failure
        }
        return false;
    };
    const fetchList = (tok) => doReq({
        method: 'GET',
        url: `${base}${QODER_CAMPAIGNS_PATH}?forceRefresh=true`,
        headers: buildQoderSashHeaders(tok, effRegion),
        timeoutMs: 15_000,
    });

    let res = await fetchList(curToken);
    if (res.status === 401 && (await tryRefresh())) {
        res = await fetchList(curToken);
    }
    if (res.status === 401) {
        return attachMeta({ success: false, message: '签到活动查询鉴权失败 (401)：令牌可能已过期，请刷新令牌或重新登录' });
    }
    if (res.status < 200 || res.status >= 300) {
        return attachMeta({ success: false, message: `签到活动查询失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 120)}` });
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const campaigns = Array.isArray(data.campaigns) ? data.campaigns : [];
    const claimableRows = [];
    let claimedSeen = false;
    const promoTitles = [];
    for (const row of campaigns) {
        if (!row || typeof row !== 'object') continue;
        const actionType = String(row.actionType || '').trim();
        if (actionType === 'CLAIM_BENEFIT') {
            const st = String(row.claimStatus || '').trim();
            if (st === 'CLAIMABLE') claimableRows.push(row);
            else if (st === 'CLAIMED') claimedSeen = true;
        }
        else if (actionType === 'VIEW_DETAILS') {
            const t = extractQoderCampaignTitle(row);
            if (t && promoTitles.length < 3) promoTitles.push(t);
        }
    }

    if (claimableRows.length === 0) {
        const quotaSnap = await fetchQoderQuotaSnapshot(doReq, effRegion, curToken).catch(() => null);
        if (claimedSeen) {
            return attachMeta({
                success: true,
                alreadyCompleted: true,
                message: `今日已领取签到奖励${quotaSnap?.remain !== null && quotaSnap?.remain !== undefined ? `（当前剩余额度 ${quotaSnap.remain}）` : ''}`,
                rewardSummary: '今日已签',
                data: { campaignsTotal: campaigns.length, promoTitles },
            }, quotaSnap);
        }
        const planTag = quotaSnap?.planName ? `当前套餐 ${quotaSnap.planName}，` : '';
        const promoTag = promoTitles.length > 0 ? `上游仅下发 ${campaigns.length} 条展示型推广（${promoTitles.join(' / ')}），` : '';
        const balTag = quotaSnap?.remain !== null && quotaSnap?.remain !== undefined ? `；已同步实时剩余额度 ${quotaSnap.remain}` : '';
        const note = effRegion === 'intl'
            ? `${planTag}${promoTag}国际版未检测到可领取的签到活动（国际版 Free 套餐或缺少 UMID 设备风控组件时上游不下发 CLAIM_BENEFIT 活动${balTag}）`
            : `${planTag}${promoTag}当前账号暂无可领取的签到活动（Free 套餐通常不下发 CLAIM_BENEFIT 活动，Pro/试用账号或新活动开放时将自动领取${balTag}）`;
        return attachMeta({
            success: false,
            message: note,
            data: { skipped: true, ineligible: true, campaignsTotal: campaigns.length, promoTitles, remain: quotaSnap?.remain ?? null },
        }, quotaSnap);
    }

    let totalAmount = 0;
    let maxDays = 0;
    let claimedCount = 0;
    let alreadyCount = 0;
    const claimedIds = [];
    const claimErrors = [];
    for (const target of claimableRows) {
        const campaignId = String(target.campaignId ?? target.campaignKey ?? '').trim();
        if (!campaignId) continue;
        const doClaim = (tok) => doReq({
            method: 'POST',
            url: `${base}${QODER_CAMPAIGNS_PATH}/${encodeURIComponent(campaignId)}/claim`,
            headers: buildQoderSashHeaders(tok, effRegion),
            body: {},
            timeoutMs: 15_000,
        });
        let claimRes = await doClaim(curToken);
        if (claimRes.status === 401 && !refreshedCredentials && (await tryRefresh())) {
            claimRes = await doClaim(curToken);
        }
        if (claimRes.status === 409 || (claimRes.data && claimRes.data.result === 'ALREADY_CLAIMED')) {
            alreadyCount += 1;
            continue;
        }
        if (claimRes.status < 200 || claimRes.status >= 300) {
            claimErrors.push(`${campaignId}: HTTP ${claimRes.status} ${String(claimRes.rawText || '').slice(0, 80)}`);
            continue;
        }
        const body = claimRes.data && typeof claimRes.data === 'object' ? claimRes.data : {};
        if (String(body.status || '') !== 'CLAIMED') {
            claimErrors.push(`${campaignId}: 状态 ${body.status || '未知'}`);
            continue;
        }
        if (body.replayed === true) {
            alreadyCount += 1;
            continue;
        }
        const amount = Number(body?.benefit?.amount ?? target?.benefit?.amount ?? 100);
        const days = Number(body?.benefit?.validity?.days ?? 0);
        totalAmount += Number.isFinite(amount) ? amount : 100;
        if (days > maxDays) maxDays = days;
        claimedCount += 1;
        claimedIds.push(campaignId);
    }

    const quotaSnap = await fetchQoderQuotaSnapshot(doReq, effRegion, curToken).catch(() => null);
    if (claimedCount > 0) {
        const multiTag = claimedCount > 1 ? `（共领取 ${claimedCount} 个活动）` : '';
        const daysTag = maxDays > 0 ? `，${maxDays} 天有效` : '';
        const balTag = quotaSnap?.remain !== null && quotaSnap?.remain !== undefined ? ` · 实时剩余 ${quotaSnap.remain}` : '';
        return attachMeta({
            success: true,
            message: `签到成功${multiTag}：获得 ${totalAmount} credits${daysTag}（计入 addOnQuota）${balTag}`,
            rewardSummary: `+${totalAmount} credits`,
            data: { amount: totalAmount, days: maxDays, addOnQuota: true, campaignId: claimedIds[0], campaignIds: claimedIds, claimedCount },
        }, quotaSnap);
    }
    if (alreadyCount > 0 || claimedSeen) {
        return attachMeta({
            success: true,
            alreadyCompleted: true,
            message: `今日已领取签到奖励${quotaSnap?.remain !== null && quotaSnap?.remain !== undefined ? `（当前剩余额度 ${quotaSnap.remain}）` : ''}`,
            rewardSummary: '今日已签',
            data: { campaignsTotal: campaigns.length },
        }, quotaSnap);
    }
    return attachMeta({
        success: false,
        message: `签到领取失败：${claimErrors.join('；') || '上游未返回 CLAIMED 状态'}`,
        data: { campaignsTotal: campaigns.length, claimErrors },
    }, quotaSnap);
}

function getQoderGatewayBaseUrl(account, cfg) {
    const raw = String(account?.credentials?.endpoint || '').trim().replace(/\/+$/, '');
    if (!raw)
        return cfg.gatewayBaseUrl;
    if (raw === cfg.websiteBaseUrl || raw === 'https://qoder.com' || raw === 'https://qoder.cn' || raw === 'https://qoder.com.cn')
        return cfg.gatewayBaseUrl;
    if (raw.endsWith('/qsvr') || raw.includes('/qsvr/'))
        return raw;
    if (raw === cfg.openApiBaseUrl || raw === 'https://api.qoder.sh' || raw === 'https://gateway.qoder.com.cn')
        return `${raw}/qsvr`;
    return raw;
}

export function createQoderChannel(transport, region) {
    const cfg = getQoderRegionConfig(region);
    const defaultModels = QODER_DEFAULT_MODELS.map((m) => ({
        modelId: m.id,
        upstreamId: m.id,
        displayName: `${m.name} (${cfg.shortName})`,
        aliases: [`${cfg.id}/${m.id}`],
        capabilities: {
            chat: true,
            reasoning: m.supportsReasoning,
            vision: m.supportsImages,
            tools: true,
            ...(m.maxInputTokens ? { maxInputTokens: m.maxInputTokens } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        },
    }));

    async function ensureUsableToken(account) {
        let token = getQoderAccountAccessToken(account);
        const personalToken = stripQoderBearer(account?.credentials?.personalToken || account?.credentials?.personal_token || '');
        if ((!token || isQoderPatToken(token)) && (personalToken || isQoderPatToken(token))) {
            const pat = personalToken || token;
            const machineId = String(account?.credentials?.machineId || account?.fingerprint?.machineId || '').trim();
            const exchanged = await exchangeQoderPat(
                (req) => transport.requestJson(account, req),
                region,
                pat,
                machineId
            );
            token = exchanged.accessToken;
        }
        return token;
    }

    return {
        meta: {
            id: cfg.id,
            name: cfg.name,
            shortName: cfg.shortName,
            region,
            badge: cfg.badge,
            description: region === 'cn'
                ? 'Qoder 国内版独立专区 (qoder.cn / gateway.qoder.com.cn)：1:1 官方 qoderclicn Responses 协议网关、PKCE 网页 OAuth 远程扫码/云端浏览登录、pt- PAT 自动换证与双模式自动无感续期'
                : 'Qoder 国际版独立专区 (qoder.com / api.qoder.sh)：1:1 官方 qodercli Responses 协议网关 + X-Qoder-Region: 2 路由头、PKCE 网页 OAuth 远程登录、pt- PAT 自动换证与双模式自动无感续期',
            defaultEndpoint: cfg.gatewayBaseUrl,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: cfg.defaultCheckinCron,
            defaultClaimCron: cfg.defaultClaimCron,
            loginModes: [
                {
                    id: 'poll',
                    label: `${cfg.name}网页 OAuth 授权登录（推荐，走绑定代理 + 自动续期）`,
                    description: `基于官方 PKCE S256 授权 (${cfg.websiteBaseUrl}/device/selectAccounts)，后端全程走所选代理轮询换证`,
                },
                {
                    id: 'token',
                    label: '手动粘贴 Access Token / PAT (pt-...) 直登',
                    description: '粘贴 Access Token + 可选 Refresh Token，或粘贴 pt-... Personal Access Token（自动走代理换证并支持自动续期）',
                },
            ],
            authFields: [
                {
                    key: 'accessToken',
                    label: 'Access Token 或 PAT (pt-...)',
                    type: 'password',
                    required: true,
                    placeholder: '粘贴 Qoder Access Token，或 pt-... 个人访问令牌',
                },
                {
                    key: 'refreshToken',
                    label: 'Refresh Token（可选，用于自动续期）',
                    type: 'password',
                    required: false,
                    placeholder: 'deviceToken / jobToken refresh_token',
                },
                {
                    key: 'email',
                    label: '邮箱 / 账号标识（可选）',
                    type: 'text',
                    required: false,
                },
                {
                    key: 'endpoint',
                    label: '自定义网关地址（可选，留空走官方默认）',
                    type: 'text',
                    required: false,
                    placeholder: cfg.gatewayBaseUrl,
                },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日签到（campaign 领取）',
                    description: 'GET /sash/api/v1/me/campaigns 找 CLAIM_BENEFIT 可领取活动并 POST claim 领取 credits（国内版直领；国际版活动下发依赖 UMID 设备风控组件，缺失时返回中性说明）',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '探测账号额度、套餐与模型通道',
                    description: '校验令牌有效性，查询 userinfo / 模型目录 (/api/v3/model/list) 与套餐额度状态',
                    category: 'quota',
                    supportsBatch: true,
                },
                {
                    id: 'user_profile',
                    name: '探测登录态与用户资料',
                    description: `调用 ${cfg.openApiBaseUrl}/api/v1/userinfo 校验登录态并同步 UID / 用户名 / 邮箱 / 组织信息`,
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels,
        },
        prepareChatRequest(account, req) {
            const token = getQoderAccountAccessToken(account);
            const upstreamModel = resolveQoderRouteModel(region, req.upstreamModel || req.model);
            const gwBase = getQoderGatewayBaseUrl(account, cfg);
            const url = `${gwBase}/api/v1/responses?AgentId=${encodeURIComponent(QODER_AGENT_ID)}`;
            const sessionId = deriveQoderConversationSessionId(req);
            const requestSetId = crypto.randomUUID();
            const headers = buildQoderGatewayHeaders(region, url, token, {
                accept: 'text/event-stream',
                contentType: 'application/json',
                sessionId,
                requestSetId,
            });
            const body = openAiChatToQoderResponsesBody(req.body, upstreamModel, Boolean(req.degraded));
            return {
                url,
                method: 'POST',
                headers,
                body,
                disguiseReport: `QoderCLI/${getQoderCosyVersion(region)} (${region.toUpperCase()}, qcode responses, model=${upstreamModel}${req.degraded ? ', degraded' : ''})`,
                upstreamProtocol: 'openai-responses',
                forceUpstreamStream: true,
            };
        },
        classifyUpstreamError: classifyQoderUpstreamError,
        getUpstreamCooldownMs: getQoderCooldownMs,
        async refreshCredentials(account) {
            const doReq = (req) => transport.requestJson(account, req);
            const refreshed = await refreshQoderToken(doReq, region, account?.credentials, account?.fingerprint);
            if (!refreshed) {
                return null;
            }
            const claims = decodeQoderJwt(refreshed.accessToken);
            return {
                credentials: {
                    ...account.credentials,
                    accessToken: refreshed.accessToken,
                    refreshToken: refreshed.refreshToken,
                    authKind: refreshed.authKind,
                    ...(refreshed.personalToken ? { personalToken: refreshed.personalToken } : {}),
                    ...(claims.userId && !account.credentials?.userId ? { userId: claims.userId } : {}),
                    expiresAt: refreshed.expiresAt,
                    refreshedAt: Date.now(),
                    ...(refreshed.refreshTokenExpiresAt !== undefined
                        ? { refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt }
                        : {}),
                },
                expiresAt: refreshed.expiresAt,
            };
        },
        async syncModels(account) {
            const token = await ensureUsableToken(account);
            if (!token) {
                throw new Error(`账号缺少 ${cfg.name} Access Token`);
            }
            const gwBase = getQoderGatewayBaseUrl(account, cfg);
            const url = `${gwBase}/api/v3/model/list?categories=${encodeURIComponent(QODER_SESSION_TYPE)}`;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url,
                headers: buildQoderGatewayHeaders(region, url, token, { accept: 'application/json' }),
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300) {
                const msg = res.data?.message || res.data?.errorMessage || `HTTP ${res.status}`;
                throw new Error(`同步 ${cfg.name} 模型目录失败: ${msg}`);
            }
            const parsed = parseQoderCatalogResponse(region, res.data);
            const effective = parsed.length > 0 ? parsed : QODER_DEFAULT_MODELS;
            const syncedAt = Date.now();
            return effective.map((m) => ({
                modelId: m.id,
                upstreamId: m.id,
                displayName: `${m.name} (${cfg.shortName})`,
                aliases: [`${cfg.id}/${m.id}`],
                capabilities: {
                    chat: true,
                    reasoning: m.supportsReasoning,
                    vision: m.supportsImages,
                    tools: true,
                    ...(m.credits ? { credits: m.credits } : {}),
                    ...(m.reasoningEfforts ? { reasoningEfforts: m.reasoningEfforts } : {}),
                    ...(m.maxInputTokens ? { maxInputTokens: m.maxInputTokens } : {}),
                    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
                    syncedAt,
                },
            }));
        },
        async executeActivity(activityId, account) {
            let token;
            try {
                token = await ensureUsableToken(account);
            }
            catch (err) {
                return { success: false, message: err?.message || `缺少 ${cfg.name} 凭证` };
            }
            if (!token) {
                return { success: false, message: `账号缺少 ${cfg.name} Access Token` };
            }
            const doReq = (req) => transport.requestJson(account, req);

            if (activityId === 'checkin') {
                return claimQoderDailyCheckin(transport, account, region, token, typeof this?.refreshCredentials === 'function' ? this.refreshCredentials : null);
            }
            if (activityId === 'user_profile') {
                const infoRes = await fetchQoderUserInfo(doReq, region, token);
                if (!infoRes.ok) {
                    const cls = classifyQoderUpstreamError(infoRes.status, infoRes.raw);
                    return {
                        success: false,
                        message: cls === 'token_expired'
                            ? `${cfg.name} 登录态已过期 (HTTP ${infoRes.status})，请刷新令牌或重新登录`
                            : `查询用户信息失败 (HTTP ${infoRes.status})`,
                    };
                }
                const p = infoRes.profile;
                const label = p?.email || p?.nickName || p?.name || p?.uid || '已通过';
                return {
                    success: true,
                    message: `登录态有效：${label}${p?.uid ? ` (UID: ${p.uid})` : ''}${p?.organizationName ? ` · 组织: ${p.organizationName}` : ''}`,
                    rewardSummary: '登录态有效',
                    data: {
                        profile: p,
                        items: [
                            { name: '账号身份校验', passed: true, status: '有效', detail: `UID ${p?.uid || '—'}` },
                            { name: '账号资料', passed: Boolean(p?.email || p?.name || p?.nickName), status: String(label), detail: p?.organizationName || p?.userType || 'userinfo 通过' },
                        ],
                    },
                };
            }

            if (activityId === 'get_balance') {
                const items = [];
                const gwBase = getQoderGatewayBaseUrl(account, cfg);
                const modelUrl = `${gwBase}/api/v3/model/list?categories=${encodeURIComponent(QODER_SESSION_TYPE)}`;
                const [infoRes, modelRes] = await Promise.all([
                    fetchQoderUserInfo(doReq, region, token),
                    doReq({
                        method: 'GET',
                        url: modelUrl,
                        headers: buildQoderGatewayHeaders(region, modelUrl, token, { accept: 'application/json' }),
                        timeoutMs: 15_000,
                    }).catch(() => ({ status: 0, data: null })),
                ]);
                if (modelRes.status === 401 || infoRes.status === 401) {
                    return {
                        success: false,
                        message: `${cfg.name} 登录态已过期 (401)，请点击「刷新凭证」或重新登录`,
                    };
                }
                const p = infoRes.profile;
                if (p) {
                    items.push({
                        name: '账号资料',
                        passed: true,
                        status: p.email || p.nickName || p.name || p.uid,
                        detail: `UID ${p.uid || '—'}${p.organizationName ? ` · ${p.organizationName}` : ''}`,
                    });
                }
                const catalog = modelRes.status >= 200 && modelRes.status < 300
                    ? parseQoderCatalogResponse(region, modelRes.data)
                    : [];
                const rawList = Array.isArray(modelRes.data?.qcode)
                    ? modelRes.data.qcode
                    : Array.isArray(modelRes.data?.data?.qcode)
                        ? modelRes.data.data.qcode
                        : Array.isArray(modelRes.data?.models)
                            ? modelRes.data.models
                            : [];
                const discoveredCount = rawList.length;
                const gatewayOk = modelRes.status >= 200 && modelRes.status < 300;
                const modelStatusText = !gatewayOk
                    ? `HTTP ${modelRes.status || '未知'}`
                    : catalog.length > 0
                        ? `${catalog.length} 个模型可用`
                        : discoveredCount > 0
                            ? `已发现 ${discoveredCount} 个模型（当前额度/套餐暂未启用）`
                            : `${QODER_DEFAULT_MODELS.length} 个默认模型`;
                items.push({
                    name: 'qsvr 网关推理通道',
                    passed: gatewayOk,
                    status: modelStatusText,
                    detail: cfg.gatewayBaseUrl,
                });

                // Best-effort quota & plan probe (filters 9999-12-31 sentinel & never confuses JWT expiry with credit expiry)
                const qSnap = await fetchQoderQuotaSnapshot(doReq, region, token);
                const { planName, total, used, remain, nearestExpiryAt } = qSnap;
                const ok = gatewayOk || infoRes.ok;
                const rewardSummary = remain !== null
                    ? `${remain} 额度`
                    : gatewayOk
                        ? (catalog.length > 0 ? `${catalog.length} 模型就绪` : (discoveredCount > 0 ? `${discoveredCount} 模型待额度启用` : '凭证有效'))
                        : '凭证有效';
                const modelSummaryTail = catalog.length > 0
                    ? ` (${catalog.length} 个可用模型)`
                    : discoveredCount > 0
                        ? ` (已发现 ${discoveredCount} 个模型，当前额度下均未启用)`
                        : '';
                return {
                    success: ok,
                    message: ok
                        ? `${cfg.name} 通道可用${planName ? ` · 套餐: ${planName}` : ''}${remain !== null ? ` · 剩余额度: ${remain}` : ''}${modelSummaryTail}`
                        : `${cfg.name} 探测异常: model/list HTTP ${modelRes.status}`,
                    rewardSummary,
                    quotaUpdate: qSnap.quotaUpdate ?? {
                        remainKnown: false,
                        ...(planName ? { planName } : {}),
                        nearestExpiryAt,
                        updatedAt: Date.now(),
                    },
                    data: { profile: p, modelsCount: catalog.length, discoveredModelsCount: discoveredCount, planName, remain, total, used, items },
                };
            }

            return { success: false, message: `${cfg.name} 不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            let token;
            try {
                token = await ensureUsableToken(account);
            } catch {
                return {};
            }
            if (!token) return {};
            const effRegion = region === 'intl' ? 'intl' : 'cn';
            const base = QODER_SASH_OPENAPI[effRegion] || QODER_SASH_OPENAPI.cn;
            try {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${base}${QODER_CAMPAIGNS_PATH}?forceRefresh=true`,
                    headers: buildQoderSashHeaders(token, effRegion),
                    timeoutMs: 12_000,
                });
                if (res.status < 200 || res.status >= 300) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: res.status === 401 || res.status === 403 ? '凭证已失效' : `探测失败(${res.status})`,
                            detail: `HTTP ${res.status}`,
                            checkedAt: Date.now(),
                        },
                    };
                }
                const campaigns = Array.isArray(res.data?.campaigns) ? res.data.campaigns : [];
                const claimable = campaigns.filter((c) => c?.actionType === 'CLAIM_BENEFIT' && c?.claimStatus === 'CLAIMABLE');
                const claimed = campaigns.some((c) => c?.actionType === 'CLAIM_BENEFIT' && c?.claimStatus === 'CLAIMED');
                if (claimable.length > 0) {
                    const totalAmt = claimable.reduce((s, c) => s + (Number(c?.benefit?.amount ?? 100) || 100), 0);
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'claimable',
                            label: `可领取 ${claimable.length} 项 (+${totalAmt})`,
                            detail: `检测到 ${claimable.length} 个可领取 CLAIM_BENEFIT 活动`,
                            rewardHint: `+${totalAmt} credits`,
                            checkedAt: Date.now(),
                        },
                    };
                }
                if (claimed) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'completed',
                            label: '今日已领取',
                            detail: '今日 CLAIM_BENEFIT 活动奖励已领取',
                            checkedAt: Date.now(),
                        },
                    };
                }
                return {
                    checkin: {
                        activityId: 'checkin',
                        status: 'ineligible',
                        label: '无可用签到活动',
                        detail: `上游返回 ${campaigns.length} 条活动，当前账号暂无 CLAIM_BENEFIT 领取资格`,
                        checkedAt: Date.now(),
                    },
                };
            } catch (err) {
                return {
                    checkin: {
                        activityId: 'checkin',
                        status: 'error',
                        label: '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    },
                };
            }
        },
    };
}
