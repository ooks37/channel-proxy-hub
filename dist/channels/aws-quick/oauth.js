// Native Amazon Quick desktop OAuth PKCE sign-in, token refresh, and multi-format
// credential ingestion (magpie-AWS-Quick-bridge, aws-quickwork-2api, quick2api).
// All HTTP calls route through ZYAPI's proxy-enforced transport.

import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const GATEWAY_WS_PATH = '/ws/service/SpaceNeedleConversationService/operation/ChatBidirectionalStream';
export const QUICK_APP_VERSION = (process.env.AWS_QUICK_APP_VERSION || '1.2.4660').trim() || '1.2.4660';
export function getQuickAppVersion() {
    return getDynamicClientVersion('awsQuick', QUICK_APP_VERSION);
}
export const QUICK_SURFACE = (process.env.AWS_QUICK_SURFACE || 'QUICK_WORK_DESKTOP_WINDOWS').trim() || 'QUICK_WORK_DESKTOP_WINDOWS';
const ENTERPRISE_SCOPE = 'openid profile email';

const SOCIAL_DISCOVERY = {
    prod: 'https://quick.aws.com/sn',
    beta: 'https://devtest.quicksuite.aws.dev/sn',
    integ: 'https://devtest.quicksuite.aws.dev/sn',
    dev: 'https://devtest.quicksuite.aws.dev/sn',
};

export const SOCIAL_DATA_PLANE = {
    prod: 'https://cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',
    beta: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
    integ: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
    dev: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
};

const SOCIAL_SCOPES = {
    prod: ['quicksight:read_write'],
    beta: ['quicksight_test:read_write'],
    integ: ['quicksight_test:read_write'],
    dev: ['quicksight_test:read_write'],
};

const ENTERPRISE_DISCOVERY = {
    prod: 'https://quicksight.aws.amazon.com/sn/start/app-integrations/quickwork-enterprise-login',
    beta: 'https://spaceneedle-alpha.amazon.com/sn/start/app-integrations/quickwork-enterprise-login',
    integ: 'https://spaceneedle-beta.amazon.com/sn/start/app-integrations/quickwork-enterprise-login',
    dev: 'https://spaceneedle-alpha.amazon.com/sn/start/app-integrations/quickwork-enterprise-login',
};

const GATEWAY_ZONE = /\.enterprise\.quick\.aws\.(com|dev)$/i;
const ACCOUNT_ID_RE = /^\d{12}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isDeviceId = (v) => typeof v === 'string' && UUID_RE.test(v.trim());

export function normalizedProvider(provider) {
    const p = String(provider ?? '').trim().toLowerCase();
    return ['social', 'enterprise', 'gateway', 'social_gateway'].includes(p) ? p : 'social';
}

export function normalizedStage(stage) {
    const s = String(stage ?? '').trim().toLowerCase();
    return ['prod', 'beta', 'integ', 'dev'].includes(s) ? s : 'prod';
}

export const isEnterpriseDiscovery = (provider) => provider === 'enterprise' || provider === 'gateway';
export const isGatewayProvider = (provider) => provider === 'gateway' || provider === 'social_gateway';

const dataPlane = (stage) => SOCIAL_DATA_PLANE[stage] || SOCIAL_DATA_PLANE.prod;
const scopesFor = (stage) => SOCIAL_SCOPES[stage] ?? SOCIAL_SCOPES.prod;
const oidcEndpoint = (region) => `https://oidc.${region || 'us-east-1'}.amazonaws.com`;

export function providerFor(provider, tenantUrl) {
    if (provider !== 'enterprise') return provider;
    const tenant = String(tenantUrl ?? '').trim();
    if (!tenant) return provider;
    try {
        const host = new URL(tenant.includes('://') ? tenant : `https://${tenant}`).hostname;
        return GATEWAY_ZONE.test(host) ? 'gateway' : provider;
    }
    catch {
        return provider;
    }
}

export function discoveryURL(provider, stage, region, nonce, port, appVersion = getQuickAppVersion()) {
    const surface = encodeURIComponent(`desktop:${nonce}:${port}:${appVersion}`);
    if (isEnterpriseDiscovery(provider)) {
        let base = ENTERPRISE_DISCOVERY[stage] ?? ENTERPRISE_DISCOVERY.prod;
        if (region && region !== 'dynamic' && region !== 'us-east-1') {
            const u = new URL(base);
            u.host = `${region}.${u.host}`;
            base = u.toString();
        }
        return `${base}?qwSurface=${surface}`;
    }
    return `${SOCIAL_DISCOVERY[stage] ?? SOCIAL_DISCOVERY.prod}?qwSurface=${surface}`;
}

