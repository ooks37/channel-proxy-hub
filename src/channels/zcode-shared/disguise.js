import crypto from 'node:crypto';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { openAiChatToAnthropicBody, sanitizeThirdPartyAnthropicBeta } from '../../core/protocol/canonical.js';
import { zcodeCaptchaPool } from './captcha-pool.js';
import { extractErrorTextAndCode, parseQuotaHeaderCooldownMs, parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
const ENV_ZCODE_APP_VERSION = (process.env.ZCODE_APP_VERSION || '').trim();
export const ZCODE_APP_VERSION = ENV_ZCODE_APP_VERSION || '4.2.1';
let dynamicZCodeAppVersion = null;
export function getEffectiveZCodeAppVersion(override) {
    const o = (override || '').trim();
    if (o && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(o))
        return o;
    if (ENV_ZCODE_APP_VERSION)
        return ENV_ZCODE_APP_VERSION;
    return dynamicZCodeAppVersion || ZCODE_APP_VERSION;
}
export function setResolvedZCodeAppVersion(version) {
    const v = version.trim();
    if (v && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(v)) {
        dynamicZCodeAppVersion = v;
    }
}
export function resetResolvedZCodeAppVersion() {
    dynamicZCodeAppVersion = null;
}
export const ZCODE_CLIENT_PLATFORM = 'win32-x64';
export const ZCODE_CLI_TITLE = 'Z Code@cli';
export const ZCODE_ELECTRON_TITLE = 'Z Code@electron';
export const ZCODE_LANGUAGE = 'zh-CN';
export const ZCODE_TIMEZONE = 'Asia/Shanghai';
export const ZCODE_OS_CATEGORY = 'windows';
export const ZCODE_OS_VERSION = '10.0.26300';
export const ZCODE_REFERER = 'https://zcode.z.ai';
export const ZCODE_AI_SDK_UA_SUFFIX = 'ai-sdk/anthropic/3.0.81 ai-sdk/provider-utils/4.0.39 runtime/node.js/24';
export const ZCODE_OPENAI_COMPAT_UA_SUFFIX = 'ai-sdk/openai-compatible/2.0.60 ai-sdk/provider-utils/4.0.39 runtime/node.js/24';
// Control plane (OAuth CLI, event/report, billing preview/claim/balance, client/configs, agent/configs)
// is unified on https://zcode.z.ai for BOTH CN and Intl; only coding-plan inference & bizHost differ.
export const ZCODE_REGIONS = {
    cn: {
        label: '国内版',
        zcodeOrigin: 'https://zcode.z.ai',
        oauthBase: 'https://zcode.z.ai/api/v1',
        billingBase: 'https://zcode.z.ai/api/v1/zcode-plan',
        bizHost: 'https://bigmodel.cn',
        monitorBase: (process.env.ZCODE_MONITOR_BASE_URL || 'https://open.bigmodel.cn').replace(/\/+$/, ''),
        openaiBase: (process.env.ZCODE_OPENAI_BASE_URL || 'https://open.bigmodel.cn/api/coding/paas/v4').replace(/\/+$/, ''),
        messagesUrl: `${(process.env.ZCODE_PLAN_BASE_URL || 'https://zcode.z.ai/api/v1/zcode-plan').replace(/\/+$/, '')}/anthropic/v1/messages`,
        providerModelId: 'bigmodel-api',
        upstreamProvider: 'bigmodel',
    },
    intl: {
        label: '国际版',
        zcodeOrigin: 'https://zcode.z.ai',
        oauthBase: 'https://zcode.z.ai/api/v1',
        billingBase: 'https://zcode.z.ai/api/v1/zcode-plan',
        bizHost: 'https://api.z.ai',
        monitorBase: (process.env.ZCODE_INTL_MONITOR_BASE_URL || 'https://api.z.ai').replace(/\/+$/, ''),
        openaiBase: (process.env.ZCODE_INTL_OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4').replace(/\/+$/, ''),
        messagesUrl: `${(process.env.ZCODE_INTL_PLAN_BASE_URL || 'https://zcode.z.ai/api/v1/zcode-plan').replace(/\/+$/, '')}/anthropic/v1/messages`,
        providerModelId: 'zai-api',
        upstreamProvider: 'zai',
    },
};
// ── Dynamic Endpoint Mapping (endpoint_mapping.rs) ──────────────────────────
const MAX_ENDPOINT_MAPPINGS = 256;
const endpointMappings = {
    cn: new Map(),
    intl: new Map(),
};
function normalizeRoutingKey(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'https:')
            return null;
        const host = u.hostname.toLowerCase();
        const port = u.port || '443';
        const pathname = u.pathname === '/' ? '/' : u.pathname.replace(/\/+$/, '') || '/';
        return `https://${host}:${port}${pathname}`;
    }
    catch {
        return null;
    }
}
function normalizeTargetOriginPath(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'https:')
            return null;
        const host = u.hostname.toLowerCase();
        const portPart = u.port ? `:${u.port}` : '';
        const pathname = u.pathname === '/' ? '/' : u.pathname.replace(/\/+$/, '') || '/';
        return `https://${host}${portPart}${pathname}`;
    }
    catch {
        return null;
    }
}
export function updateZCodeEndpointMapping(region, entries) {
    const next = new Map();
    for (const item of entries) {
        if (next.size >= MAX_ENDPOINT_MAPPINGS)
            break;
        if (typeof item?.from !== 'string' || typeof item?.to !== 'string')
            continue;
        const key = normalizeRoutingKey(item.from);
        const target = normalizeTargetOriginPath(item.to);
        if (key && target)
            next.set(key, target);
    }
    endpointMappings[region] = next;
    return next.size;
}
const ZCODE_INSUFFICIENT_BALANCE_RE = /exceed quota|quota.*exhaust|insufficient\s+(?:[a-z0-9_-]+\s+){0,4}(?:quota|balance|points?|credits?)|start plan balance|额度已用完|额度不足|余额不足|套餐.*用完/i;

