import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import {
    generateCodeArtsDpopKeyPair,
    generateCodeArtsPkcePair,
    parseJwkObject,
    signCodeArtsDpopProof,
    signHuaweiRequest,
    toOutboundHuaweiHeaders,
} from './signer.js';

export const CODEARTS_SNAP_HOST = (process.env.CODEARTS_SNAP_HOST || 'https://snap-access.cn-north-4.myhuaweicloud.com').replace(/\/+$/, '');
export const CODEARTS_SNAP_HOST_BACKUP = (process.env.CODEARTS_SNAP_HOST_BACKUP || 'https://snap-access.cn-north-4.myhuaweicloud.cn').replace(/\/+$/, '');
export const CODEARTS_IAM_HOST = (process.env.CODEARTS_IAM_HOST || 'https://sts.cn-north-4.myhuaweicloud.com').replace(/\/+$/, '');
export const CODEARTS_TOKEN_URL = (process.env.CODEARTS_TOKEN_URL || `${CODEARTS_IAM_HOST}/v1/oauth2/tokens`).replace(/\/+$/, '');
export const CODEARTS_PORTAL_HOST = (process.env.CODEARTS_PORTAL_HOST || 'https://codearts.huaweicloud.com/portal').replace(/\/+$/, '');

export const CODEARTS_CLIENT_ID = 'codearts-agent';
export const CODEARTS_REDIRECT_PATH = '/oauth/callback';
export const CODEARTS_LOGIN_PLUGIN_NAME = 'snap_AIIDE';
export const CODEARTS_MIN_CALLBACK_PORT = 10_000;

export const CODEARTS_PLUGIN_NAME = 'snap_vscode';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export const CODEARTS_PLUGIN_VERSION = '26.11.400';
export function getCodeArtsVersion() {
    return getDynamicClientVersion('codearts', CODEARTS_PLUGIN_VERSION);
}
export const CODEARTS_IDE_NAME = 'codearts-agent';
// vscode.version of the CodeArts Agent IDE host (product.json vscodeVersion).
export const CODEARTS_VSCODE_VERSION = '1.109.5';
export const CODEARTS_APP_ID = 'CodeAgent3.0';
export const CODEARTS_DEFAULT_MODEL = 'glm-5.3';
export const CODEARTS_DEFAULT_CREDENTIAL_TTL_MS = 110 * 60_000; // 1h50m conservative STS TTL

export const CODEARTS_CHAT_PATH = '/api/v2/chat/completions';
export const CODEARTS_BUILTIN_MODELS_PATH = '/v1/model/builtin';
export const CODEARTS_STATISTICS_PATH = '/snap-manager/v1/statistics/plugin';
export const CODEARTS_LOGIN_TICKET_PATH = '/snap-manager/v1/login/ticket';
export const CODEARTS_WELFARE_DELIVERY_PATH = '/v1/ops/delivery';
export const CODEARTS_WELFARE_CLAIM_PATH = '/v1/ops/claim';
export const CODEARTS_WELFARE_CONFIRM_PATH = '/v1/ops/confirm';
export const CODEARTS_CALLER_IDENTITY_PATH = '/v5/caller-identity';

export const CODEARTS_DEFAULT_MODELS = [
    {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        creditRatio: '0.79x',
        desc: '【限时体验】面向复杂编程与长程任务',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 202_752,
        maxOutputTokens: 131_072,
    },
    {
        id: 'GLM-5.2',
        name: 'GLM-5.2',
        creditRatio: '0.7x',
        desc: '最新旗舰模型，专为长程任务打造，复杂工程稳定交付',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 202_752,
        maxOutputTokens: 131_072,
    },
    {
        id: 'glm-5.2-sft-harmony',
        name: 'GLM-5.2-ArkTS-SPARK',
        creditRatio: '0.7x',
        desc: '基于 GLM-5.2 增训鸿蒙代码与开发知识',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 202_752,
        maxOutputTokens: 131_072,
    },
    {
        id: 'openpangu-2.0-pro',
        name: 'OpenPangu-2.0-Pro',
        creditRatio: '0.7x',
        desc: '华为盘古旗舰代码模型，长程任务稳定交付',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 524_288,
        maxOutputTokens: 131_072,
    },
    {
        id: 'openpangu-2.0-flash',
        name: 'OpenPangu-2.0-Flash',
        creditRatio: '0.32x',
        desc: '华为盘古均衡推理与响应速度',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 524_288,
        maxOutputTokens: 131_072,
    },
    {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek-V4.1-Flash',
        creditRatio: '0.18x',
        desc: '【限时体验】能力更高，速度更快',
        supportsReasoning: true,
        supportsImages: false,
        maxInputTokens: 1_000_000,
        maxOutputTokens: 131_072,
    },
    {
        id: 'Qwen3-VL-235B',
        name: 'Qwen3-VL-235B',
        creditRatio: '',
        desc: '多模态视觉理解模型',
        supportsReasoning: false,
        supportsImages: true,
        maxInputTokens: 1_048_576,
        maxOutputTokens: 131_072,
    },
    {
        id: 'kimi-k2.6-vl',
        name: 'Kimi-K2.6-VL',
        creditRatio: '',
        desc: '编程与多模态性能突出',
        supportsReasoning: true,
        supportsImages: true,
        maxInputTokens: 262_144,
        maxOutputTokens: 65_536,
    },
];

let remoteCatalogCache = { items: [], updatedAt: 0 };

function firstStr(...vals) {
    for (const v of vals) {
        if (typeof v === 'string' && v.trim())
            return v.trim();
    }
    return '';
}

export function parseCodeArtsTimestampMs(raw) {
    if (raw === undefined || raw === null || raw === '')
        return undefined;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw > 1e12 ? Math.trunc(raw) : raw > 1e9 ? Math.trunc(raw * 1000) : undefined;
    }
    const s = String(raw).trim();
    if (!s)
        return undefined;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0) {
            return n > 1e12 ? Math.trunc(n) : n > 1e9 ? Math.trunc(n * 1000) : undefined;
        }
        return undefined;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Normalize CodeArts credentials from any supported shape:
 * - Desktop state.vscdb HuaweiCloudSession JSON
 * - CodeArts2API / magpie exported session JSON
 * - Direct AK/SK (+ optional STS securityToken) form fields
 */
