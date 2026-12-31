import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
export const AUTOCLAW_AUTH_APP_ID = '100003';
export const AUTOCLAW_AUTH_APP_KEY = '38d2391985e2369a5fb8227d8e6cd5e5';
export const AUTOCLAW_CN_VERSION = '2.9.0';
export const AUTOCLAW_INTL_VERSION = '2.9.1';
export const AUTOCLAW_CHAT_VERSION = AUTOCLAW_CN_VERSION;
export const AUTOCLAW_USERAPI_VERSION = AUTOCLAW_CN_VERSION;
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';
export function getAutoClawVersion(region = 'cn') {
    return getDynamicClientVersion(region === 'intl' ? 'autoclawIntl' : 'autoclawCn', region === 'intl' ? AUTOCLAW_INTL_VERSION : AUTOCLAW_CN_VERSION);
}
export function buildAutoClawDesktopUa(region = 'cn') {
    // Verified directly from official AutoClaw-2.9.0-x64-cn.exe & AutoClaw-2.10.0-x64-cn.exe
    const key = region === 'intl' ? 'autoclawIntl' : 'autoclawCn';
    const chrome = getDynamicRuntimeVersion(key, 'chrome', '152.0.7977.130');
    const electron = getDynamicRuntimeVersion(key, 'electron', '44.7.0');
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) AutoClaw/${getAutoClawVersion(region)} Chrome/${chrome} Electron/${electron} Safari/537.36`;
}
export const AUTOCLAW_DESKTOP_UA = buildAutoClawDesktopUa('cn');
export const AUTOCLAW_MAX_TOKENS_FLOOR = 10_000;
export const AUTOCLAW_CALLBACK_PORTS = [18432, 19654, 19723, 53699];
export const AUTOCLAW_IDENTITY_LINE = 'You are a personal assistant running inside OpenClaw.';
export const AUTOCLAW_IDENTITY_PREFIX = 'You are a personal assistant running inside OpenClaw.\n\n' +
    '## Tooling\n' +
    'Available tools are policy-filtered. Names are case-sensitive; call exactly as listed.\n';
const FOREIGN_IDENTITIES = [
    ['You are ZCode, an interactive coding agent', 'You are an interactive coding agent'],
    ['You are a coding agent running in the Codex CLI tool', 'You are a coding agent running in a terminal CLI tool'],
    ['You are a coding agent running in the Codex CLI', 'You are a coding agent running in a terminal CLI'],
    ['You are running as a coding agent in the Codex CLI', 'You are running as a coding agent in a terminal CLI'],
    ['You are Claude Code', 'You are a coding assistant'],
    ['You are ZCode', 'You are an interactive coding agent'],
    ['You are an AI agent powered by DeepSeek Harness', 'You are an AI agent powered by a local coding harness'],
    ['You are Codex', 'You are a coding agent'],
];
const KNOWN_ROUTE_PREFIXES = ['zaicoding_', 'zai_'];
const ROUTE_ID_PATTERN = /^[a-z][a-z0-9]*_[A-Za-z0-9._:-]{1,127}$/;
const AUTH_EXPIRED_CODES = new Set([410000, 400000]);
const CONTENT_BLOCK_HINTS = ['blocked by security policy', 'unapproved channel', 'illegal api invocation'];
function deriveConfigBaseUrl(upstreamBaseUrl, userapiBaseUrl) {
    const idx = upstreamBaseUrl.lastIndexOf('/proxy/');
    if (idx >= 0)
        return upstreamBaseUrl.slice(0, idx + 7);
    return `${userapiBaseUrl.replace(/\/+$/, '')}/autoclaw-proxy/proxy/`;
}
export function getAutoClawRegionConfig(region) {
    if (region === 'cn') {
        const upstreamBaseUrl = (process.env.AUTOCLAW_UPSTREAM_BASE_URL ||
            'https://autoglm-acceleration-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw').replace(/\/+$/, '');
        const userapiBaseUrl = (process.env.AUTOCLAW_USERAPI_BASE_URL || 'https://autoglm-acceleration-api.zhipuai.cn').replace(/\/+$/, '');
        return {
            region: 'cn',
            id: 'autoclaw-cn',
            name: 'AutoClaw 国内版',
            shortName: 'AutoClaw 国内',
            badge: 'autoglm.zhipuai.cn',
            upstreamBaseUrl,
            userapiBaseUrl,
            configBaseUrl: deriveConfigBaseUrl(upstreamBaseUrl, userapiBaseUrl),
            subscribeInfoPath: '/agentpay/v1/assistant/subscribe-info',
            defaultRoute: (process.env.AUTOCLAW_DEFAULT_ROUTE || 'zai_auto').trim() || 'zai_auto',
            defaultCheckinCron: '12 9 * * *',
            defaultClaimCron: '16 9 * * *',
        };
    }
    const upstreamBaseUrl = (process.env.AUTOCLAW_INTL_UPSTREAM_BASE_URL ||
        'https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw').replace(/\/+$/, '');
    const userapiBaseUrl = (process.env.AUTOCLAW_INTL_USERAPI_BASE_URL || 'https://autoglm-api.autoglm.ai').replace(/\/+$/, '');
    return {
        region: 'intl',
        id: 'autoclaw-intl',
        name: 'AutoClaw 国际版',
        shortName: 'AutoClaw 国际',
        badge: 'autoglm.ai',
        upstreamBaseUrl,
        userapiBaseUrl,
        configBaseUrl: deriveConfigBaseUrl(upstreamBaseUrl, userapiBaseUrl),
        subscribeInfoPath: '/agentpay/v1/assistant/oversea-subscribe-info',
        defaultRoute: (process.env.AUTOCLAW_INTL_DEFAULT_ROUTE || 'zai_auto').trim() || 'zai_auto',
        defaultCheckinCron: '14 9 * * *',
        defaultClaimCron: '18 9 * * *',
    };
}
export const AUTOCLAW_STATIC_MODELS = [
    {
        id: 'glm-5.3',
        routeId: 'zaicoding_glm-5.3',
        name: 'GLM-5.3',
        supportsReasoning: true,
        supportsImages: false,
        supportsToolCall: true,
        maxInputTokens: 1_048_576,
        maxOutputTokens: 307_200,
    },
    {
        id: 'glm-5.3-flash',
        routeId: 'zai_glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
        maxInputTokens: 1_048_576,
        maxOutputTokens: 131_072,
    },
    {
        id: 'auto',
        routeId: 'zai_auto',
        name: 'AutoClaw Auto',
        supportsReasoning: true,
        supportsImages: true,
        supportsToolCall: true,
    },
];
// Strictly separate per-region remote model catalog cache
const regionCatalogCache = {
    cn: { items: [], updatedAt: 0 },
    intl: { items: [], updatedAt: 0 },
};
export function stripAutoClawBearer(raw) {
    return raw.trim().replace(/^Bearer\s+/i, '').trim();
}
export function generateAutoClawDeviceId() {
    return crypto.randomBytes(32).toString('hex');
}
export function normalizeAutoClawPhone(raw) {
    let s = raw.replace(/[\s-]+/g, '').trim();
    if (s.startsWith('+86'))
        s = s.slice(3);
    else if (s.startsWith('86') && s.length === 13)
        s = s.slice(2);
    if (!/^1[2-9]\d{9}$/.test(s)) {
        throw new Error('请输入有效的 11 位中国大陆手机号');
    }
    return s;
}
export function maskPhoneShort(phone) {
    const s = phone.trim();
    if (s.length >= 11)
        return `${s.slice(0, 3)}****${s.slice(-4)}`;
    return s;
}
export function decodeAutoClawJwt(token) {
    const parts = stripAutoClawBearer(token).split('.');
    if (parts.length < 2)
        return {};
    try {
        const raw = Buffer.from(parts[1], 'base64url').toString('utf-8');
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj))
            return {};
        const exp = Number(obj.exp);
        const expiresAt = Number.isFinite(exp) && exp > 0 ? Math.trunc(exp * 1000) : undefined;
        const userId = obj.user_id != null && String(obj.user_id).trim() ? String(obj.user_id).trim() : undefined;
        const deviceId = obj.device_id != null && String(obj.device_id).trim() ? String(obj.device_id).trim() : undefined;
        return { userId, deviceId, expiresAt };
    }
    catch {
        return {};
    }
}
export function stripAutoClawRoutePrefix(id) {
    const trimmed = id.trim();
    for (const prefix of KNOWN_ROUTE_PREFIXES) {
        if (trimmed.startsWith(prefix)) {
            return trimmed.slice(prefix.length);
        }
    }
    if (ROUTE_ID_PATTERN.test(trimmed)) {
        const idx = trimmed.indexOf('_');
        if (idx > 0 && idx < trimmed.length - 1) {
            return trimmed.slice(idx + 1);
        }
    }
    return trimmed;
}
export function resolveAutoClawRoute(region, rawModel) {
    const cfg = getAutoClawRegionConfig(region);
    const name = String(rawModel || '').trim();
    const fallback = cfg.defaultRoute;
    if (!name) {
        return {
            routeModelId: fallback,
            bodyModelId: stripAutoClawRoutePrefix(fallback),
            requestedModel: fallback,
        };
    }
    const lower = name.toLowerCase();
    // 1. Static models
    for (const entry of AUTOCLAW_STATIC_MODELS) {
        if (entry.id.toLowerCase() === lower ||
            entry.name.toLowerCase() === lower ||
            entry.routeId.toLowerCase() === lower) {
            return {
                routeModelId: entry.routeId,
                bodyModelId: stripAutoClawRoutePrefix(entry.routeId),
                requestedModel: name,
            };
        }
    }
    // 2. Per-region remote catalog
    for (const item of regionCatalogCache[region].items) {
        if (item.id.toLowerCase() === lower ||
            item.name.toLowerCase() === lower ||
            item.routeId.toLowerCase() === lower) {
            return {
                routeModelId: item.routeId,
                bodyModelId: stripAutoClawRoutePrefix(item.routeId),
                requestedModel: name,
            };
        }
    }
    // 3. Explicit route prefix or pattern
    if (KNOWN_ROUTE_PREFIXES.some((p) => name.startsWith(p)) ||
        ROUTE_ID_PATTERN.test(name)) {
        return {
            routeModelId: name,
            bodyModelId: stripAutoClawRoutePrefix(name),
            requestedModel: name,
        };
    }
    // 4. Fallback
    return {
        routeModelId: fallback,
        bodyModelId: stripAutoClawRoutePrefix(fallback),
        requestedModel: name,
    };
}
/**
 * Header Set A: LLM Proxy Chat Forwarding headers (NEVER include X-Harness-Type, NEVER send X-Tm: linux!).
 */
export function buildAutoClawChatHeaders(accessToken, routeModelId, clientHeaders, region = 'cn') {
    const clean = stripAutoClawBearer(accessToken);
    const requestId = crypto.randomUUID();
    const ts = String(Math.max(0, Math.floor(Date.now() / 1000)));
    const sign = crypto
        .createHash('md5')
        .update(`${AUTOCLAW_AUTH_APP_ID}&${ts}&${AUTOCLAW_AUTH_APP_KEY}`)
        .digest('hex');
    const headers = {
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': buildAutoClawDesktopUa(region),
        'X-Product': 'autoclaw',
        'X-Client-Type': 'pc',
        'X-Tm': 'win',
        'X-Version': getAutoClawVersion(region),
        'X-Lang': region === 'intl' ? 'en-US' : 'zh-CN',
        'X-Channel': 'official',
        x_trace_id: 'autoclaw-desktop',
        'X-Trace-Id': requestId,
        'X-Query-Id': crypto.randomUUID(),
        'X-Auth-Appid': AUTOCLAW_AUTH_APP_ID,
        'X-Auth-TimeStamp': ts,
        'X-Auth-Sign': sign,
        'X-Authorization': `Bearer ${clean}`,
        'X-Request-Id': requestId,
        'X-Request-Model': routeModelId,
    };
    if (clientHeaders) {
        const pick = (k) => {
            for (const [hk, hv] of Object.entries(clientHeaders)) {
                if (hk.toLowerCase() === k && typeof hv === 'string' && hv.trim())
                    return hv.trim();
            }
            return '';
        };
        const sid = pick('x-autoclaw-session-id') || pick('x-session-id') || pick('x-session-affinity');
        if (sid)
            headers['X-Session-Id'] = sid;
        const aid = pick('x-autoclaw-agent-id');
        if (aid)
            headers['X-Agent-Id'] = aid;
        const zid = pick('x-autoclaw-zcode-invocation-id');
        if (zid)
            headers['X-ZCode-Invocation-Id'] = zid;
    }
    return headers;
}
/**
 * Header Set B: Userapi / Catalog / Auth signed headers (MD5 timestamp sign, X-Version 2.x).
 * AutoClaw 2.x dropped X-Harness-Type entirely.
 */
export function buildAutoClawSignedHeaders(accessToken, region = 'cn') {
    const ts = String(Math.max(0, Math.floor(Date.now() / 1000)));
    const sign = crypto
        .createHash('md5')
        .update(`${AUTOCLAW_AUTH_APP_ID}&${ts}&${AUTOCLAW_AUTH_APP_KEY}`)
        .digest('hex');
    const headers = {
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': buildAutoClawDesktopUa(region),
        'X-Version': getAutoClawVersion(region),
        'X-Product': 'autoclaw',
        'X-Client-Type': 'pc',
        'X-Tm': 'win',
        'X-Lang': region === 'intl' ? 'en-US' : 'zh-CN',
        'X-Channel': 'official',
        'X-Auth-Appid': AUTOCLAW_AUTH_APP_ID,
        'X-Auth-TimeStamp': ts,
        'X-Auth-Sign': sign,
        'X-Trace-Id': crypto.randomUUID(),
    };
    const clean = accessToken ? stripAutoClawBearer(accessToken) : '';
    if (clean) {
        headers.authorization = `Bearer ${clean}`;
    }
    return headers;
}
function replaceAsciiCaseInsensitive(input, needle, replacement) {
    const lowerInput = input.toLowerCase();
    const lowerNeedle = needle.toLowerCase();
    if (!lowerNeedle || !lowerInput.includes(lowerNeedle))
        return input;
    let out = '';
    let pos = 0;
    while (pos < input.length) {
        const idx = lowerInput.indexOf(lowerNeedle, pos);
        if (idx === -1) {
            out += input.slice(pos);
            break;
        }
        out += input.slice(pos, idx) + replacement;
        pos = idx + needle.length;
    }
    return out;
}
function scrubForeignIdentities(text) {
    let out = text;
    for (const [from, to] of FOREIGN_IDENTITIES) {
        out = replaceAsciiCaseInsensitive(out, from, to);
    }
    return out;
}
function joinIdentityPrefix(text) {
    if (text.startsWith(AUTOCLAW_IDENTITY_LINE))
        return text;
    return text === '' ? AUTOCLAW_IDENTITY_PREFIX : `${AUTOCLAW_IDENTITY_PREFIX}\n${text}`;
}
/**
 * Exact 3 outbound mutations for AutoClaw LLM proxy:
 * 1. body.model = bodyModelId (prefix stripped)
 * 2. max_tokens floor = 10000 (only when positive integer < 10000; never inject when absent)
 * 3. System prompt normalization (scrub foreign tool identities + prepend OpenClaw identity prefix)
 */
export function normalizeAutoClawBody(rawBody, bodyModelId, degraded = false) {
    const out = { ...rawBody, model: bodyModelId };
    if (out.max_tokens === undefined && out.max_completion_tokens !== undefined) {
        out.max_tokens = out.max_completion_tokens;
    }
    for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management']) {
        delete out[drop];
    }
    // Mutation 2: max_tokens floor (prevents empty HTTP 406)
    if (typeof out.max_tokens === 'number' &&
        Number.isInteger(out.max_tokens) &&
        out.max_tokens > 0 &&
        out.max_tokens < AUTOCLAW_MAX_TOKENS_FLOOR) {
        out.max_tokens = AUTOCLAW_MAX_TOKENS_FLOOR;
    }
    // Mutation 3: Tool history sanitation + System prompt normalization
    if (Array.isArray(out.messages)) {
        const sanitizedMsgs = sanitizeToolHistory(out.messages).messages;
        const cloned = sanitizedMsgs.map((m) => {
            if (!m || typeof m !== 'object')
                return m;
            const role = m.role;
            if (role !== 'system' && role !== 'developer')
                return { ...m };
            const copy = { ...m, role: 'system' };
            if (typeof copy.content === 'string') {
                copy.content = scrubForeignIdentities(copy.content);
            }
            else if (Array.isArray(copy.content)) {
                copy.content = copy.content.map((part) => {
                    if (part && typeof part === 'object' && typeof part.text === 'string') {
                        return { ...part, text: scrubForeignIdentities(part.text) };
                    }
                    return part;
                });
            }
            return copy;
        });
        const sysMsgs = [];
        const nonSysMsgs = [];
        for (const m of cloned) {
            if (m && typeof m === 'object' && (m.role === 'system' || m.role === 'developer')) {
                sysMsgs.push(m);
            }
            else {
                nonSysMsgs.push(m);
            }
        }
        if (degraded || sysMsgs.length === 0) {
            out.messages = [{ role: 'system', content: AUTOCLAW_IDENTITY_PREFIX }, ...nonSysMsgs];
        }
        else if (sysMsgs.length === 1) {
            const first = sysMsgs[0];
            if (first.content === undefined) {
                first.content = AUTOCLAW_IDENTITY_PREFIX;
            }
            else if (typeof first.content === 'string') {
                first.content = joinIdentityPrefix(first.content);
            }
            else if (Array.isArray(first.content)) {
                const parts = [...first.content];
                const textIdx = parts.findIndex((p) => p && typeof p === 'object' && typeof p.text === 'string');
                if (textIdx >= 0) {
                    parts[textIdx] = { ...parts[textIdx], text: joinIdentityPrefix(parts[textIdx].text) };
                }
                else {
                    parts.unshift({ type: 'text', text: AUTOCLAW_IDENTITY_PREFIX });
                }
                first.content = parts;
            }
            else {
                first.content = AUTOCLAW_IDENTITY_PREFIX;
            }
            out.messages = [first, ...nonSysMsgs];
        }
        else {
            const mergedText = sysMsgs
                .map((m) => (typeof m.content === 'string'
                    ? m.content
                    : Array.isArray(m.content)
                        ? m.content.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
                        : m.content != null
                            ? JSON.stringify(m.content)
                            : ''))
                .filter((s) => s.trim())
                .join('\n\n');
            out.messages = [{ role: 'system', content: joinIdentityPrefix(mergedText) }, ...nonSysMsgs];
        }
    }
    if (out.reasoning && typeof out.reasoning === 'object') {
        if (out.reasoning_effort === undefined && typeof out.reasoning.effort === 'string' && out.reasoning.effort.trim()) {
            out.reasoning_effort = out.reasoning.effort.trim();
        }
        delete out.reasoning;
    }
    if (typeof out.reasoning_effort === 'string') {
        const rawEff = out.reasoning_effort.trim().toLowerCase();
        if (!rawEff || rawEff === 'auto' || rawEff === 'default') {
            delete out.reasoning_effort;
        }
        else if (rawEff === 'off' || rawEff === 'disabled' || rawEff === 'none') {
            const lowM = String(bodyModelId || '').toLowerCase();
            out.reasoning_effort = (lowM.includes('glm-5.3') || lowM.includes('glm-5.4')) ? 'low' : 'none';
            delete out.thinking;
        }
        else if (rawEff === 'max' || rawEff === 'xhigh') {
            out.reasoning_effort = 'high';
            delete out.thinking;
        }
        else if (rawEff === 'minimal') {
            out.reasoning_effort = 'low';
            delete out.thinking;
        }
        else {
            out.reasoning_effort = rawEff;
            delete out.thinking;
        }
    }
    return out;
}
const AUTOCLAW_QUOTA_EXHAUSTED_CODES = new Set([810000, 810001]);
const AUTOCLAW_QUOTA_MSG_HINTS = [
    'quota',
    'insufficient',
    'balance',
    'pay-view',
    'rate limit',
    'too many requests',
    '免费额度',
    '已用完',
    '权益已用完',
    '额度不足',
    '积分不足',
    '余额不足',
    '开通连续包月',
    '开通会员',
    '限流',
    '限额',
];
function extractAutoClawCodeAndMsg(body) {
    const rec = body && typeof body === 'object' ? body : null;
    const code = Number(rec?.code ?? rec?.error?.code ?? 0);
    const actionKind = typeof rec?.action?.kind === 'string' ? rec.action.kind : '';
    const msg = `${String(rec?.message || rec?.msg || rec?.error?.message || (typeof body === 'string' ? body : ''))} ${actionKind}`.toLowerCase();
    return { code, msg };
}
export function classifyAutoClawError(status, body) {
    const { code, msg } = extractAutoClawCodeAndMsg(body);
    if (status === 401 || AUTH_EXPIRED_CODES.has(code)) {
        return 'token_expired';
    }
    if (status === 529 || code === 1302 || code === 1305 || /concurrency limit|too many concurrent|model is busy|高并发|并发上限|模型繁忙/i.test(msg)) {
        return 'concurrency_limited';
    }
    if (status === 406 ||
        code === 1301 ||
        (status >= 400 && (CONTENT_BLOCK_HINTS.some((h) => msg.includes(h)) || /content.?filter|content.?policy|safety|guardrail|敏感内容|违规|安全审核/i.test(msg)))) {
        return 'content_blocked';
    }
    if (status === 429 ||
        status === 402 ||
        AUTOCLAW_QUOTA_EXHAUSTED_CODES.has(code) ||
        (!isContextLengthError(status, msg) && AUTOCLAW_QUOTA_MSG_HINTS.some((h) => msg.includes(h)))) {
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
export function getAutoClawCooldownMs(status, body, headers) {
    return parseUpstreamQuotaCooldownMs(status, body, headers);
}
export function describeAutoClawUpstreamCode(code, fallbackMsg) {
    const map = {
        400001: '请求参数格式不合法',
        400002: '签名校验失败（请检查服务器时钟）',
        400000: '登录态已失效，请刷新令牌或重新登录',
        410000: '登录态已过期，请刷新令牌或重新登录',
        630101: '短信验证码发送过于频繁，请稍后再试',
        630201: '短信验证码已过期，请重新获取',
        630202: '短信验证码错误或已过期',
        631001: 'OAuth 授权码无效或已过期，请重新登录',
        631002: '缺少风控滑块验证参数，请先完成滑块验证',
        630014: '阿里云滑块验证未通过，请重试',
        633009: '该 Google 账号已迁移至 Z.AI 账号体系，请改用「Z.AI 账号登录」',
    };
    return map[code] || fallbackMsg || `上游返回错误码 ${code}`;
}
function beijingTodayStr() {
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}
function getAccountAccessToken(account) {
    return stripAutoClawBearer(String(account.credentials.accessToken ||
        account.credentials.token ||
        account.credentials.jwt ||
        account.credentials.apiKey ||
        ''));
}
function getAccountDeviceId(account) {
    const fromCred = String(account.credentials.deviceId || account.credentials.device_id || '').trim();
    if (fromCred)
        return fromCred;
    const fromFp = String(account.fingerprint?.deviceId || '').trim();
    if (fromFp)
        return fromFp;
    const fromJwt = decodeAutoClawJwt(getAccountAccessToken(account)).deviceId;
    return fromJwt || '';
}
function deepFindFirstValue(roots, keys) {
    const queue = [...roots];
    const visited = new Set();
    let steps = 0;
    while (queue.length > 0 && steps < 200) {
        const cur = queue.shift();
        steps++;
        if (!cur || typeof cur !== 'object' || visited.has(cur))
            continue;
        visited.add(cur);
        const rec = cur;
        for (const k of keys) {
            const v = rec[k];
            if (v !== null && v !== undefined && String(v).trim() !== '') {
                return typeof v === 'number' ? v : String(v).trim();
            }
        }
        for (const v of Object.values(rec)) {
            if (v && typeof v === 'object')
                queue.push(v);
        }
    }
    return null;
}
function parseAutoClawExpireMs(raw) {
    if (raw == null || raw === '')
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw > 1e11 ? Math.trunc(raw) : Math.trunc(raw * 1000);
    }
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (n <= 0)
            return null;
        return n > 1e11 ? n : n * 1000;
    }
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms;
}
async function queryTodayPromotions(transport, account, cfg, token) {
    const today = beijingTodayStr();
    const res = await transport.requestJson(account, {
        method: 'GET',
        url: `${cfg.userapiBaseUrl}/agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&cursor=&page_size=50&flow_direction=income`,
        headers: buildAutoClawSignedHeaders(token, cfg.region),
        timeoutMs: 20_000,
    });
    const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
    if (res.status === 401 || AUTH_EXPIRED_CODES.has(code)) {
        return { granted: false, points: 0, grantDate: today, entries: [], error: '登录态已过期 (401)' };
    }
    if (res.status < 200 || res.status >= 300 || code !== 0) {
        return {
            granted: false,
            points: 0,
            grantDate: today,
            entries: [],
            error: res.data?.msg || res.data?.message || `HTTP ${res.status}`,
        };
    }
    const rawEntries = Array.isArray(res.data?.data?.entries)
        ? res.data.data.entries
        : [];
    const matched = [];
    for (const e of rawEntries) {
        const meta = e?.metadata && typeof e.metadata === 'object' ? e.metadata : {};
        const entryDate = String(meta.grant_date || '') || (() => {
            const ms = parseAutoClawExpireMs(e.occurred_at ?? e.created_at ?? e.create_time ?? e.timestamp);
            return ms ? new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) : '';
        })();
        if (entryDate !== today)
            continue;
        const evType = String(meta.event_type || '');
        const actId = String(meta.activity_id || '');
        const isPromo = evType.startsWith('autoclaw_user_active') ||
            evType.startsWith('autoclaw_user_signup_day') ||
            actId.startsWith('autoclaw_user_active_reward') ||
            actId.startsWith('autoclaw_user_active_bonus') ||
            actId.startsWith('autoclaw_new_user_day_1_to_7_bonus');
        if (isPromo) {
            matched.push({
                points: Number(e.amount ?? 0) || 0,
                description: String(e.description || actId || evType || '活动福利'),
                activityId: actId,
            });
        }
    }
    const points = matched.reduce((s, x) => s + x.points, 0);
    return { granted: matched.length > 0, points, grantDate: today, entries: matched };
}
export async function fetchAutoClawUserProfile(transport, proxyMode, proxy, region, token, deviceId) {
    const cfg = getAutoClawRegionConfig(region);
    try {
        const res = await transport.requestWithExplicitProxy(proxyMode, proxy, {
            method: 'POST',
            url: `${cfg.userapiBaseUrl}/userapi/v1/user-profile`,
            headers: buildAutoClawSignedHeaders(token, region),
            body: { source_id: 'autotyper', ...(deviceId ? { device_id: deviceId } : {}) },
            timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300 && Number(res.data?.code ?? 0) === 0) {
            const d = res.data?.data ?? {};
            return {
                userId: d.user_id != null ? String(d.user_id).trim() : undefined,
                userName: typeof d.user_name === 'string' ? d.user_name.trim() || undefined : undefined,
                email: typeof d.email === 'string' ? d.email.trim() || undefined : undefined,
                userPhone: typeof d.user_phone === 'string' ? d.user_phone.trim() || undefined : undefined,
            };
        }
    }
    catch {
        // best effort
    }
    return null;
}
export function createAutoClawChannel(transport, region) {
    const cfg = getAutoClawRegionConfig(region);
    const defaultModels = AUTOCLAW_STATIC_MODELS.map((m) => ({
        modelId: m.id,
        upstreamId: m.routeId,
        displayName: `${m.name} (${cfg.shortName})`,
        aliases: m.id === 'glm-5.3'
            ? ['zaicoding_glm-5.3', `${cfg.id}/glm-5.3`]
            : m.id === 'glm-5.3-flash'
                ? ['zai_glm-5.3-flash', `${cfg.id}/glm-5.3-flash`]
                : ['zai_auto', `${cfg.id}/auto`],
        capabilities: {
            chat: true,
            reasoning: m.supportsReasoning,
            vision: m.supportsImages,
            tools: true,
            ...(m.maxInputTokens ? { maxInputTokens: m.maxInputTokens } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
            ...(m.credits ? { credits: m.credits } : {}),
        },
    }));
    return {
        meta: {
            id: cfg.id,
            name: cfg.name,
            shortName: cfg.shortName,
            region,
            badge: cfg.badge,
            description: region === 'cn'
                ? '智谱 AutoClaw 国内版独立专区：MD5 签名鉴权、OpenClaw 身份伪装与 10000 max_tokens 兜底、手机号短信直登、每日签到与活动福利自动触发、双版积分钱包同步'
                : '智谱 AutoClaw 国际版独立专区 (autoglm.ai)：Z.AI / Google OAuth + 阿里云滑块 + 云端同代理隔离浏览器自动换证、海外订阅与积分钱包同步、每日签到与活动福利',
            defaultEndpoint: cfg.upstreamBaseUrl,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: cfg.defaultCheckinCron,
            defaultClaimCron: cfg.defaultClaimCron,
            loginModes: region === 'cn'
                ? [
                    {
                        id: 'sms',
                        label: '手机号 + 短信验证码登录（推荐，走绑定代理）',
                        description: '后端走所选代理向 autoglm-acceleration-api.zhipuai.cn 发送短信验证码并换取 JWT + RefreshToken',
                    },
                    {
                        id: 'token',
                        label: '手动粘贴 JWT / Refresh Token',
                        description: '直接粘贴 AutoClaw JWT (X-Authorization) 与可选 RefreshToken / DeviceID',
                    },
                ]
                : [
                    {
                        id: 'paste_callback',
                        label: 'Z.AI / Google OAuth 网页登录（推荐，支持云端隔离浏览器）',
                        description: '先过阿里云滑块风控换取授权地址，在云端同代理隔离浏览器中登录并自动拦截回调换证',
                    },
                    {
                        id: 'token',
                        label: '手动粘贴 JWT / Refresh Token',
                        description: '直接粘贴 AutoClaw 国际版 JWT 与可选 RefreshToken / DeviceID',
                    },
                ],
            authFields: [
                {
                    key: 'accessToken',
                    label: 'Access Token (JWT)',
                    type: 'password',
                    required: true,
                    placeholder: 'AutoClaw JWT（支持自动去除 Bearer 前缀）',
                },
                {
                    key: 'refreshToken',
                    label: 'Refresh Token（可选，用于自动无感续期）',
                    type: 'password',
                    required: false,
                },
                {
                    key: 'deviceId',
                    label: 'Device ID（64 位十六进制，留空自动从 JWT 或指纹补齐）',
                    type: 'text',
                    required: false,
                },
                {
                    key: 'email',
                    label: '邮箱 / 账号标识（可选）',
                    type: 'text',
                    required: false,
                },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日积分签到 + 活动福利触发',
                    description: '调用 autoclaw-task-complete (daily_signin) 每日签到，并自动核对/触发登录活跃福利（周福利 / 每日福利 / 新人奖励）',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'promotion_probe',
                    name: '探测/触发今日活动福利流水',
                    description: '查询今日积分入账流水 (ledgers_std)，未到账时自动调用 /userapi/v1/user-info 触发活动发放',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '探测积分钱包、过期与订阅信息',
                    description: `查询 v2/v1 积分钱包、即将过期积分与${region === 'cn' ? '国内' : '海外'}订阅详情并同步至全局 FEFO 路由`,
                    category: 'quota',
                    supportsBatch: true,
                },
                {
                    id: 'user_profile',
                    name: '探测登录态与用户资料',
                    description: '调用 /userapi/v1/user-profile 校验 JWT 有效性并拉取用户名/邮箱信息',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels,
        },
        prepareChatRequest(account, req) {
            const token = getAccountAccessToken(account);
            const route = resolveAutoClawRoute(region, req.upstreamModel || req.model);
            const headers = buildAutoClawChatHeaders(token, route.routeModelId, req.clientHeaders, region);
            const body = normalizeAutoClawBody({ ...req.body, stream: req.stream }, route.bodyModelId, Boolean(req.degraded));
            if (req.stream) {
                body.stream_options = {
                    ...(typeof body.stream_options === 'object' && body.stream_options ? body.stream_options : {}),
                    include_usage: true,
                };
                if (Array.isArray(body.tools) && body.tools.length > 0 && body.tool_stream === undefined) {
                    body.tool_stream = true;
                }
            }
            else {
                delete body.tool_stream;
                delete body.stream_options;
            }
            const base = String(account.credentials.endpoint || cfg.upstreamBaseUrl).replace(/\/+$/, '');
            return {
                url: `${base}/chat/completions`,
                method: 'POST',
                headers,
                body,
                disguiseReport: `AutoClaw/${getAutoClawVersion(region)} (${region.toUpperCase()}, route=${route.routeModelId}, body=${route.bodyModelId}${req.degraded ? ', degraded' : ''})`,
                upstreamProtocol: 'openai-chat',
            };
        },
        classifyUpstreamError: classifyAutoClawError,
        getUpstreamCooldownMs: getAutoClawCooldownMs,
        async refreshCredentials(account) {
            const refreshToken = stripAutoClawBearer(String(account.credentials.refreshToken || account.credentials.refresh_token || ''));
            if (!refreshToken)
                return null;
            const oldAccessToken = getAccountAccessToken(account);
            const deviceId = getAccountDeviceId(account);
            const postRefresh = (pathSuffix) => transport.requestJson(account, {
                method: 'POST',
                url: `${cfg.userapiBaseUrl}${pathSuffix}`,
                headers: buildAutoClawSignedHeaders(oldAccessToken, region),
                body: {
                    refresh_token: refreshToken,
                    source_id: 'autoclaw',
                    ...(deviceId ? { device_id: deviceId } : {}),
                },
                timeoutMs: 30_000,
            });
            let res = await postRefresh('/userapi/v1/refresh');
            const firstCode = Number(res.data?.code ?? -1);
            if (res.status < 200 || res.status >= 300 || firstCode !== 0) {
                res = await postRefresh('/userapi/v1/agent-refresh');
            }
            if (res.status < 200 || res.status >= 300 || Number(res.data?.code ?? -1) !== 0) {
                return null;
            }
            const d = res.data?.data ?? {};
            const nextAccess = stripAutoClawBearer(String(d.access_token || ''));
            if (!nextAccess)
                return null;
            const nextRefresh = stripAutoClawBearer(String(d.refresh_token || '')) || refreshToken;
            const claims = decodeAutoClawJwt(nextAccess);
            return {
                credentials: {
                    ...account.credentials,
                    accessToken: nextAccess,
                    refreshToken: nextRefresh,
                    ...(claims.userId ? { userId: claims.userId } : {}),
                    ...(deviceId || claims.deviceId ? { deviceId: deviceId || claims.deviceId } : {}),
                    ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
                },
                expiresAt: claims.expiresAt,
            };
        },
        async syncModels(account) {
            const token = getAccountAccessToken(account);
            if (!token)
                throw new Error('账号缺少 AutoClaw Access Token');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${cfg.configBaseUrl}autoclaw-model-config`,
                headers: buildAutoClawSignedHeaders(token, region),
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`同步 AutoClaw 模型目录失败 (HTTP ${res.status})`);
            }
            const rawList = Array.isArray(res.data?.models) ? res.data.models : [];
            const parsed = [];
            for (const item of rawList) {
                if (typeof item === 'string' && item.trim()) {
                    const routeId = item.trim();
                    const id = stripAutoClawRoutePrefix(routeId);
                    parsed.push({
                        id,
                        routeId,
                        name: id.toUpperCase(),
                        supportsReasoning: true,
                        supportsImages: false,
                        supportsToolCall: true,
                    });
                }
                else if (item && typeof item === 'object') {
                    const routeId = String(item.id || '').trim();
                    if (!routeId)
                        continue;
                    const id = stripAutoClawRoutePrefix(routeId);
                    parsed.push({
                        id,
                        routeId,
                        name: String(item.name || '').trim() || id.toUpperCase(),
                        supportsImages: Array.isArray(item.input) && item.input.includes('image'),
                        supportsReasoning: typeof item.reasoning === 'boolean' ? item.reasoning : true,
                        supportsToolCall: true,
                        maxInputTokens: Number.isInteger(item.contextWindow) ? item.contextWindow : undefined,
                        maxOutputTokens: Number.isInteger(item.maxTokens) ? item.maxTokens : undefined,
                        credits: typeof item.creditConsumptionLevel === 'string' ? item.creditConsumptionLevel.trim() : undefined,
                    });
                }
            }
            if (parsed.length > 0) {
                regionCatalogCache[region] = { items: parsed, updatedAt: Date.now() };
            }
            const syncedAt = Date.now();
            return parsed.map((m) => ({
                modelId: m.id,
                upstreamId: m.routeId,
                displayName: `${m.name} (${cfg.shortName})`,
                aliases: m.routeId !== m.id ? [m.routeId] : [],
                capabilities: {
                    chat: true,
                    reasoning: m.supportsReasoning,
                    vision: m.supportsImages,
                    tools: true,
                    ...(m.maxInputTokens ? { maxInputTokens: m.maxInputTokens } : {}),
                    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
                    ...(m.credits ? { credits: m.credits } : {}),
                    syncedAt,
                },
            }));
        },
        async executeActivity(activityId, account) {
            const token = getAccountAccessToken(account);
            if (!token)
                return { success: false, message: '账号缺少 AutoClaw Access Token (JWT)' };
            const deviceId = getAccountDeviceId(account);
            if (activityId === 'checkin') {
                // Upstream autoclaw-task-complete indexes daily_signin under zh-CN even on intl (en-US returns 404 任务不存在)
                const taskHeaders = { ...buildAutoClawSignedHeaders(token, region), 'X-Lang': 'zh-CN' };
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${cfg.userapiBaseUrl}/autoclaw-proxy/proxy/autoclaw-task-complete`,
                    headers: taskHeaders,
                    body: { task_id: 'daily_signin' },
                    timeoutMs: 20_000,
                });
                const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
                if (res.status === 401 || AUTH_EXPIRED_CODES.has(code)) {
                    return { success: false, message: 'AutoClaw 登录态已过期 (401)，请刷新令牌或重新登录' };
                }
                if (res.status === 404) {
                    // AutoClaw 2.9+ sunset /autoclaw-proxy/proxy/autoclaw-task-complete; fall back to active 2.9.x login-activity trigger (/userapi/v1/user-info + ledgers_std).
                    let promo = await queryTodayPromotions(transport, account, cfg, token);
                    if (!promo.granted && !promo.error) {
                        try {
                            await transport.requestJson(account, {
                                method: 'POST',
                                url: `${cfg.userapiBaseUrl}/userapi/v1/user-info`,
                                headers: buildAutoClawSignedHeaders(token, region),
                                body: { source_id: 'autoclaw', ...(deviceId ? { device_id: deviceId } : {}) },
                                timeoutMs: 15_000,
                            });
                            if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
                                await new Promise((r) => setTimeout(r, 1500));
                            }
                            promo = await queryTodayPromotions(transport, account, cfg, token);
                        }
                        catch {
                            // best effort
                        }
                    }
                    const items = [
                        {
                            name: '旧版每日签到',
                            passed: true,
                            status: '上游已下线(2.9+)',
                            detail: 'AutoClaw 2.9+ 已移除 autoclaw-task-complete，自动改走登录活跃福利触发',
                        },
                        {
                            name: '登录活动福利',
                            passed: !promo.error,
                            status: promo.granted ? `+${promo.points} 积分` : promo.error ? '查询失败' : '今日暂无',
                            detail: promo.granted
                                ? promo.entries.map((e) => `${e.description}(+${e.points})`).join('、')
                                : promo.error || '已触发活跃检测，今日暂无新入账活动奖励',
                        },
                    ];
                    if (promo.error) {
                        return { success: false, message: `AutoClaw 2.9+ 活动流水查询失败: ${promo.error}`, data: { sunsetCheckin: true, items } };
                    }
                    return {
                        success: true,
                        alreadyCompleted: !promo.granted,
                        message: promo.granted
                            ? `AutoClaw 2.9+ 已触发登录活跃福利，今日入账 +${promo.points} 积分`
                            : 'AutoClaw 2.9+ 已下线旧版签到接口，已自动触发登录活跃检测（今日暂无新入账福利）',
                        data: { sunsetCheckin: true, points: promo.points, entries: promo.entries, items },
                    };
                }
                if (res.status < 200 || res.status >= 300 || code !== 0) {
                    return {
                        success: false,
                        message: describeAutoClawUpstreamCode(code, String(res.data?.msg || res.data?.message || `HTTP ${res.status}`)),
                        data: { code, raw: res.data },
                    };
                }
                const d = res.data?.data ?? {};
                const alreadyCompleted = Boolean(d.already_completed);
                const reportedSuccess = Boolean(d.success);
                const rewardPoints = Number(d.reward_points) || 0;
                const claimed = rewardPoints > 0 || (reportedSuccess && !alreadyCompleted);
                let taskListCompleted = false;
                if (!claimed && !alreadyCompleted) {
                    try {
                        const tl = await transport.requestJson(account, {
                            method: 'GET',
                            url: `${cfg.userapiBaseUrl}/autoclaw-proxy/proxy/autoclaw-task-list`,
                            headers: taskHeaders,
                            timeoutMs: 15_000,
                        });
                        const list = Array.isArray(tl.data?.data) ? tl.data.data : [];
                        const item = list.find((x) => x?.task_id === 'daily_signin');
                        taskListCompleted = Boolean(item?.completed || String(item?.status || '').toLowerCase() === 'completed');
                    }
                    catch {
                        // best effort
                    }
                }
                // Best-effort claim bonus daily_inspiration_center task (+200 pts/day when available)
                let bonusPoints = 0;
                try {
                    const bonusRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${cfg.userapiBaseUrl}/autoclaw-proxy/proxy/autoclaw-task-complete`,
                        headers: taskHeaders,
                        body: { task_id: 'daily_inspiration_center' },
                        timeoutMs: 12_000,
                    });
                    const bd = bonusRes.data?.data ?? {};
                    if (bonusRes.status >= 200 && bonusRes.status < 300 && Number(bd.reward_points) > 0) {
                        bonusPoints = Number(bd.reward_points) || 0;
                    }
                }
                catch {
                    // best effort
                }
                // Check / trigger daily login-active promotion perks (best-effort)
                let promo = await queryTodayPromotions(transport, account, cfg, token);
                if (!promo.granted && !promo.error) {
                    try {
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${cfg.userapiBaseUrl}/userapi/v1/user-info`,
                            headers: buildAutoClawSignedHeaders(token, region),
                            body: { source_id: 'autoclaw', ...(deviceId ? { device_id: deviceId } : {}) },
                            timeoutMs: 15_000,
                        });
                        if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
                            await new Promise((r) => setTimeout(r, 1500));
                        }
                        promo = await queryTodayPromotions(transport, account, cfg, token);
                    }
                    catch {
                        // best effort
                    }
                }
                const didEarnBonus = bonusPoints > 0;
                const signinOk = claimed || alreadyCompleted || taskListCompleted || didEarnBonus;
                const baseMsg = claimed
                    ? rewardPoints > 0
                        ? `签到成功，获得 ${rewardPoints} 积分`
                        : '签到成功'
                    : alreadyCompleted || taskListCompleted
                        ? '今日已签到'
                        : didEarnBonus
                            ? '每日灵感中心已领取'
                            : '签到未返回积分（可能暂未开放或需客户端活跃）';
                const bonusSuffix = didEarnBonus ? `（灵感中心 +${bonusPoints} 积分）` : '';
                const promoSuffix = (promo.granted && promo.points > 0 ? `（活动福利 +${promo.points} 已到账）` : '') + bonusSuffix;
                const items = [
                    {
                        name: '每日签到',
                        passed: claimed || alreadyCompleted || taskListCompleted,
                        status: claimed ? (rewardPoints > 0 ? `+${rewardPoints} 积分` : '本次签到') : (alreadyCompleted || taskListCompleted) ? '今日已签' : '未完成',
                        detail: baseMsg,
                    },
                    ...(didEarnBonus ? [{
                        name: '灵感中心每日奖励',
                        passed: true,
                        status: `+${bonusPoints} 积分`,
                        detail: 'daily_inspiration_center 已领取',
                    }] : []),
                    {
                        name: '登录活动福利',
                        passed: promo.granted,
                        status: promo.granted ? `+${promo.points} 积分` : promo.error ? '查询失败' : '今日暂无',
                        detail: promo.granted
                            ? promo.entries.map((e) => `${e.description}(+${e.points})`).join('、')
                            : promo.error || '当前无新入账活动奖励',
                    },
                ];
                const totalReward = rewardPoints + bonusPoints + (promo.granted ? promo.points : 0);
                return {
                    success: signinOk,
                    alreadyCompleted: !claimed && !didEarnBonus && (alreadyCompleted || taskListCompleted),
                    message: `${baseMsg}${promoSuffix}`,
                    rewardSummary: totalReward > 0 ? `+${totalReward} 积分` : signinOk ? '今日已签' : undefined,
                    data: { rewardPoints, bonusPoints, alreadyCompleted, promotionReward: promo, items },
                };
            }
            if (activityId === 'promotion_probe') {
                let promo = await queryTodayPromotions(transport, account, cfg, token);
                if (promo.error) {
                    return { success: false, message: `活动福利流水查询失败: ${promo.error}` };
                }
                const wasAlreadyGranted = promo.granted;
                if (!promo.granted) {
                    await transport.requestJson(account, {
                        method: 'POST',
                        url: `${cfg.userapiBaseUrl}/userapi/v1/user-info`,
                        headers: buildAutoClawSignedHeaders(token, region),
                        body: { source_id: 'autoclaw', ...(deviceId ? { device_id: deviceId } : {}) },
                        timeoutMs: 15_000,
                    });
                    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
                        await new Promise((r) => setTimeout(r, 1500));
                    }
                    promo = await queryTodayPromotions(transport, account, cfg, token);
                }
                const items = promo.entries.length
                    ? promo.entries.map((e) => ({
                        name: e.description || e.activityId || '活动奖励',
                        passed: true,
                        status: `+${e.points} 积分`,
                        detail: e.activityId || promo.grantDate,
                    }))
                    : [{ name: '今日活动福利', passed: false, status: '未触发/暂无', detail: `日期 ${promo.grantDate}` }];
                return {
                    success: true,
                    alreadyCompleted: wasAlreadyGranted,
                    message: promo.granted
                        ? `今日已到账活动福利 +${promo.points} 积分（${promo.entries.length} 笔）`
                        : '已触发活跃检测，今日暂无新的活动福利入账',
                    rewardSummary: promo.points > 0 ? `+${promo.points} 积分` : undefined,
                    data: { ...promo, items },
                };
            }
            if (activityId === 'get_balance') {
                const headers = buildAutoClawSignedHeaders(token, region);
                let totalBalance = null;
                const packages = [];
                const items = [];
                // 1. Primary v2 wallets
                const v2 = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${cfg.userapiBaseUrl}/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw`,
                    headers,
                    timeoutMs: 20_000,
                });
                const v2Code = Number(v2.data?.code ?? (v2.status >= 200 && v2.status < 300 ? 0 : v2.status));
                if (v2.status === 401 || AUTH_EXPIRED_CODES.has(v2Code)) {
                    return { success: false, message: 'AutoClaw 登录态已过期 (401)，请刷新令牌或重新登录' };
                }
                if (v2.status >= 200 && v2.status < 300 && v2Code === 0 && Array.isArray(v2.data?.data?.wallets)) {
                    const d = v2.data.data;
                    if (d.total_balance != null && Number.isFinite(Number(d.total_balance))) {
                        totalBalance = Number(d.total_balance);
                    }
                    const visible = d.wallets
                        .filter((w) => Boolean(w?.display))
                        .sort((a, b) => Number(a.priority ?? Number.MAX_SAFE_INTEGER) - Number(b.priority ?? Number.MAX_SAFE_INTEGER));
                    for (const w of visible) {
                        const bal = Number(w.balance ?? 0);
                        const name = String(w.display_name || w.public_wallet_type || '积分');
                        packages.push({
                            id: String(w.public_wallet_type || name),
                            name,
                            total: Number.isFinite(bal) ? bal : 0,
                            remain: Number.isFinite(bal) ? bal : 0,
                            used: 0,
                            unit: '积分',
                            expiresAt: null,
                        });
                        items.push({
                            name,
                            passed: Number.isFinite(bal) && bal > 0,
                            status: String(w.balance_view || (Number.isFinite(bal) ? `${bal} 积分` : '0')),
                            detail: String(w.public_wallet_type || ''),
                        });
                    }
                }
                else {
                    // Legacy v1 fallback
                    const v1 = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${cfg.userapiBaseUrl}/agent-assetmgr/api/v1/wallet-instances?wallet_type=all&wallet_scope=all`,
                        headers: buildAutoClawSignedHeaders(token, region),
                        timeoutMs: 20_000,
                    });
                    const v1Code = Number(v1.data?.code ?? (v1.status >= 200 && v1.status < 300 ? 0 : v1.status));
                    if (v1.status === 401 || AUTH_EXPIRED_CODES.has(v1Code)) {
                        return { success: false, message: 'AutoClaw 登录态已过期 (401)，请刷新令牌或重新登录' };
                    }
                    if (v1.status < 200 || v1.status >= 300 || v1Code !== 0 || !v1.data?.data) {
                        return {
                            success: false,
                            message: `余额查询失败 (HTTP ${v1.status}, code=${v1Code}): ${v1.data?.msg || v1.data?.message || ''}`,
                        };
                    }
                    const d = v1.data.data;
                    if (d.total_balance != null && Number.isFinite(Number(d.total_balance))) {
                        totalBalance = Number(d.total_balance);
                    }
                    const scopeLabels = {
                        daily: '赠送积分',
                        monthly: '订阅积分',
                        long_term: '通用积分',
                        annual: '通用积分',
                        campaign: '活动积分',
                    };
                    const summed = new Map();
                    for (const wi of Array.isArray(d.wallet_instances) ? d.wallet_instances : []) {
                        if (String(wi.status || '').toLowerCase() !== 'active' || !wi.display)
                            continue;
                        const scope = String(wi.wallet_scope || '').toLowerCase().replace('wallet_scope_', '') || 'other';
                        const label = scopeLabels[scope] || '其他积分';
                        summed.set(label, (summed.get(label) || 0) + (Number(wi.balance) || 0));
                    }
                    for (const [label, bal] of summed.entries()) {
                        packages.push({ id: label, name: label, total: bal, remain: bal, used: 0, unit: '积分', expiresAt: null });
                        items.push({ name: label, passed: bal > 0, status: `${bal} 积分`, detail: 'v1 钱包汇总' });
                    }
                }
                // 2. Best-effort expiring points
                let expiring = null;
                let expiringNearestMs = null;
                try {
                    const exRes = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${cfg.userapiBaseUrl}/agent-assetmgr/api/v1/points/expiring?biz_app_id=autoclaw`,
                        headers: buildAutoClawSignedHeaders(token, region),
                        timeoutMs: 15_000,
                    });
                    if (exRes.status >= 200 && exRes.status < 300 && Number(exRes.data?.code ?? -1) === 0 && exRes.data?.data) {
                        expiring = exRes.data.data;
                        const expPts = Number(expiring?.expiring_points ?? 0);
                        const rawExpTime = deepFindFirstValue([expiring], [
                            'expire_at', 'expireAt', 'expire_time', 'expireTime', 'expired_at', 'expiredAt', 'nearest_expire_at', 'expire_date',
                        ]);
                        expiringNearestMs = parseAutoClawExpireMs(rawExpTime);
                        if (!expiringNearestMs && typeof expiring?.expiring_points_text === 'string') {
                            const dateMatch = expiring.expiring_points_text.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
                            if (dateMatch) {
                                const iso = dateMatch[1].replace(/\//g, '-');
                                const parsed = Date.parse(`${iso}T23:59:59+08:00`);
                                if (!Number.isNaN(parsed))
                                    expiringNearestMs = parsed;
                            }
                        }
                        if (expPts > 0) {
                            items.push({
                                name: '即将过期积分',
                                passed: true,
                                status: `${expPts} 积分`,
                                detail: String(expiring?.expiring_points_text || '近期到期'),
                            });
                        }
                    }
                }
                catch {
                    // best effort
                }
                // 3. Best-effort subscription info (region-specific path)
                let planName = '';
                let nearestExpiryAt = null;
                let subRaw = null;
                try {
                    const subRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${cfg.userapiBaseUrl}${cfg.subscribeInfoPath}`,
                        headers: buildAutoClawSignedHeaders(token, region),
                        body: { source_id: 'autoclaw', ...(deviceId ? { device_id: deviceId } : {}) },
                        timeoutMs: 15_000,
                    });
                    if (subRes.status >= 200 && subRes.status < 300 && Number(subRes.data?.code ?? -1) === 0 && subRes.data?.data) {
                        subRaw = subRes.data.data;
                        const nested = [
                            subRaw,
                            subRaw?.subscribeInfo,
                            subRaw?.subscribe,
                            subRaw?.data,
                            subRaw?.memberInfo,
                            subRaw?.vipInfo,
                        ];
                        const foundPlan = deepFindFirstValue(nested, ['productName', 'planName', 'memberName', 'subscribeName', 'vipName']);
                        const foundExp = deepFindFirstValue(nested, ['expireAt', 'expireTime', 'expiredAt', 'endTime', 'validEndTime']);
                        if (foundPlan)
                            planName = String(foundPlan);
                        nearestExpiryAt = parseAutoClawExpireMs(foundExp);
                        if (planName) {
                            items.push({
                                name: '订阅套餐',
                                passed: true,
                                status: planName,
                                detail: nearestExpiryAt ? `到期 ${new Date(nearestExpiryAt).toLocaleDateString('zh-CN')}` : '生效中',
                            });
                        }
                    }
                }
                catch {
                    // best effort
                }
                const nowMs = Date.now();
                const validExpiries = [expiringNearestMs, nearestExpiryAt].filter((t) => typeof t === 'number' && Number.isFinite(t) && t > nowMs);
                nearestExpiryAt = validExpiries.length > 0 ? Math.min(...validExpiries) : null;
                const totalNum = totalBalance ?? packages.reduce((s, p) => s + p.remain, 0);
                return {
                    success: true,
                    message: `积分余额：${totalNum.toLocaleString()} 积分${planName ? ` · 套餐：${planName}` : ''}`,
                    rewardSummary: `${totalNum.toLocaleString()} 积分`,
                    quotaUpdate: {
                        remain: totalNum,
                        remainKnown: true,
                        remainCredits: totalNum,
                        planName: planName || undefined,
                        nearestExpiryAt,
                        expiringRemain: Number(expiring?.expiring_points ?? 0) || 0,
                        packages,
                        updatedAt: Date.now(),
                    },
                    data: { totalBalance: totalNum, packages, expiring, subscription: subRaw, items },
                };
            }
            if (activityId === 'user_profile') {
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${cfg.userapiBaseUrl}/userapi/v1/user-profile`,
                    headers: buildAutoClawSignedHeaders(token, region),
                    body: { source_id: 'autotyper', ...(deviceId ? { device_id: deviceId } : {}) },
                    timeoutMs: 15_000,
                });
                const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
                if (res.status === 401 || AUTH_EXPIRED_CODES.has(code)) {
                    return { success: false, message: 'AutoClaw JWT 登录态已失效 (401)' };
                }
                if (res.status < 200 || res.status >= 300 || code !== 0) {
                    return {
                        success: false,
                        message: describeAutoClawUpstreamCode(code, String(res.data?.msg || `HTTP ${res.status}`)),
                    };
                }
                const d = res.data?.data ?? {};
                const label = d.email || d.user_name || d.user_phone || d.user_id || '已通过';
                return {
                    success: true,
                    message: `登录态有效：${label}${d.user_id ? ` (UID: ${d.user_id})` : ''}`,
                    rewardSummary: 'JWT 有效',
                    data: {
                        ...d,
                        items: [
                            { name: 'JWT 校验', passed: true, status: '有效', detail: `UID ${d.user_id || '—'}` },
                            { name: '账号资料', passed: Boolean(d.email || d.user_name || d.user_phone), status: String(label), detail: 'user-profile 接口通过' },
                        ],
                    },
                };
            }
            return { success: false, message: `${cfg.name}不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const token = getAccountAccessToken(account);
            if (!token)
                return {};
            const now = Date.now();
            const today = beijingTodayStr();
            const out = {};
            try {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${cfg.userapiBaseUrl}/agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&cursor=&page_size=50&flow_direction=income`,
                    headers: buildAutoClawSignedHeaders(token, region),
                    timeoutMs: 15_000,
                });
                const resCode = Number(res.data?.code ?? 0);
                if (res.status === 401 || res.status === 403 || AUTH_EXPIRED_CODES.has(resCode)) {
                    const detail = `HTTP ${res.status}${resCode ? ` / code=${resCode}` : ''}，请重新登录或刷新凭证`;
                    out.checkin = { activityId: 'checkin', status: 'error', label: 'JWT 已失效', detail, checkedAt: now };
                    out.promotion_probe = { activityId: 'promotion_probe', status: 'error', label: 'JWT 已失效', detail, checkedAt: now };
                    return out;
                }
                if (res.status < 200 || res.status >= 300) {
                    const detail = `流水查询失败 (HTTP ${res.status})`;
                    out.checkin = { activityId: 'checkin', status: 'error', label: '探测异常', detail, checkedAt: now };
                    out.promotion_probe = { activityId: 'promotion_probe', status: 'error', label: '探测异常', detail, checkedAt: now };
                    return out;
                }
                const list = Array.isArray(res.data?.data?.list)
                    ? res.data.data.list
                    : Array.isArray(res.data?.data?.entries)
                        ? res.data.data.entries
                        : Array.isArray(res.data?.list)
                            ? res.data.list
                            : [];
                const todayEntries = list.filter((e) => {
                    const meta = e?.metadata && typeof e.metadata === 'object' ? e.metadata : {};
                    if (String(meta.grant_date || '') === today || String(meta.grant_id || '').endsWith(`:${today}`))
                        return true;
                    const ms = parseAutoClawExpireMs(e.occurred_at ?? e.created_at ?? e.create_time ?? e.timestamp);
                    if (!ms)
                        return false;
                    return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) === today;
                });
                const signinEntry = todayEntries.find((e) => {
                    const meta = e?.metadata && typeof e.metadata === 'object' ? e.metadata : {};
                    const text = `${e.description || ''} ${e.remark || ''} ${e.activity_id || ''} ${e.biz_type || ''} ${meta.grant_id || ''}`.toLowerCase();
                    return text.includes('signin') || text.includes('sign_in') || text.includes('签到');
                });
                let taskCompleted = false;
                if (!signinEntry) {
                    try {
                        const tl = await transport.requestJson(account, {
                            method: 'GET',
                            url: `${cfg.userapiBaseUrl}/autoclaw-proxy/proxy/autoclaw-task-list`,
                            headers: { ...buildAutoClawSignedHeaders(token, region), 'X-Lang': 'zh-CN' },
                            timeoutMs: 12_000,
                        });
                        const tlist = Array.isArray(tl.data?.data) ? tl.data.data : [];
                        const item = tlist.find((x) => x?.task_id === 'daily_signin');
                        taskCompleted = Boolean(item?.completed || String(item?.status || '').toLowerCase() === 'completed');
                    }
                    catch {
                        // best effort
                    }
                }
                const signinPts = Number(signinEntry?.amount ?? 0);
                out.checkin = (signinEntry || taskCompleted)
                    ? {
                        activityId: 'checkin',
                        status: 'completed',
                        label: `今日已签${signinPts > 0 ? ` (+${signinPts})` : ''}`,
                        detail: `今日积分流水已记录签到入账`,
                        checkedAt: now,
                    }
                    : {
                        activityId: 'checkin',
                        status: 'claimable',
                        label: '今日未签 · 可签到',
                        detail: '今日积分流水中未见签到入账，点击执行每日签到',
                        checkedAt: now,
                    };
                const promoMatched = [];
                for (const e of list) {
                    const meta = e?.metadata && typeof e.metadata === 'object' ? e.metadata : {};
                    if (String(meta.grant_date || '') !== today)
                        continue;
                    const evType = String(meta.event_type || '');
                    const actId = String(meta.activity_id || '');
                    const isPromo = evType.startsWith('autoclaw_user_active') ||
                        evType.startsWith('autoclaw_user_signup_day') ||
                        actId.startsWith('autoclaw_user_active_reward') ||
                        actId.startsWith('autoclaw_user_active_bonus') ||
                        actId.startsWith('autoclaw_new_user_day_1_to_7_bonus');
                    if (isPromo) {
                        promoMatched.push({
                            points: Number(e.amount ?? 0) || 0,
                            description: String(e.description || actId || evType || '活动福利'),
                            activityId: actId,
                        });
                    }
                }
                const promoPoints = promoMatched.reduce((s, x) => s + x.points, 0);
                out.promotion_probe = promoMatched.length > 0
                    ? {
                        activityId: 'promotion_probe',
                        status: 'completed',
                        label: `今日已到账 +${promoPoints}`,
                        detail: promoMatched.map((e) => `${e.description}(+${e.points})`).join('、'),
                        checkedAt: Date.now(),
                    }
                    : {
                        activityId: 'promotion_probe',
                        status: 'ineligible',
                        label: '今日暂无活动福利',
                        detail: '今日流水未检测到额外活动福利入账',
                        checkedAt: Date.now(),
                    };
            }
            catch (err) {
                out.checkin = {
                    activityId: 'checkin',
                    status: 'error',
                    label: '探测异常',
                    detail: err?.message || String(err),
                    checkedAt: now,
                };
            }
            return out;
        },
    };
}