export function redirectURI(provider, port) {
    return isEnterpriseDiscovery(provider) ? `http://localhost:${port}` : `http://127.0.0.1:${port}`;
}

function userInfoBase(provider, stage, tenantUrl) {
    if (isEnterpriseDiscovery(provider)) return tenantUrl ?? '';
    const tenant = String(tenantUrl ?? '').replace(/\/+$/, '');
    return tenant.includes('dp.appintegrations') ? tenant : dataPlane(stage);
}

const oneLine = (v) => (v === null || v === undefined ? '' : String(v).split(/\s+/).filter(Boolean).join(' '));

function firstValue(raw, ...keys) {
    for (const key of keys) {
        const s = oneLine(raw?.[key]);
        if (s) return s;
    }
    return '';
}

export function normalizeUserInfo(raw) {
    const src = raw?.userInfo && typeof raw.userInfo === 'object' ? raw.userInfo : (raw ?? {});
    const pick = (...keys) => firstValue(src, ...keys);
    return {
        email: pick('email', 'emailAddress'),
        userName: pick('userName', 'user_name', 'username'),
        displayName: pick('displayName', 'display_name'),
        userArn: pick('userArn', 'user_arn', 'quicksightExternalUserArn', 'quicksight_external_user_arn'),
        awsAccountId: pick('awsAccountId', 'aws_account_id', 'accountId'),
        accountName: pick('accountName', 'account_name'),
    };
}

export function decodeJWT(token) {
    const part = String(token ?? '').split('.')[1];
    if (!part) return null;
    try {
        const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        return claims && typeof claims === 'object' ? claims : null;
    }
    catch {
        return null;
    }
}

function tokensFrom(raw) {
    const expiresIn = Number(raw?.expires_in ?? raw?.expiresIn);
    return {
        accessToken: firstValue(raw, 'access_token', 'accessToken'),
        refreshToken: firstValue(raw, 'refresh_token', 'refreshToken'),
        idToken: firstValue(raw, 'id_token', 'idToken'),
        expiresIn: Number.isFinite(expiresIn) ? Math.trunc(expiresIn) : 0,
    };
}

export function resourceFor(tenantUrl) {
    const tenant = String(tenantUrl ?? '').trim();
    if (!tenant) return '';
    try {
        const u = new URL(tenant.includes('://') ? tenant : `https://${tenant}`);
        return `${u.protocol}//${u.hostname}`;
    }
    catch {
        return '';
    }
}

export function enterpriseScope(metadata) {
    const listed = Array.isArray(metadata?.scopes_supported)
        ? metadata.scopes_supported.filter((s) => typeof s === 'string' && s.trim())
        : [];
    return listed.length && !listed.includes('openid') ? listed.join(' ') : ENTERPRISE_SCOPE;
}

export class QuickHttpError extends Error {
    constructor(status, host, body) {
        super(`HTTP ${status} from ${host}: ${body}`);
        this.status = status;
        this.body = body;
    }
}

async function doJsonRequest(reqFn, url, opts = {}) {
    const host = (() => {
        try {
            return new URL(url).host;
        }
        catch {
            return url;
        }
    })();
    const res = await reqFn({
        method: opts.method || 'GET',
        url,
        headers: opts.headers || {},
        body: opts.body,
        timeoutMs: opts.timeoutMs ?? 30_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new QuickHttpError(res.status, host, String(res.rawText || '').trim().slice(0, 300));
    }
    if (res.data && typeof res.data === 'object') return res.data;
    throw new Error(`invalid JSON from ${host}`);
}

const postJSON = (reqFn, url, payload, headers = {}) =>
    doJsonRequest(reqFn, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
        body: payload,
    });

const postForm = (reqFn, url, form) =>
    doJsonRequest(reqFn, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
    });

async function serverMetadata(reqFn, authEndpoint) {
    try {
        const origin = new URL(authEndpoint).origin;
        return await doJsonRequest(reqFn, `${origin}/.well-known/oauth-authorization-server`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs: 8_000,
        });
    }
    catch {
        return null;
    }
}