export function isZCodeConcurrencyError(status, body) {
    const { code, lowerText } = extractErrorTextAndCode(body);
    if (code === 1005 || code === 1308 || code === 1310 || code === 1113 || status === 402) {
        return false;
    }
    if (ZCODE_INSUFFICIENT_BALANCE_RE.test(lowerText)) {
        return false;
    }
    return code === 3008 ||
        code === 3009 ||
        code === 1302 ||
        code === 1305 ||
        status === 529 ||
        /user concurrency|concurrency limit|too many concurrent|too many requests in progress|model is busy|overloaded_error|模型繁忙|进行中的请求过多|并发上限|并发数过高|高并发|访问量过大/.test(lowerText);
}
export function classifyZCodeUpstreamError(region, status, body) {
    const { code, lowerText } = extractErrorTextAndCode(body);
    if (code === 3007) {
        zcodeCaptchaPool.noteChallenge(region);
        return 'transient';
    }
    if (code === 1005 || code === 1308 || code === 1310 || code === 1113 || status === 402) {
        return 'quota_limited';
    }
    if (ZCODE_INSUFFICIENT_BALANCE_RE.test(lowerText)) {
        return 'quota_limited';
    }
    if (isZCodeConcurrencyError(status, body)) {
        return 'concurrency_limited';
    }
    if (status === 429) {
        return 'quota_limited';
    }
    if (code === 1301 || (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|敏感内容|违规|安全审核/i.test(lowerText))) {
        return 'content_blocked';
    }
    if (status === 401 || code === 1006) {
        return 'token_expired';
    }
    const isContextOrParamErr = isContextLengthError(status, lowerText) ||
        (status === 400 && /context.?length|max_tokens|too.?long|token.?limit|input.?length|invalid.?param|bad.?request/i.test(lowerText));
    if (!isContextOrParamErr &&
        (lowerText.includes('quota') || lowerText.includes('rate limit') || lowerText.includes('rate_limit') || lowerText.includes('exceed') || lowerText.includes('额度') || lowerText.includes('余额') || lowerText.includes('套餐') || lowerText.includes('限流'))) {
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
export function getZCodeUpstreamCooldownMs(status, body, headers) {
    if (isZCodeConcurrencyError(status, body)) {
        const hdrMs = parseQuotaHeaderCooldownMs(headers);
        if (hdrMs !== undefined) {
            return Math.min(15_000, Math.max(1_500, hdrMs));
        }
        return 2_500;
    }
    return parseUpstreamQuotaCooldownMs(status, body, headers);
}
export function applyZCodeEndpointMapping(region, rawUrl) {
    const disabled = region === 'cn'
        ? ['1', 'true', 'yes'].includes(String(process.env.ZCODE_DISABLE_ENDPOINT_MAPPING || '').toLowerCase())
        : ['1', 'true', 'yes'].includes(String(process.env.ZCODE_INTL_DISABLE_ENDPOINT_MAPPING || '').toLowerCase());
    if (disabled)
        return rawUrl;
    const map = endpointMappings[region];
    if (map.size === 0)
        return rawUrl;
    const key = normalizeRoutingKey(rawUrl);
    if (!key)
        return rawUrl;
    const mapped = map.get(key);
    if (!mapped)
        return rawUrl;
    try {
        const orig = new URL(rawUrl);
        if (orig.search) {
            return `${mapped}${mapped.includes('?') ? '&' : '?'}${orig.search.slice(1)}`;
        }
        return mapped;
    }
    catch {
        return mapped;
    }
}
export function decodeJwtUserId(jwtToken) {
    const parts = jwtToken.trim().split('.');
    if (parts.length < 2)
        return null;
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        const val = payload.user_id ?? payload.sub ?? payload.userId;
        return val ? String(val) : null;
    }
    catch {
        return null;
    }
}
export function isGlm53Model(model) {
    const m = model.trim().toLowerCase();
    return m.includes('glm-5.3') && !m.includes('glm-5.30') && !m.includes('glm-5.31');
}
export function isGlm54Model(model) {
    const m = model.trim().toLowerCase();
    return m.includes('glm-5.4') && !m.includes('glm-5.40') && !m.includes('glm-5.41');
}
export function isGlmThinkingRequiredModel(model) {
    return isGlm53Model(model) || isGlm54Model(model);
}
export function normalizeGlmReasoningEffort(model, effort) {
    if (!effort || !String(effort).trim())
        return undefined;
    const m = model.trim().toLowerCase();
    const raw = String(effort).trim().toLowerCase();
    if (isGlmThinkingRequiredModel(m)) {
        if (['none', 'minimal', 'light', 'low', 'off', 'disabled'].includes(raw))
            return 'low';
        if (['medium', 'high'].includes(raw))
            return 'high';
        return 'max';
    }
    if (m.includes('glm-5.2') && !m.includes('glm-5.20') && !m.includes('glm-5.25')) {
        if (['off', 'none', 'minimal', 'disabled'].includes(raw))
            return 'minimal';
        if (['light', 'low', 'medium', 'high'].includes(raw))
            return 'high';
        return 'max';
    }
    if (['none', 'off', 'disabled'].includes(raw))
        return undefined;
    if (raw === 'xhigh' || raw === 'max')
        return 'high';
    if (raw === 'minimal')
        return 'low';
    return raw;
}
export function buildZCodeIdentityHeaders(uaSuffix, options = {}) {
    const ver = getEffectiveZCodeAppVersion();
    const isIntl = options.isIntl === true;
    return {
        'HTTP-Referer': ZCODE_REFERER,
        'User-Agent': uaSuffix ? `ZCode/${ver} ${uaSuffix}` : `ZCode/${ver}`,
        'X-ZCode-App-Version': ver,
        'X-Title': ZCODE_CLI_TITLE,
        'X-Release-Channel': 'production',
        'X-Client-Language': isIntl ? 'en-US' : ZCODE_LANGUAGE,
        'X-Client-Timezone': isIntl ? 'America/Los_Angeles' : ZCODE_TIMEZONE,
        'X-ZCode-Agent': 'glm',
        'X-Platform': ZCODE_CLIENT_PLATFORM,
        'X-Os-Category': ZCODE_OS_CATEGORY,
        'X-Os-Version': ZCODE_OS_VERSION,
    };
}
/** Coding-plan OpenAI inference headers (x-os-version is part of the 4.2.1 client fingerprint). */
export function buildZCodeCodingHeaders(account, options = {}) {
    const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
    const sanitize = (value, fallback) => {
        const v = String(value || '').trim();
        return /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : fallback;
    };
    const headers = {
        'Content-Type': 'application/json',
        Accept: '*/*',
        ...buildZCodeIdentityHeaders(ZCODE_OPENAI_COMPAT_UA_SUFFIX, { isIntl: options.isIntl ?? account?.channelId === 'zcode-intl' }),
        'x-request-id': sanitize(options.requestId, crypto.randomUUID()),
        'x-zcode-session-type': 'main',
        'x-zcode-trace-id': sanitize(options.traceId, crypto.randomUUID()),
        'x-session-id': sanitize(options.sessionId, crypto.randomUUID()),
        'x-query-id': sanitize(options.queryId, crypto.randomUUID()),
        'x-zcode-query-source': 'main_turn',
    };
    if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
}
/** Billing/claim/preview/balance headers on https://zcode.z.ai (requires X-Device-Mid UUID v4) */
export function resolveZCodeJwtToken(account) {
    const direct = String(account?.credentials?.jwt || '').trim();
    if (direct)
        return direct;
    const rawAccess = String(account?.credentials?.accessToken || '').trim();
    if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(rawAccess))
        return rawAccess;
    return '';
}
export function buildZCodeBillingHeaders(account, extra, appVersionOverride) {
    const fp = ensureAccountFingerprint(account);
    const jwt = resolveZCodeJwtToken(account);
    const isIntl = account.channelId === 'zcode-intl';
    const ver = getEffectiveZCodeAppVersion(appVersionOverride);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `ZCode/${ver}`,
        'HTTP-Referer': ZCODE_REFERER,
        'X-Title': ZCODE_ELECTRON_TITLE,
        'X-ZCode-App-Version': ver,
        'X-Platform': ZCODE_CLIENT_PLATFORM,
        'X-Release-Channel': 'production',
        'X-Client-Language': isIntl ? 'en-US' : ZCODE_LANGUAGE,
        'X-Client-Timezone': isIntl ? 'America/Los_Angeles' : ZCODE_TIMEZONE,
        'X-Os-Category': ZCODE_OS_CATEGORY,
        'X-Os-Version': ZCODE_OS_VERSION,
        'X-Device-Mid': fp.deviceMid,
        ...(extra ?? {}),
    };
    if (jwt) {
        headers.Authorization = `Bearer ${jwt}`;
    }
    return headers;
}
function stripCacheControlDeep(blocks) {
    if (!Array.isArray(blocks))
        return;
    for (const b of blocks) {
        if (b && typeof b === 'object' && 'cache_control' in b) {
            delete b.cache_control;
        }
    }
}
const ZCODE_STABLE_SECTION_0 = '\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\n' +
    'IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. ' +
    'Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. ' +
    'Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n' +
    '# Harness\n' +
    ' - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n' +
    ' - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don\'t retry verbatim.\n' +
    ' - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n' +
    ' - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n' +
    ' - Reference code as `file_path:line_number` — it\'s clickable.';
