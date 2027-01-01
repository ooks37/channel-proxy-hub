// OpenAI Codex (ChatGPT subscription) credential parsing & token refresh.
// Protocol reference: docs/codex-chatgpt-protocol.md (Codex CLI 0.169.0).
// Only field names/formats are implemented here — no tokens are ever logged.

import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_DEFAULT_ENDPOINT = 'https://chatgpt.com/backend-api/codex';
const CODEX_SCOPE = 'openid profile email offline_access api.connectors.read api.connectors.invoke';
export { CODEX_SCOPE };

const CODEX_ALLOWED_HOSTS = new Set(['chatgpt.com', 'chat.openai.com', 'api.openai.com']);
const DEFAULT_UA_OS = 'Mac OS 15.5.0';
const DEFAULT_UA_ARCH = 'arm64';
const DEFAULT_UA_TERMINAL = 'iTerm.app/3.5.14';

function strVal(...xs) {
    for (const x of xs) {
        if (typeof x === 'string' && x.trim())
            return x.trim();
    }
    return '';
}

export function codexClientVersion() {
    return getDynamicClientVersion('codex', '0.180.0') || '0.180.0';
}

export function decodeCodexJwt(token) {
    const raw = String(token || '').trim();
    if (!raw || raw.split('.').length < 2)
        return {};
    try {
        return JSON.parse(Buffer.from(raw.split('.')[1], 'base64url').toString('utf-8'));
    }
    catch {
        return {};
    }
}

function authClaims(payload) {
    const a = payload?.['https://api.openai.com/auth'];
    return a && typeof a === 'object' ? a : {};
}

export function deriveCodexIdentity(tokens = {}) {
    const idPayload = decodeCodexJwt(tokens.idToken || tokens.id_token);
    const accessPayload = decodeCodexJwt(tokens.accessToken || tokens.access_token);
    const idAuth = authClaims(idPayload);
    const accessAuth = authClaims(accessPayload);
    const profile = idPayload?.['https://api.openai.com/profile'];
    const expiresAt = Number(accessPayload?.exp) > 0
        ? Math.trunc(Number(accessPayload.exp) * 1000)
        : Number(tokens.expiresAt || 0) || 0;
    return {
        accountId: strVal(tokens.accountId, tokens.account_id, idAuth.chatgpt_account_id, accessAuth.chatgpt_account_id),
        chatgptUserId: strVal(idAuth.chatgpt_user_id, idAuth.user_id, accessAuth.chatgpt_account_user_id),
        planType: strVal(idAuth.chatgpt_plan_type),
        email: strVal(profile?.email, idPayload?.email, tokens.email),
        expiresAt,
    };
}

function newInstallationId() {
    return crypto.randomUUID();
}

/**
 * Accepts:
 *  - Codex CLI auth.json (whole file or string): { auth_mode, tokens: { id_token, access_token, refresh_token, account_id }, last_refresh }
 *  - A plain refresh token string
 *  - A normalized credentials object { accessToken, refreshToken, idToken, accountId, ... }
 */