export function parseCodeArtsSessionInput(input = {}) {
    let rawObj = {};
    let parsedFromJson = false;
    const rawJsonStr = typeof input === 'string'
        ? input.trim()
        : firstStr(input.sessionJson, input.session_json);
    if (rawJsonStr) {
        let parsed;
        try {
            parsed = JSON.parse(rawJsonStr);
        }
        catch {
            throw new Error('CodeArts Session JSON 格式无效，请粘贴完整的 JSON 内容');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('CodeArts Session JSON 必须是 JSON 对象');
        }
        rawObj = parsed;
        parsedFromJson = true;
    }
    else if (input && typeof input === 'object') {
        rawObj = input;
    }

    // Support wrapped shapes like { session: {...} } or { credentials: {...} } or { access: "{...}" }
    let nested = rawObj;
    if (typeof rawObj.access === 'string' && rawObj.access.trim().startsWith('{')) {
        try {
            const inner = JSON.parse(rawObj.access);
            if (inner && typeof inner === 'object')
                nested = { ...rawObj, ...inner };
        }
        catch {
            // ignore
        }
    }
    if (nested.session && typeof nested.session === 'object' && !Array.isArray(nested.session)) {
        nested = { ...nested, ...nested.session };
    }
    if (nested.credentials && typeof nested.credentials === 'object' && !Array.isArray(nested.credentials)) {
        nested = { ...nested, ...nested.credentials };
    }
    if (nested.credential && typeof nested.credential === 'object' && !Array.isArray(nested.credential)) {
        nested = { ...nested, ...nested.credential };
    }

    const baseInput = input && typeof input === 'object' ? input : {};
    const accessKey = firstStr(
        baseInput.accessKey,
        baseInput.access_key,
        baseInput.access_key_id,
        baseInput.ak,
        nested.accessKey,
        nested.access_key,
        nested.access_key_id,
        nested.accessKeyId,
        nested.access,
        nested.ak
    );
    const secretKey = firstStr(
        baseInput.secretKey,
        baseInput.secret_key,
        baseInput.secret_access_key,
        baseInput.sk,
        nested.secretKey,
        nested.secret_key,
        nested.secret_access_key,
        nested.secretAccessKey,
        nested.secret,
        nested.sk
    );
    const securityToken = firstStr(
        baseInput.securityToken,
        baseInput.security_token,
        baseInput.securitytoken,
        nested.securityToken,
        nested.security_token,
        nested.securitytoken
    );
    const refreshToken = firstStr(
        baseInput.refreshToken,
        baseInput.refresh_token,
        nested.refreshToken,
        nested.refresh_token
    );

    const loginCtx = nested.loginContext && typeof nested.loginContext === 'object' ? nested.loginContext : {};
    const pkcePair = loginCtx.pkcePair && typeof loginCtx.pkcePair === 'object' ? loginCtx.pkcePair : {};
    const dpopPair = loginCtx.dpopKeyPair && typeof loginCtx.dpopKeyPair === 'object' ? loginCtx.dpopKeyPair : {};

    const codeVerifier = firstStr(
        baseInput.codeVerifier,
        baseInput.code_verifier,
        nested.codeVerifier,
        nested.code_verifier,
        pkcePair.codeVerifier,
        pkcePair.code_verifier
    );
    const privJwkObj = parseJwkObject(
        baseInput.dpopPrivateKeyJwk ??
        baseInput.dpop_private_key_jwk ??
        baseInput.dpopPrivateJwk ??
        baseInput.dpop_private_jwk ??
        nested.dpopPrivateKeyJwk ??
        nested.dpop_private_key_jwk ??
        nested.dpopPrivateJwk ??
        nested.dpop_private_jwk ??
        dpopPair.privateKeyJwk ??
        dpopPair.private_key_jwk
    );
    const pubJwkObj = parseJwkObject(
        baseInput.dpopPublicKeyJwk ??
        baseInput.dpop_public_key_jwk ??
        baseInput.dpopPublicJwk ??
        baseInput.dpop_public_jwk ??
        nested.dpopPublicKeyJwk ??
        nested.dpop_public_key_jwk ??
        nested.dpopPublicJwk ??
        nested.dpop_public_jwk ??
        dpopPair.publicKeyJwk ??
        dpopPair.public_key_jwk
    );

    const domainId = firstStr(
        baseInput.domainId,
        baseInput.domain_id,
        nested.domainId,
        nested.domain_id
    );
    const userId = firstStr(
        baseInput.userId,
        baseInput.user_id,
        baseInput.uid,
        nested.userId,
        nested.user_id,
        nested.uid,
        nested.account?.id
    );
    const userName = firstStr(
        baseInput.userName,
        baseInput.user_name,
        baseInput.accountLabel,
        nested.userName,
        nested.user_name,
        nested.account_label,
        nested.accountLabel,
        nested.account?.label
    );
    const endpoint = firstStr(baseInput.endpoint, nested.endpoint);
    const explicitKind = firstStr(baseInput.credentialKind, baseInput.credential_kind, nested.credentialKind, nested.credential_kind).toLowerCase();
    const credentialKind = explicitKind === 'aksk' || (!securityToken && !refreshToken && !parsedFromJson)
        ? 'aksk'
        : 'sts';

    const parsedExp = parseCodeArtsTimestampMs(
        baseInput.expiresAt ??
        baseInput.expires_at ??
        nested.expiresAt ??
        nested.expires_at ??
        nested.expiration
    );
    const expiresAt = credentialKind === 'aksk'
        ? undefined
        : (parsedExp ?? (securityToken ? Date.now() + CODEARTS_DEFAULT_CREDENTIAL_TTL_MS : undefined));

    const credentials = {
        credentialKind,
        ...(accessKey ? { accessKey } : {}),
        ...(secretKey ? { secretKey } : {}),
        ...(securityToken ? { securityToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(codeVerifier ? { codeVerifier } : {}),
        ...(privJwkObj ? { dpopPrivateKeyJwk: JSON.stringify(privJwkObj) } : {}),
        ...(pubJwkObj ? { dpopPublicKeyJwk: JSON.stringify(pubJwkObj) } : {}),
        ...(domainId ? { domainId } : {}),
        ...(userId ? { userId } : {}),
        ...(userName ? { userName } : {}),
        ...(endpoint ? { endpoint: endpoint.replace(/\/+$/, '') } : {}),
        ...(expiresAt ? { expiresAt } : {}),
    };
    return { credentials, userName, userId, domainId, parsedFromJson };
}

export function extractCodeArtsCredentials(account) {
    const c = account?.credentials || {};
    const accessKey = firstStr(c.accessKey, c.access_key, c.access_key_id, c.ak);
    const secretKey = firstStr(c.secretKey, c.secret_key, c.secret_access_key, c.sk);
    const securityToken = firstStr(c.securityToken, c.security_token, c.securitytoken);
    const refreshToken = firstStr(c.refreshToken, c.refresh_token);
    const codeVerifier = firstStr(c.codeVerifier, c.code_verifier);
    const dpopPrivateKeyJwk = c.dpopPrivateKeyJwk ?? c.dpop_private_key_jwk ?? c.dpopPrivateJwk ?? c.dpop_private_jwk ?? '';
    const dpopPublicKeyJwk = c.dpopPublicKeyJwk ?? c.dpop_public_key_jwk ?? c.dpopPublicJwk ?? c.dpop_public_jwk ?? '';
    const domainId = firstStr(c.domainId, c.domain_id);
    const userId = firstStr(c.userId, c.user_id, c.uid);
    const userName = firstStr(c.userName, c.user_name, c.accountLabel, account?.name);
    const explicitKind = firstStr(c.credentialKind, c.credential_kind).toLowerCase();
    const credentialKind = explicitKind === 'aksk' || (!securityToken && !refreshToken) ? 'aksk' : 'sts';
    const expiresAt = parseCodeArtsTimestampMs(c.expiresAt ?? c.expires_at ?? c.expiration);
    const endpoint = firstStr(c.endpoint).replace(/\/+$/, '');
    return {
        accessKey,
        secretKey,
        securityToken,
        refreshToken,
        codeVerifier,
        dpopPrivateKeyJwk,
        dpopPublicKeyJwk,
        domainId,
        userId,
        userName,
        credentialKind,
        expiresAt,
        endpoint,
    };
}

export function isCodeArtsRefreshable(creds) {
    if (!creds || creds.credentialKind === 'aksk')
        return false;
    return Boolean(creds.refreshToken && creds.codeVerifier && parseJwkObject(creds.dpopPrivateKeyJwk));
}

/**
 * Derive a deterministic per-credential upstream session ID (`ses_<16 hex>`).
 * Upstream enforces a hard limit of 3 concurrent `x-ot-session-id` sessions per account (TM.00001041).
 * Reusing one stable session ID per credential prevents exhausting concurrent session slots.
 */
export function deriveCodeArtsSessionId(creds, fallbackId = '') {
    const key = `${creds?.domainId || ''}|${creds?.accessKey || ''}`;
    const seed = key !== '|' ? key : (creds?.userName || fallbackId || 'codearts-default');
    const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
    return `ses_${hash}`;
}

export function getCodeArtsSnapHostCandidates(creds) {
    const custom = firstStr(creds?.endpoint).replace(/\/+$/, '');
    if (custom) {
        // Strip trailing /api/v2 or /api/v2/chat/completions if user pasted full chat URL
        const normalized = custom
            .replace(/\/api\/v2\/chat\/completions$/i, '')
            .replace(/\/api\/v2$/i, '')
            .replace(/\/+$/, '');
        if (normalized && normalized !== CODEARTS_SNAP_HOST) {
            return [normalized];
        }
    }
    return CODEARTS_SNAP_HOST_BACKUP && CODEARTS_SNAP_HOST_BACKUP !== CODEARTS_SNAP_HOST
        ? [CODEARTS_SNAP_HOST, CODEARTS_SNAP_HOST_BACKUP]
        : [CODEARTS_SNAP_HOST];
}

export function buildCodeArtsBaseHeaders(account, creds, model = '') {
    const traceId = crypto.randomBytes(16).toString('hex');
    const spanId = crypto.randomBytes(8).toString('hex');
    const sid = deriveCodeArtsSessionId(creds, account?.id || '');
    const headers = {
        'content-type': 'application/json',
        'user-agent': `CodeArtsAgent/${getCodeArtsVersion()} (VSCode/${CODEARTS_VSCODE_VERSION})`,
        'app-id': CODEARTS_APP_ID,
        'x-ot-function': 'agent-general',
        'x-ot-trace-id': traceId,
        'x-ot-span-id': spanId,
        'x-snap-traceid': `${traceId}_${crypto.randomBytes(8).toString('hex')}`,
        'x-ot-client-type': 'IDE',
        'x-ot-client-version': getCodeArtsVersion(),
        'plugin-name': CODEARTS_PLUGIN_NAME,
        'plugin-version': getCodeArtsVersion(),
        'ide-name': CODEARTS_IDE_NAME,
        'ide-version': CODEARTS_VSCODE_VERSION,
        'Agent-Type': 'ChatAgent',
        'client_version': `Vscode_${getCodeArtsVersion()}`,
        'heartbeat-enable': 'true',
        'created-time': new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        'user-msg-id': `msg_${crypto.randomBytes(12).toString('hex')}`,
        'x-ot-session-id': sid,
        'x-ot-parent-session-id': '',
        'user-session-id': sid,
        is_confidential: 'false',
        'x-language': 'zh-cn',
    };
    const cleanModel = String(model || '').trim();
    if (cleanModel) {
        headers['model-id'] = cleanModel;
        headers['model-name'] = cleanModel;
    }
    return headers;
}

export async function signedCodeArtsRequest(doRequest, creds, accountId, opts) {
    if (!creds.accessKey || !creds.secretKey) {
        throw new Error('华为码道账号缺少 AccessKey / SecretKey，请先通过 OAuth 登录或导入 Session JSON');
    }
    const hosts = opts.host ? [opts.host.replace(/\/+$/, '')] : getCodeArtsSnapHostCandidates(creds);
    const method = String(opts.method || 'GET').toUpperCase();
    const pathPart = opts.path.startsWith('/') ? opts.path : `/${opts.path}`;
    const queryPart = opts.query ? (opts.query.startsWith('?') ? opts.query : `?${opts.query}`) : '';
    const bodyStr = opts.body === undefined || opts.body === null
        ? undefined
        : typeof opts.body === 'string'
            ? opts.body
            : JSON.stringify(opts.body);
    let lastErr = null;
    for (const host of hosts) {
        const url = `${host}${pathPart}${queryPart}`;
        const baseHeaders = buildCodeArtsBaseHeaders({ id: accountId }, creds, opts.model || '');
        if (method === 'GET' || method === 'DELETE') {
            delete baseHeaders['content-type'];
        }
        const mergedHeaders = { ...baseHeaders, ...(opts.extraHeaders || {}) };
        const signed = signHuaweiRequest({
            ak: creds.accessKey,
            sk: creds.secretKey,
            securityToken: creds.credentialKind === 'aksk' ? '' : creds.securityToken,
            method,
            url,
            body: bodyStr,
            headers: mergedHeaders,
        });
        try {
            return await doRequest({
                method,
                url,
                headers: toOutboundHuaweiHeaders(signed.headers),
                ...(bodyStr !== undefined ? { body: bodyStr } : {}),
                timeoutMs: opts.timeoutMs ?? 20_000,
            });
        }
        catch (err) {
            if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                throw err;
            }
            lastErr = err;
        }
    }
    throw lastErr || new Error('华为码道上游连接失败');
}

export function buildCodeArtsAuthorizeUrl({ port, codeChallenge, ticketId, portalHost = CODEARTS_PORTAL_HOST, locale = 'zh-cn', theme = 2, pluginVersion = CODEARTS_PLUGIN_VERSION }) {
    const params = new URLSearchParams({
        theme: String(theme),
        locale,
        uri_scheme: CODEARTS_CLIENT_ID,
        client_id: CODEARTS_CLIENT_ID,
        port: String(port),
        code_challenge: codeChallenge,
        code_challenge_method: 'SHA-256',
        ticket_id: ticketId || crypto.randomBytes(32).toString('hex'),
        'plugin-name': CODEARTS_LOGIN_PLUGIN_NAME,
        'plugin-version': pluginVersion,
    });
    return `${portalHost.replace(/\/+$/, '')}/authorize?${params.toString()}`;
}

export function buildCodeArtsLoginResultUrl(ok, portalHost = CODEARTS_PORTAL_HOST, locale = 'zh-cn') {
    return `${portalHost.replace(/\/+$/, '')}/login?login_succeed=${ok ? 'true' : 'false'}&uri_scheme=${CODEARTS_CLIENT_ID}&locale=${encodeURIComponent(locale)}`;
}

const ALLOWED_CODEARTS_HOST_SUFFIXES = [
    '.huaweicloud.com',
    '.huaweicloud.cn',
    '.huawei.com',
    '.myhuaweicloud.com',
    '.myhuaweicloud.cn',
];

export function isLoopbackHostname(host) {
    const h = String(host || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function isAllowedCodeArtsChaseUrl(rawUrl, portalHostname = '') {
    try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase();
        if (!host)
            return false;
        if (isLoopbackHostname(host))
            return u.protocol === 'http:' || u.protocol === 'https:';
        if (u.protocol !== 'https:')
            return false;
        if (portalHostname && host === portalHostname.toLowerCase())
            return true;
        return ALLOWED_CODEARTS_HOST_SUFFIXES.some((sfx) => host === sfx.slice(1) || host.endsWith(sfx));
    }
    catch {
        return false;
    }
}

function parseStsTokenEnvelope(data, status, rawText) {
    const rec = data && typeof data === 'object' ? data : {};
    const creds = rec.credentials || rec.result?.credentials || null;
    const refreshToken = firstStr(rec.refresh_token, rec.refreshToken, rec.result?.refresh_token, rec.result?.refreshToken);
    const accessKey = firstStr(creds?.access_key_id, creds?.accessKeyId, creds?.access);
    const secretKey = firstStr(creds?.secret_access_key, creds?.secretAccessKey, creds?.secret);
    const securityToken = firstStr(creds?.security_token, creds?.securityToken, creds?.securitytoken);
    if (!accessKey || !secretKey) {
        const errCode = firstStr(rec.error_code, rec.error);
        const errMsg = firstStr(rec.error_description, rec.error_msg, rec.message, rawText?.slice(0, 240));
        throw new Error(`华为云 STS 换证失败 (HTTP ${status}): ${errCode ? `${errCode} ` : ''}${errMsg || '未返回凭据'}`);
    }
    const expiresAt = parseCodeArtsTimestampMs(creds?.expiration ?? creds?.expires_at ?? creds?.expiresAt) ??
        (Date.now() + CODEARTS_DEFAULT_CREDENTIAL_TTL_MS);
    return {
        accessKey,
        secretKey,
        securityToken,
        refreshToken,
        expiresAt,
    };
}

export async function exchangeCodeArtsAuthCode(doRequest, { code, codeVerifier, port, dpopPrivateKeyJwk, dpopPublicKeyJwk, tokenUrl = CODEARTS_TOKEN_URL }) {
    const proof = signCodeArtsDpopProof(dpopPrivateKeyJwk, dpopPublicKeyJwk, 'POST', tokenUrl);
    const form = new URLSearchParams({
        client_id: CODEARTS_CLIENT_ID,
        code: String(code),
        code_verifier: String(codeVerifier),
        grant_type: 'authorization_code',
        redirect_uri: `http://127.0.0.1:${port}${CODEARTS_REDIRECT_PATH}`,
    }).toString();
    const res = await doRequest({
        method: 'POST',
        url: tokenUrl,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            DPoP: proof,
        },
        body: form,
        timeoutMs: 30_000,
    });
    if (res.status < 200 || res.status >= 300) {
        parseStsTokenEnvelope(res.data, res.status, res.rawText);
    }
    return parseStsTokenEnvelope(res.data, res.status, res.rawText);
}

export async function refreshCodeArtsToken(doRequest, creds, { tokenUrl = CODEARTS_TOKEN_URL } = {}) {
    if (creds.credentialKind === 'aksk') {
        return null;
    }
    if (!isCodeArtsRefreshable(creds)) {
        return null;
    }
    const proof = signCodeArtsDpopProof(creds.dpopPrivateKeyJwk, creds.dpopPublicKeyJwk, 'POST', tokenUrl);
    const form = new URLSearchParams({
        client_id: CODEARTS_CLIENT_ID,
        code_verifier: creds.codeVerifier,
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
    }).toString();
    const res = await doRequest({
        method: 'POST',
        url: tokenUrl,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            DPoP: proof,
        },
        body: form,
        timeoutMs: 30_000,
    });
    if (res.status < 200 || res.status >= 300) {
        parseStsTokenEnvelope(res.data, res.status, res.rawText);
    }
    const parsed = parseStsTokenEnvelope(res.data, res.status, res.rawText);
    return {
        ...parsed,
        refreshToken: parsed.refreshToken || creds.refreshToken,
    };
}