export function claimedUserInfo(tokens) {
    const claims = { ...decodeJWT(tokens?.accessToken), ...decodeJWT(tokens?.idToken) };
    const text = (...keys) => keys.map((k) => claims[k]).find((v) => typeof v === 'string' && v.trim())?.trim() ?? '';
    const arn = [text('userArn', 'user_arn', 'actor_arn'), text('sub')].find((v) => v.startsWith('arn:')) ?? '';
    const account = text('awsAccountId', 'aws_account_id', 'accountId', 'account_id');
    return {
        email: text('email', 'emailAddress') || (text('preferred_username').includes('@') ? text('preferred_username') : ''),
        userName: text('userName', 'user_name', 'username', 'preferred_username'),
        displayName: text('displayName', 'display_name', 'name'),
        userArn: arn,
        awsAccountId: ACCOUNT_ID_RE.test(account) ? account : (/^arn:[^:]*:[^:]*:[^:]*:(\d{12}):/.exec(arn)?.[1] ?? ''),
        accountName: text('accountName', 'account_name'),
    };
}

async function gatewayUserInfo(reqFn, tenantUrl, tokens, known) {
    const claimed = claimedUserInfo(tokens);
    const kept = (v) => String(v ?? '').trim();
    if ((claimed.awsAccountId || kept(known?.awsAccountId)) && (claimed.userArn || kept(known?.actorArn))) return claimed;
    const tenant = kept(tenantUrl).replace(/\/+$/, '');
    if (!tenant) return claimed;
    let asked;
    try {
        const raw = await doJsonRequest(reqFn, `${tenant.includes('://') ? tenant : `https://${tenant}`}/identityservice/users/currentUser`, {
            method: 'GET',
            headers: { Accept: 'application/json', Authorization: `Bearer ${tokens.accessToken}` },
            timeoutMs: 10_000,
        });
        asked = normalizeUserInfo(['user_info', 'UserInfo', 'user'].map((k) => raw[k]).find((v) => v && typeof v === 'object') ?? raw);
    }
    catch {
        return claimed;
    }
    if (!asked.userArn.startsWith('arn:')) asked.userArn = '';
    if (!ACCOUNT_ID_RE.test(asked.awsAccountId)) {
        asked.awsAccountId = /^arn:[^:]*:[^:]*:[^:]*:(\d{12}):/.exec(asked.userArn)?.[1] ?? '';
    }
    return Object.fromEntries(Object.keys(claimed).map((k) => [k, claimed[k] || asked[k] || '']));
}

const unknownOperation = (e) => e instanceof QuickHttpError && e.status === 404 && /UnknownOperation/i.test(e.body);

async function fetchUserInfo(reqFn, provider, stage, tenantUrl, tokens, known) {
    if (!tokens.accessToken) throw new Error('token response has no access_token');
    if (isGatewayProvider(provider)) return { provider, info: await gatewayUserInfo(reqFn, tenantUrl, tokens, known) };
    const base = userInfoBase(provider, stage, tenantUrl).replace(/\/+$/, '');
    if (!base) throw new Error('discovery response has no tenant_url');
    try {
        const raw = await postJSON(reqFn, `${base}/integration/quick-work/user-info`, {}, {
            Authorization: `Bearer ${tokens.accessToken}`,
        });
        return { provider, info: normalizeUserInfo(raw) };
    }
    catch (e) {
        if (provider !== 'enterprise' || !unknownOperation(e)) throw e;
        return { provider: 'gateway', info: await gatewayUserInfo(reqFn, tenantUrl, tokens, known) };
    }
}

const prefer = (value, fallback) => (String(value ?? '').trim() ? String(value).trim() : String(fallback ?? '').trim());

