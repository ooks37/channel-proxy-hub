import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import {
    signHuaweiRequest,
    toOutboundHuaweiHeaders,
    generateCodeArtsPkcePair,
    generateCodeArtsDpopKeyPair,
    parseJwkObject,
    derivePublicJwk,
    signCodeArtsDpopProof,
    jsUrlEncode,
    formatHuaweiSdkDate,
    sha256Hex,
} from '../codearts/signer.js';

export const OFFICEACE_CLAW_BASE = (process.env.OFFICEACE_CLAW_BASE || 'https://agentarts.cn-southwest-2.myhuaweicloud.com').replace(/\/+$/, '');
export const OFFICEACE_SUBSCRIPTION_BASE = (process.env.OFFICEACE_SUBSCRIPTION_BASE || 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com').replace(/\/+$/, '');
export const OFFICEACE_TOKEN_URL = (process.env.OFFICEACE_TOKEN_URL || 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens').replace(/\/+$/, '');
export const OFFICEACE_OFFICIAL_MAAS_BASE = (process.env.OFFICEACE_OFFICIAL_MAAS_BASE || 'https://api.modelarts-maas.com').replace(/\/+$/, '');
export const OFFICEACE_IAM_PROJECTS_URL = 'https://iam.myhuaweicloud.com/v3/auth/projects';

export const OFFICEACE_CLIENT_ID = 'pdp5_for_agentarts';
export const OFFICEACE_REDIRECT_URI = `${OFFICEACE_CLAW_BASE}/v1/claw/auth/callback`;
export const OFFICEACE_STATE_PATH = '/v1/claw/auth/state';
export const OFFICEACE_CODE_PATH = '/v1/claw/auth/code';
export const OFFICEACE_PERMISSION_PATH = '/v1/claw/client-permission-validate';
export const OFFICEACE_CLIENT_SUBSCRIPTION_PATH = '/v1/claw/client-subscription';
export const OFFICEACE_MODELS_PATH = '/v2/models';
export const OFFICEACE_CHAT_PATH = '/v2/chat/completions';
export const OFFICEACE_SUBSCRIPTION_PATH = '/v1/subscription';
export const OFFICEACE_TOKEN_RATES_PATH = '/v1/model-token-rates';
export const OFFICEACE_BONUS_CLAIM_PATH = '/v1/subscription/bonus/claim';
export const OFFICEACE_PERIOD_ORDER_PATH = '/v1/subscription/period';
export const OFFICEACE_TRIAL_SKU_CODE = 'officeace.personal.package.trial';
export const OFFICEACE_REGION = 'cn-southwest-2';
export const OFFICEACE_SERVICE = 'apic';
export const OFFICEACE_DEFAULT_MODEL = 'deepseek-v4.1';
export const OFFICEACE_DEFAULT_CREDENTIAL_TTL_MS = 110 * 60_000;

export const OFFICEACE_UNAVAILABLE_MODEL_IDS = new Set([
    'deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-bnt',
    'deepseek-v4-pro',
]);

export const OFFICEACE_DEFAULT_MODELS = [
    { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: '果办 GLM-5.3', aliases: ['officeace/glm-5.3'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 200000, maxOutputTokens: 65536 } },
    { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: '果办 GLM-5.2', aliases: ['officeace/glm-5.2'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 200000, maxOutputTokens: 65536 } },
    { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: '果办 GLM-5.1', aliases: ['officeace/glm-5.1'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 200000, maxOutputTokens: 65536 } },
    { modelId: 'deepseek-v4.1', upstreamId: 'deepseek-v4.1', displayName: '果办 DeepSeek-V4.1', aliases: ['officeace/deepseek-v4.1'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 65536 } },
    { modelId: 'deepseek-v4', upstreamId: 'deepseek-v4', displayName: '果办 DeepSeek-V4', aliases: ['officeace/deepseek-v4'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 65536 } },
    { modelId: 'kimi-k2.6', upstreamId: 'kimi-k2.6', displayName: '果办 Kimi-K2.6', aliases: ['officeace/kimi-k2.6'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768 } },
    { modelId: 'qwen3-32b', upstreamId: 'qwen3-32b', displayName: '果办 Qwen3-32B', aliases: ['officeace/qwen3-32b'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 131072, maxOutputTokens: 32768 } },
    { modelId: 'qwen3-30b', upstreamId: 'qwen3-30b', displayName: '果办 Qwen3-30B', aliases: ['officeace/qwen3-30b'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 131072, maxOutputTokens: 32768 } },
    { modelId: 'pangu-2.0-pro', upstreamId: 'pangu-2.0-pro', displayName: '果办 盘古 2.0 Pro', aliases: ['officeace/pangu-2.0-pro'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 131072, maxOutputTokens: 32768 } },
    { modelId: 'pangu-2.0-flash', upstreamId: 'pangu-2.0-flash', displayName: '果办 盘古 2.0 Flash', aliases: ['officeace/pangu-2.0-flash'], capabilities: { chat: true, vision: false, reasoning: false, tools: true, maxInputTokens: 131072, maxOutputTokens: 32768 } },
];
const OFFICEACE_MODEL_CAPS_MAP = new Map(OFFICEACE_DEFAULT_MODELS.map((m) => [m.modelId.toLowerCase(), m.capabilities]));

const refreshInFlight = new Map();
const tokenRatesCache = { at: 0, map: new Map() };
const TOKEN_RATES_TTL_MS = 20 * 60_000;

export function getOfficeAceUserAgent() {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    const major = String(chrome || '159').split('.')[0] || '159';
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function resolveOfficeAceMaasBase(creds = {}) {
    const raw = String(creds.maasBaseUrl || creds.maas_base_url || creds.modelApiUrlBase || creds.endpoint || '').trim();
    if (!raw) return OFFICEACE_OFFICIAL_MAAS_BASE;
    const trimmed = raw.replace(/\/+$/, '');
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function buildOfficeAceBasicAuth(creds = {}) {
    const key = String(creds.modelAppKey || creds.model_app_key || creds.appKey || '').trim();
    const secret = String(creds.modelAppSecret || creds.model_app_secret || creds.appSecret || '').trim();
    if (!key || !secret) return '';
    return 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
}

export function parseOfficeAceTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
        const s = raw.trim();
        if (/^\d+$/.test(s)) {
            const n = Number(s);
            if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
        }
        const t = Date.parse(s);
        if (Number.isFinite(t) && t > 0) return t;
    }
    return null;
}

export function signOfficeAceV11Headers({ method = 'GET', url, accessKey, secretKey, securityToken = '', projectId = '', body = undefined, dateStamp }) {
    const xdate = dateStamp || formatHuaweiSdkDate(new Date());
    const u = new URL(url);
    const upperMethod = String(method || 'GET').toUpperCase();
    const canonicalUri0 = u.pathname
        .split('/')
        .map((seg) => {
            try {
                return jsUrlEncode(decodeURIComponent(seg));
            } catch {
                return jsUrlEncode(seg);
            }
        })
        .join('/');
    const canonicalUri = canonicalUri0.endsWith('/') ? canonicalUri0 : `${canonicalUri0}/`;

    const queryPairs = [];
    u.searchParams.forEach((v, k) => queryPairs.push([k, v]));
    queryPairs.sort(([a], [b]) => a.localeCompare(b));
    const canonicalQuery = queryPairs.map(([k, v]) => `${jsUrlEncode(k)}=${jsUrlEncode(v)}`).join('&');

    const original = {
        'x-subscription-type': 'v2',
        'X-Sdk-Date': xdate,
        'X-Security-Token': String(securityToken || '').trim(),
        Host: u.host,
    };
    if (upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH') {
        original['Content-Type'] = 'application/json;charset=utf8';
    }
    if (projectId) {
        original['X-Project-ID'] = String(projectId).trim();
    }

    const lower = {};
    for (const [k, v] of Object.entries(original)) {
        lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
    }
    const signedHeaders = Object.keys(lower).sort();
    let canonicalHeaders = '';
    for (const h of signedHeaders) {
        canonicalHeaders += `${h}:${lower[h]}\n`;
    }

    const payloadText = body === undefined || body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const payloadHash = sha256Hex(payloadText);
    const canonicalRequest = [
        upperMethod,
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders.join(';'),
        payloadHash,
    ].join('\n');

    const scope = `${xdate.slice(0, 8)}/${OFFICEACE_REGION}/${OFFICEACE_SERVICE}`;
    const stringToSign = [
        'V11-HMAC-SHA256',
        xdate,
        scope,
        sha256Hex(canonicalRequest),
    ].join('\n');

    const u1 = crypto.createHmac('sha256', String(accessKey || '')).update(String(secretKey || '')).digest();
    const derivedKey = crypto.createHmac('sha256', u1)
        .update(Buffer.concat([Buffer.from(scope, 'utf8'), Buffer.from([1])]))
        .digest()
        .subarray(0, 32)
        .toString('hex');

    const signature = crypto.createHmac('sha256', Buffer.from(derivedKey, 'utf8'))
        .update(stringToSign)
        .digest('hex');

    const outbound = { ...original };
    delete outbound.Host;
    return {
        ...outbound,
        'User-Agent': getOfficeAceUserAgent(),
        Authorization: `V11-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${signature}`,
    };
}

export function buildOfficeAceAuthorizeUrl({ state, codeChallenge, redirectUri = OFFICEACE_REDIRECT_URI, clientId = OFFICEACE_CLIENT_ID }) {
    const params = new URLSearchParams({
        client_id: clientId,
        code_challenge: codeChallenge,
        code_challenge_method: 'SHA-256',
        state,
        scope: 'openid',
        redirect_uri: redirectUri,
        response_type: 'code',
    });
    const inner = `https://auth.huaweicloud.com/authui/v1/oauth2/authorize?${params.toString()}`;
    return `https://auth.huaweicloud.com/authui/login.html?service=${encodeURIComponent(inner)}`;
}

export function parseOfficeAceSessionInput(input = {}) {
    let rawObj = {};
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('{')) {
            try {
                rawObj = JSON.parse(trimmed);
            } catch {
                throw new Error('果办 OfficeAce Session JSON 格式无效');
            }
        } else if (trimmed.includes(':')) {
            const idx = trimmed.indexOf(':');
            rawObj = { modelAppKey: trimmed.slice(0, idx).trim(), modelAppSecret: trimmed.slice(idx + 1).trim() };
        }
    } else if (input && typeof input === 'object') {
        const jsonSrc = (typeof input.sessionJson === 'string' && input.sessionJson.trim())
            ? input.sessionJson.trim()
            : (typeof input.modelAppKey === 'string' && input.modelAppKey.trim().startsWith('{') ? input.modelAppKey.trim() : '');
        if (jsonSrc) {
            const inner = parseOfficeAceSessionInput(jsonSrc);
            rawObj = { ...inner.credentials };
            for (const [k, v] of Object.entries(input)) {
                if (k === 'sessionJson') continue;
                if (k === 'modelAppKey' && typeof v === 'string' && v.trim().startsWith('{')) continue;
                if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '')) {
                    rawObj[k] = v;
                }
            }
        } else {
            rawObj = { ...input };
        }
    }

    const nestedCreds = rawObj.credentials && typeof rawObj.credentials === 'object' ? rawObj.credentials : {};
    const merged = { ...nestedCreds, ...rawObj };
    const pick = (...keys) => {
        for (const k of keys) {
            const v = merged[k];
            if (typeof v === 'string' && v.trim()) return v.trim();
        }
        return '';
    };

    const accessKey = pick('accessKey', 'access', 'access_key_id', 'ak');
    const secretKey = pick('secretKey', 'secret', 'secret_access_key', 'sk');
    const securityToken = pick('securityToken', 'security_token', 'stsToken');
    const refreshToken = pick('refreshToken', 'refresh_token');
    const projectId = pick('projectId', 'project_id');
    const modelAppKey = pick('modelAppKey', 'model_app_key', 'appKey', 'apiKey');
    const modelAppSecret = pick('modelAppSecret', 'model_app_secret', 'appSecret');
    const maasBaseUrl = pick('maasBaseUrl', 'maas_base_url', 'modelApiUrlBase', 'baseUrl', 'endpoint');
    const codeVerifier = pick('codeVerifier', 'code_verifier');
    const oauthClient = pick('oauthClient', 'oauth_client') || OFFICEACE_CLIENT_ID;
    const accountId = pick('accountId', 'account_id', 'uid', 'domainId');
    const expiresAt = parseOfficeAceTimestampMs(merged.expiresAt ?? merged.expires_at ?? merged.expiration);

    let dpopPrivateKeyJwk = null;
    let dpopPublicKeyJwk = null;
    const rawPriv = merged.dpopPrivateKeyJwk ?? merged.dpop_private_key_jwk ?? merged.dpopPrivateJwk ?? merged.dpop_private_jwk;
    const rawPub = merged.dpopPublicKeyJwk ?? merged.dpop_public_key_jwk ?? merged.dpopPublicJwk ?? merged.dpop_public_jwk;
    if (rawPriv) {
        dpopPrivateKeyJwk = parseJwkObject(rawPriv);
        dpopPublicKeyJwk = derivePublicJwk(dpopPrivateKeyJwk, rawPub ? parseJwkObject(rawPub) : null);
    }

    const credentials = {
        ...(accessKey ? { accessKey } : {}),
        ...(secretKey ? { secretKey } : {}),
        ...(securityToken ? { securityToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(projectId ? { projectId } : {}),
        ...(modelAppKey ? { modelAppKey } : {}),
        ...(modelAppSecret ? { modelAppSecret } : {}),
        ...(maasBaseUrl ? { maasBaseUrl } : {}),
        ...(codeVerifier ? { codeVerifier } : {}),
        ...(oauthClient ? { oauthClient } : {}),
        ...(accountId ? { accountId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(dpopPrivateKeyJwk ? { dpopPrivateKeyJwk } : {}),
        ...(dpopPublicKeyJwk ? { dpopPublicKeyJwk } : {}),
    };

    return { credentials, accountId };
}

export function extractOfficeAceCredentials(account) {
    return parseOfficeAceSessionInput(account?.credentials || {}).credentials;
}

export function isOfficeAceRefreshable(creds = {}) {
    return Boolean(creds.refreshToken && (creds.dpopPrivateKeyJwk || creds.dpopPrivateJwk));
}

export function resolveOfficeAceModel(rawModel) {
    let m = String(rawModel || '').trim();
    if (!m) return OFFICEACE_DEFAULT_MODEL;
    if (m.toLowerCase().startsWith('officeace/')) {
        m = m.slice('officeace/'.length);
    }
    return m || OFFICEACE_DEFAULT_MODEL;
}

function isOfficeAceQuotaExhausted(status, low) {
    return status === 402 || /quota|balance|insufficient|credit|tm\.00001050|tm\.000010051|积分不足|积分已耗尽|权益已耗尽|余额不足|额度不足|no active subscription/i.test(low);
}

export function classifyOfficeAceUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const low = text.toLowerCase();
    if (/apig\.1009|apig\.0602|apig\.0303/i.test(text)) return 'token_expired';
    if (/sts5\.1806|sts5\.1804|invalid.*token|expired.*token|security token.*expired|unauthorized|apig\.0301/i.test(text) || status === 401) return 'token_expired';
    if (status === 529 || /tm\.00001041/i.test(text)) return 'concurrency_limited';
    if (/tm\.00000001/i.test(text) || status === 403) {
        if (!isContextLengthError(status, low) && isOfficeAceQuotaExhausted(status, low)) return 'quota_limited';
        return 'token_expired';
    }
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|风控/i.test(low)) return 'content_blocked';
    if (/modelarts\.81009|invalid model/i.test(low) || status === 404) return 'fatal';
    if (status === 429 || (!isContextLengthError(status, low) && /rate.?limit|too many requests|限流|throttl/i.test(low))) return 'quota_limited';
    if (!isContextLengthError(status, low) && isOfficeAceQuotaExhausted(status, low)) return 'quota_limited';
    if (status >= 500 || status === 408 || status === 0) return 'transient';
    return 'fatal';
}

export function getOfficeAceCooldownMs(status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const low = text.toLowerCase();
    const cls = classifyOfficeAceUpstreamError(status, body);
    const retryAfter = Number(headers?.['retry-after'] || headers?.['Retry-After'] || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30 * 60_000, Math.max(5_000, Math.round(retryAfter * 1000)));
    }
    if (cls === 'quota_limited') {
        return isOfficeAceQuotaExhausted(status, low) ? 30 * 60_000 : 90_000;
    }
    if (cls === 'token_expired') return 5 * 60_000;
    if (cls === 'transient') return 20_000;
    return 15_000;
}

