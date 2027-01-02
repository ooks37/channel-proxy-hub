import crypto from 'node:crypto';
import { openAiChatToAnthropicBody, sanitizeNativeResponsesBody, sanitizeThirdPartyAnthropicBeta, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import {
    PHANTHY_BASE_URL,
    PHANTHY_EDITION,
    PHANTHY_HEADLESS_REDIRECT_URI,
    PHANTHY_OAUTH_CLIENT_ID,
    PHANTHY_OAUTH_SCOPE,
    buildDesktopInferenceProofHeaders,
    buildPhanthyAuthorizeUrl,
    buildPhanthyCliDeviceHeader,
    buildSignedDesktopActivityHeaders,
    derivePhanthyInstallationId,
    ensurePhanthyDesktopIdentity,
    evaluateDesktopInferenceToken,
    generatePhanthyPkcePair,
    getPhanthyDesktopUserAgent,
    getPhanthyDesktopVersion,
    getPhanthyLauncherUserAgent,
    parsePhanthyCallbackInput,
    signPhanthyDeviceBinding,
} from './crypto.js';

export {
    PHANTHY_BASE_URL,
    PHANTHY_EDITION,
    PHANTHY_HEADLESS_REDIRECT_URI,
    PHANTHY_OAUTH_CLIENT_ID,
    PHANTHY_OAUTH_SCOPE,
    buildPhanthyAuthorizeUrl,
    derivePhanthyInstallationId,
    ensurePhanthyDesktopIdentity,
    evaluateDesktopInferenceToken,
    generatePhanthyPkcePair,
    parsePhanthyCallbackInput,
};

import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export const PHANTHY_DEFAULT_CAPTCHA_APP_ID = '199564173';
export const PHANTHY_DEFAULT_SEND_SMS_ACTION = '60f080150601b43eadcfd2fd3726cc6acc89f117cc';
export const PHANTHY_DEFAULT_PHONE_LOGIN_ACTION = '70d0fe5a9f3cd286bda46dd9a3dfd8a63e202724f2';
export const PHANTHY_WEB_LOGIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.112 Safari/537.36';
export function getPhanthyWebLoginUa() {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

export function normalizePhanthyPhone(raw) {
    let s = String(raw ?? '').trim().replace(/[\s\-()]/g, '');
    if (s.startsWith('+86')) s = s.slice(3);
    else if (s.startsWith('0086')) s = s.slice(4);
    else if (s.startsWith('86') && s.length === 13) s = s.slice(2);
    if (!/^1[3-9]\d{9}$/.test(s)) {
        throw new Error('请输入有效的 11 位中国大陆手机号');
    }
    return s;
}

export function maskPhanthyPhone(phone) {
    const s = String(phone || '').trim();
    if (s.length >= 7) return `${s.slice(0, 3)}****${s.slice(-4)}`;
    return s || '****';
}

export function mergeSetCookieHeader(cookieMap, setCookieHeader) {
    const map = cookieMap instanceof Map ? cookieMap : new Map();
    const list = Array.isArray(setCookieHeader)
        ? setCookieHeader
        : (typeof setCookieHeader === 'string' && setCookieHeader.trim() ? [setCookieHeader] : []);
    for (const raw of list) {
        const str = String(raw || '').trim();
        if (!str) continue;
        const firstSemi = str.indexOf(';');
        const pair = (firstSemi >= 0 ? str.slice(0, firstSemi) : str).trim();
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        const attrs = firstSemi >= 0 ? str.slice(firstSemi + 1).toLowerCase() : '';
        if (!val || /max-age\s*=\s*0\b/.test(attrs)) {
            map.delete(name);
        } else {
            map.set(name, val);
        }
    }
    return map;
}

export function formatCookieHeader(cookieMap) {
    if (!(cookieMap instanceof Map) || cookieMap.size === 0) return '';
    return Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Builds an exact Next.js 15 / React 19 `useActionState` Server Action `multipart/form-data` payload.
 * CRITICAL: React Flight `decodeReplyFromBusboy` resolves `$K1` when it parses field `0`,
 * so all `_1_<name>` form entries MUST appear BEFORE `0=["$undefined","$K1"]`.
 */
export function buildNextActionMultipartBody(fields = {}) {
    const boundary = `----WebKitFormBoundary${crypto.randomBytes(8).toString('hex')}`;
    const parts = [];
    const pushPart = (name, value) => {
        parts.push(
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${String(name).replace(/"/g, '%22')}"\r\n\r\n` +
            `${String(value ?? '')}\r\n`,
        );
    };
    for (const [k, v] of Object.entries(fields || {})) {
        if (v === undefined || v === null) continue;
        pushPart(`_1_${k}`, v);
    }
    pushPart('0', '["$undefined","$K1"]');
    parts.push(`--${boundary}--\r\n`);
    return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        body: parts.join(''),
    };
}

/**
 * Parses Next.js RSC Flight response (`text/x-component`) from a Server Action POST.
 */
export function parseNextActionFlightPayload(rawText = '', headers = {}) {
    const text = String(rawText || '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let ok = false;
    let error = '';
    let redirect = '';
    let parsed = null;

    const actionRedirect = String(headers?.['x-action-redirect'] || headers?.location || '').trim();
    if (actionRedirect) {
        redirect = actionRedirect.split(';')[0].trim();
    }

    for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const body = line.slice(colon + 1).trim();
        if (body.startsWith('E{')) {
            try {
                const errObj = JSON.parse(body.slice(1));
                const digest = String(errObj?.digest || '');
                if (digest.startsWith('NEXT_REDIRECT;')) {
                    const segs = digest.split(';');
                    if (segs[2] && !redirect) redirect = segs[2].trim();
                } else if (errObj?.message && !error) {
                    error = String(errObj.message);
                }
            } catch {
                // ignore
            }
            continue;
        }
        if (body.startsWith('{') && body.endsWith('}')) {
            try {
                const obj = JSON.parse(body);
                if (obj && typeof obj === 'object') {
                    if (typeof obj.error === 'string' && obj.error.trim()) {
                        error = obj.error.trim();
                        parsed = obj;
                    } else if (obj.ok === true) {
                        ok = true;
                        parsed = obj;
                    } else if (!parsed && !('a' in obj && 'b' in obj)) {
                        parsed = obj;
                    }
                }
            } catch {
                // ignore
            }
        }
    }
    return { ok, error, redirect, parsed, rawLines: lines };
}

/**
 * Dynamically scrapes live Tencent Captcha AppId + Next.js Server Action IDs
 * (`sendPhoneLoginCodeAction` / `phoneLoginAction`) from `${baseUrl}/login` and its login chunk.
 * Self-heals automatically if PhanthyWork redeploys Next.js with new action hashes.
 */
export async function discoverPhanthyLoginConfig(doReq, { baseUrl = PHANTHY_BASE_URL } = {}) {
    const cleanBase = resolvePhanthyBaseUrl({ baseUrl });
    const cookies = new Map();
    let captchaAppId = PHANTHY_DEFAULT_CAPTCHA_APP_ID;
    let sendSmsAction = PHANTHY_DEFAULT_SEND_SMS_ACTION;
    let phoneLoginAction = PHANTHY_DEFAULT_PHONE_LOGIN_ACTION;
    let discovered = false;

    try {
        const pageRes = await doReq({
            method: 'GET',
            url: `${cleanBase}/login`,
            headers: {
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'User-Agent': getPhanthyWebLoginUa(),
            },
            timeoutMs: 12_000,
        });
        mergeSetCookieHeader(cookies, pageRes.headers?.['set-cookie']);
        const html = String(pageRes.rawText || '');
        if (pageRes.status >= 200 && pageRes.status < 300 && html) {
            const capMatch = html.match(/captchaAppId\\?"\s*:\s*\\?"(\d{5,20})\\?"/) || html.match(/captchaAppId\\?"\s*:\s*(null|false)/);
            if (capMatch) {
                captchaAppId = (capMatch[1] === 'null' || capMatch[1] === 'false') ? '' : capMatch[1];
                discovered = true;
            }
            const formLoginMatch = html.match(/\$ACTION_\d+:0"[^>]*value="[^"]*id(?:&quot;|\\?")\s*:\s*(?:&quot;|\\?")([0-9a-f]{32,64})(?:&quot;|\\?")/i);
            if (formLoginMatch?.[1]) {
                phoneLoginAction = formLoginMatch[1];
                discovered = true;
            }
            // Locate login chunk containing UnifiedAuthPage / sendPhoneLoginCodeAction
            const chunkCandidates = new Set();
            const uniMatch = html.match(/\["\d+","(static\/chunks\/[^"]+\.js)"[^\]]*"UnifiedAuthPage"/);
            if (uniMatch?.[1]) chunkCandidates.add(`/_next/${uniMatch[1]}`);
            const allChunks = html.match(/\/_next\/static\/chunks\/[0-9a-zA-Z/_-]+\.js/g) || [];
            for (const c of allChunks) {
                if (/\/(app\/login\/page|\d{3,6})-[0-9a-zA-Z_-]+\.js$/.test(c)) {
                    chunkCandidates.add(c);
                }
            }
            for (const chunkPath of chunkCandidates) {
                try {
                    const cRes = await doReq({
                        method: 'GET',
                        url: `${cleanBase}${chunkPath}`,
                        headers: {
                            Accept: '*/*',
                            'User-Agent': getPhanthyWebLoginUa(),
                            Referer: `${cleanBase}/login`,
                        },
                        timeoutMs: 10_000,
                    });
                    const js = String(cRes.rawText || '');
                    if (!js.includes('sendPhoneLoginCodeAction') && !js.includes('phoneLoginAction')) continue;
                    const sendM = js.match(/createServerReference\)\("([0-9a-f]{32,64})"[^)]{0,160}"sendPhoneLoginCodeAction"/);
                    const loginM = js.match(/createServerReference\)\("([0-9a-f]{32,64})"[^)]{0,160}"phoneLoginAction"/);
                    if (sendM?.[1]) { sendSmsAction = sendM[1]; discovered = true; }
                    if (loginM?.[1]) { phoneLoginAction = loginM[1]; discovered = true; }
                    if (sendM?.[1] && loginM?.[1]) break;
                } catch {
                    // try next chunk
                }
            }
        }
    } catch {
        // fallback to pinned defaults
    }

    return {
        baseUrl: cleanBase,
        enabled: Boolean(captchaAppId),
        captchaAppId,
        sendSmsAction,
        phoneLoginAction,
        discovered,
        cookies,
    };
}

export const PHANTHY_WORK_SOURCE_LABELS = Object.freeze({
    subscription: '套餐积分',
    plan: '套餐积分',
    login: '登录奖励',
    signin: '登录奖励',
    check_in: '每日签到',
    daily_login: '每日签到',
    campaign: '活动奖励',
    referral: '邀请搭子奖励',
    migration: '迁移积分',
    purchase: '充值积分',
    signup: '注册礼包',
    gift: '赠送积分',
    compensation: '补偿积分',
    refund: '退款积分',
    adjustment: '调整积分',
    carryover: '结转积分',
});

export const PHANTHY_WORK_DEFAULT_MODELS = [
    {
        modelId: 'Phai-A1',
        upstreamId: 'Phai-A1',
        displayName: 'Phanthy Phai-A1 (限免)',
        aliases: ['phanthy-work/Phai-A1', 'phai-a1'],
        capabilities: { chat: true, tools: true, reasoning: true, free: true, credits: '0x', upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'glm-5.4',
        upstreamId: 'glm-5.4',
        displayName: 'Phanthy GLM-5.4',
        aliases: ['phanthy-work/glm-5.4'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.38x', upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'glm-5.3-flash',
        upstreamId: 'glm-5.3-flash',
        displayName: 'Phanthy GLM-5.3 Flash',
        aliases: ['phanthy-work/glm-5.3-flash'],
        capabilities: { chat: true, tools: true, reasoning: true, credits: '0.04x', upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'glm-5.3',
        upstreamId: 'glm-5.3',
        displayName: 'Phanthy GLM-5.3',
        aliases: ['phanthy-work/glm-5.3'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.38x', upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'deepseek-v4.1-flash-1017',
        upstreamId: 'deepseek-v4.1-flash-1017',
        displayName: 'Phanthy DeepSeek V4.1 Flash',
        aliases: ['phanthy-work/deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash'],
        capabilities: { chat: true, tools: true, reasoning: true, credits: '0.10x', upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'kimi-k3.1-pro',
        upstreamId: 'kimi-k3.1-pro',
        displayName: 'Phanthy Kimi K3.1 Pro',
        aliases: ['phanthy-work/kimi-k3.1-pro'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.67x', upstreamProtocol: 'openai-chat', maxInputTokens: 256000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'kimi-k3',
        upstreamId: 'kimi-k3',
        displayName: 'Phanthy Kimi K3',
        aliases: ['phanthy-work/kimi-k3'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '1.00x', upstreamProtocol: 'openai-chat', maxInputTokens: 256000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'kimi-k2.7-code',
        upstreamId: 'kimi-k2.7-code',
        displayName: 'Phanthy Kimi K2.7 Code',
        aliases: ['phanthy-work/kimi-k2.7-code'],
        capabilities: { chat: true, tools: true, reasoning: true, credits: '0.31x', upstreamProtocol: 'openai-chat', maxInputTokens: 256000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phana-5.2f',
        upstreamId: 'Phana-5.2f',
        displayName: 'Phanthy Phana-5.2f',
        aliases: ['phanthy-work/Phana-5.2f', 'phana-5.2f'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '1.33x', upstreamProtocol: 'anthropic-messages', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phana-5.5o',
        upstreamId: 'Phana-5.5o',
        displayName: 'Phanthy Phana-5.5o',
        aliases: ['phanthy-work/Phana-5.5o', 'phana-5.5o'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.67x', upstreamProtocol: 'anthropic-messages', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phana-5.5s',
        upstreamId: 'Phana-5.5s',
        displayName: 'Phanthy Phana-5.5s',
        aliases: ['phanthy-work/Phana-5.5s', 'phana-5.5s'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.33x', upstreamProtocol: 'anthropic-messages', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phano-6a',
        upstreamId: 'Phano-6a',
        displayName: 'Phanthy Phano-6a',
        aliases: ['phanthy-work/Phano-6a', 'phano-6a'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '1.67x', upstreamProtocol: 'openai-responses', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phano-6.1s',
        upstreamId: 'Phano-6.1s',
        displayName: 'Phanthy Phano-6.1s',
        aliases: ['phanthy-work/Phano-6.1s', 'phano-6.1s'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.33x', upstreamProtocol: 'openai-responses', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phano-6.2s',
        upstreamId: 'Phano-6.2s',
        displayName: 'Phanthy Phano-6.2s',
        aliases: ['phanthy-work/Phano-6.2s', 'phano-6.2s'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '0.33x', upstreamProtocol: 'openai-responses', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
    {
        modelId: 'Phano-6.2a',
        upstreamId: 'Phano-6.2a',
        displayName: 'Phanthy Phano-6.2a',
        aliases: ['phanthy-work/Phano-6.2a', 'phano-6.2a'],
        capabilities: { chat: true, vision: true, tools: true, reasoning: true, credits: '1.33x', upstreamProtocol: 'openai-responses', maxInputTokens: 200000, maxOutputTokens: 32768 },
    },
];

const MODEL_CAPS_BY_LOWER = new Map(PHANTHY_WORK_DEFAULT_MODELS.map((m) => [m.modelId.toLowerCase(), m.capabilities]));

function numFinite(...vals) {
    for (const v of vals) {
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'string' && v.trim() !== '') {
            const n = Number(v.trim());
            if (Number.isFinite(n)) return n;
        }
    }
    return null;
}

function parseTimestampMs(raw) {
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

export function resolvePhanthyBaseUrl(creds = {}) {
    const raw = String(creds?.baseUrl || creds?.endpoint || creds?.phanthyBaseUrl || '').trim();
    if (!raw) return PHANTHY_BASE_URL;
    try {
        const u = new URL(raw);
        const host = String(u.hostname || '').toLowerCase();
        // Only accept official Phanthy domains (https) or loopback mock servers for local testing.
        // Explicitly reject foreign domains (e.g. leaked https://opencode.ai/zen/v1 from shared UI state).
        if (u.protocol === 'https:' && (host === 'phanthy.com' || host.endsWith('.phanthy.com'))) {
            return u.origin;
        }
        if ((u.protocol === 'http:' || u.protocol === 'https:') && (host === '127.0.0.1' || host === 'localhost')) {
            return u.origin;
        }
    } catch {
        // invalid URL -> fall back to official Phanthy endpoint
    }
    return PHANTHY_BASE_URL;
}

/**
 * Matches official `phanthy-code-launcher` (`Ye`) protocol routing:
 *   - claude*, phana*, phanthy-pro, phanthy-ultra -> Anthropic Messages (/v1/messages)
 *   - gpt*, phano* -> OpenAI Responses (/v1/responses)
 *   - others (Phai-A1, glm-*, deepseek-*, kimi-*) -> OpenAI Chat (/v1/chat/completions)
 */
export function resolvePhanthyProtocol(modelId, explicitProtocol = 'auto') {
    const ov = String(explicitProtocol || 'auto').trim().toLowerCase();
    if (ov === 'anthropic-messages' || ov === 'openai-responses' || ov === 'openai-chat') return ov;
    const low = String(modelId || '').trim().toLowerCase().replace(/^phanthy-work\//, '');
    if (low.includes('claude') || low.startsWith('phana') || low === 'phanthy-pro' || low === 'phanthy-ultra') {
        return 'anthropic-messages';
    }
    if (low.startsWith('gpt') || low.startsWith('phano')) {
        return 'openai-responses';
    }
    return 'openai-chat';
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default') return '';
    if (s === 'none' || s === 'off' || s === 'disabled') return 'none';
    if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(s)) return s;
    return s;
}

function openAiChatToResponsesBody(chatBody, model, stream) {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const input = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string' && m.content.trim()) {
                sysParts.push(m.content);
            } else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim()) sysParts.push(txt);
            }
            continue;
        }
        if (role === 'tool') {
            input.push({
                type: 'function_call_output',
                call_id: String(m.tool_call_id || `call_${crypto.randomBytes(4).toString('hex')}`),
                output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
            });
            continue;
        }
        if (role === 'assistant') {
            const parts = [];
            if (typeof m.content === 'string' && m.content) {
                parts.push({ type: 'output_text', text: m.content });
            } else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) {
                        parts.push({ type: 'output_text', text: p.text });
                    }
                }
            }
            if (parts.length > 0) input.push({ type: 'message', role: 'assistant', content: parts });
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
        } else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (p?.type === 'text' && typeof p.text === 'string') {
                    content.push({ type: 'input_text', text: p.text });
                } else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    if (imgUrl) content.push({ type: 'input_image', image_url: String(imgUrl) });
                }
            }
        }
        if (content.length > 0) input.push({ type: 'message', role: 'user', content });
    }
    if (input.length === 0) {
        input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] });
    }
    const out = { model, input, stream: Boolean(stream) };
    if (sysParts.length > 0) out.instructions = sysParts.join('\n\n');
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0) out.max_output_tokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null) out.temperature = chatBody.temperature;
    if (chatBody.top_p != null) out.top_p = chatBody.top_p;
    const eff = normalizeOpenAiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    if (eff && eff !== 'none') out.reasoning = { effort: eff, summary: 'auto' };
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
        out.tools = chatBody.tools.map((t) => {
            if (t?.type === 'function' && t.function) {
                return {
                    type: 'function',
                    name: t.function.name,
                    description: t.function.description || '',
                    parameters: t.function.parameters || { type: 'object', properties: {} },
                    ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
                };
            }
            return t;
        });
    }
    if (chatBody.tool_choice !== undefined) {
        if (chatBody.tool_choice && typeof chatBody.tool_choice === 'object' && chatBody.tool_choice.type === 'function' && chatBody.tool_choice.function?.name) {
            out.tool_choice = { type: 'function', name: chatBody.tool_choice.function.name };
        } else {
            out.tool_choice = chatBody.tool_choice;
        }
    }
    return out;
}

export function parsePhanthyWorkSessionInput(input = {}) {
    const raw = input && typeof input === 'object' ? { ...input } : {};
    let parsedJson = null;
    const jsonCandidate = String(raw.sessionJson || raw.credentialsJson || '').trim();
    if (jsonCandidate && jsonCandidate.startsWith('{')) {
        try {
            parsedJson = JSON.parse(jsonCandidate);
        } catch {
            throw new Error('PhanthyWork 凭据 JSON 格式无效，请检查是否完整复制了 credentials.json');
        }
    } else if (typeof raw.accessToken === 'string' && raw.accessToken.trim().startsWith('{')) {
        try {
            parsedJson = JSON.parse(raw.accessToken.trim());
        } catch {
            // treat as raw token
        }
    }
    const src = parsedJson?.claudeAiOauth || parsedJson?.oauth || parsedJson?.credentials || parsedJson || {};
    const accessToken = String(
        src.accessToken || src.access_token || raw.accessToken || raw.access_token || raw.token || '',
    ).trim().replace(/^Bearer\s+/i, '').trim();
    const refreshToken = String(
        src.refreshToken || src.refresh_token || raw.refreshToken || raw.refresh_token || '',
    ).trim();
    const expiresAt = parseTimestampMs(src.expiresAt ?? src.expires_at ?? raw.expiresAt ?? raw.expires_at);
    const accountUuid = String(src.accountUuid || src.account_uuid || src.uuid || parsedJson?.account?.uuid || raw.accountUuid || '').trim();
    const email = String(src.email || parsedJson?.account?.email || raw.email || '').trim();
    const displayName = String(src.displayName || src.display_name || parsedJson?.account?.display_name || raw.displayName || '').trim();
    const orgUuid = String(src.orgUuid || parsedJson?.organization?.uuid || raw.orgUuid || '').trim();
    const orgName = String(src.orgName || parsedJson?.organization?.name || raw.orgName || '').trim();
    const baseUrl = resolvePhanthyBaseUrl({
        baseUrl: raw.baseUrl || raw.endpoint || src.baseUrl || parsedJson?.phanthyBaseUrl || PHANTHY_BASE_URL,
    });
    const upstreamProtocol = String(raw.upstreamProtocol || src.upstreamProtocol || 'auto').trim();
    const platform = String(raw.platform || src.platform || 'windows').trim().toLowerCase();

    const baseCreds = {
        ...(accessToken ? { accessToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(accountUuid ? { accountUuid } : {}),
        ...(email ? { email } : {}),
        ...(displayName ? { displayName } : {}),
        ...(orgUuid ? { orgUuid } : {}),
        ...(orgName ? { orgName } : {}),
        baseUrl,
        upstreamProtocol,
        platform: ['windows', 'macos', 'linux'].includes(platform) ? platform : 'windows',
        ...(raw.installationPrivateKeyPem ? { installationPrivateKeyPem: raw.installationPrivateKeyPem } : {}),
        ...(raw.installationPublicKey ? { installationPublicKey: raw.installationPublicKey } : {}),
        ...(raw.installationId ? { installationId: raw.installationId } : {}),
        ...(raw.devicePrivateKeyPem ? { devicePrivateKeyPem: raw.devicePrivateKeyPem } : {}),
        ...(raw.devicePublicKey ? { devicePublicKey: raw.devicePublicKey } : {}),
        ...(raw.inferencePrivateKeyPem ? { inferencePrivateKeyPem: raw.inferencePrivateKeyPem } : {}),
        ...(raw.inferencePublicKey ? { inferencePublicKey: raw.inferencePublicKey } : {}),
        ...(raw.desktopInferenceToken ? { desktopInferenceToken: raw.desktopInferenceToken } : {}),
        ...(raw.desktopInferenceExpiresAt ? { desktopInferenceExpiresAt: raw.desktopInferenceExpiresAt } : {}),
        ...(raw.desktopRegisteredAt ? { desktopRegisteredAt: raw.desktopRegisteredAt } : {}),
        ...(raw.deviceId ? { deviceId: raw.deviceId } : {}),
        ...(raw.inviteCode ? { inviteCode: raw.inviteCode } : {}),
        ...(raw.referralShareUrl ? { referralShareUrl: raw.referralShareUrl } : {}),
        ...(Array.isArray(raw.referralCodes) ? { referralCodes: raw.referralCodes } : {}),
        ...(raw.referralRewardedCount != null ? { referralRewardedCount: raw.referralRewardedCount } : {}),
        ...(raw.referralEarnedPoints != null ? { referralEarnedPoints: raw.referralEarnedPoints } : {}),
        ...(raw.referralUpdatedAt ? { referralUpdatedAt: raw.referralUpdatedAt } : {}),
    };
    const ensured = ensurePhanthyDesktopIdentity(baseCreds);
    return {
        credentials: ensured.credentials,
        hasToken: Boolean(accessToken || refreshToken),
        email,
        displayName,
        accountUuid,
    };
}

export async function exchangePhanthyAuthCode(doReq, {
    code,
    redirectUri = PHANTHY_HEADLESS_REDIRECT_URI,
    codeVerifier,
    state,
    baseUrl = PHANTHY_BASE_URL,
}) {
    const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(code || '').trim(),
        redirect_uri: String(redirectUri || PHANTHY_HEADLESS_REDIRECT_URI),
        client_id: PHANTHY_OAUTH_CLIENT_ID,
        code_verifier: String(codeVerifier || ''),
        ...(state ? { state: String(state) } : {}),
    }).toString();
    const res = await doReq({
        method: 'POST',
        url: `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}/oauth/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': getPhanthyLauncherUserAgent(),
            'X-Phanthy-Client-Source': 'phanthy-code-launcher',
            'X-Phanthy-Product': PHANTHY_EDITION,
            'x-phanthy-cli-device': buildPhanthyCliDeviceHeader('oauth-login'),
        },
        body: form,
        timeoutMs: 15_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
        const errMsg = res.data?.error_description || res.data?.error?.message || res.data?.error || res.rawText?.slice(0, 180) || `HTTP ${res.status}`;
        throw new Error(`PhanthyWork OAuth 换证失败 (${res.status}): ${errMsg}`);
    }
    const expiresIn = numFinite(res.data.expires_in) ?? 3600;
    return {
        accessToken: String(res.data.access_token),
        refreshToken: res.data.refresh_token ? String(res.data.refresh_token) : undefined,
        expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
        refreshedAt: Date.now(),
    };
}

export async function refreshPhanthyOAuthToken(doReq, {
    refreshToken,
    baseUrl = PHANTHY_BASE_URL,
    accountId = 'default',
}) {
    const rt = String(refreshToken || '').trim();
    if (!rt) throw new Error('PhanthyWork 账号缺少 refreshToken，无法刷新登录凭证');
    const res = await doReq({
        method: 'POST',
        url: `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}/oauth/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': getPhanthyLauncherUserAgent(),
            'X-Phanthy-Client-Source': 'phanthy-code-launcher',
            'X-Phanthy-Product': PHANTHY_EDITION,
            'x-phanthy-cli-device': buildPhanthyCliDeviceHeader(accountId),
        },
        body: {
            grant_type: 'refresh_token',
            refresh_token: rt,
            client_id: PHANTHY_OAUTH_CLIENT_ID,
            scope: PHANTHY_OAUTH_SCOPE,
        },
        timeoutMs: 15_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
        const errCode = typeof res.data?.error === 'string' ? res.data.error : res.data?.error?.code;
        const msg = res.data?.error_description || res.data?.error?.message || errCode || `HTTP ${res.status}`;
        const err = new Error(`PhanthyWork 续期失败 (${res.status}): ${msg}`);
        err.httpStatus = res.status;
        err.code = errCode;
        throw err;
    }
    const expiresIn = numFinite(res.data.expires_in) ?? 3600;
    return {
        accessToken: String(res.data.access_token),
        refreshToken: res.data.refresh_token ? String(res.data.refresh_token) : rt,
        expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
        refreshedAt: Date.now(),
    };
}

export async function fetchPhanthyProfile(doReq, { accessToken, baseUrl = PHANTHY_BASE_URL, accountId = 'default' }) {
    const res = await doReq({
        method: 'GET',
        url: `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}/api/oauth/profile`,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': getPhanthyDesktopUserAgent(),
            'x-phanthy-client-source': 'desktop',
            'X-Phanthy-Product': PHANTHY_EDITION,
            'x-phanthy-cli-device': buildPhanthyCliDeviceHeader(accountId),
        },
        timeoutMs: 12_000,
    });
    if (res.status < 200 || res.status >= 300) {
        const err = new Error(`获取 PhanthyWork 账号信息失败 (HTTP ${res.status})`);
        err.httpStatus = res.status;
        throw err;
    }
    const d = res.data || {};
    return {
        accountUuid: String(d.account?.uuid || d.uuid || '').trim(),
        email: String(d.account?.email || d.email || '').trim(),
        displayName: String(d.account?.display_name || d.display_name || '').trim(),
        orgUuid: String(d.organization?.uuid || '').trim(),
        orgName: String(d.organization?.name || '').trim(),
        raw: d,
    };
}

export async function registerPhanthyDesktopInstallation(doReq, {
    accessToken,
    accountUuid,
    identity,
    baseUrl = PHANTHY_BASE_URL,
}) {
    const upstreamPath = '/api/oauth/desktop-installations/register';
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(18).toString('base64url');
    const accountScope = String(accountUuid || '').trim();
    const deviceSignature = signPhanthyDeviceBinding({
        accountScope,
        installationId: identity.installationId,
        publicKey: identity.publicKey,
        inferencePublicKey: identity.inferencePublicKey,
        timestampMs: ts,
        nonce,
        devicePrivateKeyPem: identity.devicePrivateKeyPem,
    });
    const bodyObj = {
        public_key: identity.publicKey,
        edition: PHANTHY_EDITION,
        platform: identity.platform || 'windows',
        version: getPhanthyDesktopVersion(),
        device_public_key: identity.devicePublicKey,
        device_signature: deviceSignature,
        inference_public_key: identity.inferencePublicKey,
    };
    const bodyStr = JSON.stringify(bodyObj);
    const idempotencyKey = `register:${identity.installationId}`;
    const { headers } = buildSignedDesktopActivityHeaders({
        method: 'POST',
        upstreamPath,
        bodyStr,
        idempotencyKey,
        accessToken,
        identity,
        timestampMs: ts,
        nonce,
    });
    const res = await doReq({
        method: 'POST',
        url: `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}${upstreamPath}`,
        headers,
        body: bodyStr,
        timeoutMs: 12_000,
    });
    if (res.status < 200 || res.status >= 300) {
        const msg = res.data?.error?.message || res.data?.message || res.rawText?.slice(0, 180) || `HTTP ${res.status}`;
        const err = new Error(`桌面端设备核验注册失败 (HTTP ${res.status}): ${msg}`);
        err.httpStatus = res.status;
        throw err;
    }
    return res.data || {};
}

export async function fetchPhanthyActivitySummary(doReq, {
    accessToken,
    identity,
    baseUrl = PHANTHY_BASE_URL,
}) {
    const upstreamPath = '/api/oauth/activities/summary';
    const bodyStr = JSON.stringify({ inference_public_key: identity.inferencePublicKey });
    const { headers } = buildSignedDesktopActivityHeaders({
        method: 'POST',
        upstreamPath,
        bodyStr,
        accessToken,
        identity,
    });
    const res = await doReq({
        method: 'POST',
        url: `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}${upstreamPath}`,
        headers,
        body: bodyStr,
        timeoutMs: 12_000,
    });
    if (res.status < 200 || res.status >= 300) {
        const msg = res.data?.error?.message || res.data?.message || res.rawText?.slice(0, 180) || `HTTP ${res.status}`;
        const err = new Error(`获取 PhanthyWork 活动摘要失败 (HTTP ${res.status}): ${msg}`);
        err.httpStatus = res.status;
        throw err;
    }
    const data = res.data || {};
    const serverTimeMs = typeof data.server_time === 'string' && Number.isFinite(Date.parse(data.server_time))
        ? Date.parse(data.server_time)
        : null;
    const clockSkewMs = serverTimeMs != null ? Date.now() - serverTimeMs : 0;
    const desktopInferenceToken = typeof data.desktop_inference_token === 'string' && data.desktop_inference_token.trim()
        ? data.desktop_inference_token.trim()
        : '';
    const tokenEval = desktopInferenceToken
        ? evaluateDesktopInferenceToken(desktopInferenceToken, identity.inferencePublicKey, clockSkewMs)
        : { valid: false, expiresAtMs: null };
    return {
        summary: data,
        desktopInferenceToken,
        desktopInferenceExpiresAt: tokenEval.expiresAtMs || null,
        clockSkewMs,
    };
}

function extractPhanthyReferralInfo({ meData, codeData, relationsData, baseUrl = PHANTHY_BASE_URL }) {
    const refObj = (meData?.referral && typeof meData.referral === 'object') ? meData.referral : (meData || {});
    const rawCodes = Array.isArray(codeData?.codes)
        ? codeData.codes
        : (Array.isArray(refObj?.codes) ? refObj.codes : []);
    const codes = [];
    const seen = new Set();
    const pushCode = (slot, codeVal, urlVal) => {
        const c = String(codeVal || '').trim();
        if (!c || seen.has(c)) return;
        seen.add(c);
        const rawUrl = String(urlVal || '').trim();
        const shareUrl = rawUrl
            ? (/^https?:\/\//i.test(rawUrl) ? rawUrl : `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`)
            : `${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}/r/${encodeURIComponent(c)}`;
        codes.push({ slot: Number(slot) || (codes.length + 1), inviteCode: c, shareUrl });
    };
    for (let i = 0; i < rawCodes.length; i++) {
        const it = rawCodes[i] || {};
        pushCode(it.slot ?? (i + 1), it.invite_code ?? it.inviteCode ?? it.code, it.share_url ?? it.shareUrl);
    }
    pushCode(1, codeData?.invite_code ?? codeData?.inviteCode ?? codeData?.code, codeData?.share_url ?? codeData?.shareUrl);
    pushCode(1, refObj?.invite_code ?? refObj?.inviteCode ?? refObj?.code, refObj?.share_url ?? refObj?.shareUrl);

    const primary = codes[0] || { inviteCode: '', shareUrl: '' };
    const relations = Array.isArray(relationsData?.relations) ? relationsData.relations : [];
    let rewardedCount = 0;
    let earnedPoints = 0;
    for (const rel of relations) {
        if (rel?.status === 'granted' || rel?.reward?.status === 'granted') {
            rewardedCount++;
            const pts = numFinite(rel?.reward?.points, rel?.points);
            if (pts !== null && pts > 0) earnedPoints += pts;
        }
    }
    return {
        inviteCode: primary.inviteCode,
        shareUrl: primary.shareUrl,
        codes,
        codeLimit: numFinite(codeData?.code_limit, refObj?.code_limit) ?? Math.max(1, codes.length),
        programStatus: String(refObj?.program_status || (primary.inviteCode ? 'active' : 'unknown')),
        eligibleToInvite: refObj?.eligible_to_invite !== false,
        rewardPoints: numFinite(refObj?.next_reward_points, refObj?.reward_points) ?? 3000,
        totalInvited: relations.length,
        rewardedCount,
        earnedPoints,
        relations: relations.slice(0, 50),
    };
}

export async function fetchOrCreatePhanthyReferral(doReq, {
    accessToken,
    identity,
    baseUrl = PHANTHY_BASE_URL,
    createIfMissing = true,
    forceCreate = false,
}) {
    const cleanBase = String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '');
    const mePath = '/api/oauth/referrals/me';
    const relPath = '/api/oauth/referrals/relations';
    const [meRes, relRes] = await Promise.allSettled([
        doReq({
            method: 'GET',
            url: `${cleanBase}${mePath}`,
            headers: buildSignedDesktopActivityHeaders({ method: 'GET', upstreamPath: mePath, bodyStr: '', accessToken, identity }).headers,
            timeoutMs: 12_000,
        }),
        doReq({
            method: 'GET',
            url: `${cleanBase}${relPath}`,
            headers: buildSignedDesktopActivityHeaders({ method: 'GET', upstreamPath: relPath, bodyStr: '', accessToken, identity }).headers,
            timeoutMs: 12_000,
        }),
    ]);
    const meData = meRes.status === 'fulfilled' && meRes.value.status >= 200 && meRes.value.status < 300 ? meRes.value.data : null;
    const relData = relRes.status === 'fulfilled' && relRes.value.status >= 200 && relRes.value.status < 300 ? relRes.value.data : null;
    let info = extractPhanthyReferralInfo({ meData, codeData: null, relationsData: relData, baseUrl: cleanBase });

    let codeData = null;
    if ((createIfMissing && !info.inviteCode) || forceCreate) {
        const codePath = '/api/oauth/referrals/code';
        const idempKey = forceCreate
            ? `referral-code:${identity.installationId}:${Date.now()}`
            : `referral-code:${identity.installationId}`;
        const cr = await doReq({
            method: 'POST',
            url: `${cleanBase}${codePath}`,
            headers: buildSignedDesktopActivityHeaders({
                method: 'POST',
                upstreamPath: codePath,
                bodyStr: '{}',
                idempotencyKey: idempKey,
                accessToken,
                identity,
            }).headers,
            body: '{}',
            timeoutMs: 12_000,
        });
        if (cr.status >= 200 && cr.status < 300 && cr.data?.available !== false) {
            codeData = cr.data || {};
            info = extractPhanthyReferralInfo({ meData, codeData, relationsData: relData, baseUrl: cleanBase });
        } else if (!info.inviteCode) {
            const errMsg = cr.data?.error?.message || cr.data?.reason || cr.data?.message || cr.rawText?.slice(0, 160) || `HTTP ${cr.status}`;
            const err = new Error(`获取/生成 PhanthyWork 邀请码失败 (${cr.status}): ${errMsg}`);
            err.httpStatus = cr.status;
            throw err;
        }
    }
    return { info, meData, codeData, relData };
}

function buildWalletQuotaUpdate({ rewardsData, usageData, dailyRewardsList }) {
    const wallet = rewardsData?.wallet && typeof rewardsData.wallet === 'object' ? rewardsData.wallet : null;
    const bySource = wallet?.availableBySource ?? wallet?.available_by_source ?? null;
    const sourceEntries = bySource && typeof bySource === 'object' && !Array.isArray(bySource)
        ? Object.entries(bySource).filter(([, v]) => numFinite(v) !== null)
        : [];
    const walletAvail = sourceEntries.length > 0
        ? sourceEntries.reduce((sum, [, v]) => sum + Number(v), 0)
        : numFinite(wallet?.availablePoints, wallet?.available_points, wallet?.balancePoints, wallet?.balance_points);
    const walletReserved = numFinite(wallet?.reservedPoints, wallet?.reserved_points) ?? 0;
    const walletTotal = numFinite(wallet?.totalPoints, wallet?.total_points);

    const planNode = usageData?.current_plan || usageData?.token_plan || usageData?.plan_credits || usageData?.credits || usageData || null;
    const planTotal = numFinite(planNode?.total_credits, planNode?.limit_credits, planNode?.total, planNode?.limit);
    const planUsed = numFinite(planNode?.used_credits, planNode?.used);
    let planRemain = numFinite(planNode?.remaining_credits, planNode?.remaining);
    if (planRemain === null && planTotal !== null && planUsed !== null) {
        planRemain = Math.max(0, planTotal - planUsed);
    }
    const planResetsAt = parseTimestampMs(planNode?.resets_at ?? usageData?.plan?.expires_at);

    const packages = [];
    for (const [srcKey, rawVal] of sourceEntries) {
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) continue;
        packages.push({
            id: `pw-${srcKey}`,
            name: PHANTHY_WORK_SOURCE_LABELS[srcKey] || srcKey,
            remain: Math.round(val * 100) / 100,
            total: Math.round(val * 100) / 100,
            used: 0,
            unit: '积分',
            source: srcKey,
            ...(srcKey === 'subscription' || srcKey === 'plan' ? (planResetsAt ? { expiresAt: planResetsAt } : {}) : {}),
        });
    }

    // Extract nearest expiry from granted reward items or plan reset
    const expiryCandidates = [];
    if (planResetsAt && planResetsAt > Date.now()) expiryCandidates.push(planResetsAt);
    const allRewardItems = [
        ...(Array.isArray(rewardsData?.rewards) ? rewardsData.rewards : []),
        ...(Array.isArray(rewardsData?.items) ? rewardsData.items : []),
        ...(Array.isArray(dailyRewardsList) ? dailyRewardsList : []),
    ];
    for (const r of allRewardItems) {
        const exp = parseTimestampMs(r?.expires_at ?? r?.expiresAt);
        if (exp && exp > Date.now()) expiryCandidates.push(exp);
    }
    expiryCandidates.sort((a, b) => a - b);
    const earliestExpiry = expiryCandidates[0] || null;

    const remain = walletAvail !== null ? walletAvail : planRemain;
    const total = walletTotal !== null
        ? Math.max(walletTotal, remain ?? 0)
        : (planTotal !== null ? Math.max(planTotal, remain ?? 0) : remain);
    const used = planUsed !== null ? planUsed : (total !== null && remain !== null ? Math.max(0, total - remain) : null);

    const roundedRemain = remain !== null ? Math.round(remain * 100) / 100 : null;
    const roundedTotal = total !== null ? Math.round(total * 100) / 100 : null;
    const roundedUsed = used !== null ? Math.round(used * 100) / 100 : null;
    return {
        remain: roundedRemain,
        remainCredits: roundedRemain,
        remainKnown: roundedRemain !== null,
        total: roundedTotal,
        used: roundedUsed,
        unit: '积分',
        ...(earliestExpiry ? { expiresAt: earliestExpiry, nearestExpiryAt: earliestExpiry } : {}),
        ...(packages.length > 0 ? { packages } : {}),
        ...(walletReserved > 0 ? { reservedPoints: walletReserved } : {}),
    };
}

export function createPhanthyWorkChannel(transport) {
    const refreshInFlight = new Map();

    async function runWithAccountRefresh(account, fn) {
        const doReq = (opts) => transport.requestJson(account, opts);
        let creds = { ...(account.credentials || {}) };
        const ensured = ensurePhanthyDesktopIdentity(creds);
        creds = ensured.credentials;
        let credentialsChanged = ensured.changed;
        let accessToken = String(creds.accessToken || creds.access_token || '').trim();
        const baseUrl = resolvePhanthyBaseUrl(creds);

        const doRefresh = async () => {
            if (!creds.refreshToken) return false;
            const refreshed = await refreshPhanthyOAuthToken(doReq, {
                refreshToken: creds.refreshToken,
                baseUrl,
                accountId: account.id,
            });
            creds = { ...creds, ...refreshed };
            accessToken = refreshed.accessToken;
            credentialsChanged = true;
            return true;
        };

        if (!accessToken || (creds.expiresAt && Number(creds.expiresAt) <= Date.now() + 60_000)) {
            if (creds.refreshToken) {
                try {
                    await doRefresh();
                } catch {
                    if (!accessToken) throw new Error('PhanthyWork 账号缺少有效 accessToken 且刷新失败，请重新 OAuth 登录');
                }
            }
        }
        if (!accessToken) {
            throw new Error('PhanthyWork 账号缺少 accessToken，请先完成 OAuth 登录或手动录入凭据');
        }

        const exec = async (retryOn401 = true) => {
            try {
                return await fn({ doReq, creds, identity: ensured.identity, accessToken, baseUrl });
            } catch (err) {
                if (retryOn401 && err?.httpStatus === 401 && (await doRefresh())) {
                    return fn({ doReq, creds, identity: ensured.identity, accessToken, baseUrl });
                }
                throw err;
            }
        };

        const result = await exec(true);
        return { result, creds, credentialsChanged, identity: ensured.identity };
    }

    async function ensureDesktopReady({ doReq, creds, identity, accessToken, baseUrl, forceRegister = false }) {
        let nextCreds = { ...creds };
        let changed = false;

        if (!nextCreds.accountUuid) {
            const prof = await fetchPhanthyProfile(doReq, { accessToken, baseUrl, accountId: nextCreds.deviceId || 'default' });
            if (prof.accountUuid) {
                nextCreds = {
                    ...nextCreds,
                    accountUuid: prof.accountUuid,
                    ...(prof.email ? { email: prof.email } : {}),
                    ...(prof.displayName ? { displayName: prof.displayName } : {}),
                    ...(prof.orgUuid ? { orgUuid: prof.orgUuid } : {}),
                    ...(prof.orgName ? { orgName: prof.orgName } : {}),
                };
                changed = true;
            }
        }

        let regRes = null;
        if (forceRegister || !nextCreds.desktopRegisteredAt || !nextCreds.desktopInferenceToken) {
            regRes = await registerPhanthyDesktopInstallation(doReq, {
                accessToken,
                accountUuid: nextCreds.accountUuid || '',
                identity,
                baseUrl,
            });
            nextCreds = {
                ...nextCreds,
                desktopRegisteredAt: Date.now(),
                ...(regRes?.reward_status ? { rewardStatus: String(regRes.reward_status) } : {}),
            };
            changed = true;
        }

        const sumRes = await fetchPhanthyActivitySummary(doReq, {
            accessToken,
            identity,
            baseUrl,
        });
        if (sumRes.desktopInferenceToken) {
            nextCreds = {
                ...nextCreds,
                desktopInferenceToken: sumRes.desktopInferenceToken,
                ...(sumRes.desktopInferenceExpiresAt ? { desktopInferenceExpiresAt: sumRes.desktopInferenceExpiresAt } : {}),
                clockSkewMs: sumRes.clockSkewMs || 0,
            };
            changed = true;
        }

        return {
            creds: nextCreds,
            changed,
            regRes,
            summary: sumRes.summary,
            desktopInferenceToken: sumRes.desktopInferenceToken,
        };
    }

    async function fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity }) {
        const workHeaders = {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': getPhanthyDesktopUserAgent(),
            'x-phanthy-client-source': 'desktop',
            'X-Phanthy-Product': PHANTHY_EDITION,
        };
        const rewardsPath = '/api/oauth/rewards';
        const { headers: signedRewardHeaders } = buildSignedDesktopActivityHeaders({
            method: 'GET',
            upstreamPath: rewardsPath,
            bodyStr: '',
            accessToken,
            identity,
        });
        const [workRewardsRes, usageRes, dailyRewardsRes, referralRes] = await Promise.allSettled([
            doReq({ method: 'GET', url: `${baseUrl}/api/work/rewards?limit=20`, headers: workHeaders, timeoutMs: 12_000 }),
            doReq({ method: 'GET', url: `${baseUrl}/api/oauth/usage`, headers: workHeaders, timeoutMs: 12_000 }),
            doReq({ method: 'GET', url: `${baseUrl}${rewardsPath}?type=daily_login`, headers: signedRewardHeaders, timeoutMs: 12_000 }),
            doReq({ method: 'GET', url: `${baseUrl}/api/oauth/referrals/me`, headers: buildSignedDesktopActivityHeaders({ method: 'GET', upstreamPath: '/api/oauth/referrals/me', bodyStr: '', accessToken, identity }).headers, timeoutMs: 10_000 }),
        ]);
        const rewardsData = workRewardsRes.status === 'fulfilled' && workRewardsRes.value.status >= 200 && workRewardsRes.value.status < 300
            ? workRewardsRes.value.data
            : null;
        const usageData = usageRes.status === 'fulfilled' && usageRes.value.status >= 200 && usageRes.value.status < 300
            ? usageRes.value.data
            : null;
        const dailyRewardsList = dailyRewardsRes.status === 'fulfilled' && dailyRewardsRes.value.status >= 200 && dailyRewardsRes.value.status < 300
            ? (Array.isArray(dailyRewardsRes.value.data?.rewards) ? dailyRewardsRes.value.data.rewards : [])
            : [];
        const referralData = referralRes.status === 'fulfilled' && referralRes.value.status >= 200 && referralRes.value.status < 300
            ? referralRes.value.data
            : null;
        const quotaUpdate = buildWalletQuotaUpdate({ rewardsData, usageData, dailyRewardsList });
        return { rewardsData, usageData, dailyRewardsList, referralData, quotaUpdate };
    }

    const pod = {
        meta: {
            id: 'phanthy-work',
            name: 'PhanthyWork (范式工作台)',
            shortName: 'PhanthyWork',
            region: 'cn',
            badge: 'code.phanthy.com',
            description: '第四范式 PhanthyWork / PhanthyCode 独立反代专区：1:1 Ed25519 桌面端设备证明 (desktop-device-v1 + desktop-inference-v2)、OpenAI/Anthropic/Responses 三协议自动路由、OAuth PKCE 远程登录与续期、每日开工签到 (+300 积分)、免费月度 3,000 积分桌面核验、新手成长任务礼包与 Token Factory 活动领取。',
            defaultEndpoint: PHANTHY_BASE_URL,
            defaultMaxConcurrency: 3,
            defaultCheckinCron: '6 9 * * *',
            defaultClaimCron: '12 9 * * *',
            loginModes: [
                {
                    id: 'sms',
                    label: '手机号 + 短信验证码直登（推荐 · 本机腾讯滑块 · 免云端浏览器）',
                    description: '与小浣熊相同体验：输入手机号 → 本机弹出官方腾讯安全滑块 → 走所选代理发码 → 填 6 位验证码一键完成 OAuth PKCE 换证与 Ed25519 桌面核验激活免费月度 3,000 积分（新号可选填邀请码双方各得 3,000 积分）。',
                },
                {
                    id: 'paste_callback',
                    label: 'PhanthyWork OAuth PKCE 浏览器登录（云端同代理浏览器 / 回调 URL 或 code#state）',
                    description: '打开 Phanthy 官方 OAuth 授权页（支持手机验证码/员工 LDAP 登录；云端浏览器自动拦截回调，也支持本地浏览器登录后粘贴回调 URL 或 code#state），入库时自动完成 Ed25519 桌面设备核验激活月度 3,000 体验积分。',
                },
                {
                    id: 'token',
                    label: '导入凭据 JSON / AccessToken + RefreshToken',
                    description: '直接粘贴 ~/.phanthy-code-launcher/credentials.json 或 accessToken + refreshToken，自动补齐 Ed25519 桌面密钥并支持自动续期。',
                },
            ],
            authFields: [
                { key: 'sessionJson', label: '凭据 JSON（可选，粘贴 credentials.json 自动提取）', type: 'textarea', required: false, placeholder: '{"accessToken":"...","refreshToken":"...","expiresAt":...}' },
                { key: 'accessToken', label: 'Access Token', type: 'password', required: false, placeholder: 'OAuth access_token' },
                { key: 'refreshToken', label: 'Refresh Token（强烈建议填写，用于自动续期）', type: 'password', required: false, placeholder: 'OAuth refresh_token' },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议路由',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动按模型适配（Phana/Claude→Messages · Phano/GPT→Responses · 其余→Chat）', value: 'auto' },
                        { label: '固定 OpenAI Chat (/v1/chat/completions)', value: 'openai-chat' },
                        { label: '固定 Anthropic Messages (/v1/messages)', value: 'anthropic-messages' },
                        { label: '固定 OpenAI Responses (/v1/responses)', value: 'openai-responses' },
                    ],
                },
            ],
            activities: [
                {
                    id: 'daily_checkin',
                    name: '每日开工签到 (+300 积分)',
                    description: '自动完成 Ed25519 桌面安装核验与会话续签，按北京时间领取每日固定 300 积分（30 天有效）并刷新钱包余额',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'desktop_register',
                    name: '桌面端核验 / 激活月度 3,000 免费积分',
                    description: '执行 POST /api/oauth/desktop-installations/register (desktop-device-v1 Ed25519 签名) 激活免费体验版每月 3,000 积分资格并签发桌面推理证明 Token',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'onboarding_tasks',
                    name: '新手成长任务礼包推进与结算',
                    description: '读取 Phanthy Power 新手任务列表，自动启动/完成可交互动作任务并调用 reconcile 结算已达标积分礼包',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'token_factory_activate',
                    name: 'Token Factory 挑战赛礼包激活',
                    description: '调用 /api/work/challenges/token-factory/current/activate 激活并领取当期 Token Factory 挑战赛活动奖励',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'get_referral_code',
                    name: '获取/生成专属邀请码与链接 (双方各得 3,000 积分)',
                    description: '调用 /api/oauth/referrals/code 与 /api/oauth/referrals/me 生成/读取该账号专属开工搭子邀请码、/r/ 分享链接与已邀请奖励统计并缓存在账号卡片上',
                    category: 'claim',
                    supportsBatch: true,
                },
                {
                    id: 'query_rewards',
                    name: '钱包积分 / 套餐 / 邀请明细查询',
                    description: '聚合查询 /api/work/rewards、/api/oauth/usage、每日签到记录与邀请搭子状态，同步各来源积分池与临期时间',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: PHANTHY_WORK_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const creds = account?.credentials || {};
            const accessToken = String(creds.accessToken || creds.access_token || '').trim();
            if (!accessToken) {
                throw new Error(`PhanthyWork 账号 ${account?.name || account?.id} 缺少 accessToken`);
            }
            const baseUrl = resolvePhanthyBaseUrl(creds);
            const rawModel = String(req.upstreamModel || req.model || 'Phai-A1').trim().replace(/^phanthy-work\//i, '');
            const model = rawModel || 'Phai-A1';
            const upstreamProto = resolvePhanthyProtocol(model, creds.upstreamProtocol);
            const endpointPath = upstreamProto === 'anthropic-messages'
                ? '/v1/messages'
                : upstreamProto === 'openai-responses'
                    ? '/v1/responses'
                    : '/v1/chat/completions';
            const url = `${baseUrl}${endpointPath}`;

            const ensured = ensurePhanthyDesktopIdentity(creds);
            const sessionId = String(req.clientHeaders?.['x-claude-code-session-id'] || req.clientHeaders?.['x-phanthy-session'] || '').trim()
                || crypto.createHash('sha256').update(`pw-sess:${account.id}:${req.stickyKey || 'default'}`).digest('hex').slice(0, 32);
            const requestId = crypto.randomUUID();
            const projectId = crypto.createHash('sha256').update(`${ensured.identity.deviceId}\0/workspace`).digest('hex');
            const hasDesktopMode = Boolean(creds.desktopInferenceToken && creds.inferencePrivateKeyPem);
            const clientKind = hasDesktopMode
                ? 'desktop'
                : (upstreamProto === 'anthropic-messages'
                    ? 'claude'
                    : upstreamProto === 'openai-responses'
                        ? 'codex'
                        : 'opencode');

            const headers = {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                Accept: req.stream ? 'text/event-stream' : 'application/json',
                'User-Agent': hasDesktopMode ? getPhanthyDesktopUserAgent() : getPhanthyLauncherUserAgent(),
                'X-Phanthy-Client-Source': hasDesktopMode ? 'desktop' : 'phanthy-code-launcher',
                'X-Phanthy-Product': PHANTHY_EDITION,
                ...(hasDesktopMode ? {} : { 'x-phanthy-cli-device': buildPhanthyCliDeviceHeader(account.id) }),
                'x-phanthy-project': projectId,
                'x-phanthy-session': sessionId,
                'x-phanthy-request': requestId,
                'x-phanthy-client': clientKind,
                'x-request-id': requestId,
                'x-claude-code-session-id': sessionId,
            };

            let body;
            if (upstreamProto === 'anthropic-messages') {
                headers['anthropic-version'] = '2023-06-01';
                const cleanBeta = sanitizeThirdPartyAnthropicBeta(req.clientHeaders?.['anthropic-beta']);
                if (cleanBeta) {
                    headers['anthropic-beta'] = cleanBeta;
                }
                const useNative = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                body = useNative
                    ? { ...req.rawBody, model, stream: Boolean(req.stream) }
                    : { ...openAiChatToAnthropicBody({ ...req.body, model }, model), stream: Boolean(req.stream) };
                if (useNative && req.applyReasoningOverrideToRaw) {
                    const effRaw = req.body?.reasoning_effort;
                    const sEff = typeof effRaw === 'string' ? effRaw.trim().toLowerCase() : '';
                    if (sEff === 'none' || sEff === 'off' || sEff === 'disabled') {
                        body.thinking = { type: 'disabled' };
                    }
                    else if (sEff) {
                        const budgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32000, max: 32000 };
                        const budget = budgetMap[sEff] ?? 10240;
                        body.thinking = { type: 'enabled', budget_tokens: budget };
                        delete body.temperature;
                        delete body.top_p;
                        delete body.top_k;
                        if (body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice.type === 'any' || body.tool_choice.type === 'tool')) {
                            body.tool_choice = { type: 'auto' };
                        }
                        const curMax = Number(body.max_tokens ?? 0);
                        if (!Number.isFinite(curMax) || curMax <= budget) {
                            body.max_tokens = budget + 4096;
                        }
                    }
                }
                body = sanitizeThirdPartyAnthropicBody(body, { model, clientBeta: req.clientHeaders?.['anthropic-beta'] });
                if (body.thinking && typeof body.thinking === 'object' && Number(body.thinking.budget_tokens) > 32000) {
                    body.thinking = { ...body.thinking, budget_tokens: 32000 };
                }
            } else if (upstreamProto === 'openai-responses') {
                const useNative = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                if (useNative) {
                    body = sanitizeNativeResponsesBody(req.rawBody, {
                        allowNativeCompactionTrigger: false,
                        stripPreviousResponseId: Boolean(req.isFailoverAttempt || !req.stickyHit),
                    });
                    body.model = model;
                    body.stream = Boolean(req.stream);
                    if (req.applyReasoningOverrideToRaw) {
                        const normEff = normalizeOpenAiReasoningEffort(req.body?.reasoning_effort);
                        if (normEff === 'none') {
                            delete body.reasoning;
                        }
                        else if (normEff) {
                            body.reasoning = { ...(typeof body.reasoning === 'object' && body.reasoning ? body.reasoning : {}), effort: normEff };
                        }
                    }
                }
                else {
                    body = openAiChatToResponsesBody(req.body, model, req.stream);
                }
            } else {
                body = { ...req.body, model, stream: Boolean(req.stream) };
                if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                    body.max_tokens = body.max_completion_tokens;
                }
                for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'metadata', 'output_config', 'context_management', 'thinking']) {
                    delete body[drop];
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
                if (/\bkimi\b/i.test(model)) {
                    body.temperature = 1;
                    delete body.top_p;
                }
                if (body.reasoning && typeof body.reasoning === 'object') {
                    if (body.reasoning_effort === undefined && typeof body.reasoning.effort === 'string' && body.reasoning.effort.trim()) {
                        body.reasoning_effort = body.reasoning.effort.trim();
                    }
                    delete body.reasoning;
                }
                if (body.reasoning_effort !== undefined) {
                    const normEff = normalizeOpenAiReasoningEffort(body.reasoning_effort);
                    if (normEff && normEff !== 'none') body.reasoning_effort = normEff;
                    else delete body.reasoning_effort;
                }
                if (req.stream && !body.stream_options) {
                    body.stream_options = { include_usage: true };
                }
            }

            const prepared = {
                url,
                method: 'POST',
                headers,
                body,
                upstreamProtocol: upstreamProto,
                disguiseReport: `PhanthyWork ${getPhanthyDesktopVersion()} [${upstreamProto} → ${model}${creds.desktopInferenceToken ? ' · desktop-v2 attested' : ''}]`,
            };
            return pod.signPreparedRequest(account, prepared);
        },

        /**
         * Signs exact wire JSON bytes with `desktop-inference-v2` Ed25519 proof when
         * a valid `desktopInferenceToken` is held on the account (called by both
         * prepareChatRequest and proxy-gateway's streamPrepared after stream mutation).
         */
        signPreparedRequest(account, prepared) {
            const creds = account?.credentials || {};
            const token = String(creds.desktopInferenceToken || '').trim();
            if (!token || !creds.inferencePrivateKeyPem) return prepared;
            let pathname = '/v1/chat/completions';
            try {
                pathname = new URL(prepared.url).pathname;
            } catch {
                // fallback
            }
            const rawBodyStr = typeof prepared.body === 'string'
                ? prepared.body
                : Buffer.isBuffer(prepared.body)
                    ? prepared.body.toString('utf8')
                    : JSON.stringify(prepared.body ?? {});
            const bodyBuf = Buffer.from(rawBodyStr, 'utf8');
            const hdrs = { ...(prepared.headers || {}) };
            const authVal = hdrs.Authorization || hdrs.authorization || '';
            const proof = buildDesktopInferenceProofHeaders({
                method: prepared.method || 'POST',
                pathname,
                bodyBuf,
                authorization: authVal,
                desktopSessionToken: token,
                requestId: hdrs['x-request-id'] || '',
                sessionId: hdrs['x-claude-code-session-id'] || hdrs['x-phanthy-session'] || '',
                expertId: hdrs['x-phanthy-expert-id'] || '',
                skillNames: hdrs['x-phanthy-skill-names'] || '',
                inferencePrivateKeyPem: creds.inferencePrivateKeyPem,
                inferencePublicKey: creds.inferencePublicKey,
                clockSkewMs: Number(creds.clockSkewMs || 0),
            });
            if (!proof) return prepared;
            return {
                ...prepared,
                headers: { ...hdrs, ...proof },
            };
        },

        classifyUpstreamError(status, body) {
            const code = String(body?.error?.code || body?.code || '').trim().toLowerCase();
            const txt = typeof body === 'string' ? body.toLowerCase() : JSON.stringify(body || {}).toLowerCase();
            if (status === 401 || code === 'invalid_token' || code === 'invalid_grant' || code === 'cli_auth_required') {
                return 'token_expired';
            }
            if (status === 529) {
                return 'concurrency_limited';
            }
            // Official PhanthyWork desktop session proof expired/missing -> trigger refreshCredentials() to re-issue desktop_inference_token!
            if (status === 403 && (code === 'request_not_authorized' || txt.includes('desktop_session') || txt.includes('request_not_authorized'))) {
                return 'token_expired';
            }
            if (status === 402 && (code === 'missing_or_expired_plan' || txt.includes('免费用户不支持使用 cli'))) {
                return 'token_expired';
            }
            if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|审核/.test(txt)) {
                return 'content_blocked';
            }
            if (status === 429 ||
                status === 402 ||
                (!isContextLengthError(status, txt) &&
                    /insufficient|quota|credit|balance|rate.?limit|too many requests|points?\s+(?:exhausted|insufficient|not enough)|频率|限流|积分不足|余额不足/.test(txt))) {
                return 'quota_limited';
            }
            if (status >= 500 || status === 408) {
                return 'transient';
            }
            if (status === 403) return 'quota_limited';
            return 'fatal';
        },

        getUpstreamCooldownMs(status, body, headers) {
            return parseUpstreamQuotaCooldownMs(status, body, headers);
        },

        async ensureReadyForChat(account) {
            const creds = account?.credentials || {};
            const ensured = ensurePhanthyDesktopIdentity(creds);
            const expMs = Number(creds.expiresAt || 0);
            const atExpiring = !String(creds.accessToken || '').trim() || (expMs > 0 && expMs <= Date.now() + 5 * 60_000);
            const desktopEval = evaluateDesktopInferenceToken(
                creds.desktopInferenceToken,
                ensured.identity.inferencePublicKey,
                Number(creds.clockSkewMs || 0),
            );
            if (!atExpiring && desktopEval.valid) {
                return creds;
            }
            const refreshed = await pod.refreshCredentials(account);
            return refreshed?.credentials || creds;
        },

        async refreshCredentials(account, opts = {}) {
            const key = account?.id || 'default';
            if (refreshInFlight.has(key)) return refreshInFlight.get(key);
            const job = (async () => {
                const doReq = (reqOpts) => transport.requestJson(account, reqOpts);
                const ensured = ensurePhanthyDesktopIdentity(account?.credentials || {});
                let nextCreds = { ...ensured.credentials };
                const baseUrl = resolvePhanthyBaseUrl(nextCreds);
                let accessToken = String(nextCreds.accessToken || '').trim();
                const expMs = Number(nextCreds.expiresAt || 0);
                const needOAuthRefresh = Boolean(
                    opts.force ||
                    !accessToken ||
                    (expMs > 0 && expMs <= Date.now() + 30 * 60_000)
                );

                if (needOAuthRefresh && nextCreds.refreshToken) {
                    const refreshed = await refreshPhanthyOAuthToken(doReq, {
                        refreshToken: nextCreds.refreshToken,
                        baseUrl,
                        accountId: account.id,
                    });
                    nextCreds = { ...nextCreds, ...refreshed };
                    accessToken = refreshed.accessToken;
                }

                if (!accessToken) {
                    throw new Error('PhanthyWork 缺少可用 accessToken / refreshToken，请重新登录');
                }

                // Also ensure Ed25519 desktop installation & fresh desktop_inference_token (proof_version: 2)
                const desktopEval = evaluateDesktopInferenceToken(
                    nextCreds.desktopInferenceToken,
                    ensured.identity.inferencePublicKey,
                    Number(nextCreds.clockSkewMs || 0),
                );
                if (!desktopEval.valid || opts.force) {
                    try {
                        const ready = await ensureDesktopReady({
                            doReq,
                            creds: nextCreds,
                            identity: ensured.identity,
                            accessToken,
                            baseUrl,
                            forceRegister: !nextCreds.desktopRegisteredAt,
                        });
                        nextCreds = ready.creds;
                    } catch {
                        // Best-effort: OAuth token itself is still valid for standard CLI inference
                    }
                }

                return {
                    credentials: nextCreds,
                    expiresAt: nextCreds.expiresAt || undefined,
                };
            })().finally(() => {
                refreshInFlight.delete(key);
            });
            refreshInFlight.set(key, job);
            return job;
        },

        async syncModels(account) {
            const { result } = await runWithAccountRefresh(account, async ({ doReq, accessToken, baseUrl }) => {
                const res = await doReq({
                    method: 'GET',
                    url: `${baseUrl}/api/phanthy_code/models`,
                    headers: {
                        Accept: 'application/json',
                        Authorization: `Bearer ${accessToken}`,
                        'User-Agent': getPhanthyLauncherUserAgent(),
                        'X-Phanthy-Client-Source': 'phanthy-code-launcher',
                        'X-Phanthy-Product': PHANTHY_EDITION,
                        'x-phanthy-cli-device': buildPhanthyCliDeviceHeader(account.id),
                    },
                    timeoutMs: 12_000,
                });
                if (res.status < 200 || res.status >= 300) {
                    const err = new Error(`同步 PhanthyWork 模型列表失败 (HTTP ${res.status})`);
                    err.httpStatus = res.status;
                    throw err;
                }
                return res.data || {};
            });

            const rawList = Array.isArray(result?.models) ? result.models : [];
            if (rawList.length === 0) return PHANTHY_WORK_DEFAULT_MODELS;
            const out = [];
            const seen = new Set();
            for (const m of rawList) {
                const id = String(m?.id || '').trim();
                if (!id || seen.has(id.toLowerCase())) continue;
                seen.add(id.toLowerCase());
                const baseCap = MODEL_CAPS_BY_LOWER.get(id.toLowerCase()) || {};
                const ctx = numFinite(m?.limits?.context_window, m?.context_window, m?.context_window_tokens, m?.contextWindow, baseCap.maxInputTokens) ?? 200000;
                const maxOut = numFinite(m?.limits?.max_output_tokens, m?.max_output_tokens, baseCap.maxOutputTokens) ?? 32768;
                const inputs = Array.isArray(m?.modalities?.input) ? m.modalities.input : [];
                const isFree = Boolean(
                    baseCap.free ||
                    m?.pricing?.promotion?.type === 'free' ||
                    (m?.pricing && m.pricing.input_credits_per_million_tokens === 0 && m.pricing.output_credits_per_million_tokens === 0)
                );
                const aliases = [`phanthy-work/${id}`];
                if (typeof m?.alias === 'string' && m.alias.trim() && m.alias.trim() !== id) {
                    aliases.push(m.alias.trim());
                }
                const proto = resolvePhanthyProtocol(id);
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m?.label || m?.name || m?.alias || `Phanthy ${id}`),
                    aliases: Array.from(new Set(aliases)),
                    capabilities: {
                        chat: true,
                        vision: inputs.includes('image') || Boolean(baseCap.vision),
                        tools: true,
                        reasoning: Boolean(m?.capabilities?.effort || m?.capabilities?.gpt_reasoning_effort || m?.capabilities?.glm_reasoning_effort || Array.isArray(m?.capabilities?.reasoning_efforts) || baseCap.reasoning),
                        free: isFree,
                        ...(baseCap.credits ? { credits: baseCap.credits } : (isFree ? { credits: '0x' } : {})),
                        ...(m?.pricing?.input_credits_per_million_tokens != null ? { inputCreditsPer1M: m.pricing.input_credits_per_million_tokens } : {}),
                        ...(m?.pricing?.output_credits_per_million_tokens != null ? { outputCreditsPer1M: m.pricing.output_credits_per_million_tokens } : {}),
                        ...(m?.description ? { description: String(m.description) } : {}),
                        upstreamProtocol: proto,
                        maxInputTokens: Math.trunc(ctx),
                        maxOutputTokens: Math.trunc(maxOut),
                    },
                });
            }
            return out.length > 0 ? out : PHANTHY_WORK_DEFAULT_MODELS;
        },

        async executeActivity(activityId, account) {
            if (activityId === 'daily_checkin' || activityId === 'checkin') {
                return pod.checkin(account);
            }

            if (activityId === 'desktop_register') {
                const { result, creds, credentialsChanged } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                    const ready = await ensureDesktopReady({
                        doReq,
                        creds: cur,
                        identity,
                        accessToken,
                        baseUrl,
                        forceRegister: true,
                    });
                    const wallet = await fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity });
                    return { ready, wallet };
                });
                const finalCreds = result.ready.creds;
                const rewardStatus = String(result.ready.regRes?.reward_status || finalCreds.rewardStatus || 'eligible');
                const rejected = rewardStatus === 'rejected';
                const hasDesktopSession = Boolean(result.ready.desktopInferenceToken);
                const remainTxt = result.wallet.quotaUpdate?.remainKnown ? ` · 当前钱包 ${result.wallet.quotaUpdate.remain} 积分` : '';
                const credPatch = credentialsChanged || result.ready.changed
                    ? { credentialsUpdate: finalCreds, updatedCredentials: finalCreds }
                    : {};
                return {
                    ok: !rejected,
                    success: !rejected,
                    message: rejected
                        ? `桌面端设备注册已返回 reward_status=rejected（当前设备/账号暂不满足月度免费 3,000 积分奖励资格）${remainTxt}`
                        : `PhanthyWork 桌面端 Ed25519 设备核验成功 (${finalCreds.installationId?.slice(0, 14)}… · 资格 ${rewardStatus}${hasDesktopSession ? ' · 已签发 desktop-v2 推理证明' : ''})${remainTxt}`,
                    quotaUpdate: result.wallet.quotaUpdate,
                    ...credPatch,
                    raw: { register: result.ready.regRes, summary: result.ready.summary },
                };
            }

            if (activityId === 'onboarding_tasks') {
                const { result, credentialsChanged } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                    const ready = await ensureDesktopReady({ doReq, creds: cur, identity, accessToken, baseUrl });
                    const ob = ready.summary?.onboarding;
                    const tasks = Array.isArray(ob?.tasks) ? ob.tasks : [];
                    const started = [];
                    const completed = [];
                    const skipped = [];

                    for (const t of tasks) {
                        const key = String(t?.task_key || '').trim();
                        if (!key || !/^[a-z0-9_]{1,80}$/.test(key)) continue;
                        if (t.status === 'completed') continue;
                        if (ob?.status === 'paused') {
                            skipped.push(`${key}(已暂停)`);
                            continue;
                        }
                        try {
                            const startPath = `/api/oauth/activities/onboarding/tasks/${encodeURIComponent(key)}/start`;
                            const { headers: sh } = buildSignedDesktopActivityHeaders({
                                method: 'POST',
                                upstreamPath: startPath,
                                bodyStr: '{}',
                                idempotencyKey: `onboarding:start:${identity.installationId}:${key}`,
                                accessToken,
                                identity,
                            });
                            const sr = await doReq({ method: 'POST', url: `${baseUrl}${startPath}`, headers: sh, body: '{}', timeoutMs: 10_000 });
                            if (sr.status >= 200 && sr.status < 300) started.push(key);
                        } catch {
                            // continue
                        }
                        try {
                            const compPath = `/api/oauth/activities/onboarding/tasks/${encodeURIComponent(key)}/complete`;
                            const { headers: ch } = buildSignedDesktopActivityHeaders({
                                method: 'POST',
                                upstreamPath: compPath,
                                bodyStr: '{}',
                                idempotencyKey: `onboarding:complete:${identity.installationId}:${key}`,
                                accessToken,
                                identity,
                            });
                            const cr = await doReq({ method: 'POST', url: `${baseUrl}${compPath}`, headers: ch, body: '{}', timeoutMs: 10_000 });
                            if (cr.status >= 200 && cr.status < 300 && cr.data?.available !== false) {
                                completed.push(key);
                            }
                        } catch {
                            // some tasks require real conversation/billing settlement via reconcile
                        }
                    }

                    // Always run reconcile to settle completed billing/usage tasks
                    let reconcileData = null;
                    try {
                        const recPath = '/api/oauth/activities/onboarding/reconcile';
                        const recBody = '{}';
                        const { headers: rh } = buildSignedDesktopActivityHeaders({
                            method: 'POST',
                            upstreamPath: recPath,
                            bodyStr: recBody,
                            idempotencyKey: `onboarding:reconcile:${identity.installationId}:latest:${Date.now()}`,
                            accessToken,
                            identity,
                        });
                        const rr = await doReq({ method: 'POST', url: `${baseUrl}${recPath}`, headers: rh, body: recBody, timeoutMs: 12_000 });
                        if (rr.status >= 200 && rr.status < 300) reconcileData = rr.data;
                    } catch {
                        // optional
                    }

                    const wallet = await fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity });
                    return { ready, ob, started, completed, skipped, reconcileData, wallet };
                });

                const obFinal = result.reconcileData?.onboarding || result.ob;
                const settledKeys = Array.isArray(result.reconcileData?.completed_task_keys) ? result.reconcileData.completed_task_keys : [];
                const earned = obFinal?.earned_points ?? 0;
                const maxPts = obFinal?.max_points ?? 0;
                const doneCnt = obFinal?.completed_count ?? 0;
                const totalCnt = obFinal?.total_count ?? 0;
                const allDone = totalCnt > 0 && doneCnt >= totalCnt;
                const remainTxt = result.wallet.quotaUpdate?.remainKnown ? ` · 钱包余额 ${result.wallet.quotaUpdate.remain} 积分` : '';
                const msg = !obFinal
                    ? `暂无开放中的 Phanthy Power 新手成长任务${remainTxt}`
                    : allDone
                        ? `新手成长任务已全部领取 (${doneCnt}/${totalCnt}，共获 ${earned}/${maxPts} 积分)${remainTxt}`
                        : `新手任务巡检完成 (${doneCnt}/${totalCnt}，已获 ${earned}/${maxPts} 积分；本次启动 ${result.started.length} 项，动作完成 ${result.completed.length} 项，结算 ${settledKeys.length} 项)${remainTxt}`;
                const credPatch = credentialsChanged || result.ready.changed
                    ? { credentialsUpdate: result.ready.creds, updatedCredentials: result.ready.creds }
                    : {};
                const noOnboarding = !obFinal;
                const partialProgress = !noOnboarding && !allDone;
                return {
                    ok: true,
                    success: true,
                    message: msg,
                    alreadyClaimed: allDone,
                    alreadyCompleted: allDone,
                    ...(earned > 0 ? { rewardSummary: `+${earned} 积分` } : {}),
                    quotaUpdate: result.wallet.quotaUpdate,
                    ...credPatch,
                    data: {
                        ...(noOnboarding ? { skipped: true, reason: 'no_onboarding' } : {}),
                        ...(partialProgress ? { inProgress: true } : {}),
                        doneCount: doneCnt,
                        totalCount: totalCnt,
                        earnedPoints: earned,
                        maxPoints: maxPts,
                    },
                    raw: { onboarding: obFinal, reconcile: result.reconcileData },
                };
            }

            if (activityId === 'token_factory_activate') {
                const { result, credentialsChanged } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                    const res = await doReq({
                        method: 'POST',
                        url: `${baseUrl}/api/work/challenges/token-factory/current/activate`,
                        headers: {
                            Accept: 'application/json',
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${accessToken}`,
                            'User-Agent': getPhanthyDesktopUserAgent(),
                            'x-phanthy-client-source': 'desktop',
                            'X-Phanthy-Product': PHANTHY_EDITION,
                            'idempotency-key': crypto.randomUUID(),
                        },
                        body: {},
                        timeoutMs: 12_000,
                    });
                    const wallet = await fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity });
                    return { status: res.status, data: res.data, rawText: res.rawText, wallet, creds: cur };
                });
                const ok = result.status >= 200 && result.status < 300;
                const errText = String(result.data?.error?.message || result.data?.message || result.rawText?.slice(0, 140) || '');
                const queueNotLinked = result.status === 409 || /link the web queue record|queue record/i.test(errText);
                const alreadyOrClosed = queueNotLinked || /already|activated|已激活|已参加|暂无|未开始|已结束|not.?found|404/i.test(`${result.status} ${errText}`);
                const remainTxt = result.wallet.quotaUpdate?.remainKnown ? ` · 钱包余额 ${result.wallet.quotaUpdate.remain} 积分` : '';
                const credPatch = credentialsChanged
                    ? { credentialsUpdate: result.creds, updatedCredentials: result.creds }
                    : {};
                const tfPoints = Number(result.data?.points ?? 0) || 0;
                return {
                    ok: ok || alreadyOrClosed,
                    success: ok || alreadyOrClosed,
                    alreadyClaimed: alreadyOrClosed && !ok,
                    alreadyCompleted: alreadyOrClosed && !ok,
                    ...(ok && tfPoints > 0 ? { rewardSummary: `+${tfPoints} 积分` } : {}),
                    message: ok
                        ? `Token Factory 挑战赛礼包已激活/领取${tfPoints ? ` (+${tfPoints} 积分)` : ''}${remainTxt}`
                        : queueNotLinked
                            ? `Token Factory 挑战赛需先在网页端排队关联记录后才可在桌面端激活（已跳过）${remainTxt}`
                            : alreadyOrClosed
                                ? `Token Factory 挑战赛暂无可领或已激活 (${errText || `HTTP ${result.status}`})${remainTxt}`
                                : `Token Factory 激活失败 (HTTP ${result.status}): ${errText}`,
                    quotaUpdate: result.wallet.quotaUpdate,
                    ...credPatch,
                    ...(alreadyOrClosed && !ok ? { data: { skipped: true, reason: queueNotLinked ? 'queue_not_linked' : 'already_or_closed' } } : {}),
                    raw: result.data,
                };
            }

            if (activityId === 'get_referral_code' || activityId === 'referral_code') {
                return pod.fetchReferralCode(account, { forceCreate: false });
            }

            if (activityId === 'query_rewards' || activityId === 'get_balance' || activityId === 'probe_balance') {
                const { result, credentialsChanged } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                    let ready = { creds: cur, changed: false, summary: null };
                    try {
                        ready = await ensureDesktopReady({ doReq, creds: cur, identity, accessToken, baseUrl });
                    } catch {
                        // Still fetch /api/work/rewards & /api/oauth/usage even if desktop summary is temporarily unavailable
                    }
                    const wallet = await fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity });
                    return { ready, wallet };
                });
                const q = result.wallet.quotaUpdate;
                const pkgSummary = Array.isArray(q.packages) && q.packages.length > 0
                    ? `（${q.packages.map((p) => `${p.name} ${p.remain}`).join(' · ')}）`
                    : '';
                const dailyStatus = result.ready.summary?.daily?.status;
                const dailyHint = dailyStatus === 'granted_today'
                    ? ' · 今日已签到'
                    : dailyStatus === 'eligible_today'
                        ? ' · 今日可领 +300 积分'
                        : '';
                const refParsed = extractPhanthyReferralInfo({
                    meData: result.wallet.referralData,
                    codeData: null,
                    relationsData: null,
                    baseUrl: resolvePhanthyBaseUrl(result.ready.creds),
                });
                const refCode = refParsed.inviteCode || '';
                const refHint = refCode ? ` · 邀请码 ${refCode}` : '';
                let nextCreds = result.ready.creds;
                let refChanged = false;
                if (refCode && (nextCreds.inviteCode !== refCode || nextCreds.referralShareUrl !== refParsed.shareUrl)) {
                    nextCreds = {
                        ...nextCreds,
                        inviteCode: refCode,
                        referralShareUrl: refParsed.shareUrl,
                        ...(refParsed.codes.length > 0 ? { referralCodes: refParsed.codes } : {}),
                        referralUpdatedAt: Date.now(),
                    };
                    refChanged = true;
                }
                const credPatch = credentialsChanged || result.ready.changed || refChanged
                    ? { credentialsUpdate: nextCreds, updatedCredentials: nextCreds }
                    : {};
                return {
                    ok: true,
                    success: true,
                    message: q.remainKnown
                        ? `PhanthyWork 可用积分 ${q.remain}${pkgSummary}${dailyHint}${refHint}`
                        : `PhanthyWork 账号状态正常（服务端暂未返回钱包余额）${dailyHint}${refHint}`,
                    quotaUpdate: q,
                    ...credPatch,
                    raw: {
                        rewards: result.wallet.rewardsData,
                        usage: result.wallet.usageData,
                        summary: result.ready.summary,
                        referral: result.wallet.referralData,
                    },
                };
            }

            return { ok: false, success: false, message: `PhanthyWork 不支持的活动动作: ${activityId}` };
        },

        async fetchReferralCode(account, opts = {}) {
            const forceCreate = Boolean(opts.forceCreate);
            const { result } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                const ready = await ensureDesktopReady({
                    doReq,
                    creds: cur,
                    identity,
                    accessToken,
                    baseUrl,
                    forceRegister: !cur.desktopRegisteredAt,
                });
                const ref = await fetchOrCreatePhanthyReferral(doReq, {
                    accessToken,
                    identity,
                    baseUrl,
                    createIfMissing: true,
                    forceCreate,
                });
                return { ready, ref };
            });
            const info = result.ref.info;
            const nextCreds = {
                ...result.ready.creds,
                ...(info.inviteCode ? { inviteCode: info.inviteCode } : {}),
                ...(info.shareUrl ? { referralShareUrl: info.shareUrl } : {}),
                ...(info.codes.length > 0 ? { referralCodes: info.codes } : {}),
                referralRewardedCount: info.rewardedCount,
                referralEarnedPoints: info.earnedPoints,
                referralUpdatedAt: Date.now(),
            };
            const msg = info.inviteCode
                ? `专属邀请码：${info.inviteCode} · 邀请链接：${info.shareUrl} · 已成功邀请 ${info.rewardedCount} 人（累计 +${info.earnedPoints} 积分；双方各得 ${info.rewardPoints} 积分）`
                : `暂未生成邀请码（活动状态：${info.programStatus}，邀请资格：${info.eligibleToInvite ? '可用' : '暂不满足'}）`;
            return {
                ok: Boolean(info.inviteCode),
                success: Boolean(info.inviteCode),
                message: msg,
                referral: info,
                credentialsUpdate: nextCreds,
                updatedCredentials: nextCreds,
                raw: { me: result.ref.meData, code: result.ref.codeData, relations: result.ref.relData },
            };
        },

        async checkin(account) {
            const { result, credentialsChanged } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                const ready = await ensureDesktopReady({
                    doReq,
                    creds: cur,
                    identity,
                    accessToken,
                    baseUrl,
                    forceRegister: !cur.desktopRegisteredAt,
                });
                const summary = ready.summary || {};
                const daily = summary.daily || {};
                const rewardRejected = ready.regRes?.reward_status === 'rejected' || ready.creds.rewardStatus === 'rejected';
                let claimRes = null;
                let claimedNow = false;
                let alreadyClaimed = false;

                if (!rewardRejected && summary.feature_flags?.daily_enabled !== false && daily.status === 'eligible_today') {
                    const serverDate = String(daily.server_date || new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10));
                    const claimPath = '/api/oauth/activities/daily-login/claim';
                    const { headers } = buildSignedDesktopActivityHeaders({
                        method: 'POST',
                        upstreamPath: claimPath,
                        bodyStr: '{}',
                        idempotencyKey: `daily:${identity.installationId}:${serverDate}`,
                        accessToken,
                        identity,
                    });
                    const cr = await doReq({
                        method: 'POST',
                        url: `${baseUrl}${claimPath}`,
                        headers,
                        body: '{}',
                        timeoutMs: 12_000,
                    });
                    claimRes = cr.data || {};
                    if (cr.status >= 200 && cr.status < 300 && (claimRes.status === 'granted' || claimRes.points > 0)) {
                        claimedNow = true;
                    } else if (cr.status >= 200 && cr.status < 300 && /already|granted/i.test(String(claimRes.status || ''))) {
                        alreadyClaimed = true;
                    } else if (cr.status < 200 || cr.status >= 300) {
                        const errMsg = claimRes?.error?.message || claimRes?.message || cr.rawText?.slice(0, 160) || `HTTP ${cr.status}`;
                        throw new Error(`PhanthyWork 每日签到领取失败 (HTTP ${cr.status}): ${errMsg}`);
                    }
                } else if (daily.status === 'granted_today') {
                    alreadyClaimed = true;
                }

                const wallet = await fetchWalletAndUsage({ doReq, accessToken, baseUrl, identity });
                return { ready, summary, daily, rewardRejected, claimRes, claimedNow, alreadyClaimed, wallet };
            });

            const q = result.wallet.quotaUpdate;
            const remainTxt = q.remainKnown ? ` · 当前可用 ${q.remain} 积分` : '';
            const finalCreds = result.ready.creds;
            const credPatch = credentialsChanged || result.ready.changed
                ? { credentialsUpdate: finalCreds, updatedCredentials: finalCreds }
                : {};

            if (result.rewardRejected) {
                return {
                    ok: true,
                    success: true,
                    alreadyClaimed: true,
                    alreadyCompleted: true,
                    data: { skipped: true, reason: 'reward_rejected' },
                    message: `桌面会话已刷新，但服务端返回 reward_status=rejected（暂不满足每日开工奖励资格）${remainTxt}`,
                    quotaUpdate: q,
                    ...credPatch,
                    raw: { summary: result.summary },
                };
            }
            if (result.claimedNow) {
                const pts = numFinite(result.claimRes?.points, result.claimRes?.reward?.points) ?? 300;
                const streak = Math.max(1, Number(result.claimRes?.streak_day ?? result.daily?.streak_day ?? 1));
                return {
                    ok: true,
                    success: true,
                    claimedPoints: pts,
                    rewardSummary: `+${pts} 积分`,
                    message: `PhanthyWork 每日开工签到成功 +${pts} 积分（连续第 ${streak} 天，30 天有效）${remainTxt}`,
                    quotaUpdate: q,
                    ...credPatch,
                    raw: { claim: result.claimRes, summary: result.summary },
                };
            }
            if (result.alreadyClaimed) {
                const streak = Math.max(1, Number(result.daily?.streak_day ?? 1));
                return {
                    ok: true,
                    success: true,
                    alreadyClaimed: true,
                    alreadyCompleted: true,
                    rewardSummary: '今日已签',
                    message: `PhanthyWork 今日已签过（连续第 ${streak} 天，+300 积分已到账）${remainTxt}`,
                    quotaUpdate: q,
                    ...credPatch,
                    raw: { summary: result.summary },
                };
            }
            return {
                ok: true,
                success: true,
                alreadyClaimed: true,
                alreadyCompleted: true,
                data: { skipped: true, reason: String(result.daily?.status || 'ineligible') },
                message: `PhanthyWork 每日签到状态: ${result.daily?.status || '暂不满足条件'}${remainTxt}`,
                quotaUpdate: q,
                ...credPatch,
                raw: { summary: result.summary },
            };
        },

        async previewActivities(account) {
            try {
                const { result } = await runWithAccountRefresh(account, async ({ doReq, creds: cur, identity, accessToken, baseUrl }) => {
                    const sumRes = await fetchPhanthyActivitySummary(doReq, { accessToken, identity, baseUrl });
                    return { summary: sumRes.summary || {}, creds: cur };
                });
                const summary = result.summary || {};
                const daily = summary.daily || {};
                const ob = summary.onboarding || null;
                const out = {};
                if (daily.status === 'granted_today') {
                    const streak = Number(daily.streak_day ?? 0);
                    out.daily_checkin = {
                        activityId: 'daily_checkin',
                        status: 'completed',
                        label: `今日已签${streak > 0 ? ` · 连签${streak}天` : ''}`,
                        detail: '今日 +300 积分已到账',
                        checkedAt: Date.now(),
                    };
                } else if (summary.feature_flags?.daily_enabled !== false && daily.status === 'eligible_today') {
                    out.daily_checkin = {
                        activityId: 'daily_checkin',
                        status: 'claimable',
                        label: '今日可签 (+300 积分)',
                        detail: '桌面会话就绪，可立即领取今日 +300 积分（30 天有效）',
                        rewardHint: '+300 积分',
                        checkedAt: Date.now(),
                    };
                } else {
                    out.daily_checkin = {
                        activityId: 'daily_checkin',
                        status: 'ineligible',
                        label: String(daily.status || '暂不满足'),
                        detail: `上游每日签到状态：${daily.status || '未开放'}`,
                        checkedAt: Date.now(),
                    };
                }
                if (ob) {
                    const done = Number(ob.completed_count ?? 0);
                    const total = Number(ob.total_count ?? 0);
                    const allDone = total > 0 && done >= total;
                    out.onboarding_tasks = allDone
                        ? {
                            activityId: 'onboarding_tasks',
                            status: 'completed',
                            label: `已全领 (${done}/${total})`,
                            detail: `累计已获 ${ob.earned_points ?? 0}/${ob.max_points ?? 0} 积分`,
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'onboarding_tasks',
                            status: 'claimable',
                            label: `待完成 (${done}/${total})`,
                            detail: `已获 ${ob.earned_points ?? 0}/${ob.max_points ?? 0} 积分，可点击巡检/结算`,
                            checkedAt: Date.now(),
                        };
                }
                return out;
            } catch (err) {
                return {
                    daily_checkin: {
                        activityId: 'daily_checkin',
                        status: 'error',
                        label: err?.httpStatus === 401 || err?.httpStatus === 403 ? '凭证已失效' : '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    },
                };
            }
        },
    };

    return pod;
}