export function buildCredentialsFromSession(base, tokens, info = {}) {
    const accessToken = String(tokens.accessToken || '').trim();
    const idToken = String(tokens.idToken || '').trim();
    if (!idToken && !accessToken) throw new Error('AWS Quick 响应缺少 id_token 与 access_token');

    const stage = normalizedStage(base.stage);
    const quickProvider = normalizedProvider(base.quickProvider);
    let tenantUrl = String(base.tenantUrl ?? '').trim() || dataPlane(stage);
    tenantUrl = tenantUrl.replace(/\/+$/, '');
    if (!tenantUrl.includes('://')) tenantUrl = `https://${tenantUrl}`;
    let parsed;
    try {
        parsed = new URL(tenantUrl);
    }
    catch {
        throw new Error(`无法从 tenantUrl 推导 wsHost: ${JSON.stringify(tenantUrl)}`);
    }
    if (!parsed?.host) throw new Error(`无效的 tenantUrl: ${JSON.stringify(tenantUrl)}`);

    const claims = decodeJWT(idToken) ?? decodeJWT(accessToken);
    const sub = typeof claims?.sub === 'string' ? claims.sub : '';
    const actorArn = prefer(info.userArn, sub.startsWith('arn:') ? sub : base.actorArn);
    const region = prefer(base.region, typeof claims?.region === 'string' ? claims.region : 'us-east-1') || 'us-east-1';

    let expiresAt = 0;
    if (tokens.expiresIn > 0) expiresAt = Date.now() + tokens.expiresIn * 1000;
    else if (Number(claims?.exp) > 0) expiresAt = Number(claims.exp) * 1000;
    else if (Number(base.expiresAt) > 0) expiresAt = Number(base.expiresAt);

    const email = prefer(info.email, base.email);
    const displayName = prefer(info.displayName, base.displayName);
    const accountName = prefer(info.accountName, base.accountName);
    const userName = prefer(info.userName, base.userName);
    const awsAccountId = prefer(
        info.awsAccountId || (typeof claims?.aws_account_id === 'string' ? claims.aws_account_id : ''),
        base.awsAccountId,
    );

    const creds = {
        authKind: 'oauth',
        quickProvider,
        stage,
        region,
        tenantUrl,
        wsHost: parsed.protocol === 'http:' ? `ws://${parsed.host}` : parsed.host,
        wsPath: isGatewayProvider(quickProvider) ? GATEWAY_WS_PATH : String(base.wsPath || '').trim(),
        accessToken,
        refreshToken: prefer(tokens.refreshToken, base.refreshToken),
        idToken,
        expiresAt,
        actorArn,
        awsAccountId,
        email,
        userName,
        displayName,
        accountName,
        accountId: email || userName || displayName || actorArn || base.accountId || parsed.hostname,
        clientId: String(base.clientId ?? '').trim(),
        clientSecret: String(base.clientSecret ?? '').trim(),
        issuerUrl: String(base.issuerUrl ?? '').trim(),
        idcRegion: String(base.idcRegion ?? '').trim(),
        tokenEndpoint: String(base.tokenEndpoint ?? '').trim(),
        redirectUri: String(base.redirectUri ?? '').trim(),
        deviceId: isDeviceId(base.deviceId) ? String(base.deviceId).trim() : crypto.randomUUID(),
    };
    return creds;
}

const REFUSED_RE = /invalid_(grant|client)|InvalidGrant|InvalidClient|UnauthorizedClient|unauthorized_client|ExpiredToken|expired/i;

export async function refreshQuickCredentials(transport, account) {
    const c = account?.credentials || {};
    const refreshToken = String(c.refreshToken || c.refresh_token || c.refresh || '').trim();
    if (!refreshToken || refreshToken === 'none') {
        throw new Error('AWS Quick 账号缺少 refreshToken，无法自动续期');
    }
    const reqFn = (req) => transport.requestJson(account, req);
    const stage = normalizedStage(c.stage);
    const provider = providerFor(normalizedProvider(c.quickProvider || c.provider), c.tenantUrl || c.tenant_url);

    let raw;
    try {
        if (isEnterpriseDiscovery(provider)) {
            const tokenEndpoint = String(c.tokenEndpoint || c.token_endpoint || '').trim();
            if (!tokenEndpoint) throw new Error('AWS Quick 企业账号缺少 tokenEndpoint，无法续期');
            const form = {
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: String(c.clientId || c.client_id || ''),
            };
            const clientSecret = String(c.clientSecret || c.client_secret || '').trim();
            if (clientSecret) form.client_secret = clientSecret;
            const resource = resourceFor(c.tenantUrl || c.tenant_url);
            if (resource) form.resource = resource;
            raw = await postForm(reqFn, tokenEndpoint, form);
        }
        else {
            const endpoint = String(c.tokenEndpoint || c.token_endpoint || '').trim()
                || `${oidcEndpoint(c.idcRegion || c.idc_region || c.region || 'us-east-1')}/token`;
            raw = await postJSON(reqFn, endpoint, {
                clientId: String(c.clientId || c.client_id || ''),
                clientSecret: String(c.clientSecret || c.client_secret || ''),
                grantType: 'refresh_token',
                refreshToken,
            });
        }
    }
    catch (e) {
        const refused = e instanceof QuickHttpError && (e.status === 401 || (e.status === 400 && REFUSED_RE.test(e.body)));
        if (refused) throw new Error(`AWS Quick 刷新凭证被拒绝，请重新登录 (${e.message})`);
        throw e;
    }

    const tokens = tokensFrom(raw);
    if (!tokens.accessToken && !tokens.idToken) {
        throw new Error('AWS Quick 刷新响应未返回 access_token 或 id_token');
    }

    let effProvider = provider;
    let info = {
        email: c.email || '',
        userName: c.userName || '',
        displayName: c.displayName || '',
        userArn: c.actorArn || '',
        awsAccountId: c.awsAccountId || '',
        accountName: c.accountName || '',
    };
    try {
        const who = await fetchUserInfo(reqFn, provider, stage, c.tenantUrl || c.tenant_url, tokens, {
            awsAccountId: c.awsAccountId,
            actorArn: c.actorArn,
        });
        effProvider = who.provider;
        info = who.info;
    }
    catch {
        // Keep existing identity metadata if user-info transiently fails after successful refresh.
    }

    const nextCreds = buildCredentialsFromSession({
        ...c,
        quickProvider: effProvider,
        stage,
        refreshToken: tokens.refreshToken || refreshToken,
    }, tokens, info);
    return { credentials: nextCreds };
}