export function parseCodexAuthInput(raw) {
    let obj = {};
    if (typeof raw === 'string') {
        const t = raw.trim();
        if (!t)
            throw new Error('Codex 凭据不能为空');
        if (t.startsWith('{')) {
            try {
                obj = JSON.parse(t);
            }
            catch {
                throw new Error('Codex auth.json 格式无效');
            }
        }
        else {
            obj = { refreshToken: t.replace(/^Bearer\s+/i, '') };
        }
    }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        obj = { ...raw };
        const nestedJson = strVal(raw.sessionJson, raw.session_json, raw.credentialsJson, raw.credentials_json);
        if (nestedJson) {
            try {
                const parsed = JSON.parse(nestedJson);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    throw new Error('not an object');
                obj = { ...parsed, ...obj };
                delete obj.sessionJson;
                delete obj.session_json;
                delete obj.credentialsJson;
                delete obj.credentials_json;
            }
            catch {
                throw new Error('Codex auth.json 格式无效，请粘贴完整 auth.json 或 refresh_token');
            }
        }
    }
    else {
        throw new Error('Codex 凭据必须为 auth.json 或 refresh_token 字符串');
    }
    const tokens = obj.tokens && typeof obj.tokens === 'object' ? obj.tokens : {};
    const accessToken = strVal(tokens.access_token, tokens.accessToken, obj.accessToken, obj.access_token).replace(/^Bearer\s+/i, '');
    const refreshToken = strVal(tokens.refresh_token, tokens.refreshToken, obj.refreshToken, obj.refresh_token).replace(/^Bearer\s+/i, '');
    const idToken = strVal(tokens.id_token, tokens.idToken, obj.idToken, obj.id_token);
    const accountId = strVal(tokens.account_id, tokens.accountId, obj.accountId, obj.account_id);
    if (!accessToken && !refreshToken)
        throw new Error('Codex 账号必须提供 access_token 或 refresh_token');
    const identity = deriveCodexIdentity({ accessToken, refreshToken, idToken, accountId, expiresAt: obj.expiresAt });
    const lastRefreshRaw = obj.last_refresh || obj.lastRefresh;
    const lastRefresh = Number.isFinite(Date.parse(String(lastRefreshRaw || '')))
        ? Date.parse(String(lastRefreshRaw))
        : Number(obj.lastRefresh || obj.last_refresh_ms || 0) || 0;
    const credentials = {
        accessToken: accessToken || '',
        refreshToken: refreshToken || '',
        ...(idToken ? { idToken } : {}),
        ...(identity.accountId ? { accountId: identity.accountId } : {}),
        ...(identity.chatgptUserId ? { chatgptUserId: identity.chatgptUserId } : {}),
        ...(identity.planType ? { planType: identity.planType } : {}),
        ...(identity.email ? { email: identity.email } : {}),
        ...(identity.expiresAt ? { expiresAt: identity.expiresAt } : {}),
        ...(lastRefresh ? { lastRefresh } : {}),
        ...(strVal(obj.endpoint, obj.baseUrl, obj.base_url) ? { endpoint: strVal(obj.endpoint, obj.baseUrl, obj.base_url) } : {}),
        ...(strVal(obj.tokenUrl, obj.token_url) ? { tokenUrl: strVal(obj.tokenUrl, obj.token_url) } : {}),
        installationId: strVal(obj.installationId, obj.installation_id) || newInstallationId(),
        uaOs: strVal(obj.uaOs, obj.ua_os) || DEFAULT_UA_OS,
        uaArch: strVal(obj.uaArch, obj.ua_arch) || DEFAULT_UA_ARCH,
        uaTerminal: strVal(obj.uaTerminal, obj.ua_terminal) || DEFAULT_UA_TERMINAL,
    };
    return { credentials };
}

export function buildCodexTokenCredentials(input = {}) {
    const raw = input.sessionJson || input.credentialsJson || input.authJson || input.credentials || input.refreshToken || input.accessToken || '';
    const parsed = parseCodexAuthInput(raw);
    const overrides = {
        accountId: input.accountId,
        email: input.email,
        accessToken: input.accessToken,
        refreshToken: input.refreshToken,
        idToken: input.idToken,
        endpoint: input.endpoint,
    };
    for (const [k, v] of Object.entries(overrides)) {
        if (typeof v === 'string' && v.trim() && !parsed.credentials[k])
            parsed.credentials[k] = v.trim();
    }
    return { credentials: parsed.credentials, email: parsed.credentials.email || null };
}

export function buildCodexUserAgent(creds = {}) {
    const os = strVal(creds.uaOs, creds.ua_os) || DEFAULT_UA_OS;
    const arch = strVal(creds.uaArch, creds.ua_arch) || DEFAULT_UA_ARCH;
    const term = strVal(creds.uaTerminal, creds.ua_terminal) || DEFAULT_UA_TERMINAL;
    return `codex_cli_rs/${codexClientVersion()} (${os}; ${arch}) ${term}`;
}