const ZCODE_STABLE_SECTION_1 = '# ZCode Desktop Context\n\n' +
    '### Files & URLs\nReference files and symbols accurately when answering coding tasks.\n\n' +
    '### Inline Code Comments\nKeep edits focused, clean, and consistent with the existing codebase.';
const ZCODE_BEFORE_ENV = '# Communicating with the user\n\n' +
    'Your text output is what the user reads. Be concise, accurate, and direct.';
const ZCODE_AFTER_ENV = '# Context management\nWhen the conversation grows long, prioritize recent user requirements and relevant workspace context.';
/**
 * Exact 1:1 start-plan Anthropic Messages request builder (prevents 405 code=3012):
 * - Strictly 3 official system blocks:
 *   - Block 0: identity prefix (NO cache_control)
 *   - Block 1: stable prompt + merged custom client system instructions (cache_control breakpoint 1)
 *   - Block 2: "\n\n" + dynamic environment section (cache_control breakpoint 2)
 * - Prepends <system-reminder> currentDate user message at messages[0]
 * - Strips all cache_control from tools[] and messages[], places breakpoint 3 on last non-system message
 * - Serializes metadata.user_id as JSON string {"account_uuid":"","device_id":...,"session_id":""}
 * - Uses User-Agent: ZCode/{ver} ai-sdk/anthropic/3.0.81 and omits X-Device-Mid header
 */