function randomToken() {
    return crypto.randomBytes(32).toString('base64url');
}

function sameSecret(a, b) {
    const x = Buffer.from(String(a ?? ''));
    const y = Buffer.from(String(b ?? ''));
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function appendQuery(endpoint, params) {
    const u = new URL(endpoint);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
}

export class QuickStepError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export class QuickLoginFlow {
    constructor({ provider = 'social', stage = 'prod', region = 'us-east-1', port, appVersion = getQuickAppVersion() }) {
        this.provider = normalizedProvider(provider);
        this.stage = normalizedStage(stage);
        this.region = String(region ?? '').trim() || 'us-east-1';
        this.port = Number(port);
        this.appVersion = appVersion;
        this.redirectUri = redirectURI(this.provider, this.port);
        this.state = randomToken();
        this.nonce = randomToken();
        this.verifier = randomToken();
        this.discovery = null;
        this.clientId = '';
        this.clientSecret = '';
        this.resource = '';
        this.authorizeUrl = '';
        this.created = Date.now();
    }

    get challenge() {
        return crypto.createHash('sha256').update(this.verifier).digest('base64url');
    }

    get loginUrl() {
        return discoveryURL(this.provider, this.stage, this.region, this.nonce, this.port, this.appVersion);
    }

    async processDiscovery(query, reqFn) {
        const q = (...keys) => {
            for (const key of keys) {
                const v = String(query.get(key) ?? '').trim();
                if (v) return v;
            }
            return '';
        };
        if (!sameSecret(query.get('nonce'), this.nonce)) {
            throw new QuickStepError(400, 'AWS Quick discovery nonce 不匹配，请使用本次登录打开的链接');
        }
        if (query.get('error')) {
            throw new QuickStepError(400, `登录失败: ${query.get('error')} ${query.get('error_description') ?? ''}`.trim());
        }
        if (this.authorizeUrl) return this.authorizeUrl;

        const pkce = { code_challenge: this.challenge, code_challenge_method: 'S256' };
        if (isEnterpriseDiscovery(this.provider)) {
            this.discovery = {
                authEndpoint: q('authEndpoint', 'auth_endpoint'),
                tokenEndpoint: q('tokenEndpoint', 'token_endpoint'),
                issuerUrl: q('issuer'),
                tenantUrl: q('tenantUrl', 'tenant_url'),
                region: q('region'),
                idcRegion: '',
                account: [q('account', 'awsAccountId', 'aws_account_id', 'accountId')].find((v) => ACCOUNT_ID_RE.test(v)) ?? '',
            };
            if (!this.discovery.authEndpoint || !this.discovery.tokenEndpoint) {
                throw new QuickStepError(400, 'discovery 回调缺少 authEndpoint/tokenEndpoint');
            }
            this.provider = providerFor(this.provider, this.discovery.tenantUrl);
            this.clientId = q('clientId', 'client_id');
            this.clientSecret = q('clientSecret', 'client_secret');
            this.resource = q('resource') || resourceFor(this.discovery.tenantUrl);
            const params = {
                response_type: 'code',
                client_id: this.clientId,
                redirect_uri: this.redirectUri,
                scope: enterpriseScope(await serverMetadata(reqFn, this.discovery.authEndpoint)),
                state: this.state,
                ...pkce,
                access_type: 'offline',
                prompt: 'consent',
            };
            if (this.resource) params.resource = this.resource;
            this.authorizeUrl = appendQuery(this.discovery.authEndpoint, params);
            return this.authorizeUrl;
        }

        const issuerUrl = q('issuerUrl', 'issuer_url', 'issuer');
        if (!issuerUrl) throw new QuickStepError(400, 'discovery 回调未提供 issuerUrl');
        const idcRegion = q('idcRegion', 'idc_region') || this.region || 'us-east-1';
        this.discovery = {
            authEndpoint: '',
            tokenEndpoint: '',
            issuerUrl,
            tenantUrl: q('tenantUrl', 'tenant_url'),
            region: this.region,
            idcRegion,
        };
        let client;
        try {
            client = await postJSON(reqFn, `${oidcEndpoint(idcRegion)}/client/register`, {
                clientName: 'AmazonQuick-Desktop',
                clientType: 'public',
                scopes: scopesFor(this.stage),
                grantTypes: ['authorization_code', 'refresh_token'],
                redirectUris: [this.redirectUri],
                issuerUrl,
            });
        }
        catch (e) {
            throw new QuickStepError(502, `OIDC 客户端注册失败: ${e.message}`);
        }
        this.clientId = firstValue(client, 'clientId', 'client_id');
        this.clientSecret = firstValue(client, 'clientSecret', 'client_secret');
        if (!this.clientId) throw new QuickStepError(502, 'OIDC 客户端注册未返回 clientId');
        this.authorizeUrl = appendQuery(`${oidcEndpoint(idcRegion)}/authorize`, {
            response_type: 'code',
            client_id: this.clientId,
            redirect_uri: this.redirectUri,
            scope: scopesFor(this.stage).join(' '),
            state: this.state,
            ...pkce,
        });
        return this.authorizeUrl;
    }

    async exchangeCode(code, reqFn) {
        if (isEnterpriseDiscovery(this.provider)) {
            const form = {
                grant_type: 'authorization_code',
                code,
                redirect_uri: this.redirectUri,
                client_id: this.clientId,
                code_verifier: this.verifier,
            };
            if (this.clientSecret) form.client_secret = this.clientSecret;
            if (this.resource) form.resource = this.resource;
            return tokensFrom(await postForm(reqFn, this.discovery.tokenEndpoint, form));
        }
        return tokensFrom(await postJSON(reqFn, `${oidcEndpoint(this.discovery.idcRegion)}/token`, {
            clientId: this.clientId,
            clientSecret: this.clientSecret,
            grantType: 'authorization_code',
            code,
            redirectUri: this.redirectUri,
            codeVerifier: this.verifier,
        }));
    }

    async complete(query, reqFn) {
        if (query.get('error')) {
            throw new QuickStepError(400, `登录失败: ${query.get('error')} ${query.get('error_description') ?? ''}`.trim());
        }
        if (!this.authorizeUrl || !this.discovery) {
            throw new QuickStepError(400, '尚未完成第 1 步 discovery 发现回调');
        }
        if (!sameSecret(query.get('state'), this.state)) {
            throw new QuickStepError(400, 'OAuth state 不匹配');
        }
        const code = query.get('code');
        if (!code) throw new QuickStepError(400, 'OAuth 回调地址缺少 code 参数');

        let tokens;
        try {
            tokens = await this.exchangeCode(code, reqFn);
        }
        catch (e) {
            throw new QuickStepError(502, `OAuth code 换证失败: ${e.message}`);
        }
        let info;
        try {
            const who = await fetchUserInfo(reqFn, this.provider, this.stage, this.discovery.tenantUrl, tokens, {
                awsAccountId: this.discovery.account,
            });
            this.provider = who.provider;
            info = who.info;
        }
        catch (e) {
            throw new QuickStepError(502, `获取 Amazon Quick 用户信息失败: ${e.message}`);
        }
        const d = this.discovery;
        return buildCredentialsFromSession({
            quickProvider: this.provider,
            stage: this.stage,
            region: d.region || this.region,
            tenantUrl: d.tenantUrl,
            awsAccountId: d.account ?? '',
            clientId: this.clientId,
            clientSecret: this.clientSecret,
            issuerUrl: d.issuerUrl,
            idcRegion: d.idcRegion,
            tokenEndpoint: d.tokenEndpoint || `${oidcEndpoint(d.idcRegion)}/token`,
            redirectUri: this.redirectUri,
        }, tokens, info);
    }
}

// ── Credential input parsing (supports magpie JSON, aws-quickwork-2api JSON, quick2api session, or fields) ──

function pickStr(...vals) {
    for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
}

function parseExpMs(raw, claims) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
        const s = raw.trim();
        if (/^\d+$/.test(s)) {
            const n = Number(s);
            return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
        }
        const parsed = Date.parse(s);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return Number(claims?.exp) > 0 ? Number(claims.exp) * 1000 : 0;
}