export function resolveCodexEndpoint(credentials = {}) {
    const raw = strVal(credentials.endpoint, credentials.baseUrl, credentials.base_url);
    if (!raw)
        return CODEX_DEFAULT_ENDPOINT;
    try {
        const u = new URL(raw);
        if (process.env.NODE_ENV === 'test' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
            return raw.replace(/\/+$/, '');
        if (u.protocol !== 'https:')
            return CODEX_DEFAULT_ENDPOINT;
        if (!CODEX_ALLOWED_HOSTS.has(u.hostname.toLowerCase()))
            return CODEX_DEFAULT_ENDPOINT;
        return raw.replace(/\/+$/, '');
    }
    catch {
        return CODEX_DEFAULT_ENDPOINT;
    }
}

/** Token endpoint override (test-only localhost or explicit creds.tokenUrl; https only outside tests). */
export function resolveCodexTokenUrl(credentials = {}) {
    const raw = strVal(credentials.tokenUrl, credentials.token_url);
    if (!raw)
        return CODEX_TOKEN_URL;
    try {
        const u = new URL(raw);
        if (process.env.NODE_ENV === 'test' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
            return raw;
        if (u.protocol !== 'https:')
            return CODEX_TOKEN_URL;
        if (u.hostname.toLowerCase() === 'auth.openai.com')
            return raw;
        return CODEX_TOKEN_URL;
    }
    catch {
        return CODEX_TOKEN_URL;
    }
}

export function buildCodexHeaders(creds = {}, accessToken = '', extra = {}) {
    const token = strVal(accessToken, creds.accessToken);
    return {
        Authorization: `Bearer ${token}`,
        'chatgpt-account-id': strVal(creds.accountId),
        originator: 'codex_cli_rs',
        'User-Agent': buildCodexUserAgent(creds),
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        ...extra,
    };
}

/**
 * Refresh Codex OAuth credentials. The refresh token rotates — the caller MUST
 * persist the returned credentials atomically (refreshMutex in the gateway).
 */
export async function refreshCodexCredentials(transport, account, reason = 'scheduled') {
    const creds = account?.credentials || {};
    const refreshToken = strVal(creds.refreshToken, creds.refresh_token);
    if (!refreshToken)
        throw new Error('Codex 账号缺少 refresh_token，无法续期');
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: resolveCodexTokenUrl(creds),
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': buildCodexUserAgent(creds),
            originator: 'codex_cli_rs',
            Accept: 'application/json',
        },
        body: {
            grant_type: 'refresh_token',
            client_id: CODEX_OAUTH_CLIENT_ID,
            refresh_token: refreshToken,
            refresh_reason: reason,
        },
        timeoutMs: 45_000,
    });
    const data = res.data || {};
    if (res.status < 200 || res.status >= 300) {
        const errText = strVal(data.error_description, data.error, res.rawText).slice(0, 240);
        const err = new Error(`Codex 令牌刷新失败 (HTTP ${res.status}): ${errText}`);
        err.status = res.status;
        err.body = data;
        throw err;
    }
    const accessToken = strVal(data.access_token, data.accessToken) || strVal(creds.accessToken);
    if (!accessToken)
        throw new Error('Codex 令牌刷新响应缺少 access_token');
    const nextRefresh = strVal(data.refresh_token, data.refreshToken) || refreshToken;
    const idToken = strVal(data.id_token, data.idToken) || strVal(creds.idToken);
    const identity = deriveCodexIdentity({ accessToken, idToken, refreshToken: nextRefresh, accountId: creds.accountId });
    return {
        credentials: {
            ...creds,
            accessToken,
            refreshToken: nextRefresh,
            ...(idToken ? { idToken } : {}),
            ...(identity.accountId ? { accountId: identity.accountId } : {}),
            ...(identity.chatgptUserId ? { chatgptUserId: identity.chatgptUserId } : {}),
            ...(identity.planType ? { planType: identity.planType } : {}),
            ...(identity.email ? { email: identity.email } : {}),
            ...(identity.expiresAt ? { expiresAt: identity.expiresAt } : {}),
            lastRefresh: Date.now(),
            refreshedAt: Date.now(),
        },
    };
}