export async function registerOfficeAceAuthState(doRequest) {
    const res = await doRequest({
        method: 'POST',
        url: `${OFFICEACE_CLAW_BASE}${OFFICEACE_STATE_PATH}`,
        headers: { Accept: 'application/json', 'User-Agent': getOfficeAceUserAgent() },
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`果办 state 登记失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const state = String(res.data?.state || res.data?.data?.state || '').trim();
    if (!state) throw new Error('果办 state 登记响应缺少 state');
    return state;
}

export async function pollOfficeAceAuthCode(doRequest, state) {
    const res = await doRequest({
        method: 'GET',
        url: `${OFFICEACE_CLAW_BASE}${OFFICEACE_CODE_PATH}?state=${encodeURIComponent(state)}`,
        headers: { Accept: 'application/json', 'User-Agent': getOfficeAceUserAgent() },
        timeoutMs: 15_000,
    });
    // Live Huawei AgentArts returns 202 (not ready) while waiting, 429 if polled too quickly, and 400/404/410 when state is invalid/expired
    if (res.status === 202 || res.status === 429) return '';
    if (res.status === 400 || res.status === 404 || res.status === 410) {
        const msg = String(res.data?.error_msg || res.data?.message || res.rawText || '').trim();
        const err = new Error(`果办 OAuth 登录状态已过期或无效 (HTTP ${res.status}${msg ? `: ${msg.slice(0, 120)}` : ''})，请重新发起登录`);
        err.code = 'OFFICEACE_STATE_EXPIRED';
        throw err;
    }
    if (res.status < 200 || res.status >= 300) return '';
    return String(res.data?.code || res.data?.data?.code || '').trim();
}

export async function exchangeOfficeAceAuthCode(doRequest, { code, codeVerifier, dpopPrivateKeyJwk, dpopPublicKeyJwk, tokenUrl = OFFICEACE_TOKEN_URL }) {
    const pub = derivePublicJwk(dpopPrivateKeyJwk, dpopPublicKeyJwk);
    const dpopJwt = signCodeArtsDpopProof(dpopPrivateKeyJwk, pub, 'POST', tokenUrl);
    const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        client_id: OFFICEACE_CLIENT_ID,
        redirect_uri: OFFICEACE_REDIRECT_URI,
    });
    const res = await doRequest({
        method: 'POST',
        url: tokenUrl,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            DPoP: dpopJwt,
            'User-Agent': getOfficeAceUserAgent(),
        },
        body: form.toString(),
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`华为云果办 STS 换证失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 200)}`);
    }
    const token = res.data && typeof res.data === 'object' ? res.data : {};
    const c = token.credentials || {};
    if (!c.access_key_id || !c.secret_access_key || !c.security_token) {
        throw new Error('华为云果办 token 响应缺少 STS 凭据');
    }
    return {
        accessKey: String(c.access_key_id).trim(),
        secretKey: String(c.secret_access_key).trim(),
        securityToken: String(c.security_token).trim(),
        projectId: String(c.project_id || '').trim(),
        expiresAt: parseOfficeAceTimestampMs(c.expiration) || (Date.now() + OFFICEACE_DEFAULT_CREDENTIAL_TTL_MS),
        refreshToken: String(token.refresh_token || '').trim(),
        dpopPrivateKeyJwk,
        dpopPublicKeyJwk: pub,
        codeVerifier,
        oauthClient: OFFICEACE_CLIENT_ID,
    };
}

export async function fetchOfficeAceModelInfo(doRequest, creds, { autoSubscribe = true } = {}) {
    if (!creds?.accessKey || !creds?.secretKey || !creds?.securityToken) {
        return { ok: false, granted: false, detail: '缺少 STS 三元组' };
    }
    const url = `${OFFICEACE_CLAW_BASE}${OFFICEACE_PERMISSION_PATH}`;
    const baseHeaders = { 'content-type': 'application/json', 'x-security-token': creds.securityToken };
    if (creds.projectId) baseHeaders['x-project-id'] = creds.projectId;
    const signed = signHuaweiRequest({
        ak: creds.accessKey,
        sk: creds.secretKey,
        securityToken: creds.securityToken,
        method: 'GET',
        url,
        headers: baseHeaders,
    });
    const res = await doRequest({
        method: 'GET',
        url,
        headers: { ...toOutboundHuaweiHeaders(signed.headers), 'User-Agent': getOfficeAceUserAgent() },
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300) {
        return { ok: false, granted: false, status: res.status, detail: String(res.rawText || '').slice(0, 200) };
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const accountId = String(data.account_id || '').trim();
    let info = data?.subscription?.model_info;
    let auth = info?.model_auth_info;
    let base = info?.model_api_url_base;

    if ((!auth?.model_app_key || !auth?.model_app_secret) && autoSubscribe) {
        const subUrl = `${OFFICEACE_CLAW_BASE}${OFFICEACE_CLIENT_SUBSCRIPTION_PATH}`;
        const subBody = '{}';
        const subHeaders = {
            'content-type': 'application/json;charset=utf8',
            'x-subscription-type': 'v2',
            'x-security-token': creds.securityToken,
            ...(creds.projectId ? { 'x-project-id': creds.projectId } : {}),
        };
        const subSigned = signHuaweiRequest({
            ak: creds.accessKey,
            sk: creds.secretKey,
            securityToken: creds.securityToken,
            method: 'POST',
            url: subUrl,
            body: subBody,
            headers: subHeaders,
        });
        const subRes = await doRequest({
            method: 'POST',
            url: subUrl,
            headers: { ...toOutboundHuaweiHeaders(subSigned.headers), 'User-Agent': getOfficeAceUserAgent() },
            body: subBody,
            timeoutMs: 25_000,
        }).catch(() => null);
        if (subRes && subRes.status >= 200 && subRes.status < 300 && subRes.data) {
            const subInfo = subRes.data?.model_info ?? subRes.data?.subscription?.model_info;
            if (subInfo?.model_auth_info?.model_app_key && subInfo?.model_auth_info?.model_app_secret) {
                auth = subInfo.model_auth_info;
                base = subInfo.model_api_url_base;
            }
        }
    }

    if (!auth?.model_app_key || !auth?.model_app_secret) {
        return { ok: true, granted: false, accountId };
    }
    return {
        ok: true,
        granted: true,
        accountId,
        modelAppKey: String(auth.model_app_key).trim(),
        modelAppSecret: String(auth.model_app_secret).trim(),
        maasBaseUrl: typeof base === 'string' && base.trim() ? base.trim() : '',
    };
}

export async function refreshOfficeAceToken(doRequest, creds, { tokenUrl = OFFICEACE_TOKEN_URL } = {}) {
    if (!creds?.refreshToken) throw new Error('果办凭据缺少 refreshToken，请重新登录');
    const priv = parseJwkObject(creds.dpopPrivateKeyJwk || creds.dpopPrivateJwk);
    const pub = derivePublicJwk(priv, creds.dpopPublicKeyJwk ? parseJwkObject(creds.dpopPublicKeyJwk) : null);
    const dpopJwt = signCodeArtsDpopProof(priv, pub, 'POST', tokenUrl);
    const oauthClient = creds.oauthClient || OFFICEACE_CLIENT_ID;
    const params = {
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: oauthClient,
    };
    if (oauthClient === 'codearts-agent' && creds.codeVerifier) {
        params.code_verifier = creds.codeVerifier;
    }
    const res = await doRequest({
        method: 'POST',
        url: tokenUrl,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            DPoP: dpopJwt,
            'User-Agent': getOfficeAceUserAgent(),
        },
        body: new URLSearchParams(params).toString(),
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`果办 STS 续期失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 200)}`);
    }
    const token = res.data && typeof res.data === 'object' ? res.data : {};
    const c = token.credentials || {};
    if (!c.access_key_id || !c.secret_access_key || !c.security_token) {
        throw new Error('果办 STS 续期响应缺少凭据');
    }
    const next = {
        ...creds,
        accessKey: String(c.access_key_id).trim(),
        secretKey: String(c.secret_access_key).trim(),
        securityToken: String(c.security_token).trim(),
        projectId: String(c.project_id || creds.projectId || '').trim(),
        expiresAt: parseOfficeAceTimestampMs(c.expiration) || (Date.now() + OFFICEACE_DEFAULT_CREDENTIAL_TTL_MS),
        refreshToken: String(token.refresh_token || creds.refreshToken).trim(),
        dpopPrivateKeyJwk: priv,
        dpopPublicKeyJwk: pub,
    };
    try {
        const info = await fetchOfficeAceModelInfo(doRequest, next, { autoSubscribe: true });
        if (info.ok && info.granted) {
            next.modelAppKey = info.modelAppKey;
            next.modelAppSecret = info.modelAppSecret;
            if (info.maasBaseUrl) next.maasBaseUrl = info.maasBaseUrl;
            if (info.accountId) next.accountId = info.accountId;
        }
    } catch {
        // Keep refreshed STS even if modelInfo read fails
    }
    return next;
}

export function parseOfficeAceSubscription(raw, nowMs = Date.now()) {
    const j = raw && typeof raw === 'object' ? raw : {};
    let total = 0;
    let used = 0;
    let remain = 0;
    let nearestExpiryAt = null;
    let expiringRemain = 0;
    let planName = '';
    let hasTrialSku = false;
    let trialActive = false;
    const packages = [];

    for (const sku of Array.isArray(j.skus) ? j.skus : []) {
        const skuCode = String(sku?.sku_code || '');
        const isTrial = skuCode === OFFICEACE_TRIAL_SKU_CODE || skuCode.endsWith('.trial');
        if (isTrial) {
            hasTrialSku = true;
            const endMs = parseOfficeAceTimestampMs(sku?.expired_time);
            if (!endMs || endMs > nowMs) trialActive = true;
        }
        for (const q of Array.isArray(sku?.quotas) ? sku.quotas : []) {
            if (q?.sku_attr_code !== 'officeace_points') continue;
            const qTotal = Number(q.sku_value);
            const qUsed = Number(q.current_value) || 0;
            if (!Number.isFinite(qTotal) || qTotal <= 0) continue;
            const expMs = parseOfficeAceTimestampMs(q.expired_time ?? sku.expired_time);
            const expired = Boolean(expMs && expMs <= nowMs);
            const qRemain = expired ? 0 : Math.max(0, qTotal - qUsed);
            if (!planName && sku?.sku_name) planName = String(sku.sku_name).trim();
            packages.push({
                name: String(sku?.sku_name || '套餐'),
                skuCode,
                total: Math.round(qTotal * 100) / 100,
                used: Math.round(qUsed * 100) / 100,
                remain: Math.round(qRemain * 100) / 100,
                expiresAt: expMs,
                expired,
            });
            if (!expired) {
                total += qTotal;
                used += Math.min(qTotal, Math.max(0, qUsed));
                remain += qRemain;
                if (expMs && qRemain > 0) {
                    if (!nearestExpiryAt || expMs < nearestExpiryAt) {
                        nearestExpiryAt = expMs;
                        expiringRemain = qRemain;
                    } else if (expMs === nearestExpiryAt) {
                        expiringRemain += qRemain;
                    }
                }
            }
        }
    }

    for (const bonus of Array.isArray(j.bonus_skus) ? j.bonus_skus : []) {
        const pts = Number(bonus?.points);
        if (!Number.isFinite(pts) || pts <= 0) continue;
        const bUsed = Number(bonus?.current_value) || 0;
        const expMs = parseOfficeAceTimestampMs(bonus?.expired_time);
        const expired = Boolean(expMs && expMs <= nowMs);
        const bRemain = expired ? 0 : Math.max(0, pts - bUsed);
        packages.push({
            name: String(bonus?.activity_name || '活动奖励'),
            skuCode: 'bonus',
            total: Math.round(pts * 100) / 100,
            used: Math.round(bUsed * 100) / 100,
            remain: Math.round(bRemain * 100) / 100,
            expiresAt: expMs,
            expired,
        });
        if (!expired) {
            total += pts;
            used += Math.min(pts, Math.max(0, bUsed));
            remain += bRemain;
            if (expMs && bRemain > 0) {
                if (!nearestExpiryAt || expMs < nearestExpiryAt) {
                    nearestExpiryAt = expMs;
                    expiringRemain = bRemain;
                } else if (expMs === nearestExpiryAt) {
                    expiringRemain += bRemain;
                }
            }
        }
    }

    return {
        planName: planName || (packages.length ? 'OfficeAce 订阅' : '未订阅'),
        total: Math.round(total * 100) / 100,
        used: Math.round(used * 100) / 100,
        remain: Math.round(remain * 100) / 100,
        nearestExpiryAt,
        expiringRemain: Math.round(expiringRemain * 100) / 100,
        hasTrialSku,
        trialActive,
        packages,
    };
}

export function parseOfficeAceTokenRates(raw) {
    const rows = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.models) ? raw.models
            : Array.isArray(raw?.data) ? raw.data
                : Array.isArray(raw?.rates) ? raw.rates : [];
    const map = new Map();
    for (const row of rows) {
        const name = String(row?.model_name ?? row?.modelName ?? row?.model ?? row?.name ?? '').trim();
        const rate = Number(row?.cost_coefficient ?? row?.costCoefficient ?? row?.rate);
        if (name && Number.isFinite(rate)) map.set(name, rate);
    }
    return map;
}

export function createOfficeAceChannel(transport) {
    async function fetchRates(account, creds) {
        if (Date.now() - tokenRatesCache.at < TOKEN_RATES_TTL_MS && tokenRatesCache.map.size > 0) {
            return tokenRatesCache.map;
        }
        if (!creds.accessKey || !creds.secretKey || !creds.securityToken) return tokenRatesCache.map;
        const url = `${OFFICEACE_SUBSCRIPTION_BASE}${OFFICEACE_TOKEN_RATES_PATH}`;
        const headers = signOfficeAceV11Headers({
            method: 'GET',
            url,
            accessKey: creds.accessKey,
            secretKey: creds.secretKey,
            securityToken: creds.securityToken,
            projectId: creds.projectId,
        });
        const res = await transport.requestJson(account, { method: 'GET', url, headers, timeoutMs: 15_000 }).catch(() => null);
        if (res && res.status >= 200 && res.status < 300) {
            const parsed = parseOfficeAceTokenRates(res.data);
            if (parsed.size > 0) {
                tokenRatesCache.at = Date.now();
                tokenRatesCache.map = parsed;
                return parsed;
            }
        }
        return tokenRatesCache.map;
    }

    return {
        meta: {
            id: 'officeace',
            name: '果办 OfficeAce',
            shortName: '果办',
            region: 'cn',
            badge: '华为云果办',
            description: '华为云果办 OfficeAce (AgentArts / MaaS) 独立专区：OAuth 2.0 PKCE+DPoP 远程登录、一次性 STS 单飞自动续期、Basic 模型网关直连、V11-HMAC-SHA256 订阅分桶与每日签到',
            defaultEndpoint: OFFICEACE_OFFICIAL_MAAS_BASE,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: '18 9 * * *',
            defaultClaimCron: '22 9 * * *',
            loginModes: [
                { id: 'poll', label: '华为云 OAuth PKCE+DPoP 登录（推荐）', description: '云端登记 state 并拉起华为云授权页，自动轮询换取 STS 三元组 + MaaS 推理密钥（支持自动续期与每日签到）' },
                { id: 'token', label: '导入凭据 JSON / MaaS AppKey', description: '粘贴果办完整凭据 JSON 或直接录入 MaaS modelAppKey + modelAppSecret' },
            ],
            authFields: [
                { key: 'sessionJson', label: '完整果办凭据 JSON（推荐，含 STS + DPoP）', type: 'textarea', required: false },
                { key: 'modelAppKey', label: 'MaaS AppKey（未填 JSON 时必填）', type: 'password', required: false },
                { key: 'modelAppSecret', label: 'MaaS AppSecret（未填 JSON 时必填）', type: 'password', required: false },
                { key: 'maasBaseUrl', label: 'MaaS 推理域名（可选，默认官方网关）', type: 'text', required: false },
            ],
            activities: [
                { id: 'daily_checkin', name: '每日签到领果办积分', description: 'V11-HMAC-SHA256 签名调用 POST /v1/subscription/bonus/claim 幂等领取每日活动积分', category: 'checkin', supportsBatch: true },
                { id: 'claim_trial', name: '免费开通个人体验版（500 积分）', description: '检测无有效体验版 SKU 时自动下单免费 30 天个人体验版（500 积分 + 200 次搜索）', category: 'claim', supportsBatch: true },
                { id: 'get_balance', name: '订阅积分分桶与模型探活', description: 'V11 签名查询 /v1/subscription 套餐桶+活动桶到期分布，并校验 /v2/models 通道连通性', category: 'quota', supportsBatch: true },
            ],
            defaultModels: OFFICEACE_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const creds = extractOfficeAceCredentials(account);
            const auth = buildOfficeAceBasicAuth(creds);
            if (!auth) {
                throw new Error('果办账号缺少 MaaS modelAppKey / modelAppSecret，请先完成 OAuth 授权或「刷新凭证」');
            }
            const base = resolveOfficeAceMaasBase(creds);
            const targetModel = resolveOfficeAceModel(req.upstreamModel || req.model);
            const body = { ...(req.body || {}), model: targetModel };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management', 'reasoning', 'thinking']) {
                delete body[drop];
            }
            if (/\bkimi\b/i.test(targetModel)) {
                body.temperature = 1;
                delete body.top_p;
            }
            if (Array.isArray(body.messages)) {
                const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                body.messages = sanitizeToolHistory(roleFixed).messages;
            }
            return {
                url: `${base}${OFFICEACE_CHAT_PATH}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: req.stream ? 'text/event-stream' : 'application/json',
                    Authorization: auth,
                    'User-Agent': getOfficeAceUserAgent(),
                },
                body,
                upstreamProtocol: 'openai-chat',
                disguiseReport: `OfficeAce MaaS Basic (${new URL(base).host}, model=${targetModel})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyOfficeAceUpstreamError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return getOfficeAceCooldownMs(status, body, headers);
        },

        async refreshCredentials(account) {
            const creds = extractOfficeAceCredentials(account);
            if (!isOfficeAceRefreshable(creds)) {
                if (creds.accessKey && creds.secretKey && creds.securityToken) {
                    const info = await fetchOfficeAceModelInfo((opts) => transport.requestJson(account, opts), creds, { autoSubscribe: true });
                    if (info.ok && info.granted) {
                        return {
                            credentials: {
                                ...account.credentials,
                                modelAppKey: info.modelAppKey,
                                modelAppSecret: info.modelAppSecret,
                                ...(info.maasBaseUrl ? { maasBaseUrl: info.maasBaseUrl } : {}),
                                ...(info.accountId ? { accountId: info.accountId } : {}),
                                refreshedAt: Date.now(),
                            },
                            expiresAt: creds.expiresAt || null,
                        };
                    }
                }
                return null;
            }

            const dedupKey = `${account.id}:${creds.refreshToken}`;
            let task = refreshInFlight.get(dedupKey);
            if (!task) {
                task = refreshOfficeAceToken((opts) => transport.requestJson(account, opts), creds)
                    .finally(() => {
                        if (refreshInFlight.get(dedupKey) === task) refreshInFlight.delete(dedupKey);
                    });
                refreshInFlight.set(dedupKey, task);
            }
            const next = await task;
            let merged = { ...account.credentials, ...next, refreshedAt: Date.now() };
            if (!merged.modelAppKey || !merged.modelAppSecret) {
                try {
                    const info = await fetchOfficeAceModelInfo((opts) => transport.requestJson(account, opts), merged, { autoSubscribe: true });
                    if (info.ok) {
                        merged = {
                            ...merged,
                            ...(info.accountId ? { accountId: info.accountId } : {}),
                            ...(info.granted ? { modelAppKey: info.modelAppKey, modelAppSecret: info.modelAppSecret, ...(info.maasBaseUrl ? { maasBaseUrl: info.maasBaseUrl } : {}) } : {}),
                        };
                    }
                } catch {}
            }
            return {
                credentials: merged,
                expiresAt: next.expiresAt,
            };
        },

        async syncModels(account) {
            const creds = extractOfficeAceCredentials(account);
            const auth = buildOfficeAceBasicAuth(creds);
            if (!auth) throw new Error('果办账号缺少 MaaS 密钥，无法拉取模型目录');
            const base = resolveOfficeAceMaasBase(creds);
            const [modelsRes, rates] = await Promise.all([
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${base}${OFFICEACE_MODELS_PATH}`,
                    headers: { Accept: 'application/json', Authorization: auth, 'User-Agent': getOfficeAceUserAgent() },
                    timeoutMs: 20_000,
                }),
                fetchRates(account, creds),
            ]);
            if (modelsRes.status < 200 || modelsRes.status >= 300) {
                throw new Error(`果办模型目录读取失败 (HTTP ${modelsRes.status}): ${String(modelsRes.rawText || '').slice(0, 180)}`);
            }
            const rows = Array.isArray(modelsRes.data) ? modelsRes.data : (Array.isArray(modelsRes.data?.data) ? modelsRes.data.data : []);
            const out = [];
            const seen = new Set();
            for (const row of rows) {
                const id = String(typeof row === 'string' ? row : row?.id || '').trim();
                if (!id || seen.has(id) || OFFICEACE_UNAVAILABLE_MODEL_IDS.has(id)) continue;
                if (rates.size > 0 && !rates.has(id)) continue;
                seen.add(id);
                const rate = rates.get(id);
                const rawName = typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : id;
                const baseCaps = OFFICEACE_MODEL_CAPS_MAP.get(id.toLowerCase()) || {
                    chat: true,
                    vision: /vl|vision|omni|kimi-k2\.6|deepseek-v4\.1/i.test(id),
                    reasoning: !/flash|lite|mini/i.test(id) || /r1|think|reason|v4|glm-5|qwen3/i.test(id),
                    tools: true,
                    maxInputTokens: /deepseek-v4/i.test(id) ? 1000000 : (/glm-5|kimi/i.test(id) ? 200000 : 131072),
                    maxOutputTokens: /glm-5|deepseek-v4/i.test(id) ? 65536 : 32768,
                };
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: rate !== undefined && rate !== 1 ? `果办 ${rawName} · x${rate}` : `果办 ${rawName}`,
                    aliases: [`officeace/${id}`],
                    capabilities: {
                        ...baseCaps,
                        ...(rate !== undefined ? { credits: rate === 0 ? 'Free' : `x${rate}` } : {}),
                        syncedAt: Date.now(),
                    },
                });
            }
            return out.length > 0 ? out : OFFICEACE_DEFAULT_MODELS;
        },

        async executeActivity(activityId, account) {
            const creds = extractOfficeAceCredentials(account);

            if (activityId === 'daily_checkin') {
                if (!creds.accessKey || !creds.secretKey || !creds.securityToken) {
                    return { success: false, message: '果办每日签到需要 STS 临时凭据（accessKey/secretKey/securityToken），请通过 OAuth 登录后再试' };
                }
                const url = `${OFFICEACE_SUBSCRIPTION_BASE}${OFFICEACE_BONUS_CLAIM_PATH}`;
                const headers = signOfficeAceV11Headers({
                    method: 'POST',
                    url,
                    accessKey: creds.accessKey,
                    secretKey: creds.secretKey,
                    securityToken: creds.securityToken,
                    projectId: creds.projectId,
                    body: '',
                });
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url,
                    headers,
                    body: '',
                    timeoutMs: 20_000,
                });
                if (res.status < 200 || res.status >= 300) {
                    return { success: false, message: `果办签到失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}` };
                }
                const data = res.data && typeof res.data === 'object' ? res.data : {};
                const skus = Array.isArray(data.bonus_skus) ? data.bonus_skus : [];
                const credit = skus.reduce((sum, s) => sum + (Number(s?.points) || 0), 0);
                if (skus.length === 0) {
                    return {
                        success: true,
                        alreadyCompleted: true,
                        message: '果办今日已签到（幂等命中）',
                        rewardSummary: '今日已签',
                        data,
                    };
                }
                const names = skus.map((s) => `${s?.activity_name || '活动奖励'} +${Number(s?.points) || 0}`).join('；');
                return {
                    success: true,
                    message: `果办每日签到成功：${names}`,
                    rewardSummary: credit > 0 ? `+${credit} 积分` : '签到成功',
                    data,
                };
            }

            if (activityId === 'claim_trial') {
                if (!creds.accessKey || !creds.secretKey || !creds.securityToken) {
                    return { success: false, message: '果办免费开通体验版需要 STS 临时凭据，请先 OAuth 登录' };
                }
                const subUrl = `${OFFICEACE_SUBSCRIPTION_BASE}${OFFICEACE_SUBSCRIPTION_PATH}`;
                const subRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: subUrl,
                    headers: signOfficeAceV11Headers({
                        method: 'GET',
                        url: subUrl,
                        accessKey: creds.accessKey,
                        secretKey: creds.secretKey,
                        securityToken: creds.securityToken,
                        projectId: creds.projectId,
                    }),
                    timeoutMs: 20_000,
                });
                if (subRes.status >= 200 && subRes.status < 300) {
                    const parsed = parseOfficeAceSubscription(subRes.data);
                    if (parsed.trialActive) {
                        return { success: true, alreadyCompleted: true, message: '账号已有生效中的个人体验版，无需重复开通', rewardSummary: '已开通' };
                    }
                }
                let projectId = creds.projectId;
                if (!projectId) {
                    const pSigned = signHuaweiRequest({
                        ak: creds.accessKey,
                        sk: creds.secretKey,
                        securityToken: creds.securityToken,
                        method: 'GET',
                        url: OFFICEACE_IAM_PROJECTS_URL,
                        headers: { 'content-type': 'application/json', 'x-security-token': creds.securityToken },
                    });
                    const pRes = await transport.requestJson(account, {
                        method: 'GET',
                        url: OFFICEACE_IAM_PROJECTS_URL,
                        headers: { ...toOutboundHuaweiHeaders(pSigned.headers), 'User-Agent': getOfficeAceUserAgent() },
                        timeoutMs: 15_000,
                    });
                    const hit = (Array.isArray(pRes.data?.projects) ? pRes.data.projects : []).find((p) => p?.name === OFFICEACE_REGION && p?.id);
                    projectId = String(hit?.id || '').trim();
                }
                if (!projectId) {
                    return { success: false, message: '无法获取 cn-southwest-2 project_id，未能下单体验版' };
                }
                const skuUrl = `${OFFICEACE_CLAW_BASE}/v1/skus/${OFFICEACE_TRIAL_SKU_CODE}?is_query_sales_cycle=true&is_query_resource_rating=false`;
                const skuSigned = signHuaweiRequest({
                    ak: creds.accessKey,
                    sk: creds.secretKey,
                    securityToken: creds.securityToken,
                    method: 'GET',
                    url: skuUrl,
                    headers: { 'content-type': 'application/json', 'x-security-token': creds.securityToken },
                });
                const skuRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: skuUrl,
                    headers: { ...toOutboundHuaweiHeaders(skuSigned.headers), 'User-Agent': getOfficeAceUserAgent() },
                    timeoutMs: 15_000,
                });
                const atomicProductId = String(skuRes.data?.product_sales_cycles?.[0]?.id || '').trim();
                const orderPayload = JSON.stringify({
                    service_type: 'hws.service.type.agentarts',
                    subscribe_period_type: 2,
                    subscribe_period_value: 1,
                    auto_renewal: 0,
                    auto_pay: 1,
                    subscribe_sku_info: {
                        subscribe_quantity: 1,
                        subscribe_sku_code: OFFICEACE_TRIAL_SKU_CODE,
                        subscribe_sub_product_code: 'hws.resource.type.agentarts.platform',
                        subscribe_atomic_product_id: atomicProductId,
                    },
                    agreement_list: [
                        { agree_declaration: 1, version: '1.0', privacy_statement: '/declaration/agentarts.html' },
                    ],
                });
                const orderUrl = `${OFFICEACE_CLAW_BASE}${OFFICEACE_PERIOD_ORDER_PATH}`;
                const orderSigned = signHuaweiRequest({
                    ak: creds.accessKey,
                    sk: creds.secretKey,
                    securityToken: creds.securityToken,
                    method: 'POST',
                    url: orderUrl,
                    body: orderPayload,
                    headers: {
                        'content-type': 'application/json;charset=utf8',
                        'x-security-token': creds.securityToken,
                        'x-project-id': projectId,
                    },
                });
                const orderRes = await transport.requestJson(account, {
                    method: 'POST',
                    url: orderUrl,
                    headers: { ...toOutboundHuaweiHeaders(orderSigned.headers), 'User-Agent': getOfficeAceUserAgent() },
                    body: orderPayload,
                    timeoutMs: 25_000,
                });
                if (orderRes.status < 200 || orderRes.status >= 300) {
                    return { success: false, message: `果办体验版下单失败 (HTTP ${orderRes.status}): ${String(orderRes.rawText || '').slice(0, 200)}` };
                }
                return {
                    success: true,
                    message: `果办免费个人体验版下单成功（订单 ${orderRes.data?.order_id || 'ok'}，约 5 秒到账 500 积分）`,
                    rewardSummary: '+500 积分体验版',
                    data: orderRes.data,
                };
            }

            if (activityId === 'get_balance') {
                const auth = buildOfficeAceBasicAuth(creds);
                const base = resolveOfficeAceMaasBase(creds);
                const tasks = [];
                if (creds.accessKey && creds.secretKey && creds.securityToken) {
                    const subUrl = `${OFFICEACE_SUBSCRIPTION_BASE}${OFFICEACE_SUBSCRIPTION_PATH}`;
                    tasks.push(
                        transport.requestJson(account, {
                            method: 'GET',
                            url: subUrl,
                            headers: signOfficeAceV11Headers({
                                method: 'GET',
                                url: subUrl,
                                accessKey: creds.accessKey,
                                secretKey: creds.secretKey,
                                securityToken: creds.securityToken,
                                projectId: creds.projectId,
                            }),
                            timeoutMs: 20_000,
                        }).catch((err) => ({ status: 0, error: err?.message || String(err), data: null, rawText: '' })),
                    );
                } else {
                    tasks.push(Promise.resolve(null));
                }
                if (auth) {
                    tasks.push(
                        transport.requestJson(account, {
                            method: 'GET',
                            url: `${base}${OFFICEACE_MODELS_PATH}`,
                            headers: { Accept: 'application/json', Authorization: auth, 'User-Agent': getOfficeAceUserAgent() },
                            timeoutMs: 20_000,
                        }).catch((err) => ({ status: 0, error: err?.message || String(err), data: null, rawText: '' })),
                    );
                } else {
                    tasks.push(Promise.resolve(null));
                }
                const [subRes, modelRes] = await Promise.all(tasks);
                const subOk = Boolean(subRes && subRes.status >= 200 && subRes.status < 300);
                const modelOk = Boolean(modelRes && modelRes.status >= 200 && modelRes.status < 300);
                if (!subOk && !modelOk) {
                    return {
                        success: false,
                        message: `果办探活失败：订阅 HTTP ${subRes?.status ?? '-'}，模型目录 HTTP ${modelRes?.status ?? '-'}`,
                    };
                }
                const parsedSub = subOk ? parseOfficeAceSubscription(subRes.data) : null;
                const modelsCount = modelOk
                    ? (Array.isArray(modelRes.data) ? modelRes.data.length : (Array.isArray(modelRes.data?.data) ? modelRes.data.data.length : 0))
                    : 0;
                const quotaUpdate = parsedSub
                    ? {
                        remain: parsedSub.remain,
                        remainKnown: true,
                        remainCredits: parsedSub.remain,
                        total: parsedSub.total,
                        used: parsedSub.used,
                        planName: parsedSub.planName,
                        nearestExpiryAt: parsedSub.nearestExpiryAt,
                        expiringRemain: parsedSub.expiringRemain,
                        packages: parsedSub.packages,
                        updatedAt: Date.now(),
                    }
                    : { remainKnown: false, updatedAt: Date.now() };
                return {
                    success: true,
                    message: parsedSub
                        ? `果办通道正常 · ${parsedSub.planName} · 剩余 ${parsedSub.remain}/${parsedSub.total} 积分${modelOk ? ` · ${modelsCount} 个模型` : ''}`
                        : `果办 MaaS 推理网关正常 · ${modelsCount} 个模型可用`,
                    rewardSummary: parsedSub ? `${parsedSub.remain} 积分` : `${modelsCount} 模型就绪`,
                    quotaUpdate,
                    data: { subscription: parsedSub, modelsCount },
                };
            }

            return { success: false, message: `果办 OfficeAce 不支持动作: ${activityId}` };
        },
    };
}

export { generateCodeArtsPkcePair as generateOfficeAcePkcePair, generateCodeArtsDpopKeyPair as generateOfficeAceDpopKeyPair };