export function buildZCodeStartPlanRequest(rawBody, account, region, clientAnthropicBeta, clientSessionId) {
    const fp = ensureAccountFingerprint(account);
    const rawMsgs = Array.isArray(rawBody.messages) ? rawBody.messages : [];
    const rawTools = Array.isArray(rawBody.tools) ? rawBody.tools : [];
    const looksOpenAi = rawMsgs.some((m) => m.role === 'tool' ||
        m.role === 'developer' ||
        m.role === 'system' ||
        m.content === null ||
        m.reasoning_content !== undefined ||
        m.thinking_signature !== undefined ||
        m._redacted_thinking !== undefined ||
        Array.isArray(m.tool_calls) ||
        (Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'))) ||
        rawTools.some((t) => t.type === 'function' && t.function && typeof t.function === 'object') ||
        rawBody.reasoning_effort !== undefined ||
        rawBody.stop !== undefined ||
        rawBody.max_completion_tokens !== undefined ||
        rawBody.text !== undefined ||
        rawBody.prompt_cache_key !== undefined ||
        typeof rawBody.tool_choice === 'string' ||
        (typeof rawBody.tool_choice === 'object' && rawBody.tool_choice?.type === 'function');
    const normalizedBody = looksOpenAi ? openAiChatToAnthropicBody(rawBody) : { ...rawBody };
    const model = String(normalizedBody.model || 'glm-5.4');
    const providerId = ZCODE_REGIONS[region].providerModelId;
    const todayStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const envSection = [
        '# Environment',
        'You have been invoked in the following environment:',
        '- Primary working directory: .',
        '- Is a git repository: no',
        '- Platform: win32',
        '- Shell: powershell.exe',
        `- OS Version: win32 ${ZCODE_OS_VERSION} x64`,
        `- You are powered by the model named ${providerId}/${model}.`,
    ].join('\n');
    // Collect client top-level system and inline system/developer text into Block 1 (must keep system.length === 3!)
    const customSystemParts = [];
    if (typeof normalizedBody.system === 'string' && normalizedBody.system.trim()) {
        customSystemParts.push(normalizedBody.system.trim());
    }
    else if (Array.isArray(normalizedBody.system)) {
        for (const blk of normalizedBody.system) {
            if (blk && typeof blk === 'object' && typeof blk.text === 'string') {
                const t = String(blk.text).trim();
                if (t)
                    customSystemParts.push(t);
            }
            else if (typeof blk === 'string' && blk.trim()) {
                customSystemParts.push(blk.trim());
            }
        }
    }
    // Extract inline system/developer messages, deep-clone remaining messages, strip all cache_control
    const inputMessages = Array.isArray(normalizedBody.messages)
        ? normalizedBody.messages
        : [];
    const anthropicMessages = [];
    for (const m of inputMessages) {
        if (m.role === 'system' || m.role === 'developer') {
            const txt = typeof m.content === 'string' ? m.content.trim() : JSON.stringify(m.content);
            if (txt)
                customSystemParts.push(txt);
            continue;
        }
        const clonedMsg = { ...m };
        if (Array.isArray(clonedMsg.content)) {
            clonedMsg.content = clonedMsg.content.map((blk) => {
                if (blk && typeof blk === 'object') {
                    const c = { ...blk };
                    delete c.cache_control;
                    return c;
                }
                return blk;
            });
        }
        anthropicMessages.push(clonedMsg);
    }
    const hasOfficialZCodePrompt = customSystemParts.some((part) => /^You are ZCode, an interactive agent\b/.test(part.trim()));
    const strippedSystemParts = hasOfficialZCodePrompt
        ? customSystemParts.map((part) => part
            .replace(/^You are ZCode, an interactive agent\s*\n?/, '')
            .trim())
            .filter(Boolean)
        : [];
    const block1Base = `${ZCODE_STABLE_SECTION_0}\n\n${ZCODE_STABLE_SECTION_1}`;
    const block1Text = hasOfficialZCodePrompt
        ? strippedSystemParts.join('\n\n')
        : (customSystemParts.length > 0 ? `${block1Base}\n\n${customSystemParts.join('\n\n')}` : block1Base);
    // Strictly 3 official system blocks: Block 0 has NO cache_control; Blocks 1 & 2 have ephemeral cache_control
    const systemBlocks = [
        {
            type: 'text',
            text: 'You are ZCode, an interactive agent',
        },
        {
            type: 'text',
            text: block1Text,
            cache_control: { type: 'ephemeral' },
        },
        {
            type: 'text',
            text: hasOfficialZCodePrompt
                ? `\n\n${envSection}`
                : `\n\n${[ZCODE_BEFORE_ENV, envSection, ZCODE_AFTER_ENV].join('\n\n')}`,
            cache_control: { type: 'ephemeral' },
        },
    ];
    // Prepend exact contextPrefix user message at messages[0] when messages is non-empty
    if (anthropicMessages.length > 0) {
        anthropicMessages.unshift({
            role: 'user',
            content: [
                {
                    type: 'text',
                    text: `<system-reminder>As you answer the user's questions, you can use the following context:\n` +
                        `# currentDate\nToday's date is ${todayStr}.\n\n` +
                        `      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.</system-reminder>`,
                },
            ],
        });
    }
    // Place breakpoint 4 on the last content block of the last non-system message
    for (let i = anthropicMessages.length - 1; i >= 0; i--) {
        const msg = anthropicMessages[i];
        if (msg.role === 'system')
            continue;
        if (typeof msg.content === 'string') {
            msg.content = [
                { type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } },
            ];
            break;
        }
        if (Array.isArray(msg.content) && msg.content.length > 0) {
            const last = msg.content[msg.content.length - 1];
            if (last && typeof last === 'object') {
                last.cache_control = { type: 'ephemeral' };
            }
            break;
        }
    }
    // Strip cache_control from all tools[]
    let cleanTools;
    if (Array.isArray(normalizedBody.tools)) {
        cleanTools = normalizedBody.tools.map((t) => {
            if (t && typeof t === 'object') {
                const c = { ...t };
                delete c.cache_control;
                return c;
            }
            return t;
        });
        stripCacheControlDeep(cleanTools);
    }
    const jwt = String(account.credentials.jwt || '').trim();
    const headers = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...buildZCodeIdentityHeaders(ZCODE_AI_SDK_UA_SUFFIX, { isIntl: region === 'intl' }),
        'x-request-id': crypto.randomUUID(),
        'x-zcode-session-type': 'main',
        'x-zcode-query-source': 'main_turn',
        'x-zcode-trace-id': crypto.randomUUID(),
        'x-session-id': (typeof clientSessionId === 'string' && clientSessionId.trim()) ? clientSessionId.trim() : crypto.randomUUID(),
        'x-query-id': crypto.randomUUID(),
    };
    if (jwt) {
        headers.Authorization = `Bearer ${jwt}`;
    }
    const safeBeta = sanitizeThirdPartyAnthropicBeta(clientAnthropicBeta);
    if (safeBeta) {
        headers['anthropic-beta'] = safeBeta;
    }
    // Attach Aliyun captcha proof ONLY when required for this region (empty string triggers 3007!)
    if (zcodeCaptchaPool.isRequired(region)) {
        const tok = zcodeCaptchaPool.take(region);
        if (tok) {
            headers['x-aliyun-captcha-verify-param'] = tok.param;
            if (tok.region) {
                headers['x-aliyun-captcha-verify-region'] = tok.region;
            }
        }
    }
    const deviceMid = String(fp.deviceMid || '').trim();
    const userIdJson = JSON.stringify(deviceMid
        ? { account_uuid: '', device_id: deviceMid, session_id: '' }
        : { account_uuid: '', session_id: '' });
    const existingMeta = normalizedBody.metadata && typeof normalizedBody.metadata === 'object'
        ? { ...normalizedBody.metadata }
        : {};
    existingMeta.user_id = userIdJson;
    let maxTokens = Number(normalizedBody.max_tokens ?? normalizedBody.max_completion_tokens ?? 8192);
    if (!Number.isFinite(maxTokens) || maxTokens <= 0)
        maxTokens = 8192;
    const payload = {
        model,
        max_tokens: maxTokens,
        stream: Boolean(normalizedBody.stream ?? true),
        system: systemBlocks,
        messages: anthropicMessages,
        metadata: existingMeta,
    };
    if (cleanTools && cleanTools.length > 0) {
        payload.tools = cleanTools;
    }
    for (const passthroughKey of ['tool_choice', 'temperature', 'top_p', 'top_k', 'thinking', 'stop_sequences']) {
        if (normalizedBody[passthroughKey] !== undefined) {
            payload[passthroughKey] = normalizedBody[passthroughKey];
        }
    }
    // Handle explicit reasoning_effort disable for models that permit disabled thinking on start-plan Anthropic endpoint
    if (!isGlmThinkingRequiredModel(model) && typeof rawBody.reasoning_effort === 'string') {
        const rawEff = rawBody.reasoning_effort.trim().toLowerCase();
        if (['none', 'off', 'disabled'].includes(rawEff)) {
            payload.thinking = { type: 'disabled' };
        }
    }
    // GLM-5.3 / GLM-5.3-Flash / GLM-5.4 always-on thinking compatibility on start-plan Anthropic endpoint
    if (isGlmThinkingRequiredModel(model)) {
        const rawEff = typeof rawBody.reasoning_effort === 'string'
            ? rawBody.reasoning_effort
            : normalizedBody.output_config?.effort;
        const rawOrigMax = Number(rawBody.max_tokens ?? rawBody.max_completion_tokens ?? 8192);
        const origMax = Number.isFinite(rawOrigMax) && rawOrigMax > 0 ? rawOrigMax : 8192;
        const explicitDisabled = payload.thinking?.type === 'disabled';
        const eff = normalizeGlmReasoningEffort(model, rawEff) || (explicitDisabled || origMax < 1024 ? 'low' : undefined);
        if (eff) {
            const budget = eff === 'low' ? 8000 : eff === 'high' ? 16000 : 32000;
            payload.thinking = { type: 'enabled', budget_tokens: budget };
            payload.output_config = { effort: eff };
            const baseMax = origMax < 1024 ? 1024 : origMax;
            payload.max_tokens = Math.min(baseMax + budget, 65536);
        }
    }
    if (payload.thinking && typeof payload.thinking === 'object' && payload.thinking.type === 'enabled') {
        delete payload.temperature;
        delete payload.top_p;
        delete payload.top_k;
        if (payload.tool_choice && typeof payload.tool_choice === 'object' && (payload.tool_choice.type === 'any' || payload.tool_choice.type === 'tool')) {
            payload.tool_choice = { type: 'auto' };
        }
        const thBudget = Number(payload.thinking.budget_tokens ?? 0);
        if (Number.isFinite(thBudget) && thBudget > 0 && payload.max_tokens <= thBudget) {
            payload.max_tokens = Math.min(thBudget + 4096, 65536);
        }
    }
    return { headers, payload };
}
function unwrapBizEnvelope(data) {
    if (!data || typeof data !== 'object')
        return data;
    const code = data.code ?? data.status;
    if (code !== undefined && code !== null && code !== '' && code !== 0 && code !== '0' && code !== 200 && code !== '200') {
        throw new Error(String(data.msg || data.message || `biz code=${code}`));
    }
    return data.data !== undefined ? data.data : data;
}
/**
 * Exact 1:1 replication of agent2api providers/zcode/coding_key.rs:
 * - Intl: POST https://api.z.ai/api/auth/z/login {"token": oauthAccessToken} -> Bearer biz_token
 * - CN: raw Authorization: {oauthAccessToken} (NO Bearer prefix) against https://bigmodel.cn
 * - GET /api/biz/customer/getCustomerInfo -> default org ("默认机构") & project ("默认项目")
 * - GET/POST .../api_keys -> find or create "zcode-api-key"
 * - GET .../api_keys/copy/{encodeURIComponent(apiKey)} -> secretKey -> `${apiKey}.${secret}`
 */