export async function fetchCodeArtsCallerIdentity(doRequest, creds, accountId = '') {
    try {
        const res = await signedCodeArtsRequest(doRequest, creds, accountId, {
            method: 'GET',
            host: CODEARTS_IAM_HOST,
            path: CODEARTS_CALLER_IDENTITY_PATH,
            timeoutMs: 12_000,
        });
        if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
            const u = res.data.user || res.data;
            const principalUrn = firstStr(res.data.principal_urn, res.data.principalUrn, u.principal_urn);
            const urnParts = principalUrn ? principalUrn.split(':') : [];
            const urnPrincipal = urnParts.length > 0 ? urnParts[urnParts.length - 1] : '';
            const userId = firstStr(u.id, u.user_id, u.userId, res.data.principal_id, res.data.principalId, urnPrincipal);
            const userName = firstStr(u.name, u.user_name, u.userName, urnPrincipal);
            const domainId = firstStr(u.domain_id, u.domainId, res.data.domain_id, res.data.account_id, res.data.accountId);
            if (userId || userName || domainId || principalUrn) {
                return { ok: true, status: res.status, userId, userName, domainId, raw: res.data };
            }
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

export function extractCodeArtsErrorCode(body) {
    if (!body)
        return { code: '', message: '' };
    if (typeof body === 'string') {
        const s = body.trim();
        if (s.startsWith('{')) {
            try {
                return extractCodeArtsErrorCode(JSON.parse(s));
            }
            catch {
                return { code: '', message: s };
            }
        }
        return { code: '', message: s };
    }
    if (typeof body === 'object') {
        const code = firstStr(
            body.error_code,
            body.errorCode,
            body.error?.code,
            body.code != null ? String(body.code) : ''
        );
        const detailMsg = Array.isArray(body.details) && body.details[0]?.error_msg
            ? String(body.details[0].error_msg)
            : '';
        const message = firstStr(
            detailMsg,
            body.error_msg,
            body.error_description,
            body.error?.message,
            body.message,
            body.msg
        );
        return { code, message };
    }
    return { code: '', message: String(body) };
}

export function statusFromCodeArtsErrorCode(code) {
    const s = String(code || '').trim();
    if (!s)
        return null;
    if (/^\d{3}$/.test(s)) {
        const n = Number(s);
        if (n >= 400 && n <= 599)
            return n;
    }
    const dot = s.lastIndexOf('.');
    if (dot >= 0) {
        const tail = s.slice(dot + 1);
        if (/^\d{3}$/.test(tail)) {
            const n = Number(tail);
            if (n >= 400 && n <= 599)
                return n;
        }
    }
    return null;
}

const CODEARTS_AUTH_CODES = ['APIG.0301', 'APIG.0303', 'APIG.0602', 'STS5.1804', 'STS5.1806', 'invalid_grant'];
const CODEARTS_AUTH_HINTS = [
    'apig.0301',
    'apig.0303',
    'apig.0602',
    'sts5.1804',
    'sts5.1806',
    'invalid_grant',
    'expiredrefreshtoken',
    'security token',
    'incorrect iam authentication',
    'invalid signature',
    'signature mismatch',
    'signature does not match',
    'missing signature',
    'unauthorized',
    '凭据失效',
    '签名校验失败',
    '已过期',
    '未登录',
];
const CODEARTS_QUOTA_HINTS = [
    'quota',
    'credit',
    'insufficient',
    'balance',
    'rate limit',
    'rate_limit',
    'too many requests',
    'throttl',
    'tm.00001050',
    'tm.000010051',
    '积分不足',
    '积分已耗尽',
    '权益已耗尽',
    '已耗尽',
    '余额不足',
    '额度不足',
    '已用完',
    '超限',
    '限流',
    '并发',
];

export function classifyCodeArtsUpstreamError(status, body) {
    const { code, message } = extractCodeArtsErrorCode(body);
    const codeUpper = code.toUpperCase();
    const lowMsg = `${code} ${message}`.toLowerCase();

    // Credential / signature errors MUST trigger token_expired even when HTTP status is 400
    if (status === 401 ||
        CODEARTS_AUTH_CODES.some((c) => codeUpper.includes(c.toUpperCase())) ||
        CODEARTS_AUTH_HINTS.some((h) => lowMsg.includes(h))) {
        return 'token_expired';
    }
    if (status === 529) {
        return 'concurrency_limited';
    }
    // Concurrent session limit (max 3 per account): 15s cooldown via getCodeArtsCooldownMs
    if (codeUpper === 'TM.00001041' || lowMsg.includes('tm.00001041')) {
        return 'quota_limited';
    }
    // Client parameter / unsupported model errors: return to caller without burning account
    if (codeUpper === '4005' ||
        codeUpper === 'TM.00001027' ||
        codeUpper.startsWith('INFERHUB.001001005') ||
        codeUpper.startsWith('INFERHUB.001001011')) {
        return 'fatal';
    }
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|审核|风控/i.test(lowMsg)) {
        return 'content_blocked';
    }
    const isContextOrParamErr = isContextLengthError(status, lowMsg) ||
        (status === 400 && /context.?length|max_tokens|too.?long|temperature|range_validator|invalid.?param/i.test(lowMsg));
    if (status === 429 ||
        status === 402 ||
        (!isContextOrParamErr && CODEARTS_QUOTA_HINTS.some((h) => lowMsg.includes(h)))) {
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

export function getCodeArtsCooldownMs(status, body, headers) {
    const { code } = extractCodeArtsErrorCode(body);
    if (code.toUpperCase() === 'TM.00001041') {
        return 15_000;
    }
    return parseUpstreamQuotaCooldownMs(status, body, headers);
}

function scrubForeignCodeArtsText(text) {
    if (typeof text !== 'string' || !text)
        return text;
    return text
        .replace(/You are Claude Code[^.\n]*\.?/gi, 'You are CodeArts Agent, an interactive coding assistant.')
        .replace(/You are (?:a coding agent running in |running as a coding agent in )?the Codex CLI[^.\n]*\.?/gi, 'You are CodeArts Agent, an interactive coding assistant.')
        .replace(/You are (?:ZCode|Cline|Roo Code|Cursor|Windsurf|Trae|OpenClaw|a personal assistant running inside OpenClaw)[^.\n]*\.?/gi, 'You are CodeArts Agent, an interactive coding assistant.');
}

function stripCodeArtsModelPrefix(rawModel) {
    const trimmed = String(rawModel || '').trim();
    if (!trimmed)
        return '';
    for (const prefix of ['codearts/', 'codearts-cn/', 'huawei/', 'huaweicloud/']) {
        if (trimmed.toLowerCase().startsWith(prefix)) {
            return trimmed.slice(prefix.length).trim();
        }
    }
    return trimmed;
}

export function resolveCodeArtsModel(rawModel) {
    const stripped = stripCodeArtsModelPrefix(rawModel);
    if (!stripped)
        return CODEARTS_DEFAULT_MODEL;
    const lower = stripped.toLowerCase();
    for (const item of remoteCatalogCache.items) {
        if (item.id.toLowerCase() === lower || item.name.toLowerCase() === lower) {
            return item.id;
        }
    }
    for (const item of CODEARTS_DEFAULT_MODELS) {
        if (item.id.toLowerCase() === lower || item.name.toLowerCase() === lower) {
            return item.id;
        }
    }
    return stripped;
}

export function parseCodeArtsBuiltinModels(rawData) {
    const list = Array.isArray(rawData?.builtinModels)
        ? rawData.builtinModels
        : Array.isArray(rawData?.data?.builtinModels)
            ? rawData.data.builtinModels
            : Array.isArray(rawData?.models)
                ? rawData.models
                : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object')
            continue;
        if (item.enable === false)
            continue;
        const id = firstStr(item.model_id, item.modelId, item.id);
        if (!id || seen.has(id.toLowerCase()))
            continue;
        seen.add(id.toLowerCase());
        const fallback = CODEARTS_DEFAULT_MODELS.find((m) => m.id.toLowerCase() === id.toLowerCase());
        const name = firstStr(item.model_name, item.modelName, fallback?.name, id);
        let creditRatio = fallback?.creditRatio || '';
        if (Array.isArray(item.credit)) {
            const tier = item.credit.find((c) => c && typeof c.ratio_display === 'string' && c.ratio_display.trim());
            if (tier)
                creditRatio = tier.ratio_display.trim();
        }
        const desc = firstStr(item.model_desc, item.model_category, fallback?.desc);
        const isVision = Boolean(item.supports_images) || /-vl\b/i.test(id) || Boolean(fallback?.supportsImages);
        const supportsReasoning = fallback ? fallback.supportsReasoning : !/qwen3-vl/i.test(id);
        const liveCtx = Number(item.context_window ?? item.contextWindow ?? item.max_input_tokens ?? 0);
        const liveOut = Number(item.max_tokens ?? item.maxOutputTokens ?? item.max_output_tokens ?? 0);
        out.push({
            id,
            name,
            creditRatio,
            desc,
            supportsReasoning,
            supportsImages: isVision,
            maxInputTokens: Number.isFinite(liveCtx) && liveCtx > 0 ? Math.floor(liveCtx) : fallback?.maxInputTokens,
            maxOutputTokens: Number.isFinite(liveOut) && liveOut > 0 ? Math.floor(liveOut) : fallback?.maxOutputTokens,
        });
    }
    if (out.length > 0) {
        remoteCatalogCache = { items: out, updatedAt: Date.now() };
    }
    return out;
}

export function parseCodeArtsCreditStatistics(raw) {
    let data = raw;
    if (raw && typeof raw === 'object' && typeof raw.code === 'number') {
        if (raw.code !== 0) {
            return {
                ok: false,
                error: firstStr(raw.message, raw.msg, `CodeArts statistics code ${raw.code}`),
            };
        }
        data = raw.data && typeof raw.data === 'object' ? raw.data : {};
    }
    if (!data || typeof data !== 'object') {
        return { ok: false, error: '积分统计返回格式异常' };
    }
    const pkg = data.package && typeof data.package === 'object' ? data.package : {};
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const findMetric = (name) => metrics.find((m) => m && m.name === name) || null;
    const toNum = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
    };
    const planName = firstStr(pkg.package_name_cn, pkg.package_name_en, pkg.spec_code);
    const rawStatus = firstStr(pkg.status).toLowerCase();
    const status = rawStatus === 'normal' ? 'active' : rawStatus === 'closed' ? 'expired' : (rawStatus === 'freeze' || rawStatus === 'frozen') ? 'frozen' : rawStatus || 'unknown';
    const resetDate = firstStr(data.end_date, data.endDate);
    const nearestExpiryAt = parseCodeArtsTimestampMs(resetDate) ?? null;

    const totalMetric = findMetric('usageTotalPackageCredit');
    if (!totalMetric) {
        const tokMetric = findMetric('usageTokenChatMessages');
        return {
            ok: true,
            available: false,
            planName: planName || undefined,
            status,
            resetDate,
            nearestExpiryAt,
            tokenUsed: tokMetric ? toNum(tokMetric.usage_token_num) : 0,
            tokenLimit: tokMetric ? toNum(tokMetric.package_token_amount) : 0,
            reason: '当前账号无积分套餐（可能是 Token 套餐、白名单或未开通积分）',
            packages: [],
        };
    }

    const total = Math.round(toNum(totalMetric.package_credit_amount) * 100) / 100;
    const used = Math.round(toNum(totalMetric.package_credit_used) * 100) / 100;
    const remainRaw = totalMetric.package_credit_remain !== undefined && totalMetric.package_credit_remain !== null
        ? toNum(totalMetric.package_credit_remain)
        : Math.max(0, total - used);
    const remain = Math.max(0, Math.round(remainRaw * 100) / 100);
    const expiringRemain = Math.max(0, Math.round(toNum(totalMetric.package_credit_expiring_amount) * 100) / 100);

    const bucketSpecs = [
        { key: 'usageBasicPackageCredit', label: '基础积分包' },
        { key: 'usageOnDemandPackageCredit', label: '按需积分包' },
        { key: 'usageBonusPackageCredit', label: '赠送积分包' },
    ];
    const packages = [];
    for (const b of bucketSpecs) {
        const m = findMetric(b.key);
        if (!m)
            continue;
        const bTotal = Math.round(toNum(m.package_credit_amount) * 100) / 100;
        const bUsed = Math.round(toNum(m.package_credit_used) * 100) / 100;
        const bRemain = m.package_credit_remain !== undefined && m.package_credit_remain !== null
            ? Math.max(0, Math.round(toNum(m.package_credit_remain) * 100) / 100)
            : Math.max(0, Math.round((bTotal - bUsed) * 100) / 100);
        if (bTotal <= 0 && bRemain <= 0)
            continue;
        packages.push({
            name: b.label,
            total: bTotal,
            used: bUsed,
            remain: bRemain,
            ...(nearestExpiryAt ? { expiresAt: nearestExpiryAt } : {}),
        });
    }

    return {
        ok: true,
        available: true,
        planName: planName || '华为码道积分套餐',
        status,
        resetDate,
        nearestExpiryAt,
        total,
        used,
        remain,
        expiringRemain,
        packages,
    };
}

export function createCodeArtsChannel(transport) {
    const defaultModels = CODEARTS_DEFAULT_MODELS.map((m) => ({
        modelId: m.id,
        upstreamId: m.id,
        displayName: `${m.name} (华为码道${m.creditRatio ? ` ${m.creditRatio}` : ''})`,
        aliases: [`codearts/${m.id}`],
        capabilities: {
            chat: true,
            reasoning: m.supportsReasoning,
            vision: m.supportsImages,
            tools: true,
            ...(m.creditRatio ? { credits: m.creditRatio, creditRatio: m.creditRatio } : {}),
            ...(m.maxInputTokens ? { maxInputTokens: m.maxInputTokens } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        },
    }));

    function signPreparedRequest(account, prepared) {
        const creds = extractCodeArtsCredentials(account);
        if (!creds.accessKey || !creds.secretKey) {
            return prepared;
        }
        // Keep model-id / model-name strictly aligned with body.model (avoids InferHub.001001011.406)
        const nextHeaders = { ...(prepared.headers || {}) };
        const bodyModel = typeof prepared.body?.model === 'string' ? prepared.body.model.trim() : '';
        if (bodyModel) {
            nextHeaders['model-id'] = bodyModel;
            nextHeaders['model-name'] = bodyModel;
        }
        // Remove any stale signing headers from previous attempts before re-signing
        for (const k of Object.keys(nextHeaders)) {
            const lk = k.toLowerCase();
            if (lk === 'authorization' || lk === 'x-sdk-date' || lk === 'x-security-token' || lk === 'host') {
                delete nextHeaders[k];
            }
        }
        const signed = signHuaweiRequest({
            ak: creds.accessKey,
            sk: creds.secretKey,
            securityToken: creds.credentialKind === 'aksk' ? '' : creds.securityToken,
            method: prepared.method || 'POST',
            url: prepared.url,
            body: prepared.body,
            headers: nextHeaders,
        });
        return {
            ...prepared,
            headers: toOutboundHuaweiHeaders(signed.headers),
        };
    }

    const refreshInFlight = new Map();

    return {
        meta: {
            id: 'codearts',
            name: '华为码道 (CodeArts)',
            shortName: '华为码道',
            region: 'cn',
            badge: 'codearts.huaweicloud.com',
            description: '华为云码道 CodeArts Agent 独立专区 (snap-access.cn-north-4.myhuaweicloud.com)：1:1 官方 CodeArts Agent 26.9.902 协议与 SDK-HMAC-SHA256 签名，支持华为云 OAuth (PKCE + DPoP ES256 自动续期)、桌面端 Session JSON 导入、永久 AK/SK 直签、每日签到领 1000 积分与套餐积分实时查询',
            defaultEndpoint: CODEARTS_SNAP_HOST,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: '18 9 * * *',
            defaultClaimCron: '24 9 * * *',
            loginModes: [
                {
                    id: 'paste_callback',
                    label: '华为云 OAuth 授权登录（推荐，支持云端浏览器自动拦截 / 粘贴回调 URL + DPoP 自动续期）',
                    description: '1:1 复刻 CodeArts Agent PKCE + DPoP ES256 登录流，云端隔离浏览器自动捕获 127.0.0.1 回调并走代理换取 STS 凭据',
                },
                {
                    id: 'token',
                    label: '导入桌面端 Session JSON 或永久 AK/SK 直录',
                    description: '粘贴 CodeArts Agent 解密 Session JSON（保留 DPoP 私钥支持自动续期），或直接填写华为云永久 AK/SK / STS 凭据',
                },
            ],
            authFields: [
                {
                    key: 'sessionJson',
                    label: '桌面端 Session JSON（可选，粘贴后自动解析 AK/SK/STS/RefreshToken/DPoP）',
                    type: 'textarea',
                    required: false,
                    placeholder: '{"accessKey":"...","secretKey":"...","securitytoken":"...","refresh_token":"...","loginContext":{...}}',
                },
                {
                    key: 'accessKey',
                    label: 'Access Key (AK，未填 Session JSON 时必填)',
                    type: 'text',
                    required: false,
                    placeholder: '华为云永久 AK 或 STS 临时 access_key_id',
                },
                {
                    key: 'secretKey',
                    label: 'Secret Key (SK，未填 Session JSON 时必填)',
                    type: 'password',
                    required: false,
                    placeholder: '华为云 SK 或 STS 临时 secret_access_key',
                },
                {
                    key: 'securityToken',
                    label: 'Security Token（仅 STS 临时凭据需要，永久 AK/SK 请留空）',
                    type: 'password',
                    required: false,
                    placeholder: 'X-Security-Token（永久 AK/SK 留空）',
                },
                {
                    key: 'refreshToken',
                    label: 'Refresh Token（可选，配合 DPoP 用于自动续期）',
                    type: 'password',
                    required: false,
                    placeholder: 'STS OAuth refresh_token',
                },
                {
                    key: 'endpoint',
                    label: '自定义网关地址（可选，留空走华为云北京四官方节点）',
                    type: 'text',
                    required: false,
                    placeholder: CODEARTS_SNAP_HOST,
                },
            ],
            activities: [
                {
                    id: 'daily_checkin',
                    name: '每日签到领积分（运营活动）',
                    description: '调用 /v1/ops/delivery?channel=IDE 扫描可领取活动并通过 /v1/ops/claim 幂等领取每日签到 1000 积分',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询积分套餐余额与模型目录',
                    description: '调用 /snap-manager/v1/statistics/plugin 查询套餐总积分/剩余/到期日，并校验 /v1/model/builtin 通道可用性',
                    category: 'quota',
                    supportsBatch: true,
                },
                {
                    id: 'caller_identity',
                    name: '校验华为云账号身份 (CallerIdentity)',
                    description: '调用 sts.cn-north-4.myhuaweicloud.com/v5/caller-identity 校验 AK/SK/STS 凭据有效性并获取账号名',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels,
        },

        prepareChatRequest(account, req) {
            const creds = extractCodeArtsCredentials(account);
            const upstreamModel = resolveCodeArtsModel(req.upstreamModel || req.model);
            const snapHost = getCodeArtsSnapHostCandidates(creds)[0];
            const url = `${snapHost}${CODEARTS_CHAT_PATH}`;
            const rawBody = req.body && typeof req.body === 'object' ? { ...req.body } : {};

            // Sanitize tool history + rewrite developer -> system + scrub foreign IDE system prompts
            if (Array.isArray(rawBody.messages)) {
                const roleFixed = rawBody.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                const cleanedMsgs = sanitizeToolHistory(roleFixed).messages;
                rawBody.messages = cleanedMsgs
                    .filter((m) => {
                        if (!req.degraded)
                            return true;
                        const role = String(m?.role || '');
                        return role !== 'system' && role !== 'developer';
                    })
                    .map((m) => {
                        if (!m || typeof m !== 'object')
                            return m;
                        const role = String(m.role || '');
                        if (role !== 'system' && role !== 'developer')
                            return m;
                        if (typeof m.content === 'string') {
                            return { ...m, role: 'system', content: scrubForeignCodeArtsText(m.content) };
                        }
                        if (Array.isArray(m.content)) {
                            return {
                                ...m,
                                role: 'system',
                                content: m.content.map((p) => (p && typeof p.text === 'string'
                                    ? { ...p, text: scrubForeignCodeArtsText(p.text) }
                                    : p)),
                            };
                        }
                        return { ...m, role: 'system' };
                    });
            }
            if (rawBody.max_tokens === undefined && rawBody.max_completion_tokens !== undefined) {
                rawBody.max_tokens = rawBody.max_completion_tokens;
            }
            for (const drop of [
                'max_completion_tokens',
                'text',
                'metadata',
                'prompt_cache_key',
                'output_config',
                'context_management',
                'reasoning',
                'thinking',
            ]) {
                delete rawBody[drop];
            }
            if (/\bkimi\b/i.test(upstreamModel)) {
                rawBody.temperature = 1;
                delete rawBody.top_p;
            }

            const body = {
                ...rawBody,
                model: upstreamModel,
                stream: true,
                stream_options: rawBody.stream_options && typeof rawBody.stream_options === 'object'
                    ? { include_usage: true, ...rawBody.stream_options }
                    : { include_usage: true },
            };

            const baseHeaders = buildCodeArtsBaseHeaders(account, creds, upstreamModel);
            baseHeaders.accept = 'text/event-stream';

            const prepared = {
                url,
                method: 'POST',
                headers: baseHeaders,
                body,
                disguiseReport: `CodeArtsAgent/${CODEARTS_PLUGIN_VERSION} (${creds.credentialKind === 'aksk' ? 'AK/SK' : 'STS-HMAC'}, sid=${baseHeaders['x-ot-session-id']}, model=${upstreamModel}${req.degraded ? ', degraded' : ''})`,
                upstreamProtocol: 'openai-chat',
                // Force upstream streaming so stream-only models like glm-5.3 never hit empty-body HTTP 400
                forceUpstreamStream: true,
            };
            return signPreparedRequest(account, prepared);
        },

        signPreparedRequest,
        classifyUpstreamError: classifyCodeArtsUpstreamError,
        getUpstreamCooldownMs: getCodeArtsCooldownMs,

        async refreshCredentials(account) {
            const creds = extractCodeArtsCredentials(account);
            if (!isCodeArtsRefreshable(creds)) {
                return null;
            }
            const inflightKey = `${account.id}:${creds.refreshToken}`;
            if (!refreshInFlight.has(inflightKey)) {
                const promise = (async () => {
                    const doReq = (req) => transport.requestJson(account, req);
                    const refreshed = await refreshCodeArtsToken(doReq, creds);
                    if (!refreshed) {
                        return null;
                    }
                    return {
                        credentials: {
                            ...account.credentials,
                            credentialKind: 'sts',
                            accessKey: refreshed.accessKey,
                            secretKey: refreshed.secretKey,
                            securityToken: refreshed.securityToken,
                            refreshToken: refreshed.refreshToken,
                            expiresAt: refreshed.expiresAt,
                            refreshedAt: Date.now(),
                        },
                        expiresAt: refreshed.expiresAt,
                    };
                })().finally(() => {
                    refreshInFlight.delete(inflightKey);
                });
                refreshInFlight.set(inflightKey, promise);
            }
            return refreshInFlight.get(inflightKey);
        },

        async syncModels(account) {
            const creds = extractCodeArtsCredentials(account);
            if (!creds.accessKey || !creds.secretKey) {
                throw new Error('账号缺少华为码道 AK/SK 凭据');
            }
            const doReq = (req) => transport.requestJson(account, req);
            const res = await signedCodeArtsRequest(doReq, creds, account.id, {
                method: 'GET',
                path: CODEARTS_BUILTIN_MODELS_PATH,
                extraHeaders: { 'Agent-Type': 'PromptCenter' },
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300) {
                const { code, message } = extractCodeArtsErrorCode(res.data ?? res.rawText);
                throw new Error(`同步华为码道模型目录失败 (HTTP ${res.status}): ${code ? `${code} ` : ''}${message || res.rawText?.slice(0, 160) || '未知错误'}`);
            }
            const parsed = parseCodeArtsBuiltinModels(res.data);
            const effective = parsed.length > 0 ? parsed : CODEARTS_DEFAULT_MODELS;
            const syncedAt = Date.now();
            return effective.map((m) => ({
                modelId: m.id,
                upstreamId: m.id,
                displayName: `${m.name} (华为码道${m.creditRatio ? ` ${m.creditRatio}` : ''})`,
                aliases: [`codearts/${m.id}`],
                capabilities: {
                    chat: true,
                    reasoning: m.supportsReasoning,
                    vision: m.supportsImages,
                    tools: true,
                    ...(m.creditRatio ? { credits: m.creditRatio, creditRatio: m.creditRatio } : {}),
                    maxInputTokens: m.maxInputTokens || (/deepseek|kimi/i.test(String(m.id || '')) ? 262_144 : 202_752),
                    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
                    syncedAt,
                },
            }));
        },

        async executeActivity(activityId, account) {
            const creds = extractCodeArtsCredentials(account);
            if (!creds.accessKey || !creds.secretKey) {
                return { success: false, message: '账号缺少华为码道 AK/SK 凭据，请先 OAuth 登录或导入 Session JSON' };
            }
            const doReq = (req) => transport.requestJson(account, req);

            if (activityId === 'caller_identity') {
                const info = await fetchCodeArtsCallerIdentity(doReq, creds, account.id);
                if (!info.ok) {
                    const cls = classifyCodeArtsUpstreamError(info.status, info.raw ?? info.rawText);
                    return {
                        success: false,
                        message: cls === 'token_expired'
                            ? `华为云凭据已失效 (HTTP ${info.status})，请刷新凭证或重新登录`
                            : `查询 CallerIdentity 失败 (HTTP ${info.status}): ${info.error || info.rawText?.slice(0, 140) || '未知错误'}`,
                    };
                }
                const label = info.userName || info.userId || '已通过';
                return {
                    success: true,
                    message: `华为云凭据有效：${label}${info.domainId ? ` (Domain: ${info.domainId.slice(0, 10)}...)` : ''}`,
                    rewardSummary: '凭据有效',
                    data: {
                        userId: info.userId,
                        userName: info.userName,
                        domainId: info.domainId,
                        credentialKind: creds.credentialKind,
                    },
                };
            }

            if (activityId === 'daily_checkin') {
                const delivRes = await signedCodeArtsRequest(doReq, creds, account.id, {
                    method: 'GET',
                    path: CODEARTS_WELFARE_DELIVERY_PATH,
                    query: 'channel=IDE',
                    extraHeaders: { 'Agent-Type': 'PromptCenter' },
                    timeoutMs: 15_000,
                });
                if (delivRes.status < 200 || delivRes.status >= 300) {
                    const { code, message } = extractCodeArtsErrorCode(delivRes.data ?? delivRes.rawText);
                    return {
                        success: false,
                        message: `查询华为码道运营活动失败 (HTTP ${delivRes.status}): ${code ? `${code} ` : ''}${message || delivRes.rawText?.slice(0, 160) || ''}`,
                    };
                }
                const env = delivRes.data && typeof delivRes.data === 'object' ? delivRes.data : {};
                if (typeof env.code === 'number' && env.code !== 0) {
                    return {
                        success: false,
                        message: `华为码道活动接口返回错误 (${env.code}): ${env.message || '未知错误'}`,
                    };
                }
                const items = Array.isArray(env.data?.items) ? env.data.items : [];
                const claimable = items.filter((c) => {
                    if (!c || typeof c !== 'object' || !c.claimable)
                        return false;
                    const t = String(c.type || '').toUpperCase();
                    if (t === 'INVITE_USER' || t === 'STUDENT_CERTIFIED')
                        return false;
                    const mode = String(c.extra?.triggerMode || '');
                    return mode === '' || mode === 'MANUAL_CLAIM';
                });
                if (claimable.length === 0) {
                    const loginCamp = items.find((c) => String(c?.type || '').toUpperCase() === 'USER_LOGIN');
                    const statusLabel = loginCamp?.status ? `（${loginCamp.title || '每日签到'}: ${loginCamp.status}）` : '';
                    return {
                        success: true,
                        alreadyCompleted: true,
                        message: `今日暂无新的可领签到活动${statusLabel}`,
                        rewardSummary: '今日已签',
                        data: { campaigns: items },
                    };
                }
                const claimed = [];
                const skipped = [];
                let totalReward = 0;
                for (const camp of claimable) {
                    const claimRes = await signedCodeArtsRequest(doReq, creds, account.id, {
                        method: 'POST',
                        path: CODEARTS_WELFARE_CLAIM_PATH,
                        extraHeaders: { 'Agent-Type': 'PromptCenter' },
                        body: {
                            campaignId: camp.campaignId,
                            idempotentKey: crypto.randomUUID(),
                            channel: 'IDE',
                        },
                        timeoutMs: 15_000,
                    });
                    if (claimRes.status < 200 || claimRes.status >= 300) {
                        const { code, message } = extractCodeArtsErrorCode(claimRes.data ?? claimRes.rawText);
                        return {
                            success: false,
                            message: `领取「${camp.title || camp.campaignId}」失败 (HTTP ${claimRes.status}): ${code ? `${code} ` : ''}${message || ''}`,
                        };
                    }
                    const cEnv = claimRes.data && typeof claimRes.data === 'object' ? claimRes.data : {};
                    if (cEnv.code === 0) {
                        const amt = Number(camp.benefitAmount || 0);
                        if (Number.isFinite(amt) && amt > 0)
                            totalReward += amt;
                        claimed.push({
                            campaignId: camp.campaignId,
                            title: camp.title || `活动#${camp.campaignId}`,
                            amount: amt,
                            unit: camp.benefitUnit || '积分',
                        });
                        // claim 的 code:0 只是「受理」；运营福利需 confirm 确认领取（参考实现抓包结论）
                        await signedCodeArtsRequest(doReq, creds, account.id, {
                            method: 'POST',
                            path: CODEARTS_WELFARE_CONFIRM_PATH,
                            extraHeaders: { 'Agent-Type': 'PromptCenter' },
                            body: { campaignId: camp.campaignId },
                            timeoutMs: 15_000,
                        }).catch(() => null);
                    }
                    else if (cEnv.code === 40001 && String(cEnv.message || '').includes('刷新时间')) {
                        skipped.push(`${camp.title || camp.campaignId}: 今日已领`);
                    }
                    else {
                        skipped.push(`${camp.title || camp.campaignId}: ${cEnv.message || `code ${cEnv.code}`}`);
                    }
                }
                if (claimed.length > 0) {
                    // 回读 delivery 验证到账：claim/confirm 都只回 code:0（受理 ≠ 到账）
                    let confirmedCount = 0;
                    const pendingTitles = [];
                    try {
                        const reDeliv = await signedCodeArtsRequest(doReq, creds, account.id, {
                            method: 'GET',
                            path: CODEARTS_WELFARE_DELIVERY_PATH,
                            query: 'channel=IDE',
                            extraHeaders: { 'Agent-Type': 'PromptCenter' },
                            timeoutMs: 15_000,
                        });
                        const reItems = Array.isArray(reDeliv.data?.data?.items) ? reDeliv.data.data.items : [];
                        const byId = new Map(reItems.map((c) => [String(c?.campaignId ?? ''), c]));
                        for (const c of claimed) {
                            const row = byId.get(String(c.campaignId));
                            const st = String(row?.status || '').toUpperCase();
                            if ((st === 'CONFIRMED' || st === 'CONSUMED') && row?.claimable !== true)
                                confirmedCount++;
                            else
                                pendingTitles.push(c.title);
                        }
                    }
                    catch {
                        // 回读失败不影响领取结果
                    }
                    const names = claimed.map((x) => `${x.title}${x.amount ? ` (+${x.amount}${x.unit})` : ''}`).join('、');
                    const confirmNote = pendingTitles.length > 0
                        ? `（确认到账 ${confirmedCount}/${claimed.length}，待确认: ${pendingTitles.join('、')}）`
                        : `（已确认到账 ${confirmedCount}/${claimed.length}）`;
                    return {
                        success: true,
                        message: `华为码道签到领取成功：${names}${confirmNote}`,
                        rewardSummary: totalReward > 0 ? `+${totalReward} 积分` : `领取 ${claimed.length} 项`,
                        data: { claimed, skipped, confirmedCount, pendingTitles },
                    };
                }
                return {
                    success: true,
                    alreadyCompleted: true,
                    message: skipped.length > 0 ? `今日已领：${skipped.join('；')}` : '今日签到已完成',
                    rewardSummary: '今日已签',
                    data: { claimed, skipped },
                };
            }

            if (activityId === 'get_balance') {
                const [statRes, modelRes] = await Promise.all([
                    signedCodeArtsRequest(doReq, creds, account.id, {
                        method: 'GET',
                        path: CODEARTS_STATISTICS_PATH,
                        extraHeaders: { 'Agent-Type': 'PromptCenter' },
                        timeoutMs: 15_000,
                    }).catch((err) => ({ status: 0, error: err?.message || String(err), data: null, rawText: '' })),
                    signedCodeArtsRequest(doReq, creds, account.id, {
                        method: 'GET',
                        path: CODEARTS_BUILTIN_MODELS_PATH,
                        extraHeaders: { 'Agent-Type': 'PromptCenter' },
                        timeoutMs: 15_000,
                    }).catch((err) => ({ status: 0, error: err?.message || String(err), data: null, rawText: '' })),
                ]);

                const statCls = statRes.status >= 400 ? classifyCodeArtsUpstreamError(statRes.status, statRes.data ?? statRes.rawText) : '';
                const modelCls = modelRes.status >= 400 ? classifyCodeArtsUpstreamError(modelRes.status, modelRes.data ?? modelRes.rawText) : '';
                if (statCls === 'token_expired' || modelCls === 'token_expired') {
                    return {
                        success: false,
                        message: `华为码道凭据已失效 (HTTP ${statRes.status || modelRes.status})，请点击「刷新凭证」或重新登录`,
                    };
                }

                const models = modelRes.status >= 200 && modelRes.status < 300
                    ? parseCodeArtsBuiltinModels(modelRes.data)
                    : [];
                const modelsOk = modelRes.status >= 200 && modelRes.status < 300;
                const stat = statRes.status >= 200 && statRes.status < 300
                    ? parseCodeArtsCreditStatistics(statRes.data)
                    : { ok: false, error: statRes.error || `HTTP ${statRes.status || 0}` };

                const ok = (stat.ok || modelsOk);
                if (!ok) {
                    return {
                        success: false,
                        message: `华为码道余额/模型探测失败：statistics HTTP ${statRes.status || 0}, builtin HTTP ${modelRes.status || 0}`,
                    };
                }

                const items = [
                    {
                        name: '积分套餐统计',
                        passed: Boolean(stat.ok),
                        status: stat.available
                            ? `剩余 ${stat.remain} / ${stat.total} 积分 (${stat.planName || '正常'})`
                            : (stat.ok ? (stat.reason || '非积分套餐') : String(stat.error || '查询失败')),
                        detail: stat.resetDate ? `重置/到期: ${stat.resetDate}` : (stat.status || ''),
                    },
                    {
                        name: '推理模型通道 (/v1/model/builtin)',
                        passed: modelsOk,
                        status: modelsOk ? `${models.length} 个模型可用` : `HTTP ${modelRes.status || '失败'}`,
                        detail: getCodeArtsSnapHostCandidates(creds)[0],
                    },
                ];

                const quotaUpdate = stat.available
                    ? {
                        remain: stat.remain,
                        remainKnown: true,
                        remainCredits: stat.remain,
                        total: stat.total,
                        used: stat.used,
                        planName: stat.planName,
                        nearestExpiryAt: stat.nearestExpiryAt,
                        expiringRemain: stat.expiringRemain,
                        packages: stat.packages,
                        updatedAt: Date.now(),
                    }
                    : {
                        remainKnown: false,
                        ...(stat.planName ? { planName: stat.planName } : {}),
                        ...(stat.nearestExpiryAt ? { nearestExpiryAt: stat.nearestExpiryAt } : {}),
                        updatedAt: Date.now(),
                    };

                const rewardSummary = stat.available
                    ? `${stat.remain} 积分`
                    : modelsOk
                        ? `${models.length} 模型就绪`
                        : '凭据有效';

                return {
                    success: true,
                    message: stat.available
                        ? `华为码道通道正常 · ${stat.planName} · 剩余 ${stat.remain}/${stat.total} 积分${stat.resetDate ? `（重置: ${stat.resetDate}）` : ''} · ${models.length || CODEARTS_DEFAULT_MODELS.length} 个模型`
                        : `华为码道通道正常${stat.reason ? ` · ${stat.reason}` : ''} · ${models.length || CODEARTS_DEFAULT_MODELS.length} 个模型`,
                    rewardSummary,
                    quotaUpdate,
                    data: {
                        statistics: stat,
                        modelsCount: models.length,
                        credentialKind: creds.credentialKind,
                        items,
                    },
                };
            }

            return { success: false, message: `华为码道不支持动作: ${activityId}` };
        },
    };
}
