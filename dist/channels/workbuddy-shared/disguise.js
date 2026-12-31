import crypto from 'node:crypto';
import { generateTraceIds } from '../../core/disguise/fingerprint-store.js';
import { extractErrorTextAndCode, parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
export const WB_CN_CHAT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0';
export const WB_INTL_CHAT_UA = 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.181.0';
export const WB_INTL_CONFIG_UA = 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.181.0';
export const WB_CHAT_UA = WB_CN_CHAT_UA;
export const WB_DESKTOP_EVENT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0';
export const WB_GROWTH_CLI_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0';
export const WB_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.112 Safari/537.36';
export const WB_MP_UA = 'Mozilla/5.0 (Linux; Android 14; MicroMessenger/8.0.49 WeChat/0.8.0 MiniProgramEnv/android; wkbrowser xweb)';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';
export const WB_CN_IDE_VERSION = '5.13.2';
export const WB_INTL_IDE_VERSION = '5.13.4';
export const WB_IDE_VERSION = WB_CN_IDE_VERSION;
export function getWorkBuddyIdeVersion(edition = 'cn') {
    return getDynamicClientVersion(edition === 'intl' ? 'workbuddyIntl' : 'workbuddyCn', edition === 'intl' ? WB_INTL_IDE_VERSION : WB_CN_IDE_VERSION);
}
export function getWorkBuddyChatUa(edition = 'cn') {
    const v = getWorkBuddyIdeVersion(edition);
    const cli = getDynamicRuntimeVersion(edition === 'intl' ? 'workbuddyIntl' : 'workbuddyCn', 'cli', edition === 'intl' ? '2.181.0' : '2.185.0');
    return edition === 'intl' ? `WorkBuddy/${v} workbuddy-ai/${v} CLI/${cli}` : `WorkBuddy/${v} WorkBuddy/${v} CLI/${cli}`;
}
export function getWorkBuddyWebUa() {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}
export function getWorkBuddyGrowthCliUa() {
    return getWorkBuddyChatUa('cn');
}
export function getWorkBuddyDesktopEventUa() {
    return getWorkBuddyChatUa('cn');
}
export function getWorkBuddyConfigUa(edition = 'cn') {
    return getWorkBuddyChatUa(edition);
}
export const WB_CN_CHAT_ORIGIN = 'https://copilot.tencent.com';
export const WB_CN_BILLING_ORIGIN = 'https://www.codebuddy.cn';
export const WB_CN_WEB_ORIGIN = 'https://www.workbuddy.cn';
export const WB_INTL_ORIGIN = 'https://www.workbuddy.ai';
export function getWorkBuddyToken(account) {
    return String(account.credentials.accessToken ||
        account.credentials.access_token ||
        account.credentials.apiKey ||
        '').trim();
}
export function decodeWorkBuddyJwtMeta(accessToken) {
    const parts = accessToken.trim().split('.');
    if (parts.length < 2)
        return {};
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        const uid = String(payload.sub || payload.userId || payload.uid || '').trim() || undefined;
        const nickname = String(payload.nickname || payload.name || payload.preferred_username || payload.email || '').trim() || undefined;
        return { uid, nickname };
    }
    catch {
        return {};
    }
}
export function getWorkBuddyUid(account) {
    const explicit = String(account.credentials.uid || account.credentials.userId || '').trim();
    if (explicit)
        return explicit;
    return decodeWorkBuddyJwtMeta(getWorkBuddyToken(account)).uid || '';
}
export function getWorkBuddyEndpoint(account, edition) {
    if (edition === 'cn') {
        return String(account.credentials.chatEndpoint || account.credentials.endpoint || WB_CN_CHAT_ORIGIN).replace(/\/+$/, '');
    }
    return String(account.credentials.endpoint || WB_INTL_ORIGIN).replace(/\/+$/, '');
}
export function getWorkBuddyDomain(account, edition) {
    const explicit = String(account.credentials.domain || '').trim();
    if (explicit)
        return explicit;
    const ep = getWorkBuddyEndpoint(account, edition);
    try {
        return new URL(ep).host;
    }
    catch {
        return edition === 'intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com';
    }
}
function deriveWorkBuddyConversationId(opts, fallbackId) {
    const explicit = String(opts?.sessionKey || opts?.clientHeaders?.['x-session-id'] || opts?.clientHeaders?.['x-session-affinity'] || '').trim();
    let seed = explicit;
    if (!seed && Array.isArray(opts?.body?.messages)) {
        const parts = [];
        for (const m of opts.body.messages) {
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
        if (parts.length > 0)
            seed = parts.join('|\n|');
    }
    if (!seed)
        return fallbackId;
    const h = crypto.createHash('sha256').update(seed).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export function buildWorkBuddyChatHeaders(account, edition, opts = {}) {
    const token = getWorkBuddyToken(account);
    const uid = getWorkBuddyUid(account);
    const enterpriseId = String(account.credentials.enterpriseId || '').trim();
    const departmentInfo = String(account.credentials.departmentFullName || '').trim();
    const trace = generateTraceIds();
    trace.conversationId = deriveWorkBuddyConversationId(opts, trace.conversationId);
    const origin = getWorkBuddyEndpoint(account, edition);
    const domain = getWorkBuddyDomain(account, edition);
    const headers = {
        'Content-Type': 'application/json',
        // The CLI asks for SSE through the SDK stream flag; its own Accept is JSON.
        Accept: 'application/json',
        'User-Agent': getWorkBuddyChatUa(edition),
        Authorization: `Bearer ${token}`,
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Name': 'WorkBuddy',
        'X-IDE-Version': getWorkBuddyIdeVersion(edition),
        'X-Product': 'SaaS',
        'X-Agent-Intent': 'craft',
        'X-Agent-Purpose': 'conversation',
        'X-Agent-Type': 'main',
        'X-Agent-Runtime': 'local-agent',
        'X-Agent-Core': 'agent-cli',
        'X-Private-Data': 'true',
        'X-Conversation-ID': trace.conversationId,
        'X-Conversation-Request-ID': trace.requestId,
        'X-Conversation-Message-ID': trace.messageId,
        'X-Request-ID': trace.messageId,
        'X-Requested-With': 'XMLHttpRequest',
        'X-Domain': domain,
        'x-codebuddy-request': '1',
        traceparent: trace.traceparent,
        b3: `${trace.traceId}-${trace.spanId}-1-${crypto.randomBytes(8).toString('hex')}`,
        'X-B3-TraceId': trace.traceId,
        'X-B3-ParentSpanId': crypto.randomBytes(8).toString('hex'),
        'X-B3-SpanId': trace.spanId,
        'X-B3-Sampled': '1',
        'X-Trace-ID': trace.traceId,
        // openai 6.25.0 on Electron 37's Node, 1200 s timeout, no retries.
        'X-Stainless-Retry-Count': '0',
        'X-Stainless-Timeout': '1200',
        'X-Stainless-Lang': 'js',
        'X-Stainless-Package-Version': getDynamicRuntimeVersion(edition === 'intl' ? 'workbuddyIntl' : 'workbuddyCn', 'openai_js', '6.25.0'),
        'X-Stainless-OS': 'Windows',
        'X-Stainless-Arch': 'x64',
        'X-Stainless-Runtime': 'node',
        'X-Stainless-Runtime-Version': 'v22.21.1',
    };
    if (uid)
        headers['X-User-Id'] = uid;
    if (enterpriseId) {
        headers['X-Enterprise-Id'] = enterpriseId;
        headers['X-Tenant-Id'] = enterpriseId;
    }
    if (departmentInfo) {
        headers['X-Department-Info'] = departmentInfo;
    }
    return headers;
}
export function buildWorkBuddyBillingHeaders(account, edition, includeWhitelist = false) {
    const token = getWorkBuddyToken(account);
    const uid = getWorkBuddyUid(account);
    const enterpriseId = String(account.credentials.enterpriseId || '').trim();
    const domain = String(account.credentials.domain || '').trim();
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': getWorkBuddyChatUa(edition),
        Authorization: `Bearer ${token}`,
    };
    if (uid) {
        headers['X-User-Id'] = uid;
    }
    if (domain) {
        headers['X-Domain'] = domain;
    }
    if (enterpriseId) {
        headers['X-Enterprise-Id'] = enterpriseId;
        headers['X-Tenant-Id'] = enterpriseId;
    }
    if (includeWhitelist) {
        headers['User-Agent'] = getWorkBuddyChatUa(edition);
        headers['X-IDE-Type'] = 'WorkBuddy';
        headers['X-IDE-Name'] = 'WorkBuddy';
        headers['X-IDE-Version'] = getWorkBuddyIdeVersion(edition);
        headers['X-Product'] = edition === 'intl' ? 'WorkBuddy AI' : 'WorkBuddy';
    }
    return headers;
}
export function classifyWorkBuddyError(status, body) {
    const obj = body && typeof body === 'object' ? body : {};
    const code = obj.code ?? obj.error?.code;
    const codeStr = String(code ?? '').trim();
    const codeNum = typeof code === 'number' ? code : Number(code);
    const { lowerText } = extractErrorTextAndCode(body);
    if (codeNum === 10112 || codeStr === '10112')
        return 'token_expired';
    if (status === 529)
        return 'concurrency_limited';
    const isWaf = codeNum === -117 || codeNum === 11128 || codeStr === '11-128' || codeStr === '11128';
    if (status === 429 ||
        status === 402 ||
        codeNum === 6004 ||
        (!isContextLengthError(status, lowerText) &&
            /超出频率限制|使用量已超出|额度已用完|额度不足|积分不足|余额不足|quota|rate.?limit|too many requests/i.test(lowerText)))
        return 'quota_limited';
    if (isWaf)
        return 'content_blocked';
    if (status === 401 || status === 403)
        return 'token_expired';
    if (status >= 500 || status === 408)
        return 'transient';
    return 'fatal';
}
export function getWorkBuddyCooldownMs(status, body, headers) {
    return parseUpstreamQuotaCooldownMs(status, body, headers);
}
