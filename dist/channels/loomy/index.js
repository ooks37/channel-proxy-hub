import crypto from 'node:crypto';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { openAiChatToAnthropicBody, sanitizeThirdPartyAnthropicBeta, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const LOOMY_DEFAULT_BASE_URL = (process.env.LOOMY_BASE_URL || 'https://loomyad.xunfei.cn/api/v1').replace(/\/+$/, '');
export const LOOMY_AUTH_ORIGIN = (process.env.LOOMY_AUTH_ORIGIN || 'https://loomy.xunfei.cn').replace(/\/+$/, '');
export const LOOMY_DESKTOP_CLIENT_ID = 'loomy-desktop';
export const LOOMY_DESKTOP_REDIRECT_URI = 'loomy-desktop://auth/callback';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export const LOOMY_APP_VERSION = (process.env.LOOMY_APP_VERSION || '2.0.2').trim() || '2.0.2';
export function getLoomyAppVersion() {
    return getDynamicClientVersion('loomy', LOOMY_APP_VERSION);
}
export const LOOMY_KERNEL_VERSION = (process.env.LOOMY_KERNEL_VERSION || '1.4.0').trim() || '1.4.0';
export const LOOMY_KERNEL_HEADER = `pi/${LOOMY_KERNEL_VERSION}`;
export const LOOMY_SESSION_TTL_MS = 14 * 86400_000;
export const LOOMY_CAPTCHA_DEFAULT = {
    enabled: true,
    supplier: 'geetest4',
    captchaId: '6087cc8cc54476ea2a92967c4510dcbe',
    apiServers: ['gcaptcha4.geetest.com'],
    staticServers: ['static.geetest.com', 'static.geevisit.com'],
};
const LOOMY_CLIENT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOOMY_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/;

export function buildLoomyClientHeader(appVer) {
    const fallback = getLoomyAppVersion();
    const v = String(appVer || fallback).trim();
    return `loomy-desktop/${LOOMY_CLIENT_VERSION_RE.test(v) ? v : fallback}`;
}

export function normalizeLoomyDeviceId(value) {
    const s = typeof value === 'string' ? value.trim() : '';
    return LOOMY_DEVICE_ID_RE.test(s) ? s : '';
}

export function normalizeLoomyPhone(raw) {
    let digits = String(raw || '').trim().replace(/[\s\-()]+/g, '');
    if (digits.startsWith('+86'))
        digits = digits.slice(3);
    else if (digits.startsWith('86') && digits.length === 13 && digits[2] === '1')
        digits = digits.slice(2);
    if (!/^1[3-9]\d{9}$/.test(digits)) {
        throw new Error('请输入有效的 11 位中国大陆手机号');
    }
    return digits;
}
export function maskLoomyPhone(phone) {
    const clean = String(phone || '').trim();
    if (clean.length >= 7)
        return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
    return clean ? `****${clean.slice(-2)}` : '****';
}

export function mergeLoomySetCookies(resHeaders, existingCookieHeader = '') {
    const jar = new Map();
    if (typeof existingCookieHeader === 'string' && existingCookieHeader.trim()) {
        for (const seg of existingCookieHeader.split(';')) {
            const trimmed = seg.trim();
            const eq = trimmed.indexOf('=');
            if (eq > 0) {
                const k = trimmed.slice(0, eq).trim();
                const v = trimmed.slice(eq + 1).trim();
                if (k && v)
                    jar.set(k, v);
            }
        }
    }
    const rawSet = resHeaders?.['set-cookie'] ?? resHeaders?.['Set-Cookie'];
    const list = Array.isArray(rawSet) ? rawSet : (typeof rawSet === 'string' && rawSet ? [rawSet] : []);
    for (const item of list) {
        const parts = String(item || '').split(';');
        const pair = (parts[0] || '').trim();
        const eq = pair.indexOf('=');
        if (eq <= 0)
            continue;
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        const expired = parts.slice(1).some((attr) => /^max-age\s*=\s*0$/i.test(attr.trim()));
        if (!name)
            continue;
        if (expired || !val) {
            jar.delete(name);
        }
        else {
            jar.set(name, val);
        }
    }
    const cookieHeader = Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    return {
        cookieHeader,
        jar,
        hasWebSession: jar.has('loomy_web_session'),
    };
}

export function buildLoomyDesktopUserAgent(appVer, platform = 'macos') {
    const fallback = getLoomyAppVersion();
    const v = String(appVer || fallback).trim() || fallback;
    const osToken = String(platform || '').toLowerCase() === 'windows'
        ? 'Windows NT 10.0; Win64; x64'
        : 'Macintosh; Intel Mac OS X 10_15_7';
    return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/${v} Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`;
}

export function buildLoomyWorkspaceHeaders(opts = {}) {
    const appVer = strVal(opts.appVersion, opts.loomyVersion) || getLoomyAppVersion();
    const method = String(opts.method || 'GET').toUpperCase();
    const cookieHeader = String(opts.cookieHeader || '').trim();
    const headers = {
        Accept: 'application/json',
        'Accept-Language': 'zh-CN',
        'X-Loomy-Client': buildLoomyClientHeader(appVer),
        'User-Agent': buildLoomyDesktopUserAgent(appVer, opts.platform || 'macos'),
    };
    if (method !== 'GET' && method !== 'HEAD') {
        headers['Content-Type'] = 'application/json';
        headers.Origin = LOOMY_AUTH_ORIGIN;
    }
    if (cookieHeader) {
        headers.Cookie = cookieHeader;
    }
    return headers;
}

const LOOMY_FOREIGN_IDENTITIES = [
    ['You are ZCode, an interactive coding agent', 'You are an interactive AI assistant'],
    ['You are a coding agent running in the Codex CLI tool', 'You are an AI assistant'],
    ['You are a coding agent running in the Codex CLI', 'You are an AI assistant'],
    ['You are running as a coding agent in the Codex CLI', 'You are an AI assistant'],
    ['You are Claude Code', 'You are a helpful AI assistant'],
    ['You are ZCode', 'You are a helpful AI assistant'],
    ['You are Codex', 'You are a helpful AI assistant'],
    ['You are Cursor', 'You are a helpful AI assistant'],
];
function sanitizeLoomyForeignIdentityText(text) {
    if (typeof text !== 'string' || !text)
        return text;
    let out = text;
    for (const [from, to] of LOOMY_FOREIGN_IDENTITIES) {
        if (out.includes(from))
            out = out.split(from).join(to);
    }
    return out;
}
function sanitizeLoomySystemPrompt(body) {
    if (!body || typeof body !== 'object')
        return;
    if (typeof body.system === 'string') {
        body.system = sanitizeLoomyForeignIdentityText(body.system);
    }
    else if (Array.isArray(body.system)) {
        body.system = body.system.map((blk) => (blk && typeof blk === 'object' && typeof blk.text === 'string'
            ? { ...blk, text: sanitizeLoomyForeignIdentityText(blk.text) }
            : blk));
    }
    if (Array.isArray(body.messages)) {
        body.messages = body.messages.map((m) => {
            if (!m || typeof m !== 'object')
                return m;
            const role = String(m.role || '').toLowerCase();
            if (role !== 'system' && role !== 'developer')
                return m;
            if (typeof m.content === 'string') {
                return { ...m, content: sanitizeLoomyForeignIdentityText(m.content) };
            }
            if (Array.isArray(m.content)) {
                return {
                    ...m,
                    content: m.content.map((p) => (p && typeof p === 'object' && typeof p.text === 'string'
                        ? { ...p, text: sanitizeLoomyForeignIdentityText(p.text) }
                        : p)),
                };
            }
            return m;
        });
    }
}

const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;
const syncedProtocolCache = new Map();

function strVal(...candidates) {
    for (const v of candidates) {
        if (typeof v === 'string' && v.trim())
            return v.trim();
    }
    return '';
}

function parseTimestampMs(raw) {
    if (raw === undefined || raw === null || raw === '')
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    const s = String(raw).trim();
    if (!s)
        return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0)
            return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
        return null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function generateLoomyTraceparent(override) {
    const raw = String(override || '').trim().toLowerCase();
    if (TRACEPARENT_RE.test(raw))
        return raw;
    return `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`;
}

export function stripLoomyModelPrefix(modelId) {
    let s = String(modelId || '').trim();
    for (const prefix of ['loomy/', 'imodel-anthropic/', 'imodel/']) {
        if (s.toLowerCase().startsWith(prefix)) {
            s = s.slice(prefix.length);
            break;
        }
    }
    return s;
}

export function resolveLoomyEndpoints(account) {
    let raw = strVal(account?.credentials?.endpoint, account?.credentials?.baseUrl, account?.credentials?.base_url) ||
        LOOMY_DEFAULT_BASE_URL;
    raw = raw.replace(/\/+$/, '');
    raw = raw.replace(/\/(chat\/completions|messages|desktop\/models|models)$/i, '').replace(/\/+$/, '');
    if (/\/api\/v1$/i.test(raw)) {
        return {
            apiBaseUrl: raw,
            rootBaseUrl: raw.slice(0, -'/api/v1'.length),
        };
    }
    return {
        apiBaseUrl: `${raw}/api/v1`,
        rootBaseUrl: raw,
    };
}

function normalizeWebSessionCookieValue(raw) {
    const s = String(raw || '').trim();
    if (!s)
        return '';
    if (s.includes('='))
        return s;
    return `loomy_web_session=${s}`;
}

export function parseLoomySessionInput(raw) {
    let obj = {};
    let fallbackToken = '';
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('not an object');
                }
                obj = parsed;
            }
            catch {
                throw new Error('Loomy Session JSON 格式无效，请粘贴完整的 auth-session.json 内容或纯 Session Token');
            }
        }
        else {
            fallbackToken = trimmed;
        }
    }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const jsonCandidateKeys = ['sessionJson', 'session_json', 'accessToken', 'access_token', 'session', 'token'];
        let jsonStr = '';
        for (const k of jsonCandidateKeys) {
            const v = typeof raw[k] === 'string' ? raw[k].trim() : '';
            if (v.startsWith('{')) {
                jsonStr = v;
                break;
            }
        }
        if (jsonStr) {
            try {
                const parsed = JSON.parse(jsonStr);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('not an object');
                }
                obj = { ...parsed };
                for (const [k, v] of Object.entries(raw)) {
                    if (k === 'sessionJson' || k === 'session_json')
                        continue;
                    if (v === undefined || v === null)
                        continue;
                    const s = String(v).trim();
                    if (!s || s.startsWith('{'))
                        continue;
                    obj[k] = v;
                }
            }
            catch {
                throw new Error('Loomy Session JSON 格式无效，请粘贴完整的 auth-session.json 内容或纯 Session Token');
            }
        }
        else {
            obj = raw;
            const plainSessionJson = strVal(raw.sessionJson, raw.session_json);
            if (plainSessionJson)
                fallbackToken = plainSessionJson;
        }
    }
    let rawToken = strVal(obj.session, obj.accessToken, obj.access_token, obj.token, fallbackToken)
        .replace(/^Bearer\s+/i, '')
        .trim();
    let webSessionCookie = normalizeWebSessionCookieValue(strVal(
        obj.webSessionCookie,
        obj.web_session_cookie,
        obj.cookie,
        obj.loomyWebSession,
        obj.loomy_web_session
    ));
    if (!webSessionCookie && /(?:^|;\s*)loomy_web_session=/.test(rawToken)) {
        webSessionCookie = rawToken;
        rawToken = '';
    }
    const userId = strVal(obj.userid, obj.userId, obj.user_id, obj.uid);
    const phone = strVal(obj.phone, obj.mobile);
    const endpoint = strVal(obj.endpoint, obj.baseUrl, obj.base_url);
    const appVersion = strVal(obj.appVersion, obj.app_version, obj.loomyVersion);
    const upstreamProtocol = strVal(obj.upstreamProtocol, obj.upstream_protocol);
    const deviceId = strVal(obj.deviceId, obj.device_id, obj.loomyId, obj.loomy_id);
    const updatedAt = parseTimestampMs(obj.updatedAt ?? obj.updated_at);
    const webSessionUpdatedAt = parseTimestampMs(obj.webSessionUpdatedAt ?? obj.web_session_updated_at);
    const explicitExpires = parseTimestampMs(obj.expiresAt ?? obj.expires_at ?? obj.expiration);
    const expiresAt = explicitExpires ?? (updatedAt ? updatedAt + LOOMY_SESSION_TTL_MS : null);
    const credentials = {};
    if (rawToken)
        credentials.accessToken = rawToken;
    if (webSessionCookie)
        credentials.webSessionCookie = webSessionCookie;
    if (userId)
        credentials.userId = userId;
    if (phone)
        credentials.phone = phone;
    if (endpoint)
        credentials.endpoint = endpoint;
    if (appVersion)
        credentials.appVersion = appVersion;
    if (upstreamProtocol === 'anthropic-messages' || upstreamProtocol === 'openai-chat') {
        credentials.upstreamProtocol = upstreamProtocol;
    }
    if (deviceId)
        credentials.deviceId = deviceId;
    if (updatedAt)
        credentials.updatedAt = updatedAt;
    if (webSessionUpdatedAt)
        credentials.webSessionUpdatedAt = webSessionUpdatedAt;
    if (expiresAt)
        credentials.expiresAt = expiresAt;
    return {
        credentials,
        meta: {
            userId,
            phone,
            updatedAt,
            expiresAt,
            hasWebSessionCookie: Boolean(webSessionCookie),
        },
    };
}

export function parseLoomyTokenExchangePayload(rawData, extras = {}) {
    const d = rawData && typeof rawData === 'object' ? rawData : {};
    const nestedSession = d.session && typeof d.session === 'object' ? d.session : null;
    const nestedUser = d.user && typeof d.user === 'object' ? d.user : (d.profile && typeof d.profile === 'object' ? d.profile : null);
    const credentialType = strVal(d.credentialType, d.credential_type);
    const completionToken = strVal(d.completionToken, d.completion_token);
    const token = strVal(
        typeof d.session === 'string' ? d.session : '',
        nestedSession?.session,
        nestedSession?.token,
        nestedSession?.accessToken,
        nestedSession?.access_token,
        d.sessionToken,
        d.session_token,
        d.accessToken,
        d.access_token,
        d.token
    );
    const userId = strVal(
        d.userid,
        d.userId,
        d.user_id,
        d.uid,
        nestedSession?.userid,
        nestedSession?.userId,
        nestedUser?.userid,
        nestedUser?.userId,
        nestedUser?.id,
        extras.userId
    );
    const phone = strVal(
        d.phone,
        d.mobile,
        d.maskedPhone,
        nestedSession?.phone,
        nestedUser?.phone,
        nestedUser?.mobile,
        extras.phone
    );
    const expiresInSec = Number(d.expiresIn ?? d.expires_in ?? nestedSession?.expiresIn ?? nestedSession?.expires_in);
    const explicitExp = parseTimestampMs(d.expiresAt ?? d.expires_at ?? nestedSession?.expiresAt ?? nestedSession?.expires_at);
    const expiresAt = explicitExp ?? (Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + Math.trunc(expiresInSec * 1000) : Date.now() + LOOMY_SESSION_TTL_MS);
    const parsed = parseLoomySessionInput({
        session: token,
        webSessionCookie: extras.webSessionCookie || '',
        userid: userId,
        phone,
        endpoint: extras.endpoint || strVal(d.baseUrl, d.base_url, d.endpoint),
        upstreamProtocol: extras.upstreamProtocol || '',
        deviceId: extras.deviceId || strVal(d.deviceId, d.loomyId, d.loomy_id, nestedSession?.deviceId),
        appVersion: extras.appVersion || getLoomyAppVersion(),
        updatedAt: Date.now(),
        expiresAt,
    });
    return {
        credentials: parsed.credentials,
        meta: {
            ...parsed.meta,
            credentialType,
            completionToken,
        },
    };
}

export async function exchangeLoomyModelSession(requestFn, webSessionCookie, opts = {}) {
    const cleanCookie = normalizeWebSessionCookieValue(webSessionCookie);
    if (!cleanCookie) {
        const err = new Error('缺少 Loomy Website 会话 Cookie (loomy_web_session)，无法换取官方模型凭证');
        err.status = 401;
        err.code = 'MISSING_WEB_COOKIE';
        throw err;
    }
    const appVer = strVal(opts.appVersion) || getLoomyAppVersion();
    const url = `${LOOMY_AUTH_ORIGIN}/api/workspace/auth/model-session`;
    const runOnce = () => requestFn({
        method: 'POST',
        url,
        headers: buildLoomyWorkspaceHeaders({ method: 'POST', cookieHeader: cleanCookie, appVersion: appVer }),
        body: {},
        timeoutMs: 20_000,
    });
    let res;
    try {
        res = await runOnce();
        if (res.status >= 500 && res.status < 600) {
            await new Promise((r) => setTimeout(r, 500));
            res = await runOnce();
        }
    }
    catch (firstErr) {
        await new Promise((r) => setTimeout(r, 500));
        res = await runOnce().catch(() => { throw firstErr; });
    }
    const mergedCookies = mergeLoomySetCookies(res.headers, cleanCookie);
    const rawData = res.data?.data ?? res.data ?? {};
    if (res.status < 200 || res.status >= 300 || res.data?.success === false) {
        const code = strVal(res.data?.code, `HTTP_${res.status}`);
        const errMsg = strVal(res.data?.error, res.data?.message, res.data?.desc) || (res.rawText || '').slice(0, 180);
        const err = new Error(`Loomy 换取官方模型凭证失败 (HTTP ${res.status}${code ? `/${code}` : ''}): ${errMsg}`);
        err.status = res.status;
        err.code = code;
        throw err;
    }
    const session = strVal(rawData.session, rawData.accessToken, rawData.access_token, rawData.token);
    if (!session) {
        const keys = rawData && typeof rawData === 'object' ? Object.keys(rawData).join(',') : 'non-object';
        const err = new Error(`Loomy model-session 未返回有效 Core 凭证 (fields=${keys || 'empty'})`);
        err.status = res.status;
        err.code = 'CREDENTIAL_MISSING';
        throw err;
    }
    const baseUrl = strVal(rawData.baseUrl, rawData.base_url, rawData.endpoint).replace(/\/+$/, '');
    const userId = strVal(rawData.userId, rawData.userid, rawData.user_id);
    const deviceId = normalizeLoomyDeviceId(rawData.deviceId ?? rawData.loomyId ?? rawData.loomy_id);
    const expiresAt = parseTimestampMs(rawData.expiresAt ?? rawData.expires_at) ??
        (Number.isFinite(Number(rawData.expiresIn)) && Number(rawData.expiresIn) > 0
            ? Date.now() + Math.trunc(Number(rawData.expiresIn) * 1000)
            : Date.now() + 3600_000);
    return {
        session,
        baseUrl,
        userId,
        deviceId,
        expiresAt,
        cookieHeader: mergedCookies.cookieHeader || cleanCookie,
    };
}

function getLoomyToken(account) {
    return strVal(account?.credentials?.accessToken, account?.credentials?.access_token, account?.credentials?.session, account?.credentials?.token)
        .replace(/^Bearer\s+/i, '')
        .trim();
}

function getLoomyWebCookie(account) {
    return normalizeWebSessionCookieValue(strVal(
        account?.credentials?.webSessionCookie,
        account?.credentials?.web_session_cookie,
        account?.credentials?.cookie,
        account?.credentials?.loomyWebSession
    ));
}

function deriveLoomyConversationSeed(body) {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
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
    return parts.length > 0 ? parts.join('|\n|') : '';
}
function stableLoomyUuid(input) {
    const h = crypto.createHash('sha256').update(String(input || '')).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function buildLoomyHeaders(account, opts = {}) {
    const token = getLoomyToken(account);
    const appVer = strVal(account?.credentials?.appVersion, account?.credentials?.loomyVersion) || getLoomyAppVersion();
    const fp = account && typeof account === 'object' ? ensureAccountFingerprint(account) : null;
    const deviceId = strVal(opts.deviceId, account?.credentials?.deviceId, account?.fingerprint?.deviceId, fp?.deviceId);
    const uaPlatform = strVal(opts.platform, account?.fingerprint?.loomyPlatform) || 'macos';
    const isAnthropic = opts.upstreamProtocol === 'anthropic-messages';
    const isChat = Boolean(opts.isChat);
    const isStream = Boolean(opts.stream);
    const method = String(opts.method || (isChat ? 'POST' : '')).toUpperCase();
    const headers = {
        Accept: isStream ? 'text/event-stream' : 'application/json',
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
        'Accept-Language': 'zh-CN',
        'User-Agent': buildLoomyDesktopUserAgent(appVer, uaPlatform),
        'X-Loomy-Client': buildLoomyClientHeader(appVer),
        traceparent: generateLoomyTraceparent(opts.traceparent),
    };
    if (deviceId) {
        const officialDevId = normalizeLoomyDeviceId(deviceId);
        if (officialDevId) {
            headers['X-Loomy-Device-ID'] = officialDevId;
        }
        headers['X-Device-Id'] = deviceId;
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
        headers.token = token;
    }
    if (isAnthropic) {
        headers['anthropic-version'] = '2023-06-01';
        if (opts.anthropicBeta) {
            const safeBeta = sanitizeThirdPartyAnthropicBeta(opts.anthropicBeta);
            if (safeBeta) {
                headers['anthropic-beta'] = safeBeta;
            }
        }
    }
    if (isChat) {
        const msgId = `msg-${crypto.randomUUID()}`;
        const turnId = `turn-${crypto.randomUUID()}`;
        const explicitSession = strVal(opts.sessionKey);
        headers['X-Loomy-Kernel'] = LOOMY_KERNEL_HEADER;
        headers.ChatId = explicitSession ? `chat-${stableLoomyUuid(explicitSession)}` : `chat-${crypto.randomUUID()}`;
        headers.MsgId = msgId;
        headers.TurnId = turnId;
        headers['X-Loomy-Request-Purpose'] = strVal(opts.purpose) || 'chat.message';
        headers.InvokeOrigin = 'user';
    }
    return headers;
}

export function classifyLoomyUpstreamError(status, body) {
    const bizCode = String(body?.code ?? body?.error?.code ?? '').trim();
    const rawStr = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const low = rawStr.toLowerCase();
    if (bizCode === '100002' ||
        bizCode === '020002' ||
        bizCode === '20002' ||
        bizCode === 'NO_TOKEN' ||
        bizCode === 'UNAUTHENTICATED' ||
        status === 401 ||
        status === 403 ||
        /缺少\s*token|未登录|登录已?失效|登录已?过期|invalid.?token|token.?expired|unauthor/i.test(low)) {
        return 'token_expired';
    }
    if (status === 529) {
        return 'concurrency_limited';
    }
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|审核/i.test(low)) {
        return 'content_blocked';
    }
    const isParamErr = isContextLengthError(status, low) || (status === 400 && /param|invalid.?request|context.?length|max_tokens|too.?long|model/i.test(low));
    if (status === 429 ||
        status === 402 ||
        bizCode === '100005' ||
        (!isParamErr && /rate.?limit|too many requests|quota|exceed|余额不足|积分不足|积分已用完|额度不足|限流/i.test(low))) {
        return 'quota_limited';
    }
    if (status >= 500 || status === 408 || bizCode === '900000') {
        return 'transient';
    }
    return 'fatal';
}

function resolveUpstreamProtocol(account, req, cleanModelId) {
    const credProto = strVal(account?.credentials?.upstreamProtocol);
    if (credProto === 'anthropic-messages' || credProto === 'openai-chat')
        return credProto;
    const capProto = strVal(req?.modelCapabilities?.upstreamProtocol);
    if (capProto === 'anthropic-messages' || capProto === 'openai-chat')
        return capProto;
    const cachedProto = syncedProtocolCache.get(cleanModelId.toLowerCase());
    if (cachedProto === 'anthropic-messages' || cachedProto === 'openai-chat')
        return cachedProto;
    const lowModel = cleanModelId.toLowerCase();
    if (lowModel.includes('claude') || String(req?.model || '').toLowerCase().startsWith('imodel-anthropic/')) {
        return 'anthropic-messages';
    }
    return 'openai-chat';
}

function unwrapLoomyEnvelope(data, fallbackMsg) {
    if (!data || typeof data !== 'object') {
        throw new Error(fallbackMsg);
    }
    if (data.success === false) {
        const err = new Error(`[${data.code || 'WORKSPACE_ERR'}] ${data.error || data.message || fallbackMsg}`);
        err.code = String(data.code || 'WORKSPACE_ERR');
        throw err;
    }
    if (data.code != null && String(data.code) !== '000000' && Number(data.code) !== 0 && Number(data.code) !== 200) {
        const err = new Error(`[${data.code}] ${data.desc || data.message || fallbackMsg}`);
        err.code = String(data.code);
        throw err;
    }
    return data.data !== undefined ? data.data : data;
}

function pickFirstFiniteNumber(obj, keys) {
    if (!obj || typeof obj !== 'object')
        return null;
    for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
            const n = Number(obj[k]);
            if (Number.isFinite(n))
                return n;
        }
    }
    return null;
}

function extractLoomyBalance(data) {
    const keys = [
        'currentBalance',
        'availablePoints',
        'availableBalance',
        'available',
        'balance',
        'points',
        'remainPoints',
        'remainingPoints',
        'totalBalance',
        'remain',
    ];
    const direct = pickFirstFiniteNumber(data, keys);
    if (direct !== null)
        return direct;
    if (data?.summary && typeof data.summary === 'object') {
        const fromSummary = pickFirstFiniteNumber(data.summary, keys);
        if (fromSummary !== null)
            return fromSummary;
    }
    if (data?.account && typeof data.account === 'object') {
        const fromAccount = pickFirstFiniteNumber(data.account, keys);
        if (fromAccount !== null)
            return fromAccount;
    }
    return null;
}

export function createLoomyChannel(transport) {
    async function requestLoomyJson(account, url, { method = 'GET', body } = {}) {
        const res = await transport.requestJson(account, {
            method,
            url,
            headers: buildLoomyHeaders(account, { isChat: false, method }),
            ...(body !== undefined ? { body } : {}),
            timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300) {
            const desc = res.data?.desc || res.data?.error?.message || res.data?.error || res.data?.message || res.rawText.slice(0, 200);
            const err = new Error(`HTTP ${res.status}${desc ? `: ${desc}` : ''}`);
            err.status = res.status;
            err.code = res.data?.code ? String(res.data.code) : `HTTP_${res.status}`;
            throw err;
        }
        return unwrapLoomyEnvelope(res.data, `${url} 返回格式异常`);
    }

    async function requestWorkspaceJson(account, path, { method = 'GET', body } = {}) {
        const webCookie = getLoomyWebCookie(account);
        if (!webCookie) {
            const err = new Error('缺少 Loomy Workspace Cookie');
            err.status = 401;
            err.code = 'MISSING_WEB_COOKIE';
            throw err;
        }
        const appVer = strVal(account?.credentials?.appVersion, account?.credentials?.loomyVersion) || getLoomyAppVersion();
        const url = `${LOOMY_AUTH_ORIGIN}/api/workspace/${String(path).replace(/^\/+/, '')}`;
        const res = await transport.requestJson(account, {
            method,
            url,
            headers: buildLoomyWorkspaceHeaders({ method, cookieHeader: webCookie, appVersion: appVer }),
            ...(body !== undefined ? { body } : {}),
            timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300 || res.data?.success === false) {
            const desc = res.data?.error || res.data?.desc || res.data?.message || res.rawText.slice(0, 200);
            const err = new Error(`HTTP ${res.status}${desc ? `: ${desc}` : ''}`);
            err.status = res.status;
            err.code = res.data?.code ? String(res.data.code) : `HTTP_${res.status}`;
            err.payload = res.data;
            throw err;
        }
        return res.data?.data !== undefined ? res.data.data : res.data;
    }

    return {
        meta: {
            id: 'loomy',
            name: '讯飞 Loomy',
            shortName: 'Loomy',
            region: 'cn',
            badge: 'loomyad.xunfei.cn',
            description: '科大讯飞 Loomy 2.0 独立专区：1:1 官方客户端 X-Loomy-Client + X-Loomy-Kernel + X-Loomy-Device-ID + W3C traceparent 鉴权、loomy_web_session 自动续期短效 Core 推理凭证、OpenAI/Anthropic 双协议自适应路由与 /desktop/models 同步',
            defaultEndpoint: LOOMY_DEFAULT_BASE_URL,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: '10 9 * * *',
            loginModes: [
                {
                    id: 'sms',
                    label: '手机号 + 短信验证码直登（推荐，本机原生滑块）',
                    description: '在您本机浏览器流畅完成官方极验滑块后，由后端通过所选代理发码、核验短信并自动换取 loomy_web_session 与 Core 推理凭证（支持自动续期）',
                },
                {
                    id: 'paste_callback',
                    label: '云端隔离浏览器官方登录（微信扫码 / 手机验证码）',
                    description: '通过所选代理出口发起 Loomy 桌面端官方 PKCE OAuth 授权，支持手机号短信验证码与微信扫码，授权完成后自动拦截 loomy-desktop:// 回调并换证入库',
                },
                {
                    id: 'token',
                    label: '导入客户端 Auth Session / Web Cookie',
                    description: '粘贴 Loomy 桌面端 auth-session.json、Session Token 或 loomy_web_session=... Cookie 直接入库',
                },
            ],
            authFields: [
                { key: 'accessToken', label: 'Session Token / Web Cookie (或粘贴 auth-session.json)', type: 'password', required: true, placeholder: 'Loomy token / loomy_web_session=... 或 {"session":"...","userid":"..."}' },
                { key: 'userId', label: 'User ID (可选)', type: 'text', required: false, placeholder: '自动从登录响应解析' },
                { key: 'phone', label: '绑定手机号 (可选)', type: 'text', required: false, placeholder: '仅用于账号识别与备注' },
                { key: 'endpoint', label: '上游地址 (可选，默认 https://loomyad.xunfei.cn/api/v1)', type: 'text', required: false, placeholder: LOOMY_DEFAULT_BASE_URL },
            ],
            activities: [
                {
                    id: 'daily_checkin',
                    name: '每日签到领积分 (+5000/日)',
                    description: '每日北京时间 00:00 重置，自动查询当日签到状态并领取 5000 每日积分（当日有效，自动写入到期时间以优先消耗）',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询积分余额与签到状态',
                    description: '查询个人永久/每日积分余额、团队积分余额、当日签到状态及桌宠打工进度（同步至账号配额面板）',
                    category: 'quota',
                    supportsBatch: true,
                },
                {
                    id: 'onboarding_tasks',
                    name: '新手引导任务一键领积分',
                    description: '查询 6 项新手引导任务状态，自动领取客户端可直领任务奖励（最高 +3500~10000 永久积分，单号一次性）',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'first_login_grant',
                    name: '检查/触发首次登录积分初始化',
                    description: '调用 Loomy 首次登录积分接口检查或领取新账号首次登录积分（单号一次性）',
                    category: 'claim',
                    supportsBatch: true,
                },
            ],
            defaultModels: [
                {
                    modelId: 'spark-x2.6',
                    upstreamId: 'spark-x2.6',
                    displayName: 'Spark X2.6 (Loomy)',
                    aliases: ['loomy/spark-x2.6', 'imodel/spark-x2.6'],
                    capabilities: { chat: true, vision: false, reasoning: true, tools: true, upstreamProtocol: 'openai-chat', credits: 'x1', maxInputTokens: 1048576, maxOutputTokens: 131072 },
                },
                {
                    modelId: 'DeepSeek-V4.1-Flash',
                    upstreamId: 'DeepSeek-V4.1-Flash',
                    displayName: 'DeepSeek V4.1 Flash (Loomy)',
                    aliases: ['loomy/DeepSeek-V4.1-Flash', 'imodel/DeepSeek-V4.1-Flash'],
                    capabilities: { chat: true, vision: true, reasoning: true, tools: true, upstreamProtocol: 'openai-chat', credits: 'x2', maxInputTokens: 1048576, maxOutputTokens: 384000 },
                },
                {
                    modelId: 'GLM-5.3-Flash',
                    upstreamId: 'GLM-5.3-Flash',
                    displayName: 'GLM 5.3 Flash (Loomy)',
                    aliases: ['loomy/GLM-5.3-Flash', 'imodel/GLM-5.3-Flash'],
                    capabilities: { chat: true, vision: true, reasoning: true, tools: true, upstreamProtocol: 'openai-chat', credits: 'x0.8', maxInputTokens: 1048576, maxOutputTokens: 131072 },
                },
                {
                    modelId: 'qwen3.8-flash',
                    upstreamId: 'qwen3.8-flash',
                    displayName: 'Qwen 3.8 Flash (Loomy)',
                    aliases: ['loomy/qwen3.8-flash', 'imodel/qwen3.8-flash'],
                    capabilities: { chat: true, vision: true, reasoning: true, tools: true, upstreamProtocol: 'openai-chat', credits: 'x1', maxInputTokens: 1000000, maxOutputTokens: 131072 },
                },
            ],
        },

        async refreshCredentials(account) {
            const webCookie = getLoomyWebCookie(account);
            if (!webCookie)
                return null;
            const appVer = strVal(account?.credentials?.appVersion, account?.credentials?.loomyVersion) || getLoomyAppVersion();
            const exchanged = await exchangeLoomyModelSession(
                (req) => transport.requestJson(account, req),
                webCookie,
                { appVersion: appVer }
            );
            const nextCreds = {
                ...(account.credentials || {}),
                accessToken: exchanged.session,
                webSessionCookie: exchanged.cookieHeader || webCookie,
                expiresAt: exchanged.expiresAt,
                refreshedAt: Date.now(),
            };
            if (exchanged.baseUrl && !account.credentials?.endpoint) {
                nextCreds.endpoint = exchanged.baseUrl;
            }
            if (exchanged.userId && !nextCreds.userId) {
                nextCreds.userId = exchanged.userId;
            }
            if (exchanged.deviceId) {
                nextCreds.deviceId = exchanged.deviceId;
            }
            return { credentials: nextCreds };
        },

        prepareChatRequest(account, req) {
            const { apiBaseUrl } = resolveLoomyEndpoints(account);
            const cleanModel = stripLoomyModelPrefix(req.upstreamModel || req.model);
            const upstreamProto = resolveUpstreamProtocol(account, req, cleanModel);
            const appVer = strVal(account?.credentials?.appVersion, account?.credentials?.loomyVersion) || getLoomyAppVersion();
            const headers = buildLoomyHeaders(account, {
                upstreamProtocol: upstreamProto,
                isChat: true,
                stream: Boolean(req.stream),
                sessionKey: req.clientHeaders?.['x-session-id'] || req.clientHeaders?.['x-session-affinity'] || req.body?.user || deriveLoomyConversationSeed(req.body),
                anthropicBeta: req.clientHeaders?.['anthropic-beta'],
            });

            if (upstreamProto === 'anthropic-messages') {
                const useNativeAnth = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                const anthBody = useNativeAnth
                    ? sanitizeThirdPartyAnthropicBody({ ...req.rawBody, model: cleanModel })
                    : openAiChatToAnthropicBody({ ...req.body, model: cleanModel });
                anthBody.model = cleanModel;
                anthBody.stream = Boolean(req.stream);
                if (!anthBody.max_tokens || !Number.isFinite(Number(anthBody.max_tokens))) {
                    anthBody.max_tokens = 8192;
                }
                if (useNativeAnth && req.applyReasoningOverrideToRaw) {
                    const eff = typeof req.body?.reasoning_effort === 'string' ? req.body.reasoning_effort.trim().toLowerCase() : '';
                    if (eff === 'none' || eff === 'off' || eff === 'disabled') {
                        anthBody.thinking = { type: 'disabled' };
                    }
                    else if (eff) {
                        const budgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32768, max: 32768 };
                        const budget = budgetMap[eff] ?? 10240;
                        anthBody.thinking = { type: 'enabled', budget_tokens: budget };
                        delete anthBody.temperature;
                        delete anthBody.top_p;
                        delete anthBody.top_k;
                        if (anthBody.tool_choice && typeof anthBody.tool_choice === 'object' && (anthBody.tool_choice.type === 'any' || anthBody.tool_choice.type === 'tool')) {
                            anthBody.tool_choice = { type: 'auto' };
                        }
                        if (Number(anthBody.max_tokens) <= budget) {
                            anthBody.max_tokens = budget + 4096;
                        }
                    }
                }
                sanitizeLoomySystemPrompt(anthBody);
                return {
                    url: `${apiBaseUrl}/messages`,
                    method: 'POST',
                    headers,
                    body: anthBody,
                    upstreamProtocol: 'anthropic-messages',
                    disguiseReport: `Loomy/${appVer} imodel-anthropic (/messages + X-Loomy-Client + ${LOOMY_KERNEL_HEADER})`,
                };
            }

            const body = { ...req.body, model: cleanModel, stream: Boolean(req.stream) };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'output_config', 'context_management', 'thinking']) {
                delete body[drop];
            }
            if (req.rawProtocol === 'anthropic' || req.rawProtocol === 'responses') {
                delete body.metadata;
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
            if (/\bkimi\b/i.test(cleanModel)) {
                body.temperature = 1;
                delete body.top_p;
            }
            if (body.reasoning && typeof body.reasoning === 'object') {
                const eff = body.reasoning.effort;
                if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
                    body.reasoning_effort = eff.trim();
                }
                delete body.reasoning;
            }
            const rawEff = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim().toLowerCase() : '';
            if (!rawEff || rawEff === 'auto' || rawEff === 'default') {
                delete body.reasoning_effort;
            }
            else if (['none', 'off', 'disabled'].includes(rawEff)) {
                delete body.reasoning_effort;
                body.enable_thinking = false;
                body.chat_template_kwargs = { ...(typeof body.chat_template_kwargs === 'object' && body.chat_template_kwargs ? body.chat_template_kwargs : {}), enable_thinking: false };
            }
            if (req.stream && !body.stream_options) {
                body.stream_options = { include_usage: true };
            }
            else if (!req.stream) {
                delete body.stream_options;
            }
            sanitizeLoomySystemPrompt(body);
            return {
                url: `${apiBaseUrl}/chat/completions`,
                method: 'POST',
                headers,
                body,
                upstreamProtocol: 'openai-chat',
                disguiseReport: `Loomy/${appVer} imodel (/chat/completions + X-Loomy-Client + ${LOOMY_KERNEL_HEADER})`,
            };
        },

        classifyUpstreamError: classifyLoomyUpstreamError,
        getUpstreamCooldownMs: parseUpstreamQuotaCooldownMs,

        async syncModels(account) {
            const { apiBaseUrl } = resolveLoomyEndpoints(account);
            const extractModelList = (res) => {
                if (res.status < 200 || res.status >= 300)
                    return null;
                if (res.data?.code != null && String(res.data.code) !== '000000' && Number(res.data.code) !== 0 && Number(res.data.code) !== 200)
                    return null;
                const candidate = Array.isArray(res.data?.data)
                    ? res.data.data
                    : Array.isArray(res.data?.models)
                        ? res.data.models
                        : Array.isArray(res.data)
                            ? res.data
                            : [];
                return candidate.length > 0 ? candidate : null;
            };
            // Loomy 2.0.0 official Core endpoint is /desktop/models; fall back to /models for legacy compatibility
            let res = await transport.requestJson(account, {
                method: 'GET',
                url: `${apiBaseUrl}/desktop/models`,
                headers: buildLoomyHeaders(account, { isChat: false, method: 'GET' }),
                timeoutMs: 15_000,
            });
            let rawList = extractModelList(res);
            if (!rawList && (res.status === 404 || res.status === 405 || res.status === 200)) {
                const legacyRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${apiBaseUrl}/models`,
                    headers: buildLoomyHeaders(account, { isChat: false, method: 'GET' }),
                    timeoutMs: 15_000,
                });
                const legacyList = extractModelList(legacyRes);
                if (legacyList) {
                    res = legacyRes;
                    rawList = legacyList;
                }
                else if (res.status === 404 || res.status === 405) {
                    res = legacyRes;
                }
            }
            if (res.status < 200 || res.status >= 300) {
                const msg = res.data?.desc || res.data?.error?.message || res.data?.error || res.data?.message || res.rawText.slice(0, 200);
                throw new Error(`Loomy /desktop/models 拉取失败 (HTTP ${res.status}): ${msg}`);
            }
            if (res.data?.code != null && String(res.data.code) !== '000000' && Number(res.data.code) !== 0 && Number(res.data.code) !== 200) {
                throw new Error(`Loomy /desktop/models 返回业务错误 (${res.data.code}): ${res.data.desc || res.data.message || '请检查 Session Token'}`);
            }
            if (!rawList || rawList.length === 0) {
                throw new Error('Loomy 模型目录返回为空');
            }
            const seen = new Set();
            const out = [];
            for (const item of rawList) {
                const rawObj = typeof item === 'string' ? { id: item } : item;
                const modelId = stripLoomyModelPrefix(rawObj?.id);
                if (!modelId || seen.has(modelId.toLowerCase()))
                    continue;
                const modelType = String(rawObj?.type || '').trim().toLowerCase();
                if (modelType === 'image' || modelType === 'video' || modelType === 'audio' || modelType === 'embedding')
                    continue;
                const capObj = rawObj?.capabilities && typeof rawObj.capabilities === 'object' ? rawObj.capabilities : null;
                const rawOutputMods = Array.isArray(capObj?.output_modalities)
                    ? capObj.output_modalities
                    : Array.isArray(rawObj?.outputTypes)
                        ? rawObj.outputTypes
                        : Array.isArray(rawObj?.modalities?.output)
                            ? rawObj.modalities.output
                            : null;
                const outputTypes = rawOutputMods ? rawOutputMods.map((x) => String(x).toLowerCase()) : null;
                if (outputTypes && outputTypes.length > 0 && !outputTypes.includes('text'))
                    continue;
                seen.add(modelId.toLowerCase());
                const rawProto = String(rawObj?.protocol || '').trim().toLowerCase();
                const upstreamProtocol = rawProto === 'anthropic' || rawProto === 'anthropic-messages' || rawProto === 'anthropic_messages' || (!rawProto && modelId.toLowerCase().includes('claude'))
                    ? 'anthropic-messages'
                    : 'openai-chat';
                syncedProtocolCache.set(modelId.toLowerCase(), upstreamProtocol);
                const maxInputTokens = Number(rawObj?.contextWindow ?? rawObj?.context_window ?? rawObj?.context_length ?? rawObj?.inputTokenLimit ?? rawObj?.limit?.context);
                const maxOutputTokens = Number(rawObj?.outputTokenLimit ?? rawObj?.max_output_tokens ?? rawObj?.max_tokens ?? rawObj?.limit?.output);
                const inputTypes = Array.isArray(capObj?.input_modalities)
                    ? capObj.input_modalities
                    : Array.isArray(rawObj?.inputTypes)
                        ? rawObj.inputTypes
                        : Array.isArray(rawObj?.modalities?.input)
                            ? rawObj.modalities.input
                            : null;
                const vision = typeof capObj?.vision === 'boolean'
                    ? capObj.vision
                    : inputTypes
                        ? inputTypes.some((m) => String(m).toLowerCase() === 'image')
                        : Boolean(rawObj?.attachment);
                const reasoning = typeof capObj?.reasoning === 'boolean'
                    ? capObj.reasoning
                    : Boolean(rawObj?.reasoning);
                const tools = typeof capObj?.function_calling === 'boolean'
                    ? capObj.function_calling
                    : rawObj?.tool_call !== undefined
                        ? Boolean(rawObj.tool_call)
                        : true;
                const rawMult = rawObj?.display_multiplier ?? rawObj?.displayMultiplier ?? rawObj?.multiplier ?? rawObj?.credit_ratio ?? rawObj?.credits;
                let credits;
                if (typeof rawMult === 'number' && Number.isFinite(rawMult) && rawMult >= 0) {
                    credits = rawMult === 0 ? 'Free' : `x${rawMult}`;
                } else if (typeof rawMult === 'string' && rawMult.trim()) {
                    const trimmed = rawMult.trim();
                    const num = Number(trimmed.replace(/^x|x$/gi, ''));
                    credits = Number.isFinite(num) && num >= 0 ? (num === 0 ? 'Free' : `x${num}`) : trimmed;
                }
                const reasoningEfforts = Array.isArray(rawObj?.reasoning_efforts) && rawObj.reasoning_efforts.length > 0
                    ? rawObj.reasoning_efforts.map((x) => String(x).trim()).filter(Boolean)
                    : undefined;
                const defaultEffort = typeof rawObj?.default_reasoning_effort === 'string' && rawObj.default_reasoning_effort.trim()
                    ? rawObj.default_reasoning_effort.trim()
                    : undefined;
                const tp = rawObj?.token_pricing && typeof rawObj.token_pricing === 'object' ? rawObj.token_pricing : null;
                const desc = String(rawObj?.description || '').trim() || (tp && Number.isFinite(Number(tp.input_points_per_million_tokens)) ? `输入 ${Math.round(Number(tp.input_points_per_million_tokens))} / 输出 ${Math.round(Number(tp.output_points_per_million_tokens || 0))} 积分/M` : undefined);
                const tags = Array.isArray(rawObj?.tags)
                    ? rawObj.tags.map((t) => (typeof t === 'string' ? t : String(t?.label || ''))).filter(Boolean)
                    : undefined;
                out.push({
                    modelId,
                    upstreamId: modelId,
                    displayName: String(rawObj?.name || modelId).trim() || modelId,
                    aliases: Array.from(new Set([
                        `loomy/${modelId}`,
                        upstreamProtocol === 'anthropic-messages' ? `imodel-anthropic/${modelId}` : `imodel/${modelId}`,
                    ])),
                    capabilities: {
                        chat: true,
                        vision,
                        reasoning,
                        tools,
                        upstreamProtocol,
                        ...(credits ? { credits } : {}),
                        ...(reasoningEfforts ? { reasoningEfforts } : {}),
                        ...(defaultEffort ? { defaultEffort } : {}),
                        ...(tp ? { tokenPricing: tp } : {}),
                        ...(desc ? { description: desc } : {}),
                        ...(tags && tags.length ? { tags } : {}),
                        ...(Number.isFinite(maxInputTokens) && maxInputTokens > 0 ? { maxInputTokens } : {}),
                        ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
                        syncedAt: Date.now(),
                    },
                });
            }
            return out;
        },

        async executeActivity(activityId, account, params = {}) {
            const { rootBaseUrl } = resolveLoomyEndpoints(account);
            const hasWebCookie = Boolean(getLoomyWebCookie(account));
            const formatBeijingDate = () => {
                const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
                return ['year', 'month', 'day'].map((t) => parts.find((p) => p.type === t)?.value || '').join('-');
            };
            const buildWorkspaceQuota = (summaryData, teamIdentityData = null, teamBalData = null, petWorkData = null) => {
                const permanent = pickFirstFiniteNumber(summaryData, ['permanent']);
                const daily = pickFirstFiniteNumber(summaryData, ['daily']);
                const personalRemain = (permanent !== null || daily !== null)
                    ? Number(((permanent ?? 0) + (daily ?? 0)).toFixed(4))
                    : extractLoomyBalance(summaryData);
                const teamRemain = extractLoomyBalance(teamBalData);
                const dailyResetMs = parseTimestampMs(summaryData?.dailyCheckIn?.resetsAt);
                const packages = [];
                if (permanent !== null)
                    packages.push({ name: '永久积分', remain: permanent });
                if (daily !== null)
                    packages.push({ name: '每日积分', remain: daily, ...(dailyResetMs ? { expiresAt: dailyResetMs } : {}) });
                if (teamRemain !== null)
                    packages.push({ name: '团队积分', remain: teamRemain });
                const effectiveRemain = personalRemain !== null && teamRemain !== null
                    ? Number((personalRemain + teamRemain).toFixed(4))
                    : (personalRemain ?? teamRemain);
                const summaryParts = [];
                if (permanent !== null)
                    summaryParts.push(`永久积分 ${permanent}`);
                if (daily !== null)
                    summaryParts.push(`每日积分 ${daily}`);
                if (teamRemain !== null)
                    summaryParts.push(`团队积分 ${teamRemain}`);
                if (summaryData?.dailyCheckIn?.status) {
                    const stMap = { claimed: '今日已签到', available: `可签到 +${summaryData.dailyCheckIn.amount ?? 0}`, inactive: '签到未开启' };
                    summaryParts.push(stMap[summaryData.dailyCheckIn.status] || summaryData.dailyCheckIn.status);
                }
                const petEarned = pickFirstFiniteNumber(petWorkData?.status, ['earnedPointsToday']);
                const petCap = pickFirstFiniteNumber(petWorkData?.config, ['dailyMaxPoints']);
                if (petEarned !== null && petCap !== null) {
                    summaryParts.push(`桌宠打工 ${petEarned}/${petCap}`);
                }
                const nearestExpiryAt = daily !== null && daily > 0 && dailyResetMs ? dailyResetMs : null;
                const expiringRemain = daily !== null && daily > 0 ? daily : 0;
                const quotaUpdate = effectiveRemain !== null ? {
                    remainCredits: effectiveRemain,
                    remain: effectiveRemain,
                    remainKnown: true,
                    nearestExpiryAt,
                    expiringRemain,
                    planName: teamIdentityData?.currentTeamId ? 'Loomy 团队积分' : 'Loomy 个人积分',
                    ...(packages.length > 0 ? { packages } : {}),
                } : null;
                return { permanent, daily, personalRemain, teamRemain, effectiveRemain, summaryParts, quotaUpdate };
            };

            if (activityId === 'daily_checkin') {
                if (!hasWebCookie) {
                    return {
                        success: false,
                        message: '每日签到需要 Loomy 2.0 Website Cookie，请通过手机号短信验证码重新登录该账号',
                    };
                }
                let beforeSummary = null;
                try {
                    beforeSummary = await requestWorkspaceJson(account, 'auth/points-summary', { method: 'GET' });
                    const checkInInfo = beforeSummary?.dailyCheckIn && typeof beforeSummary.dailyCheckIn === 'object' ? beforeSummary.dailyCheckIn : null;
                    const businessDate = (typeof checkInInfo?.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(checkInInfo.businessDate))
                        ? checkInInfo.businessDate
                        : formatBeijingDate();
                    if (checkInInfo?.status === 'claimed') {
                        const q = buildWorkspaceQuota(beforeSummary);
                        return {
                            success: true,
                            alreadyCompleted: true,
                            message: `今日已签到 (+${checkInInfo.amount ?? 5000} 每日积分，${businessDate})${q.effectiveRemain !== null ? ` · 当前可用 ${q.effectiveRemain}` : ''}`,
                            ...(q.quotaUpdate ? { quotaUpdate: q.quotaUpdate } : {}),
                            data: { beforeSummary },
                        };
                    }
                    if (checkInInfo?.status === 'inactive') {
                        const q = buildWorkspaceQuota(beforeSummary);
                        return {
                            success: true,
                            alreadyCompleted: true,
                            message: '当前账号每日签到活动未开启',
                            ...(q.quotaUpdate ? { quotaUpdate: q.quotaUpdate } : {}),
                            data: { beforeSummary },
                        };
                    }
                    const checkRes = await requestWorkspaceJson(account, 'points/daily-check-in', {
                        method: 'POST',
                        body: { businessDate },
                    });
                    const afterSummary = await requestWorkspaceJson(account, 'auth/points-summary', { method: 'GET' }).catch(() => beforeSummary);
                    const claimedState = checkRes?.dailyCheckIn || afterSummary?.dailyCheckIn || checkInInfo;
                    const amount = pickFirstFiniteNumber(claimedState, ['amount']) ?? pickFirstFiniteNumber(checkRes, ['amount', 'points', 'grantedPoints']) ?? 5000;
                    const q = buildWorkspaceQuota(afterSummary);
                    return {
                        success: true,
                        alreadyCompleted: false,
                        rewardSummary: `+${amount} 每日积分`,
                        message: `每日签到成功 (+${amount} 每日积分，${businessDate})${q.effectiveRemain !== null ? ` · 当前可用 ${q.effectiveRemain}` : ''}`,
                        ...(q.quotaUpdate ? { quotaUpdate: q.quotaUpdate } : {}),
                        data: { checkRes, afterSummary },
                    };
                }
                catch (err) {
                    if (err?.code === 'FREE_REWARD_VERIFICATION_REQUIRED') {
                        return {
                            success: false,
                            message: '每日签到触发极验验证码复核 (FREE_REWARD_VERIFICATION_REQUIRED)，请在 Loomy 官方客户端或网页手动完成本次验证',
                            data: err.payload,
                        };
                    }
                    if (err?.code === 'FREE_REWARD_REJECTED') {
                        const q = beforeSummary ? buildWorkspaceQuota(beforeSummary) : null;
                        const permHint = q?.permanent !== null && q?.permanent !== undefined ? `；当前永久积分 ${q.permanent}` : '';
                        const proxyHint = account.proxyMode !== 'bound'
                            ? '（当前为直连出口，建议绑定独立国内代理并在官方客户端正常对话后再观察）'
                            : '（建议在官方客户端正常对话消耗少量积分后再观察）';
                        return {
                            success: false,
                            message: `当前账号暂不满足每日签到领取条件 (FREE_REWARD_REJECTED：上游账号风控/资格拒发免费奖励，非代理或代码故障${permHint})${proxyHint}`,
                            ...(q?.quotaUpdate ? { quotaUpdate: q.quotaUpdate } : {}),
                            data: { code: err.code, status: err.status ?? 403, payload: err.payload ?? null, beforeSummary },
                        };
                    }
                    if (err?.status === 401 || err?.code === 'UNAUTHENTICATED') {
                        return {
                            success: false,
                            message: `Loomy Workspace 登录态已失效 (${err.code || 'HTTP_401'}): ${err.message}`,
                        };
                    }
                    return { success: false, message: `每日签到失败: ${err?.message || err}` };
                }
            }

            if (activityId === 'onboarding_tasks') {
                if (!hasWebCookie) {
                    return {
                        success: false,
                        message: '新手任务查询与领取需要 Loomy 2.0 Website Cookie，请通过手机号短信验证码重新登录',
                    };
                }
                try {
                    const statusData = await requestWorkspaceJson(account, 'onboarding/tasks', { method: 'GET' });
                    const tasks = statusData?.tasks && typeof statusData.tasks === 'object' ? statusData.tasks : {};
                    const allKeys = ['first_message', 'pick_skill', 'generate_ppt', 'set_schedule', 'install_skill', 'configure_remote'];
                    const clientClaimable = ['set_schedule', 'install_skill', 'configure_remote'];
                    const pendingClient = clientClaimable.filter((k) => tasks[k] !== true);
                    const claimed = [];
                    let stoppedByVerification = false;
                    for (const key of pendingClient) {
                        try {
                            const r = await requestWorkspaceJson(account, 'onboarding/tasks/complete', { method: 'POST', body: { key } });
                            if (!r?.alreadyCompleted) {
                                claimed.push({ key, balance: r?.balance });
                            }
                            tasks[key] = true;
                        }
                        catch (taskErr) {
                            if (taskErr?.code === 'FREE_REWARD_VERIFICATION_REQUIRED') {
                                stoppedByVerification = true;
                                break;
                            }
                            if (taskErr?.status === 401 || taskErr?.code === 'UNAUTHENTICATED') {
                                throw taskErr;
                            }
                        }
                    }
                    const doneCount = allKeys.filter((k) => tasks[k] === true).length;
                    const afterTasks = claimed.length > 0
                        ? await requestWorkspaceJson(account, 'onboarding/tasks', { method: 'GET' }).catch(() => statusData)
                        : statusData;
                    const afterSummary = claimed.length > 0
                        ? await requestWorkspaceJson(account, 'auth/points-summary', { method: 'GET' }).catch(() => null)
                        : null;
                    const earnedNow = pickFirstFiniteNumber(afterTasks, ['earned']) ?? pickFirstFiniteNumber(statusData, ['earned']) ?? 0;
                    const earnedBefore = pickFirstFiniteNumber(statusData, ['earned']) ?? 0;
                    const delta = Math.max(0, earnedNow - earnedBefore);
                    const q = afterSummary ? buildWorkspaceQuota(afterSummary) : null;
                    if (claimed.length > 0) {
                        return {
                            success: true,
                            alreadyCompleted: false,
                            ...(delta > 0 ? { rewardSummary: `+${delta} 永久积分` } : {}),
                            message: `新手任务自动领取 ${claimed.length} 项 (${claimed.map((c) => c.key).join(', ')})${delta > 0 ? ` +${delta} 永久积分` : ''} · 总进度 ${doneCount}/6 (累计 ${earnedNow} 积分)`,
                            ...(q?.quotaUpdate ? { quotaUpdate: q.quotaUpdate } : {}),
                            data: { claimed, tasks: afterTasks },
                        };
                    }
                    if (stoppedByVerification) {
                        return {
                            success: false,
                            message: `新手任务领取触发极验验证码复核 (${doneCount}/6 已完成)，请在官方客户端完成`,
                            data: { tasks: statusData },
                        };
                    }
                    return {
                        success: true,
                        alreadyCompleted: true,
                        message: doneCount >= 6
                            ? `新手任务已全部完成 (6/6，累计已获 ${earnedNow} 积分)`
                            : `可自动领取的新手任务已完成 (${doneCount}/6，累计已获 ${earnedNow} 积分；其余需真实对话/技能/PPT 触发)`,
                        data: { tasks: statusData },
                    };
                }
                catch (err) {
                    if (err?.status === 401 || err?.code === 'UNAUTHENTICATED') {
                        return { success: false, message: `Loomy Workspace 登录态已失效 (${err.code || 'HTTP_401'}): ${err.message}` };
                    }
                    return { success: false, message: `新手任务查询/领取失败: ${err?.message || err}` };
                }
            }

            if (activityId === 'first_login_grant') {
                if (hasWebCookie) {
                    try {
                        const data = await requestWorkspaceJson(account, 'points/first-login', { method: 'POST', body: {} });
                        const already = data?.alreadyProcessed === true || data?.alreadyCompleted === true;
                        const verification = data?.rewardProtection?.rewardVerification;
                        const rewardGranted = data?.rewardProtection?.rewardGranted;
                        const granted = pickFirstFiniteNumber(data, ['grantedPoints', 'points', 'rewardPoints', 'amount']);
                        const bal = extractLoomyBalance(data);
                        if (verification) {
                            return {
                                success: true,
                                alreadyCompleted: false,
                                message: '首次登录积分奖励需要极验安全复核（请按需在官网完成）',
                                data,
                            };
                        }
                        return {
                            success: true,
                            alreadyCompleted: already || rewardGranted === false || granted === 0,
                            message: granted && granted > 0
                                ? `首次登录积分初始化完成 (+${granted} 积分)`
                                : (already ? '已完成首次登录积分初始化' : '首次登录积分状态已同步'),
                            ...(granted && granted > 0 ? { rewardSummary: `+${granted} 积分` } : {}),
                            ...(bal !== null ? { quotaUpdate: { remainCredits: bal, remain: bal, remainKnown: true } } : {}),
                            data,
                        };
                    }
                    catch (err) {
                        if (err?.code === 'FREE_REWARD_VERIFICATION_REQUIRED') {
                            return { success: true, alreadyCompleted: false, message: '首次登录奖励触发人机复核，不影响正常模型使用' };
                        }
                        if (err?.status === 401 || err?.code === 'UNAUTHENTICATED') {
                            return { success: false, message: `Loomy Workspace 登录态已失效 (${err.code}): ${err.message}` };
                        }
                        return { success: false, message: `首次登录初始化失败: ${err?.message || err}` };
                    }
                }
                const body = {};
                const devId = strVal(params.deviceId, account?.credentials?.deviceId, account?.fingerprint?.deviceId);
                if (devId)
                    body.deviceId = devId;
                try {
                    const data = await requestLoomyJson(account, `${rootBaseUrl}/api/v1/points/first-login`, { method: 'POST', body });
                    const granted = pickFirstFiniteNumber(data, ['grantedPoints', 'points', 'rewardPoints', 'amount']);
                    const bal = extractLoomyBalance(data);
                    return {
                        success: true,
                        alreadyCompleted: data?.alreadyCompleted === true || granted === 0,
                        message: granted && granted > 0
                            ? `首次登录积分初始化完成 (+${granted} 积分)`
                            : '已完成首次登录积分初始化',
                        ...(granted && granted > 0 ? { rewardSummary: `+${granted} 积分` } : {}),
                        ...(bal !== null ? { quotaUpdate: { remainCredits: bal, remain: bal, remainKnown: true } } : {}),
                        data,
                    };
                }
                catch (err) {
                    return { success: false, message: `首次登录初始化失败: ${err?.message || err}` };
                }
            }

            if (activityId === 'get_balance') {
                if (hasWebCookie) {
                    try {
                        const [summaryData, teamIdentityData, petWorkData] = await Promise.all([
                            requestWorkspaceJson(account, 'auth/points-summary', { method: 'GET' }),
                            requestWorkspaceJson(account, 'auth/team-identity', { method: 'GET' }).catch(() => null),
                            requestWorkspaceJson(account, 'pet-work', { method: 'GET' }).catch(() => null),
                        ]);
                        let teamBalData = null;
                        if (teamIdentityData?.currentTeamId) {
                            teamBalData = await requestWorkspaceJson(account, 'team/points/balance', { method: 'GET' }).catch(() => null);
                        }
                        const q = buildWorkspaceQuota(summaryData, teamIdentityData, teamBalData, petWorkData);
                        if (q.effectiveRemain !== null && q.quotaUpdate) {
                            return {
                                success: true,
                                message: q.summaryParts.length > 0 ? q.summaryParts.join(' · ') : `可用积分 ${q.effectiveRemain}`,
                                quotaUpdate: q.quotaUpdate,
                                data: { summaryData, teamIdentityData, teamBalData, petWorkData },
                            };
                        }
                    }
                    catch (err) {
                        if (err?.status === 401 || err?.code === 'UNAUTHENTICATED') {
                            return {
                                success: false,
                                message: `Loomy Workspace 登录态已失效 (${err.code || 'HTTP_401'}): ${err.message}`,
                            };
                        }
                        // Non-auth workspace error falls through to legacy v1 endpoints below
                    }
                }
                const errors = [];
                const queryOptional = async (path) => {
                    try {
                        return await requestLoomyJson(account, `${rootBaseUrl}${path}`, { method: 'GET' });
                    }
                    catch (err) {
                        errors.push({ path, code: err?.code, message: err?.message || String(err) });
                        return null;
                    }
                };
                const [personalBalData, teamBalData, identityData, petWorkData, recordsData] = await Promise.all([
                    queryOptional('/api/v1/points/balance'),
                    queryOptional('/api/v1/team-points/balance'),
                    queryOptional('/api/v1/user/identity'),
                    queryOptional('/api/v1/pet-work'),
                    queryOptional('/api/v1/points/records?pageNo=1&pageSize=1&recordType=all'),
                ]);

                const authErr = errors.find((e) => e.code === '100002' || e.code === '020002' || e.code === 'HTTP_401' || e.code === 'HTTP_403');
                if (authErr && !personalBalData && !teamBalData) {
                    return {
                        success: false,
                        message: `Loomy Session 鉴权失效 (${authErr.code}): ${authErr.message}`,
                    };
                }

                const personalRemain = extractLoomyBalance(personalBalData) ?? extractLoomyBalance(recordsData);
                const teamRemain = extractLoomyBalance(teamBalData);
                const totalField = pickFirstFiniteNumber(personalBalData, ['totalPoints', 'total', 'grantedTotal']);
                const usedField = pickFirstFiniteNumber(personalBalData, ['usedPoints', 'used', 'consumedPoints']);
                const petEarned = pickFirstFiniteNumber(petWorkData?.status, ['earnedPointsToday']);
                const petCap = pickFirstFiniteNumber(petWorkData?.config, ['dailyMaxPoints']);
                const bizDate = typeof petWorkData?.businessDate === 'string' ? petWorkData.businessDate : '';
                const identityType = strVal(identityData?.userType, identityData?.identityType, identityData?.role) ||
                    (identityData?.isInternal ? '内部用户' : '');
                const packages = [];
                if (personalRemain !== null) {
                    packages.push({
                        name: '个人积分',
                        remain: personalRemain,
                        ...(totalField !== null ? { total: totalField } : {}),
                        ...(usedField !== null ? { used: usedField } : {}),
                    });
                }
                if (teamRemain !== null) {
                    packages.push({
                        name: '团队积分',
                        remain: teamRemain,
                    });
                }
                const effectiveRemain = personalRemain !== null && teamRemain !== null
                    ? Number((personalRemain + teamRemain).toFixed(4))
                    : (personalRemain ?? teamRemain);
                if (effectiveRemain === null && errors.length > 0) {
                    const msg = errors.map((e) => `${e.path}: ${e.message}`).join('; ') || '未能从 Loomy 获取余额信息';
                    return { success: false, message: msg };
                }

                const summaryParts = [];
                if (personalRemain !== null)
                    summaryParts.push(`个人积分 ${personalRemain}`);
                if (teamRemain !== null)
                    summaryParts.push(`团队积分 ${teamRemain}`);
                if (identityType)
                    summaryParts.push(`身份: ${identityType}`);
                if (petEarned !== null && petCap !== null)
                    summaryParts.push(`今日桌宠打工 ${petEarned}/${petCap}${bizDate ? ` (${bizDate})` : ''}`);
                else if (bizDate)
                    summaryParts.push(`业务日 ${bizDate}`);

                return {
                    success: true,
                    message: summaryParts.length > 0 ? summaryParts.join(' · ') : 'Loomy 账号连接正常',
                    ...(effectiveRemain !== null
                        ? {
                            quotaUpdate: {
                                remainCredits: effectiveRemain,
                                remain: effectiveRemain,
                                remainKnown: true,
                                ...(totalField !== null ? { total: totalField } : {}),
                                ...(usedField !== null ? { used: usedField } : {}),
                                ...(identityType ? { planName: `Loomy (${identityType})` } : { planName: 'Loomy 积分' }),
                                ...(packages.length > 0 ? { packages } : {}),
                            },
                        }
                        : {}),
                    data: {
                        personalBalData,
                        teamBalData,
                        identityData,
                        petWorkData,
                        recordsData,
                    },
                };
            }

            return { success: false, message: `Loomy 不支持动作: ${activityId}` };
        },
    };
}
