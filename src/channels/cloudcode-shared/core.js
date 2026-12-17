// Shared Google Cloud Code Assist (cloudcode-pa v1internal) protocol core.
// Used by the `gemini` (Gemini CLI) and `antigravity` (agy / Antigravity CLI) pods.
// Reference: google-gemini/gemini-cli core/src/code_assist + antigravity CLI 1.5.32 strings.
// No token/cookie values are ever logged.

import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { openAiChatToGeminiBody } from '../opencode/index.js';
import { cloudCodeOAuthClient } from './oauth-defaults.js';

export const CLOUDCODE_ENDPOINT = 'https://cloudcode-pa.googleapis.com';
export const CLOUDCODE_DAILY_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const CLOUDCODE_ALLOWED_HOSTS = new Set([
    'cloudcode-pa.googleapis.com',
    'daily-cloudcode-pa.googleapis.com',
]);

function strVal(...xs) {
    for (const x of xs) {
        if (typeof x === 'string' && x.trim())
            return x.trim();
    }
    return '';
}

export function cloudCodeVersion(profile) {
    return profile === 'antigravity'
        ? getDynamicClientVersion('antigravity', '1.5.32')
        : getDynamicClientVersion('geminiCli', '0.74.0');
}

export function resolveCloudCodeEndpoint(credentials = {}, profile = 'gemini') {
    const raw = strVal(credentials.endpoint, credentials.baseUrl, credentials.base_url);
    if (!raw)
        return profile === 'antigravity' ? CLOUDCODE_DAILY_ENDPOINT : CLOUDCODE_ENDPOINT;
    try {
        const u = new URL(raw);
        if (process.env.NODE_ENV === 'test' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
            return raw.replace(/\/+$/, '');
        if (u.protocol !== 'https:')
            return CLOUDCODE_ENDPOINT;
        if (!CLOUDCODE_ALLOWED_HOSTS.has(u.hostname.toLowerCase()))
            return CLOUDCODE_ENDPOINT;
        return raw.replace(/\/+$/, '');
    }
    catch {
        return CLOUDCODE_ENDPOINT;
    }
}

/** Token endpoint override (test-only localhost or explicit creds.tokenUrl; https only outside tests). */
export function resolveGoogleTokenUrl(credentials = {}) {
    const raw = strVal(credentials.tokenUrl, credentials.token_url);
    if (!raw)
        return GOOGLE_TOKEN_URL;
    try {
        const u = new URL(raw);
        if (process.env.NODE_ENV === 'test' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
            return raw;
        if (u.protocol !== 'https:')
            return GOOGLE_TOKEN_URL;
        if (u.hostname.toLowerCase() === 'oauth2.googleapis.com')
            return raw;
        return GOOGLE_TOKEN_URL;
    }
    catch {
        return GOOGLE_TOKEN_URL;
    }
}

export function decodeGoogleJwt(token) {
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

function normalizeExpiresAt(value) {
    if (value == null || value === '')
        return 0;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0)
        return value < 1e11 ? Math.trunc(value * 1000) : Math.trunc(value);
    const s = String(value).trim();
    if (!s)
        return 0;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n < 1e11 ? n * 1000 : n;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Accepts:
 *  - Gemini CLI ~/.gemini/oauth_creds.json: { access_token, refresh_token, id_token, expiry_date, email, scope }
 *  - Antigravity ~/.gemini/antigravity-cli/antigravity-oauth-token: { token: { access_token, refresh_token, expiry, expires_in }, id_token_email }
 *  - Generic { accessToken, refreshToken, idToken, projectId, clientId, clientSecret }
 *  - A plain refresh token string
 */
export function parseCloudCodeAuthInput(raw, profile = 'gemini') {
    let obj = {};
    if (typeof raw === 'string') {
        const t = raw.trim();
        if (!t)
            throw new Error('Google 凭据不能为空');
        if (t.startsWith('{')) {
            try {
                obj = JSON.parse(t);
            }
            catch {
                throw new Error('Google OAuth 凭据 JSON 格式无效');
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
                throw new Error('Google OAuth 凭据 JSON 格式无效，请粘贴 oauth_creds.json / antigravity-oauth-token 或 refresh_token');
            }
        }
    }
    else {
        throw new Error('Google 凭据必须为 JSON 或 refresh_token 字符串');
    }
    const token = obj.token && typeof obj.token === 'object' ? obj.token : {};
    const accessToken = strVal(obj.access_token, obj.accessToken, token.access_token, token.accessToken).replace(/^Bearer\s+/i, '');
    const refreshToken = strVal(obj.refresh_token, obj.refreshToken, token.refresh_token, token.refreshToken).replace(/^Bearer\s+/i, '');
    const idToken = strVal(obj.id_token, obj.idToken, token.id_token, token.idToken);
    if (!accessToken && !refreshToken)
        throw new Error('Google 账号必须提供 access_token 或 refresh_token');
    const idPayload = decodeGoogleJwt(idToken);
    const accessPayload = decodeGoogleJwt(accessToken);
    const email = strVal(obj.email, obj.id_token_email, idPayload.email, obj.google_account);
    const expiresAt = normalizeExpiresAt(obj.expiry_date)
        || normalizeExpiresAt(token.expires_in ? Date.now() + Number(token.expires_in) * 1000 : 0)
        || normalizeExpiresAt(token.expiry)
        || normalizeExpiresAt(accessPayload.exp ? Number(accessPayload.exp) * 1000 : 0);
    const credentials = {
        accessToken: accessToken || '',
        refreshToken: refreshToken || '',
        ...(idToken ? { idToken } : {}),
        ...(email ? { email } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(strVal(obj.projectId, obj.project_id, obj.cloudaicompanionProject) ? { projectId: strVal(obj.projectId, obj.project_id, obj.cloudaicompanionProject) } : {}),
        ...(strVal(obj.clientId, obj.client_id, obj.oauthClientId) ? { clientId: strVal(obj.clientId, obj.client_id, obj.oauthClientId) } : {}),
        ...(strVal(obj.clientSecret, obj.client_secret, obj.oauthClientSecret) ? { clientSecret: strVal(obj.clientSecret, obj.client_secret, obj.oauthClientSecret) } : {}),
        ...(strVal(obj.tier, obj.tierId, obj.userTier) ? { tier: strVal(obj.tier, obj.tierId, obj.userTier) } : {}),
        ...(strVal(obj.tierName, obj.tier_name) ? { tierName: strVal(obj.tierName, obj.tier_name) } : {}),
        ...(strVal(obj.endpoint, obj.baseUrl, obj.base_url) ? { endpoint: strVal(obj.endpoint, obj.baseUrl, obj.base_url) } : {}),
        ...(strVal(obj.tokenUrl, obj.token_url) ? { tokenUrl: strVal(obj.tokenUrl, obj.token_url) } : {}),
    };
    return { credentials };
}

export function buildCloudCodeTokenCredentials(input = {}, profile = 'gemini') {
    const raw = input.sessionJson || input.credentialsJson || input.oauthJson || input.credentials || input.refreshToken || input.accessToken || '';
    const parsed = parseCloudCodeAuthInput(raw, profile);
    for (const [k, v] of Object.entries({
        accessToken: input.accessToken,
        refreshToken: input.refreshToken,
        idToken: input.idToken,
        projectId: input.projectId,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        email: input.email,
        endpoint: input.endpoint,
        tokenUrl: input.tokenUrl,
    })) {
        if (typeof v === 'string' && v.trim() && !parsed.credentials[k])
            parsed.credentials[k] = v.trim();
    }
    return { credentials: parsed.credentials, email: parsed.credentials.email || null };
}

export function buildCloudCodeUserAgent(profile, model = '') {
    const version = cloudCodeVersion(profile);
    if (profile === 'antigravity')
        return `antigravity/${version} (linux; x64)`;
    return `GeminiCLI/${version}/${String(model || 'gemini')} (linux; x64; terminal)`;
}

export function buildCloudCodeHeaders(creds = {}, profile = 'gemini', model = '', accept = 'application/json') {
    return {
        Authorization: `Bearer ${strVal(creds.accessToken, creds.access_token)}`,
        'Content-Type': 'application/json',
        Accept: accept,
        'User-Agent': buildCloudCodeUserAgent(profile, model),
    };
}

/** Build the cloudcode v1internal envelope around a canonical OpenAI chat body. */
export function buildCloudCodeBody(chatBody, opts = {}) {
    const model = String(opts.model || chatBody?.model || '').trim();
    const gem = openAiChatToGeminiBody(chatBody, model);
    return {
        model,
        ...(opts.projectId ? { project: opts.projectId } : {}),
        user_prompt_id: crypto.randomUUID(),
        request: {
            ...gem,
            session_id: opts.sessionId || crypto.randomUUID(),
        },
    };
}

export async function refreshCloudCodeCredentials(transport, account, profile = 'gemini') {
    const creds = account?.credentials || {};
    const refreshToken = strVal(creds.refreshToken, creds.refresh_token);
    if (!refreshToken)
        throw new Error('Google 账号缺少 refresh_token，无法续期');
    const client = cloudCodeOAuthClient(profile, creds);
    const form = new URLSearchParams({
        client_id: client.id,
        client_secret: client.secret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    }).toString();
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: resolveGoogleTokenUrl(creds),
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': buildCloudCodeUserAgent(profile, ''),
        },
        body: form,
        timeoutMs: 30_000,
    });
    const data = res.data || {};
    if (res.status < 200 || res.status >= 300) {
        const errText = strVal(data.error_description, data.error, res.rawText).slice(0, 240);
        const err = new Error(`Google 令牌刷新失败 (HTTP ${res.status}): ${errText}`);
        err.status = res.status;
        err.body = data;
        throw err;
    }
    const accessToken = strVal(data.access_token, data.accessToken);
    if (!accessToken)
        throw new Error('Google 令牌刷新响应缺少 access_token');
    const expiresIn = Number(data.expires_in) || 3599;
    return {
        credentials: {
            ...creds,
            accessToken,
            ...(data.refresh_token ? { refreshToken: String(data.refresh_token) } : {}),
            ...(data.id_token ? { idToken: String(data.id_token) } : {}),
            expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
        },
    };
}

async function cloudCodePost(transport, account, profile, methodName, body, opts = {}) {
    const creds = account?.credentials || {};
    const base = resolveCloudCodeEndpoint(creds, profile);
    const url = `${base}/v1internal:${methodName}${opts.query || ''}`;
    const headers = buildCloudCodeHeaders(creds, profile, body?.model || '', opts.stream ? 'text/event-stream' : 'application/json');
    if (opts.stream)
        return transport.requestStream(account, { method: 'POST', url, headers, body, headerTimeoutMs: 60_000 });
    return transport.requestJson(account, { method: 'POST', url, headers, body, timeoutMs: opts.timeoutMs || 30_000 });
}

async function cloudCodeGet(transport, account, profile, path) {
    const creds = account?.credentials || {};
    const base = resolveCloudCodeEndpoint(creds, profile);
    return transport.requestJson(account, {
        method: 'GET',
        url: `${base}/v1internal/${path}`,
        headers: { ...buildCloudCodeHeaders(creds, profile, ''), Accept: 'application/json' },
        timeoutMs: 30_000,
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Load Code Assist tier + project, onboarding a free-tier account when needed. */
export async function loadCloudCodeAssist(transport, account, profile = 'gemini') {
    const creds = account?.credentials || {};
    const metadata = {
        ideType: 'IDE_UNSPECIFIED',
        platform: 'LINUX_AMD64',
        pluginType: 'GEMINI',
        ...(creds.projectId ? { duetProject: creds.projectId } : {}),
    };
    let res = await cloudCodePost(transport, account, profile, 'loadCodeAssist', {
        ...(creds.projectId ? { cloudaicompanionProject: creds.projectId } : {}),
        metadata,
    });
    if (res.status === 401 && creds.refreshToken)
        throw Object.assign(new Error('token_expired'), { status: 401 });
    if (res.status < 200 || res.status >= 300)
        throw new Error(`loadCodeAssist 失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
    const data = res.data || {};
    let projectId = strVal(data.cloudaicompanionProject, creds.projectId);
    let tier = strVal(data.paidTier?.id, data.currentTier?.id, creds.tier);
    let tierName = strVal(data.paidTier?.name, data.currentTier?.name);
    if (!data.currentTier && Array.isArray(data.allowedTiers) && data.allowedTiers.length > 0) {
        const onboardTier = data.allowedTiers.find((t) => t?.isDefault) || data.allowedTiers[0];
        const tierId = strVal(onboardTier?.id, 'free-tier');
        const onboardBody = {
            tierId,
            ...(tierId === 'free-tier' ? {} : { cloudaicompanionProject: creds.projectId || undefined }),
            metadata,
        };
        let lro = await cloudCodePost(transport, account, profile, 'onboardUser', onboardBody);
        if (lro.status >= 200 && lro.status < 300) {
            let lroData = lro.data || {};
            let attempts = 0;
            while (!lroData.done && lroData.name && attempts < 6) {
                await sleep(2000);
                const poll = await cloudCodeGet(transport, account, profile, String(lroData.name).replace(/^\/+/, ''));
                if (poll.status >= 200 && poll.status < 300) {
                    lroData = poll.data || {};
                    attempts++;
                }
                else {
                    break;
                }
            }
            const proj = lroData.response?.cloudaicompanionProject;
            projectId = strVal(typeof proj === 'string' ? proj : proj?.id, projectId);
            tier = strVal(lroData.response?.tier?.id, tier);
            tierName = strVal(lroData.response?.tier?.name, tierName);
        }
    }
    return { projectId, tier, tierName, raw: data };
}

/** Ensure access token freshness + project id; returns updated credentials or null. */
export async function ensureCloudCodeReady(transport, account, profile = 'gemini') {
    const creds = account?.credentials || {};
    const refreshToken = strVal(creds.refreshToken, creds.refresh_token);
    const accessToken = strVal(creds.accessToken, creds.access_token);
    const expRaw = Number(creds.expiresAt || creds.expires_at || 0);
    const accessPayload = accessToken ? decodeGoogleJwt(accessToken) : {};
    const exp = expRaw > 0 ? (expRaw < 1e11 ? expRaw * 1000 : expRaw) : Number(accessPayload.exp || 0) * 1000;
    let next = { ...creds };
    let changed = false;
    if (refreshToken && (!accessToken || (exp > 0 && exp - Date.now() < 5 * 60_000))) {
        const refreshed = await refreshCloudCodeCredentials(transport, { ...account, credentials: next }, profile);
        next = refreshed.credentials;
        changed = true;
    }
    if (!next.projectId) {
        const assist = await loadCloudCodeAssist(transport, { ...account, credentials: next }, profile);
        if (assist.projectId) {
            next.projectId = assist.projectId;
            changed = true;
        }
        if (assist.tier) {
            next.tier = assist.tier;
            changed = true;
        }
        if (assist.tierName) {
            next.tierName = assist.tierName;
            changed = true;
        }
    }
    return changed ? next : null;
}

export async function fetchCloudCodeQuota(transport, account, profile = 'gemini') {
    const creds = account?.credentials || {};
    const run = () => cloudCodePost(transport, account, profile, 'retrieveUserQuota', { project: creds.projectId || '' });
    let res = await run();
    if (res.status === 401 && creds.refreshToken) {
        const refreshed = await refreshCloudCodeCredentials(transport, account, profile);
        const nextAccount = { ...account, credentials: refreshed.credentials };
        res = await cloudCodePost(transport, nextAccount, profile, 'retrieveUserQuota', { project: refreshed.credentials.projectId || creds.projectId || '' });
        if (res.status >= 200 && res.status < 300)
            return { data: res.data, updatedCredentials: refreshed.credentials };
    }
    if (res.status < 200 || res.status >= 300)
        throw new Error(`retrieveUserQuota 失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
    return { data: res.data };
}

export function buildQuotaUpdateFromBuckets(buckets, planName = '') {
    const list = Array.isArray(buckets) ? buckets : [];
    let minFraction = null;
    const packages = [];
    for (const b of list) {
        if (!b || typeof b !== 'object')
            continue;
        const f = Number(b.remainingFraction);
        if (Number.isFinite(f)) {
            const v = Math.max(0, Math.min(1, f));
            minFraction = minFraction == null ? v : Math.min(minFraction, v);
            packages.push({
                name: String(b.modelId || b.tokenType || 'quota'),
                remain: Math.round(v * 100),
                total: 100,
                ...(b.resetTime ? { expiryAt: normalizeExpiresAt(b.resetTime) || undefined } : {}),
            });
        }
    }
    const remain = minFraction == null ? null : Math.round(minFraction * 100);
    return {
        planName: planName || 'Google Cloud Code',
        remainKnown: remain != null,
        remain,
        total: remain != null ? 100 : null,
        used: remain != null ? 100 - remain : null,
        packages,
    };
}

export function classifyCloudCodeError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?token|token.*(?:expired|invalid)|unauthorized_client/.test(lower))
        return 'token_expired';
    if (/resource_exhausted|quota|rate.?limit|usage.?limit|exhausted/.test(lower) || status === 429)
        return 'quota_limited';
    if (status === 529 || /concurrency|too many concurrent|too many requests/.test(lower))
        return 'concurrency_limited';
    if (/permission_denied|access.*denied|forbidden/.test(lower) || status === 403)
        return 'fatal';
    if (/safety|blocked|prohibited_content|recitation|content.?filter|policy/.test(lower))
        return 'content_blocked';
    if (isContextLengthError(status, lower) || /context.?length|too many tokens|input is too long/.test(lower))
        return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422)
        return 'fatal';
    if (status >= 500)
        return 'upstream_error';
    return 'transient';
}

export function cloudCodeCooldownMs(status, body, headers) {
    const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
    if (parsed != null)
        return Math.min(parsed, 24 * 3600_000);
    return status === 429 ? 30 * 60_000 : 60_000;
}

export function cloudCodeSessionKey(req, account, profile) {
    return `${profile}:${account?.id || ''}:${req?.stickyKey || req?.model || ''}`;
}