export function parseAwsQuickCredentialsInput(raw) {
    let obj = {};
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) throw new Error('AWS Quick 凭据不能为空');
        if (trimmed.startsWith('{')) {
            try {
                obj = JSON.parse(trimmed);
            }
            catch {
                throw new Error('AWS Quick 凭据 JSON 格式无效');
            }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
                throw new Error('AWS Quick 凭据 JSON 必须是对象');
            }
        }
        else {
            const clean = trimmed.replace(/^Bearer\s+/i, '').trim();
            if (clean.split('.').length === 3) obj = { idToken: clean };
            else obj = { refreshToken: clean };
        }
    }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        obj = { ...raw };
        const jsonCandidate = pickStr(raw.sessionJson, raw.session_json, raw.credentialsJson, raw.credentials_json);
        if (jsonCandidate) {
            let inner;
            try {
                inner = JSON.parse(jsonCandidate);
            }
            catch {
                throw new Error('AWS Quick Session JSON 格式无效');
            }
            if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
                throw new Error('AWS Quick Session JSON 必须是对象');
            }
            obj = { ...inner, ...obj };
            delete obj.sessionJson;
            delete obj.session_json;
            delete obj.credentialsJson;
            delete obj.credentials_json;
        }
    }
    else {
        throw new Error('AWS Quick 凭据必须为 JSON 或 Token 字符串');
    }

    // Handle magpie auth.json export wrapper ({ "aws-quick": { ... } } or { accounts: [...] })
    if (obj['aws-quick'] && typeof obj['aws-quick'] === 'object' && !Array.isArray(obj['aws-quick'])) {
        obj = { ...obj['aws-quick'], ...obj };
    }

    const accessToken = pickStr(obj.accessToken, obj.access_token, obj.access).replace(/^Bearer\s+/i, '').trim();
    const idToken = pickStr(obj.idToken, obj.id_token, obj.jwt).replace(/^Bearer\s+/i, '').trim();
    const refreshTokenRaw = pickStr(obj.refreshToken, obj.refresh_token, obj.refresh).replace(/^Bearer\s+/i, '').trim();
    const refreshToken = refreshTokenRaw === 'none' ? '' : refreshTokenRaw;

    if (!refreshToken && !idToken && !accessToken) {
        throw new Error('AWS Quick 账号必须提供 idToken / accessToken 或 refreshToken（支持粘贴 aws-quickwork-2api / quick2api / 外部导出 JSON）');
    }

    const stage = normalizedStage(pickStr(obj.stage, obj.build_stage, 'prod'));
    let tenantUrl = pickStr(obj.tenantUrl, obj.tenant_url);
    let wsHost = pickStr(obj.wsHost, obj.ws_host);
    if (!tenantUrl && wsHost) {
        tenantUrl = wsHost.includes('://') ? wsHost.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:') : `https://${wsHost}`;
    }
    if (!tenantUrl) tenantUrl = dataPlane(stage);
    if (!tenantUrl.includes('://')) tenantUrl = `https://${tenantUrl}`;
    tenantUrl = tenantUrl.replace(/\/+$/, '');
    if (!wsHost) {
        try {
            const u = new URL(tenantUrl);
            wsHost = u.protocol === 'http:' ? `ws://${u.host}` : u.host;
        }
        catch {
            // keep empty if malformed
        }
    }

    const rawProvider = pickStr(obj.quickProvider, obj.provider, 'social');
    const quickProvider = providerFor(normalizedProvider(rawProvider), tenantUrl);
    const claims = decodeJWT(idToken) ?? decodeJWT(accessToken);
    const sub = typeof claims?.sub === 'string' ? claims.sub : '';
    const actorArn = pickStr(obj.actorArn, obj.actor_arn, obj.userArn, obj.user_arn, sub.startsWith('arn:') ? sub : '');
    const awsAccountId = pickStr(
        obj.awsAccountId,
        obj.aws_account_id,
        obj.accountId,
        typeof claims?.aws_account_id === 'string' ? claims.aws_account_id : '',
        /^arn:[^:]*:[^:]*:[^:]*:(\d{12}):/.exec(actorArn)?.[1] ?? '',
    );
    const email = pickStr(
        obj.email,
        typeof claims?.email === 'string' ? claims.email : '',
        typeof claims?.preferred_username === 'string' && claims.preferred_username.includes('@') ? claims.preferred_username : '',
    );
    const region = pickStr(obj.region, typeof claims?.region === 'string' ? claims.region : '', 'us-east-1');
    const expiresAt = parseExpMs(obj.expiresAt ?? obj.expires_at ?? obj.expires, claims);
    const deviceId = pickStr(obj.deviceId, obj.device_id);

    const credentials = {
        authKind: 'oauth',
        quickProvider,
        stage,
        region,
        tenantUrl,
        ...(wsHost ? { wsHost } : {}),
        ...(pickStr(obj.wsPath, obj.ws_path) || isGatewayProvider(quickProvider)
            ? { wsPath: pickStr(obj.wsPath, obj.ws_path) || GATEWAY_WS_PATH }
            : {}),
        ...(accessToken ? { accessToken } : {}),
        ...(idToken ? { idToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAt > 0 ? { expiresAt } : {}),
        ...(actorArn ? { actorArn } : {}),
        ...(awsAccountId ? { awsAccountId } : {}),
        ...(email ? { email } : {}),
        ...(pickStr(obj.userName, obj.user_name) ? { userName: pickStr(obj.userName, obj.user_name) } : {}),
        ...(pickStr(obj.displayName, obj.display_name) ? { displayName: pickStr(obj.displayName, obj.display_name) } : {}),
        ...(pickStr(obj.accountName, obj.account_name) ? { accountName: pickStr(obj.accountName, obj.account_name) } : {}),
        ...(pickStr(obj.clientId, obj.client_id) ? { clientId: pickStr(obj.clientId, obj.client_id) } : {}),
        ...(pickStr(obj.clientSecret, obj.client_secret) ? { clientSecret: pickStr(obj.clientSecret, obj.client_secret) } : {}),
        ...(pickStr(obj.issuerUrl, obj.issuer_url) ? { issuerUrl: pickStr(obj.issuerUrl, obj.issuer_url) } : {}),
        ...(pickStr(obj.idcRegion, obj.idc_region) ? { idcRegion: pickStr(obj.idcRegion, obj.idc_region) } : {}),
        ...(pickStr(obj.tokenEndpoint, obj.token_endpoint) ? { tokenEndpoint: pickStr(obj.tokenEndpoint, obj.token_endpoint) } : {}),
        deviceId: isDeviceId(deviceId) ? deviceId : crypto.randomUUID(),
    };
    return { credentials };
}