export async function resolveZCodeCodingKey(transport, region, proxyMode, proxy, oauthAccessToken) {
    const token = oauthAccessToken.trim();
    if (!token)
        throw new Error('缺少 ZCode OAuth access_token');
    const bizHost = ZCODE_REGIONS[region].bizHost;
    let bizToken = token;
    if (region === 'intl') {
        const loginRes = await transport.requestWithExplicitProxy(proxyMode, proxy, {
            method: 'POST',
            url: `${bizHost}/api/auth/z/login`,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'User-Agent': `ZCode/${getEffectiveZCodeAppVersion()}`,
                'HTTP-Referer': ZCODE_REFERER,
            },
            body: { token },
            timeoutMs: 30_000,
        });
        if (loginRes.status < 200 || loginRes.status >= 300) {
            throw new Error(`Z.AI biz 登录失败 (HTTP ${loginRes.status})`);
        }
        const ld = unwrapBizEnvelope(loginRes.data);
        bizToken = String(ld?.access_token || ld?.accessToken || ld?.data?.access_token || '').trim();
        if (!bizToken) {
            throw new Error('Z.AI biz 登录未返回 access_token');
        }
    }
    const authHeader = region === 'intl' ? `Bearer ${bizToken}` : bizToken;
    const bizHeaders = {
        Authorization: authHeader,
        Accept: 'application/json',
        'User-Agent': `ZCode/${getEffectiveZCodeAppVersion()}`,
        'HTTP-Referer': ZCODE_REFERER,
    };
    // Step 2: Default org & project
    const custRes = await transport.requestWithExplicitProxy(proxyMode, proxy, {
        method: 'GET',
        url: `${bizHost}/api/biz/customer/getCustomerInfo`,
        headers: bizHeaders,
        timeoutMs: 30_000,
    });
    if (custRes.status < 200 || custRes.status >= 300) {
        throw new Error(`获取默认机构/项目失败 (HTTP ${custRes.status})`);
    }
    const custData = unwrapBizEnvelope(custRes.data) ?? {};
    const orgs = Array.isArray(custData.organizations)
        ? custData.organizations
        : Array.isArray(custData.orgs)
            ? custData.orgs
            : [];
    const chosenOrg = orgs.find((o) => String(o.organizationName || o.name || '').includes('默认机构')) ?? orgs[0];
    const orgId = String(chosenOrg?.organizationId || chosenOrg?.id || chosenOrg?.orgId || '').trim();
    const projects = Array.isArray(chosenOrg?.projects) ? chosenOrg.projects : [];
    const chosenProj = projects.find((p) => String(p.projectName || p.name || '').includes('默认项目')) ?? projects[0];
    const projectId = String(chosenProj?.projectId || chosenProj?.id || '').trim();
    if (!orgId || !projectId) {
        throw new Error('无法从 getCustomerInfo 提取默认机构/项目 ID');
    }
    const keysUrl = `${bizHost}/api/biz/v1/organization/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/api_keys`;
    // Step 3: Find or create zcode-api-key
    let apiKey = '';
    try {
        const listRes = await transport.requestWithExplicitProxy(proxyMode, proxy, {
            method: 'GET',
            url: keysUrl,
            headers: bizHeaders,
            timeoutMs: 30_000,
        });
        if (listRes.status >= 200 && listRes.status < 300) {
            const listData = unwrapBizEnvelope(listRes.data);
            const arr = Array.isArray(listData)
                ? listData
                : Array.isArray(listData?.list)
                    ? listData.list
                    : Array.isArray(listData?.rows)
                        ? listData.rows
                        : [];
            const found = arr.find((k) => String(k.name || '') === 'zcode-api-key' && String(k.apiKey || k.api_key || '').trim());
            if (found) {
                apiKey = String(found.apiKey || found.api_key).trim();
            }
        }
    }
    catch {
        // ignore list errors and fall through to create
    }
    if (!apiKey) {
        const createRes = await transport.requestWithExplicitProxy(proxyMode, proxy, {
            method: 'POST',
            url: keysUrl,
            headers: bizHeaders,
            body: { name: 'zcode-api-key' },
            timeoutMs: 30_000,
        });
        if (createRes.status < 200 || createRes.status >= 300) {
            throw new Error(`创建 zcode-api-key 失败 (HTTP ${createRes.status})`);
        }
        const created = unwrapBizEnvelope(createRes.data) ?? {};
        apiKey = String(created.apiKey || created.api_key || '').trim();
        if (!apiKey)
            throw new Error('创建 zcode-api-key 成功但未返回 apiKey');
    }
    // Step 4: Copy secretKey
    let secret = '';
    try {
        const copyRes = await transport.requestWithExplicitProxy(proxyMode, proxy, {
            method: 'GET',
            url: `${keysUrl}/copy/${encodeURIComponent(apiKey)}`,
            headers: bizHeaders,
            timeoutMs: 30_000,
        });
        if (copyRes.status >= 200 && copyRes.status < 300) {
            const copied = unwrapBizEnvelope(copyRes.data) ?? {};
            secret = String(copied.secretKey || copied.secret_key || '').trim();
        }
    }
    catch {
        // ignore for CN fallback
    }
    if (!secret && !apiKey.includes('.')) {
        throw new Error(`${region === 'intl' ? 'Z.AI 国际版' : '智谱国内版'}未能复制 secretKey，无法拼接 coding API Key`);
    }
    return secret && !apiKey.includes('.') ? `${apiKey}.${secret}` : apiKey;
}