export function buildAwsQuickTokenCredentials(input = {}) {
    const raw = input.sessionJson || input.credentialsJson || input.credentials || input.idToken || input.accessToken || input.refreshToken || '';
    const parsed = parseAwsQuickCredentialsInput(raw);
    const credentials = { ...parsed.credentials };
    const overrides = {
        quickProvider: input.quickProvider,
        region: input.region,
        tenantUrl: input.tenantUrl || input.endpoint || input.baseUrl,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        tokenEndpoint: input.tokenEndpoint,
        refreshToken: input.refreshToken,
        accessToken: input.accessToken,
        idToken: input.idToken,
    };
    for (const [key, val] of Object.entries(overrides)) {
        const s = pickStr(val);
        if (!s || (s.startsWith('{') && (key === 'accessToken' || key === 'idToken'))) continue;
        credentials[key] = s;
    }
    if (credentials.tenantUrl) {
        if (!credentials.tenantUrl.includes('://')) credentials.tenantUrl = `https://${credentials.tenantUrl}`;
        credentials.tenantUrl = credentials.tenantUrl.replace(/\/+$/, '');
        try {
            const u = new URL(credentials.tenantUrl);
            credentials.wsHost = u.protocol === 'http:' ? `ws://${u.host}` : u.host;
        }
        catch {
            // ignore
        }
        credentials.quickProvider = providerFor(normalizedProvider(credentials.quickProvider), credentials.tenantUrl);
        if (isGatewayProvider(credentials.quickProvider) && !credentials.wsPath) {
            credentials.wsPath = GATEWAY_WS_PATH;
        }
    }
    return { credentials, email: credentials.email || pickStr(input.email) || null };
}
