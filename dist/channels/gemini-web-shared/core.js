// Gemini Web (gemini.google.com) protocol core — reverse proxy for the official web app.
//
// Protocol reference (verified live against gemini.google.com guest session + gemini-webapi 2.1.1):
//  - GET  https://gemini.google.com/app  → HTML carries "SNlM0e" (at token), "cfb2h" (build label bl),
//    "FdrFJe" (f.sid), "TuX5cc" (language hl), "qKIAYe" (upload push id). Response headers are ~30KB,
//    so outbound HTTP must allow maxHeaderSize >= 64KB.
//  - POST https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate
//    with form body `at=<SNlM0e>&f.req=<urlencoded JSON [null, JSON.stringify(inner_req_list)]>`.
//  - Responses start with `)]}'` and are length-prefixed JSON frames (`<utf16-units>\n<json>`), each
//    frame is a list of `["wrb.fr", null, "<inner json string>", ...]` items.
//  - POST https://gemini.google.com/_/BardChatUi/data/batchexecute for RPCs (otAQ7b user status/models,
//    qpEbW quota, jSf9Qc usage info, aPya6c extra quota, GPRiHf abuse status).
//  - POST https://accounts.google.com/RotateCookies with `[000,"-0000000000000000000"]` rotates
//    __Secure-1PSIDTS (Set-Cookie returned on the response).
//
// No cookie / token values are ever logged or included in error messages.

import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';

export const GEMINI_WEB_ORIGIN = 'https://gemini.google.com';
export const GEMINI_WEB_INIT_URL = 'https://gemini.google.com/app';
export const GEMINI_WEB_GENERATE_URL = 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
export const GEMINI_WEB_BATCH_EXEC_URL = 'https://gemini.google.com/_/BardChatUi/data/batchexecute';
export const GEMINI_WEB_ROTATE_URL = 'https://accounts.google.com/RotateCookies';
export const GEMINI_WEB_GOOGLE_URL = 'https://www.google.com';
export const GEMINI_WEB_UPLOAD_URL = 'https://content-push.googleapis.com/upload';
export const GEMINI_WEB_UPLOAD_START_URL = 'https://push.clients6.google.com/upload/';
export const GEMINI_WEB_MODEL_HEADER_KEY = 'x-goog-ext-525001261-jspb';
export const GEMINI_WEB_DEFAULT_LANGUAGE = 'en-US';
export const GEMINI_WEB_DEFAULT_PUSH_ID = 'feeds/mcudyrk2a4khkz';
export const GEMINI_WEB_DEFAULT_BL = 'boq_gemini-web-uiserver_20261007.01_p0';
export const GEMINI_WEB_BL_RE = /^boq_[a-z0-9-]+_\d{8}\.\d{2}_p\d+$/;
export const GEMINI_WEB_DEFAULT_MODEL_ID = 'cf41b0e0dd7d53e5'; // Auto (Flash-Lite default in guest sessions)
export const GEMINI_WEB_DEFAULT_MODEL_NUMBER = 6;
export const GEMINI_WEB_ROTATE_MIN_INTERVAL_MS = 60_000;
export const GEMINI_WEB_MAX_ATTACHMENTS = 10;
export const GEMINI_WEB_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const GEMINI_WEB_MAX_SINGLE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const GEMINI_WEB_RPC = Object.freeze({
    GET_USER_STATUS: 'otAQ7b',
    CHECK_GEMINI_QUOTA: 'qpEbW',
    CHECK_QUOTA: 'aPya6c',
    GET_ABUSE_STATUS: 'GPRiHf',
    GET_USAGE_INFO: 'jSf9Qc',
    READ_USER_PREFERENCES: 'ESY5D',
});

export const GEMINI_WEB_QUOTA_PAYLOADS = Object.freeze({
    flash: '[[[1,11],[2,11],[6,11]]]',
    pro: '[[[1,4],[6,6],[1,15]]]',
});

export const GEMINI_WEB_ERROR_CODES = Object.freeze({
    TEMPORARY_ERROR_1013: 1013,
    USAGE_LIMIT_EXCEEDED: 1037,
    MODEL_INCONSISTENT: 1050,
    MODEL_HEADER_INVALID: 1052,
    IP_TEMPORARILY_BLOCKED: 1060,
});

export const GEMINI_WEB_ACCOUNT_STATUS = Object.freeze({
    1000: { name: 'AVAILABLE', description: 'Account is authorized and has normal access.' },
    1014: { name: 'ACCESS_TEMPORARILY_UNAVAILABLE', description: 'Access is restricted, possibly due to regional or temporary session issues.' },
    1016: { name: 'UNAUTHENTICATED', description: 'Session is not authenticated or cookies have expired. Please check your cookies.' },
    1021: { name: 'ACCOUNT_REJECTED', description: 'Account access is rejected. Please check your Google Account settings.' },
    1033: { name: 'ACCOUNT_UNTRUSTED', description: 'Account did not pass safety or trust checks for some features.' },
    1040: { name: 'TOS_PENDING', description: 'You need to accept the latest Terms of Service to continue.' },
    1042: { name: 'TOS_OUT_OF_DATE', description: 'Terms of Service are out of date; please accept the new ones.' },
    1054: { name: 'ACCOUNT_REJECTED_BY_GUARDIAN', description: 'Access is blocked by a parent or guardian.' },
    1057: { name: 'GUARDIAN_APPROVAL_REQUIRED', description: 'Access requires parent or guardian approval.' },
    1060: { name: 'LOCATION_REJECTED', description: 'Gemini is not currently supported in your country/region.' },
});

// Default models offered in the Gemini web model picker (hex ids observed in GetUserStatus RPC).
// Real per-account catalog is discovered at runtime by syncModels(); these seeds only keep the
// channel usable before the first sync.
export const GEMINI_WEB_SEED_MODELS = [
    ['gemini-auto', 'Auto', 'cf41b0e0dd7d53e5', 6, ['gemini-web-auto', 'gemini-auto', 'gemini-3.5-flash-lite']],
    ['gemini-flash', 'Gemini Flash', 'fbb127bbb056c959', 1, ['gemini-3-flash', 'gemini-3.6-flash', 'gemini-3.5-flash']],
    ['gemini-flash-lite', 'Gemini Flash-Lite', 'cf41b0e0dd7d53e5', 6, ['gemini-3.1-flash-lite']],
    ['gemini-pro', 'Gemini Pro', 'e6fa609c3fa255c0', 3, ['gemini-3-pro', 'gemini-2.5-pro', 'gemini-3.1-pro', 'gemini-4-neon']],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', '56fdd199312815e2', 1, ['gemini-3.8-flash', 'gemini-3.7-flash']],
    ['gemini-4-carbon', 'Gemini 4 Carbon', '95a4c0abcba24364', 8, ['gemini-4-argon']],
];

const SAFE_LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

function strVal(...xs) {
    for (const x of xs) {
        if (typeof x === 'string' && x.trim())
            return x.trim();
    }
    return '';
}

export function getGeminiWebBrowserVersion() {
    return getDynamicClientVersion('chrome', '159.0.8154.112');
}

export function buildGeminiWebUserAgent() {
    const chrome = getGeminiWebBrowserVersion();
    const major = String(chrome || '159').split('.')[0] || '159';
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// ───────────────────────── Cookie / credential parsing ─────────────────────────

/** Extract a cookie value from a `a=b; c=d` header string. */
export function extractCookieValue(cookieHeader, name) {
    if (!cookieHeader || !name) return '';
    const prefix = `${name}=`;
    for (const part of String(cookieHeader).split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length).trim();
    }
    return '';
}

/** Build the Google `Authorization: SAPISIDHASH <ts>_<sha1>` header used by the Gemini web app. */
export function buildGeminiWebSapisidHash(cookieHeader, nowMs = Date.now()) {
    const sapisid = extractCookieValue(cookieHeader, 'SAPISID');
    if (!sapisid) return '';
    const ts = Math.floor(nowMs / 1000);
    const hash = crypto.createHash('sha1').update(`${ts} ${sapisid} https://gemini.google.com`).digest('hex');
    return `SAPISIDHASH ${ts}_${hash}`;
}

/** Keep only selected cookies in their original order (RotateCookies 401s when unrelated cookies ride along). */
export function geminiWebCookieSubset(cookieHeader, names = []) {
    const want = new Set(names);
    const seen = new Set();
    const out = [];
    for (const part of String(cookieHeader || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (!want.has(k) || !v || seen.has(k)) continue;
        seen.add(k);
        out.push(`${k}=${v}`);
    }
    return out.join('; ');
}

/** Identity of an account's Google cookie (SAPISID + __Secure-1PSID never rotate; a mismatch means a different account). */
export function geminiWebCookieIdentity(cookieHeader) {
    return `${extractCookieValue(cookieHeader, 'SAPISID')}|${extractCookieValue(cookieHeader, '__Secure-1PSID')}`;
}

/**
 * Merge Set-Cookie headers into an account cookie without ever swapping accounts.
 * Returns `{ cookieHeader, changed }` or null when rejected/no change.
 */
export function absorbGeminiWebSetCookies(existingHeader, setCookieHeaders = []) {
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
    if (!existingHeader || list.length === 0) return null;
    const merged = mergeGeminiWebSetCookies(existingHeader, list);
    if (!merged || merged === existingHeader) return null;
    const before = geminiWebCookieIdentity(existingHeader);
    const after = geminiWebCookieIdentity(merged);
    if (before !== '|' && before !== after) return null;
    return { cookieHeader: merged };
}

const THINKING_OFF = new Set(['none', 'minimal', 'low']);
const THINKING_ON = new Set(['high', 'xhigh', 'max']);
const THINKING_MEDIUM = new Set(['medium', 'med']);

/**
 * Map client reasoning controls to Gemini Web's think wire value:
 * 1 = normal, 2 = extended thinking (web UI "High"), 4 = medium (server-side, Argon only).
 * `medium` and absent values fall back to the model name (e.g. `-thinking` suffix).
 */
export function resolveGeminiWebThinkWire(body = {}, opts = {}) {
    const effort = strVal(body?.reasoning_effort, body?.reasoning?.effort, body?.output_config?.effort).toLowerCase();
    const level = strVal(body?.generationConfig?.thinkingConfig?.thinkingLevel, body?.thinkingConfig?.thinkingLevel).toLowerCase();
    const pick = effort || level;
    if (THINKING_ON.has(pick)) return 2;
    if (THINKING_MEDIUM.has(pick)) return 4;
    if (THINKING_OFF.has(pick)) return 1;
    if (body?.thinking && typeof body.thinking === 'object' && body.thinking.type === 'enabled') return 2;
    if (opts.extendedThinking) return 2;
    if (/thinking|reasoning/i.test(String(opts.modelId || ''))) return 2;
    return 1;
}

/** Upload/UI MIME inference from file signature (kept minimal; data URL MIME wins). */
export function detectGeminiWebMime(bytes, fallback = 'application/octet-stream') {
    const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 6 && b.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
    if (b.length >= 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (b.length >= 4 && b.slice(0, 4).toString('ascii') === '%PDF') return 'application/pdf';
    if (b.length >= 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    return fallback;
}

const GEMINI_WEB_COOKIE_NAMES = new Set([
    '__Secure-1PSID',
    '__Secure-1PSIDTS',
    '__Secure-1PSIDCC',
    '__Secure-3PSID',
    '__Secure-3PSIDTS',
    '__Secure-3PSIDCC',
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    '__Secure-APISID',
    '__Secure-SSID',
    '__Secure-HSID',
    'NID',
    'AEC',
    'SOCS',
    'CONSENT',
    'SIDCC',
    'OSID',
    'LSID',
    'OSID',
]);

const PROTECTED_GEMINI_WEB_COOKIES = new Set(['__Secure-1PSID', '__Secure-1PSIDTS', '__Secure-1PSIDCC']);

function looksLikeCookiePair(text) {
    return /^[^=\s;]+=[^;]*/.test(String(text || '').trim()) && /;|__Secure-1PSID/.test(String(text || ''));
}

/**
 * Normalize any accepted cookie representation to a `k=v; k2=v2` header string:
 *  - raw Cookie header string (`__Secure-1PSID=...; __Secure-1PSIDTS=...`)
 *  - JSON array of browser-exported cookies `[{ name, value, domain, path, expires }]`
 *  - JSON object `{ "__Secure-1PSID": "...", "__Secure-1PSIDTS": "..." }` or `{ cookies: [...] }`
 */
export function normalizeGeminiWebCookieString(source) {
    if (Array.isArray(source)) {
        const pairs = new Map();
        for (const item of source) {
            if (!item || typeof item !== 'object') continue;
            const name = String(item.name ?? item.Name ?? '').trim();
            let value = String(item.value ?? item.Value ?? '').trim();
            if (!name) continue;
            if (value === '' || value === '""') continue;
            if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
            const expires = Number(item.expires ?? item.expirationDate ?? 0);
            if (Number.isFinite(expires) && expires > 0 && expires < 1e11 && expires * 1000 < Date.now()) continue;
            const domain = String(item.domain || '').toLowerCase();
            if (domain && !domain.includes('google.com')) continue;
            if (!GEMINI_WEB_COOKIE_NAMES.has(name) && !name.startsWith('__Secure-')) continue;
            pairs.set(name, value);
        }
        return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (source && typeof source === 'object') {
        if (Array.isArray(source.cookies)) return normalizeGeminiWebCookieString(source.cookies);
        const pairs = new Map();
        for (const [k, v] of Object.entries(source)) {
            if (typeof v !== 'string' || !v.trim()) continue;
            if (!GEMINI_WEB_COOKIE_NAMES.has(k) && !k.startsWith('__Secure-')) continue;
            pairs.set(k, v.trim());
        }
        return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let text = String(source ?? '').trim();
    if (!text) return '';
    text = text.replace(/^cookie\s*:\s*/i, '').trim();
    if (text.startsWith('[') || text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            return normalizeGeminiWebCookieString(parsed);
        }
        catch {
            // fall through: treat as raw header
        }
    }
    const pairs = new Map();
    for (const part of text.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        let v = part.slice(idx + 1).trim();
        if (!k || !v) continue;
        if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
        pairs.set(k, v);
    }
    return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Merge Set-Cookie response headers into an existing cookie header; never wipes protected auth cookies. */
export function mergeGeminiWebSetCookies(existingHeader, setCookieHeaders = []) {
    const pairs = new Map();
    for (const part of String(existingHeader || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k && v !== '') pairs.set(k, v);
    }
    const nowMs = Date.now();
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
    for (const raw of list) {
        const segments = String(raw || '').split(';');
        const first = (segments[0] || '').trim();
        const idx = first.indexOf('=');
        if (idx <= 0) continue;
        const k = first.slice(0, idx).trim();
        let v = first.slice(idx + 1).trim();
        if (!k) continue;
        if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
        let isExpired = false;
        for (let i = 1; i < segments.length; i++) {
            const attr = segments[i].trim();
            const ma = /^max-age\s*=\s*(-?\d+)/i.exec(attr);
            if (ma && Number(ma[1]) <= 0) {
                isExpired = true;
                break;
            }
            const ex = /^expires\s*=\s*(.+)$/i.exec(attr);
            if (ex) {
                const ts = Date.parse(ex[1].trim());
                if (Number.isFinite(ts) && ts <= nowMs) {
                    isExpired = true;
                    break;
                }
            }
        }
        if (isExpired || v === '') {
            if (PROTECTED_GEMINI_WEB_COOKIES.has(k) && pairs.get(k)) continue;
            pairs.delete(k);
            continue;
        }
        pairs.set(k, v);
    }
    return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Accepts:
 *  - raw Cookie header / Cookie JSON array / cookie map string
 *  - session JSON `{ cookieHeader, cookies, language, hl, ... }`
 *  - object `{ cookieHeader, cookies, sessionJson, language, hl }`
 * Returns `{ credentials, hasSession }`.
 */
export function parseGeminiWebSessionInput(input = {}) {
    let rawObj = {};
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) rawObj = {};
        else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawObj = { cookies: parsed };
                else if (parsed && typeof parsed === 'object') {
                    if (Array.isArray(parsed.cookies) || typeof parsed.cookieHeader === 'string' || typeof parsed.cookie === 'string') {
                        rawObj = { ...parsed };
                    }
                    else if (Object.keys(parsed).some((k) => k === '__Secure-1PSID' || k === '__Secure-1PSIDTS' || k === 'SID')) {
                        rawObj = { cookies: parsed };
                    }
                    else {
                        rawObj = { ...parsed };
                    }
                }
            }
            catch {
                rawObj = { cookieHeader: trimmed };
            }
        }
        else {
            rawObj = { cookieHeader: trimmed };
        }
    }
    else if (input && typeof input === 'object') {
        rawObj = { ...input };
        const nestedJson = strVal(input.sessionJson, input.session_json, input.credentialsJson, input.credentials_json);
        if (nestedJson) {
            try {
                const inner = parseGeminiWebSessionInput(nestedJson).credentials;
                rawObj = { ...inner, ...rawObj };
                delete rawObj.sessionJson;
                delete rawObj.session_json;
                delete rawObj.credentialsJson;
                delete rawObj.credentials_json;
            }
            catch {
                throw new Error('Gemini Web 会话 JSON 格式无效，请粘贴 Cookie 字符串、Cookie JSON 数组或导出 JSON');
            }
        }
    }

    const cookieSource = rawObj.cookieHeader
        ?? rawObj.cookie_header
        ?? rawObj.cookie
        ?? rawObj.cookies
        ?? rawObj.session
        ?? '';
    let cookieHeader = normalizeGeminiWebCookieString(cookieSource);
    if (!cookieHeader) {
        const single = strVal(rawObj.psid, rawObj.__Secure_1PSID);
        if (single) cookieHeader = `__Secure-1PSID=${single}`;
    }
    const psid = extractCookieValue(cookieHeader, '__Secure-1PSID');
    const psidts = extractCookieValue(cookieHeader, '__Secure-1PSIDTS');
    const languageRaw = strVal(rawObj.language, rawObj.hl, rawObj.lang);
    const language = SAFE_LANGUAGE_RE.test(languageRaw) ? languageRaw : GEMINI_WEB_DEFAULT_LANGUAGE;
    const atToken = strVal(rawObj.at, rawObj.accessToken, rawObj.access_token, rawObj.snlm0e);
    const buildLabel = strVal(rawObj.bl, rawObj.buildLabel);
    const sessionId = strVal(rawObj.fsid, rawObj.sessionId, rawObj['f.sid']);
    const pushId = strVal(rawObj.pushId, rawObj.push_id);
    const email = strVal(rawObj.email);
    const endpointRaw = strVal(rawObj.endpoint, rawObj.baseUrl, rawObj.base_url);
    const rotateUrlRaw = strVal(rawObj.rotateUrl, rawObj.rotate_url);
    const uploadUrlRaw = strVal(rawObj.uploadUrl, rawObj.upload_url);
    const uploadStartUrlRaw = strVal(rawObj.uploadStartUrl, rawObj.upload_start_url);
    const pctx = strVal(rawObj.pctx, rawObj.clientPctx, rawObj.client_pctx);
    const authUserRaw = Number(rawObj.authUser ?? rawObj.authuser ?? 0);
    const authUser = Number.isFinite(authUserRaw) && authUserRaw > 0 ? Math.floor(authUserRaw) : 0;

    const credentials = {
        cookieHeader,
        ...(psid ? { psid } : {}),
        ...(psidts ? { psidts } : {}),
        ...(language ? { language } : {}),
        ...(atToken ? { at: atToken } : {}),
        ...(buildLabel ? { bl: buildLabel } : {}),
        ...(sessionId ? { fsid: sessionId } : {}),
        ...(pushId ? { pushId } : {}),
        ...(pctx ? { pctx } : {}),
        ...(authUser ? { authUser } : {}),
        ...(email ? { email } : {}),
        ...(endpointRaw ? { endpoint: endpointRaw } : {}),
        ...(rotateUrlRaw ? { rotateUrl: rotateUrlRaw } : {}),
        ...(uploadUrlRaw ? { uploadUrl: uploadUrlRaw } : {}),
        ...(uploadStartUrlRaw ? { uploadStartUrl: uploadStartUrlRaw } : {}),
        ...(Number(rawObj.lastInitAt) > 0 ? { lastInitAt: Number(rawObj.lastInitAt) } : {}),
        ...(Number(rawObj.lastRotateAt) > 0 ? { lastRotateAt: Number(rawObj.lastRotateAt) } : {}),
        ...(Number(rawObj.lastRotateAttemptAt) > 0 ? { lastRotateAttemptAt: Number(rawObj.lastRotateAttemptAt) } : {}),
        ...(Number(rawObj.lastRotateOkAt) > 0 ? { lastRotateOkAt: Number(rawObj.lastRotateOkAt) } : {}),
        ...(Number(rawObj.rotateBackoffUntil) > 0 ? { rotateBackoffUntil: Number(rawObj.rotateBackoffUntil) } : {}),
        ...(Number(rawObj._tier) ? { _tier: Number(rawObj._tier) } : {}),
        ...(Number(rawObj._tierAt) > 0 ? { _tierAt: Number(rawObj._tierAt) } : {}),
        ...(rawObj._discoveredModels && typeof rawObj._discoveredModels === 'object' ? { _discoveredModels: rawObj._discoveredModels } : {}),
        ...(rawObj.modelHeaders && typeof rawObj.modelHeaders === 'object' ? { modelHeaders: rawObj.modelHeaders } : {}),
    };
    return { credentials, hasSession: Boolean(psid) };
}

export function buildGeminiWebTokenCredentials(input = {}) {
    const raw = input.sessionJson || input.credentialsJson || input.cookieHeader || input.cookies || input.cookie || input.raw || input.psid || '';
    const parsed = parseGeminiWebSessionInput(typeof raw === 'string' && raw.trim().startsWith('__Secure-1PSID=') ? { cookieHeader: raw } : raw);
    for (const [k, v] of Object.entries({
        language: input.language || input.hl,
        email: input.email,
        endpoint: input.endpoint || input.baseUrl,
        pushId: input.pushId,
    })) {
        if (typeof v === 'string' && v.trim() && (!parsed.credentials[k] || k === 'language')) parsed.credentials[k] = v.trim();
    }
    return { credentials: parsed.credentials, hasSession: parsed.hasSession, email: parsed.credentials.email || null };
}

// ───────────────────────── Endpoint / URL helpers ─────────────────────────

function isLocalTestHost(hostname) {
    return process.env.NODE_ENV === 'test' && (hostname === '127.0.0.1' || hostname === 'localhost');
}

const GEMINI_WEB_ALLOWED_HOSTS = new Set(['gemini.google.com', 'content-push.googleapis.com', 'push.clients6.google.com']);

/** Resolve the gemini.google.com origin (https-only outside tests; foreign hosts fail closed). */
export function resolveGeminiWebEndpoint(credentials = {}) {
    const raw = strVal(credentials.endpoint, credentials.baseUrl, credentials.base_url);
    if (!raw) return GEMINI_WEB_ORIGIN;
    try {
        const u = new URL(raw);
        if (isLocalTestHost(u.hostname)) return raw.replace(/\/+$/, '');
        if (u.protocol !== 'https:') return GEMINI_WEB_ORIGIN;
        if (!GEMINI_WEB_ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return GEMINI_WEB_ORIGIN;
        return raw.replace(/\/+$/, '');
    }
    catch {
        return GEMINI_WEB_ORIGIN;
    }
}

/** Resolve the accounts.google.com RotateCookies URL (test-local override only). */
export function resolveGeminiWebRotateUrl(credentials = {}) {
    const raw = strVal(credentials.rotateUrl, credentials.rotate_url);
    if (!raw) return GEMINI_WEB_ROTATE_URL;
    try {
        const u = new URL(raw);
        if (isLocalTestHost(u.hostname)) return raw;
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'accounts.google.com') return GEMINI_WEB_ROTATE_URL;
        return raw;
    }
    catch {
        return GEMINI_WEB_ROTATE_URL;
    }
}

/** Resolve the /u/N origin for multi-account cookies (authuser index); authuser 0 keeps the bare origin. */
export function geminiWebBaseForCreds(credentials = {}) {
    const endpoint = resolveGeminiWebEndpoint(credentials);
    const n = Number(credentials.authUser ?? credentials.authuser ?? 0);
    if (Number.isFinite(n) && n > 0) return `${endpoint}/u/${Math.floor(n)}`;
    return endpoint;
}

export function resolveGeminiWebInitUrl(credentials = {}) {
    return `${geminiWebBaseForCreds(credentials)}/app`;
}

export function resolveGeminiWebGenerateUrl(credentials = {}) {
    return `${geminiWebBaseForCreds(credentials)}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`;
}

export function resolveGeminiWebBatchExecUrl(credentials = {}) {
    return `${geminiWebBaseForCreds(credentials)}/_/BardChatUi/data/batchexecute`;
}

/** Resolve the two-step resumable upload start URL (push.clients6.google.com, ?authuser=N for non-default account). */
export function resolveGeminiWebUploadStartUrl(credentials = {}) {
    const raw = strVal(credentials.uploadStartUrl, credentials.upload_start_url);
    const n = Number(credentials.authUser ?? credentials.authuser ?? 0);
    let base = GEMINI_WEB_UPLOAD_START_URL;
    if (raw) {
        try {
            const u = new URL(raw);
            if (isLocalTestHost(u.hostname)) base = raw;
            else if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'push.clients6.google.com') base = raw;
        }
        catch {
            // keep default
        }
    }
    else {
        const uploadOverride = strVal(credentials.uploadUrl, credentials.upload_url);
        if (uploadOverride) {
            try {
                const u = new URL(uploadOverride);
                if (isLocalTestHost(u.hostname)) base = `${u.origin}/upload-start`;
            }
            catch {
                // keep default
            }
        }
    }
    if (Number.isFinite(n) && n > 0) return `${base}${base.includes('?') ? '&' : '?'}authuser=${Math.floor(n)}`;
    return base;
}

export function resolveGeminiWebUploadUrl(credentials = {}) {
    const raw = strVal(credentials.uploadUrl, credentials.upload_url);
    if (!raw) return GEMINI_WEB_UPLOAD_URL;
    try {
        const u = new URL(raw);
        if (isLocalTestHost(u.hostname)) return raw;
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'content-push.googleapis.com') return GEMINI_WEB_UPLOAD_URL;
        return raw;
    }
    catch {
        return GEMINI_WEB_UPLOAD_URL;
    }
}

// ───────────────────────── Frame parsing ─────────────────────────

/**
 * Incremental parser for Google's streaming frames: `)]}'` prefix (optional), then either a
 * length marker line (`<n>\n`) followed by a JSON array, or directly JSON frames. Google's
 * marker counts UTF-16 units of `\n<json>\n`; bracket-matching the JSON itself is immune to
 * marker convention drift and works across arbitrary chunk splits.
 */
export class GeminiWebFrameParser {
    constructor() {
        this.buffer = '';
        this.prefixChecked = false;
        this.scanIndex = 0;
        this.depth = 0;
        this.inString = false;
        this.escaped = false;
        this.frameStart = -1;
    }
    reset() {
        this.buffer = '';
        this.prefixChecked = false;
        this._resetFrame();
    }
    _resetFrame() {
        this.scanIndex = 0;
        this.depth = 0;
        this.inString = false;
        this.escaped = false;
        this.frameStart = -1;
    }
    _stripPrefix() {
        if (this.prefixChecked) return;
        const prefix = ")]}'";
        if (this.buffer.length < prefix.length && prefix.startsWith(this.buffer)) return;
        if (this.buffer.startsWith(prefix)) this.buffer = this.buffer.slice(prefix.length);
        this.prefixChecked = true;
    }
    _skipLeading() {
        // Strip whitespace and optional length-marker lines before the next JSON frame.
        while (true) {
            let i = 0;
            while (i < this.buffer.length && /\s/.test(this.buffer[i])) i++;
            if (i > 0) {
                this.buffer = this.buffer.slice(i);
                this._resetFrame();
            }
            const m = /^(\d+)\n/.exec(this.buffer);
            if (m) {
                this.buffer = this.buffer.slice(m[1].length);
                this._resetFrame();
                continue;
            }
            // Partial digits at the very end could become a marker once more text arrives.
            if (/^\d+$/.test(this.buffer)) return false;
            return true;
        }
    }
    feed(content) {
        if (content) this.buffer += content;
        this._stripPrefix();
        if (!this._skipLeading()) return [];
        const out = [];
        while (this.buffer.length > 0) {
            if (this.frameStart < 0) {
                const ch = this.buffer[this.scanIndex];
                if (ch === undefined) break;
                if (ch !== '[' && ch !== '{') {
                    // Not JSON start: skip this char defensively.
                    this.buffer = this.buffer.slice(this.scanIndex + 1);
                    this._resetFrame();
                    if (!this._skipLeading()) break;
                    continue;
                }
                this.frameStart = this.scanIndex;
                this.depth = 0;
                this.inString = false;
                this.escaped = false;
            }
            let idx = this.scanIndex;
            let completed = false;
            for (; idx < this.buffer.length; idx++) {
                const ch = this.buffer[idx];
                if (this.escaped) {
                    this.escaped = false;
                    continue;
                }
                if (this.inString) {
                    if (ch === '\\') this.escaped = true;
                    else if (ch === '"') this.inString = false;
                    continue;
                }
                if (ch === '"') {
                    this.inString = true;
                }
                else if (ch === '[' || ch === '{') {
                    this.depth++;
                }
                else if (ch === ']' || ch === '}') {
                    this.depth--;
                    if (this.depth === 0) {
                        idx++;
                        completed = true;
                        break;
                    }
                }
            }
            this.scanIndex = idx;
            if (!completed) break;
            const chunk = this.buffer.slice(this.frameStart, idx);
            this.buffer = this.buffer.slice(idx);
            this._resetFrame();
            try {
                const parsed = JSON.parse(chunk);
                if (Array.isArray(parsed)) out.push(...parsed);
                else out.push(parsed);
            }
            catch {
                // skip malformed frame
            }
            if (!this._skipLeading()) break;
        }
        return out;
    }
    flush() {
        return this.feed('');
    }
}

/** Parse a complete (non-stream) batchexecute / frame response into flat items. */
export function parseGeminiWebResponseItems(text) {
    const content = String(text || '').replace(/^\)\]\}'/, '').trim();
    if (!content) return [];
    const parser = new GeminiWebFrameParser();
    const items = parser.feed(content);
    items.push(...parser.flush());
    if (items.length > 0) return items;
    try {
        const parsed = JSON.parse(content);
        return Array.isArray(parsed) ? parsed : [parsed];
    }
    catch {
        // NDJSON fallback
    }
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const collected = [];
    for (const line of lines) {
        try {
            const parsed = JSON.parse(line);
            if (Array.isArray(parsed)) collected.push(...parsed);
            else collected.push(parsed);
        }
        catch {
            // ignore non-json line
        }
    }
    return collected;
}

/** Extract RPC payload bodies for a target RPC id from a batchexecute response. */
export function extractGeminiWebRpcResults(responseText, targetId) {
    const items = parseGeminiWebResponseItems(responseText);
    const out = [];
    let rejected = false;
    for (const part of items) {
        if (!Array.isArray(part)) continue;
        if (targetId && part[1] !== targetId) continue;
        const rejectCode = part?.[5]?.[0];
        if (rejectCode === 7) {
            rejected = true;
            break;
        }
        const bodyStr = part[2];
        if (typeof bodyStr === 'string' && bodyStr) {
            try {
                out.push(JSON.parse(bodyStr));
            }
            catch {
                // skip
            }
        }
        else if (bodyStr && typeof bodyStr === 'object') {
            out.push(bodyStr);
        }
    }
    return { results: out, rejected };
}

// ───────────────────────── Init / access token ─────────────────────────

const INIT_PATTERNS = {
    at: /"SNlM0e":\s*"(.*?)"/,
    bl: /"cfb2h":\s*"(.*?)"/,
    fsid: /"FdrFJe":\s*"(.*?)"/,
    language: /"TuX5cc":\s*"(.*?)"/,
    pushId: /"qKIAYe":\s*"(.*?)"/,
};

/** Extract init tokens (SNlM0e / cfb2h / FdrFJe / TuX5cc / qKIAYe) from the /app HTML. */
export function extractGeminiWebInitTokens(html) {
    const text = String(html || '');
    if (!text) return null;
    const out = {};
    let any = false;
    for (const [k, re] of Object.entries(INIT_PATTERNS)) {
        const m = re.exec(text);
        if (m) {
            out[k] = m[1];
            any = true;
        }
    }
    return any ? out : null;
}

const PCTX_RE = /"Ylro7b":\s*"(.*?)"/;

export function extractGeminiWebPctx(html) {
    const m = PCTX_RE.exec(String(html || ''));
    return m ? m[1] : '';
}

/** Detect an upstream XSRF-token rejection (HTTP 400 with `"xsrf"` error payload). */
export function isGeminiWebXsrfError(status, body) {
    if (Number(status) !== 400) return false;
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return /"xsrf"/i.test(text) || /xsrf/i.test(text.slice(0, 2048));
}

function appPageHeaders(cookieHeader) {
    const headers = {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'User-Agent': buildGeminiWebUserAgent(),
    };
    if (cookieHeader) {
        headers.Cookie = cookieHeader;
        const auth = buildGeminiWebSapisidHash(cookieHeader);
        if (auth) headers.Authorization = auth;
    }
    return headers;
}

function describeAppRedirect(location, status, cookieHeader) {
    let loc = '';
    try {
        const u = new URL(location);
        loc = `${u.host}${u.pathname}`;
    }
    catch {
        loc = String(location || '');
    }
    const cookie = String(cookieHeader || '');
    if (loc.startsWith('accounts.google.com') && cookie && !extractCookieValue(cookie, 'OSID')) {
        return `Gemini Web 初始化被重定向到登录页 (HTTP ${status} → ${loc})：Cookie 缺少 OSID，建议用浏览器登录 gemini.google.com 后导出完整 Cookie`;
    }
    if (loc.startsWith('www.google.com/sorry')) {
        return `Gemini Web 初始化被 Google 风控拦截 (HTTP ${status} → ${loc})，请更换出口代理或稍后重试`;
    }
    return loc ? `Gemini Web 初始化失败 (HTTP ${status} → ${loc})` : `Gemini Web 初始化失败 (HTTP ${status})`;
}

/**
 * Fetch /app and extract session tokens. Returns `{ tokens, setCookie, cookieHeader }`; throws on non-2xx.
 * Note: /app response headers are ~30KB — the transport must support maxHeaderSize >= 64KB.
 */
export async function initGeminiWebSession(transport, account, credentials = {}) {
    const cookieHeader = normalizeGeminiWebCookieString(credentials.cookieHeader || credentials.cookies || '');
    const url = resolveGeminiWebInitUrl(credentials);
    const res = await transport.requestJson(account, {
        method: 'GET',
        url,
        headers: appPageHeaders(cookieHeader),
        maxHeaderSize: 131072,
        timeoutMs: 30_000,
    });
    if (res.status === 429) {
        const err = new Error('Gemini Web 初始化被限流 (HTTP 429)，请更换代理或稍后重试');
        err.status = 429;
        throw err;
    }
    if (res.status >= 300 && res.status < 400) {
        const headerLoc = res.headers?.location || res.headers?.Location || '';
        const err = new Error(describeAppRedirect(headerLoc, res.status, cookieHeader));
        err.status = err.message.includes('登录页') || err.message.includes('风控') ? 403 : 302;
        err.redirect = true;
        throw err;
    }
    if (res.status < 200 || res.status >= 300) {
        const err = new Error(`Gemini Web 初始化失败 (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
    }
    const tokens = extractGeminiWebInitTokens(res.rawText);
    if (!tokens) {
        const err = new Error('Gemini Web 初始化响应未包含会话令牌（Cookie 可能已失效或页面结构变更）');
        err.status = cookieHeader ? 401 : 502;
        throw err;
    }
    // A signed-in session always yields an SNlM0e access token; its absence means Google served the
    // unauthenticated page (expired/revoked cookie) even though HTTP was 200.
    if (cookieHeader && !tokens.at) {
        const err = new Error('Gemini Web Cookie 已失效或未登录（/app 未返回 SNlM0e 访问令牌），请重新登录并更新 Cookie');
        err.status = 401;
        throw err;
    }
    if (tokens.bl && !GEMINI_WEB_BL_RE.test(tokens.bl)) {
        delete tokens.bl;
    }
    const pctx = extractGeminiWebPctx(res.rawText);
    const absorbed = absorbGeminiWebSetCookies(cookieHeader, res.headers?.['set-cookie']);
    return {
        tokens,
        pctx,
        setCookie: res.headers?.['set-cookie'],
        cookieHeader: absorbed?.cookieHeader || cookieHeader,
    };
}

/** Parse the seconds to wait from a RotateCookies 429 payload (`[["identity.hfcr",600],...]`). */
export function parseGeminiWebRotateRetryAfterMs(body) {
    const m = /"identity\.hfcr"\s*,\s*([0-9]+)/.exec(typeof body === 'string' ? body : JSON.stringify(body ?? ''));
    if (m) {
        const sec = Number(m[1]);
        if (Number.isFinite(sec) && sec >= 60 && sec <= 3600) return sec * 1000;
    }
    return 10 * 60_000;
}

/**
 * Rotate __Secure-1PSIDTS via accounts.google.com/RotateCookies.
 * Uses the sentinel payload `[000,"-0000000000000000000"]` (invalid strict JSON, intentional) and sends
 * only `__Secure-1PSID`/`__Secure-1PSIDTS` — extra cookies (Chrome DBSC etc.) cause HTTP 401.
 * Returns `{ cookieHeader, psidts }` or null when nothing changed; throws on 401/403/429.
 */
export async function rotateGeminiWebCookies(transport, account, credentials = {}) {
    const cookieHeader = normalizeGeminiWebCookieString(credentials.cookieHeader || credentials.cookies || '');
    if (!extractCookieValue(cookieHeader, '__Secure-1PSID')) return null;
    const subset = geminiWebCookieSubset(cookieHeader, ['__Secure-1PSID', '__Secure-1PSIDTS']);
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: resolveGeminiWebRotateUrl(credentials),
        headers: {
            Accept: '*/*',
            'Content-Type': 'application/json',
            Origin: 'https://accounts.google.com',
            Referer: 'https://accounts.google.com/RotateCookiesPage?og_pid=658&rot=3&origin=https%3A%2F%2Fgemini.google.com&exp_id=0',
            'Cache-Control': 'no-cache',
            Pragma: 'no-cache',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            'User-Agent': buildGeminiWebUserAgent(),
            Cookie: subset || cookieHeader,
        },
        body: '[000,"-0000000000000000000"]',
        timeoutMs: 20_000,
    });
    if (res.status === 401 || res.status === 403) {
        const err = new Error(`Gemini Web Cookie 已失效 (RotateCookies ${res.status})，请重新登录并更新 Cookie`);
        err.status = 401;
        throw err;
    }
    if (res.status === 429) {
        const err = new Error('Gemini Web Cookie 轮换被限流 (RotateCookies 429)，稍后自动重试');
        err.status = 429;
        err.retryAfterMs = parseGeminiWebRotateRetryAfterMs(res.rawText);
        throw err;
    }
    if (res.status < 200 || res.status >= 300) return null;
    const setCookies = res.headers?.['set-cookie'];
    if (!setCookies) return null;
    const absorbed = absorbGeminiWebSetCookies(cookieHeader, setCookies);
    if (!absorbed) return null;
    const nextPsidts = extractCookieValue(absorbed.cookieHeader, '__Secure-1PSIDTS');
    const prevPsidts = extractCookieValue(cookieHeader, '__Secure-1PSIDTS');
    if (!nextPsidts || nextPsidts === prevPsidts) return null;
    return { cookieHeader: absorbed.cookieHeader, psidts: nextPsidts };
}

const ROTATE_INTERVAL_MS = 10 * 60_000;

/** Ensure session tokens (at/bl/fsid) are present and reasonably fresh; returns updated credentials or null. */
export async function ensureGeminiWebReady(transport, account, opts = {}) {
    const creds = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
    if (!creds.cookieHeader) {
        throw new Error('Gemini Web 账号缺少 Cookie（需包含 __Secure-1PSID），请粘贴 Cookie 或重新登录');
    }
    const now = Date.now();
    const lastInit = Number(creds.lastInitAt || 0);
    const ttlMs = Number(opts.initTtlMs || 20 * 60_000);
    let next = { ...creds };
    let changed = false;

    // Opportunistically rotate __Secure-1PSIDTS once its ~10-minute lifetime is close (best-effort).
    const lastRotateAttempt = Number(next.lastRotateAttemptAt || next.lastRotateAt || 0);
    const rotateBackoffUntil = Number(next.rotateBackoffUntil || 0);
    const minIntervalMs = Number(opts.minRotateIntervalMs || GEMINI_WEB_ROTATE_MIN_INTERVAL_MS);
    const dueRotate = now - lastRotateAttempt >= ROTATE_INTERVAL_MS;
    if (next.cookieHeader && dueRotate && now >= rotateBackoffUntil && now - lastRotateAttempt >= minIntervalMs) {
        try {
            const rotated = await rotateGeminiWebCookies(transport, account, next);
            if (rotated) {
                next.cookieHeader = rotated.cookieHeader;
                next.psidts = rotated.psidts;
                next.lastRotateOkAt = now;
                delete next.rotateBackoffUntil;
                changed = true;
            }
            next.lastRotateAt = now;
            next.lastRotateAttemptAt = now;
            changed = true;
        }
        catch (err) {
            if (err?.status === 401) throw err;
            next.lastRotateAttemptAt = now;
            next.lastRotateAt = now;
            if (err?.status === 429) {
                next.rotateBackoffUntil = now + Math.max(Number(err.retryAfterMs) || 10 * 60_000, GEMINI_WEB_ROTATE_MIN_INTERVAL_MS);
            }
            changed = true;
            // best effort: keep existing cookie
        }
    }

    const hasTokens = Boolean(next.at && next.bl && next.fsid);
    const stale = !lastInit || now - lastInit > ttlMs;
    if (!hasTokens || stale) {
        const init = await initGeminiWebSession(transport, account, next);
        const absorbed = absorbGeminiWebSetCookies(next.cookieHeader, init.setCookie);
        next = {
            ...next,
            cookieHeader: absorbed?.cookieHeader || init.cookieHeader || next.cookieHeader,
            at: init.tokens.at || next.at || '',
            bl: init.tokens.bl || next.bl || '',
            fsid: init.tokens.fsid || next.fsid || '',
            language: init.tokens.language && SAFE_LANGUAGE_RE.test(init.tokens.language) ? init.tokens.language : (next.language || GEMINI_WEB_DEFAULT_LANGUAGE),
            pushId: init.tokens.pushId || next.pushId || GEMINI_WEB_DEFAULT_PUSH_ID,
            ...(init.pctx ? { pctx: init.pctx } : {}),
            lastInitAt: now,
        };
        const psid = extractCookieValue(next.cookieHeader, '__Secure-1PSID');
        const psidts = extractCookieValue(next.cookieHeader, '__Secure-1PSIDTS');
        if (psid) next.psid = psid;
        if (psidts) next.psidts = psidts;
        changed = true;
    }
    return changed ? next : null;
}

/** Full credential refresh (used by scheduler / 401 retry): rotate cookies + re-init tokens. */
export async function refreshGeminiWebCredentials(transport, account) {
    const creds = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
    if (!creds.cookieHeader || !extractCookieValue(creds.cookieHeader, '__Secure-1PSID')) {
        throw new Error('Gemini Web 账号缺少 __Secure-1PSID Cookie，无法续期，请重新登录');
    }
    let next = { ...creds };
    const now = Date.now();
    try {
        const rotated = await rotateGeminiWebCookies(transport, account, next);
        if (rotated) {
            next.cookieHeader = rotated.cookieHeader;
            next.psidts = rotated.psidts;
            next.lastRotateOkAt = now;
        }
        next.lastRotateAt = now;
        next.lastRotateAttemptAt = now;
        delete next.rotateBackoffUntil;
    }
    catch (err) {
        if (err?.status === 401) throw err;
        next.lastRotateAttemptAt = now;
        if (err?.status === 429) {
            next.rotateBackoffUntil = now + Math.max(Number(err.retryAfterMs) || 10 * 60_000, GEMINI_WEB_ROTATE_MIN_INTERVAL_MS);
        }
    }
    const init = await initGeminiWebSession(transport, account, next);
    const absorbed = absorbGeminiWebSetCookies(next.cookieHeader, init.setCookie);
    const finalCookie = absorbed?.cookieHeader || init.cookieHeader || next.cookieHeader;
    const psid = extractCookieValue(finalCookie, '__Secure-1PSID');
    const psidts = extractCookieValue(finalCookie, '__Secure-1PSIDTS');
    next = {
        ...next,
        cookieHeader: finalCookie,
        at: init.tokens.at || '',
        bl: init.tokens.bl || '',
        fsid: init.tokens.fsid || '',
        language: init.tokens.language && SAFE_LANGUAGE_RE.test(init.tokens.language) ? init.tokens.language : (next.language || GEMINI_WEB_DEFAULT_LANGUAGE),
        pushId: init.tokens.pushId || next.pushId || GEMINI_WEB_DEFAULT_PUSH_ID,
        ...(init.pctx ? { pctx: init.pctx } : {}),
        lastInitAt: Date.now(),
        ...(psid ? { psid } : {}),
        ...(psidts ? { psidts } : {}),
    };
    return { credentials: next };
}

// ───────────────────────── Batchexecute / RPCs ─────────────────────────

export function buildGeminiWebSessionId(credentials = {}) {
    return String(credentials.sessionId || credentials.session_id || '').trim().toUpperCase() || crypto.randomUUID().toUpperCase();
}

export function nextGeminiWebReqId(credentials = {}) {
    const base = Number(credentials.reqId || credentials._reqid || 0);
    if (base > 0) return base + 100000;
    return 10000 + crypto.randomInt(0, 89999);
}

export async function geminiWebBatchExecute(transport, account, credentials, payloads, opts = {}) {
    const creds = credentials || {};
    const cookieHeader = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
    const language = SAFE_LANGUAGE_RE.test(String(creds.language || '')) ? creds.language : GEMINI_WEB_DEFAULT_LANGUAGE;
    const reqid = Number(opts.reqid || nextGeminiWebReqId(creds));
    const sourcePath = opts.sourcePath || '/app';
    const params = new URLSearchParams({
        rpcids: payloads.map((p) => p.rpcid).join(','),
        hl: language,
        _reqid: String(reqid),
        rt: 'c',
        'source-path': sourcePath,
    });
    if (creds.bl) params.set('bl', creds.bl);
    if (creds.fsid) params.set('f.sid', creds.fsid);
    const authUser = Number(creds.authUser ?? creds.authuser ?? 0);
    const headers = {
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Origin: GEMINI_WEB_ORIGIN,
        Referer: `${Number.isFinite(authUser) && authUser > 0 ? `${resolveGeminiWebEndpoint(creds)}/u/${Math.floor(authUser)}` : GEMINI_WEB_ORIGIN}/app`,
        'X-Same-Domain': '1',
        'X-Goog-AuthUser': String(Number.isFinite(authUser) && authUser > 0 ? Math.floor(authUser) : 0),
        'User-Agent': buildGeminiWebUserAgent(),
        [GEMINI_WEB_MODEL_HEADER_KEY]: `[1,null,null,null,null,null,null,null,[4,5,6,8],null,null,null,null,null,null,null,${JSON.stringify(buildGeminiWebSessionId(creds))}]`,
        'x-goog-ext-73010989-jspb': '[0]',
        'x-goog-ext-73010990-jspb': '[0,0,0]',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };
    const auth = cookieHeader ? buildGeminiWebSapisidHash(cookieHeader) : '';
    if (auth) headers.Authorization = auth;
    const fReq = JSON.stringify([payloads.map((p) => [p.rpcid, p.payload, null, p.identifier || 'generic'])]);
    const body = new URLSearchParams({ at: creds.at || '', 'f.req': fReq }).toString();
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: `${resolveGeminiWebBatchExecUrl(creds)}?${params.toString()}`,
        headers,
        body,
        timeoutMs: opts.timeoutMs || 30_000,
    });
    const absorbed = absorbGeminiWebSetCookies(cookieHeader, res.headers?.['set-cookie']);
    return { res, reqid: reqid + 100000, cookieHeader: absorbed?.cookieHeader || null };
}

/** Fetch GetUserStatus RPC → account status + available models. */
export async function fetchGeminiWebUserStatus(transport, account, credentials, opts = {}) {
    const { res, reqid, cookieHeader } = await geminiWebBatchExecute(transport, account, credentials, [
        { rpcid: GEMINI_WEB_RPC.GET_USER_STATUS, payload: '[]' },
    ], opts);
    if (res.status === 401) {
        const err = new Error('Gemini Web 会话未认证 (HTTP 401)，请重新登录');
        err.status = 401;
        throw err;
    }
    if (res.status < 200 || res.status >= 300) {
        const err = new Error(`Gemini Web GetUserStatus 失败 (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
    }
    const { results, rejected } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.GET_USER_STATUS);
    const body = results[0];
    if (!body) {
        return { statusCode: rejected ? 1016 : 1000, models: [], rejected, reqid, raw: null, cookieHeader: cookieHeader || null };
    }
    const statusCode = Number(body[14] ?? 1000) || 1000;
    const models = [];
    const list = Array.isArray(body[15]) ? body[15] : [];
    const tierFlags = Array.isArray(body[16]) ? body[16] : [];
    const capabilityFlags = Array.isArray(body[17]) ? body[17] : [];
    const { capacity, capacityField } = computeGeminiWebCapacity(tierFlags, capabilityFlags);
    let parsedAny = false;
    for (const m of list) {
        const model = parseGeminiWebAvailableModel(m, {
            capacity,
            capacityField,
            unavailable: statusCode === 1016 && parsedAny,
        });
        if (model) {
            models.push(model);
            parsedAny = true;
        }
    }
    return { statusCode, models, rejected, reqid, raw: body, cookieHeader: cookieHeader || null };
}

export function computeGeminiWebCapacity(tierFlags = [], capabilityFlags = []) {
    if (tierFlags.includes(21)) return { capacity: 1, capacityField: 13 };
    if (tierFlags.includes(22)) return { capacity: 2, capacityField: 13 };
    if (capabilityFlags.includes(115)) return { capacity: 4, capacityField: 12 };
    if (tierFlags.includes(16) || capabilityFlags.includes(106)) return { capacity: 3, capacityField: 12 };
    if (tierFlags.includes(8) || capabilityFlags.includes(19)) return { capacity: 2, capacityField: 12 };
    return { capacity: 1, capacityField: 12 };
}

function nestedValue(data, path, fallback = null) {
    let cur = data;
    for (const key of path) {
        if (Array.isArray(cur) && typeof key === 'number') {
            if (key < 0 || key >= cur.length) return fallback;
            cur = cur[key];
        }
        else if (cur && typeof cur === 'object' && typeof key === 'string' && key in cur) {
            cur = cur[key];
        }
        else {
            return fallback;
        }
        if (cur === null || cur === undefined) return fallback;
    }
    return cur === null || cur === undefined ? fallback : cur;
}

/**
 * Build the model header trio. `opts.mode` / `opts.think` fill header slots 14/15 (the server
 * actually reads the header, not inner[79]/inner[80]); `opts.uuid` fills slot 16 with a
 * *separate* UUID from inner[59]. `opts.minimal` emits the anonymous `[1,null,null,null,"<hex>"]`
 * form used on RPC calls that do not select a model.
 */
export function buildGeminiWebModelHeader(modelId, capacityTail, modelNumber, opts = {}) {
    const hex = String(modelId || '');
    let headerValue;
    if (opts.minimal) {
        headerValue = hex ? `[1,null,null,null,"${hex}"]` : `[1,null,null,null,"",null,null,0,[4,5,6,8],null,null,1]`;
    }
    else if (opts.uuid) {
        const mode = Number(opts.mode) || Number(modelNumber) || 1;
        const think = Number(opts.think) || 1;
        headerValue = `[1,null,null,null,"${hex}",null,null,0,[4,5,6,8],null,null,${String(capacityTail ?? 1)},null,null,${mode},${think},"${opts.uuid}"]`;
    }
    else {
        headerValue = `[1,null,null,null,"${hex}",null,null,0,[4,5,6,8],null,null,${String(capacityTail ?? 1)}, null,null,${Number(modelNumber) || 1}]`;
    }
    return {
        [GEMINI_WEB_MODEL_HEADER_KEY]: headerValue,
        'x-goog-ext-73010989-jspb': '[0]',
        'x-goog-ext-73010990-jspb': '[0,0,0]',
    };
}

/** Parse one model entry from GetUserStatus `[15]` into the pod catalog shape. */
export function parseGeminiWebAvailableModel(modelData, opts = {}) {
    if (!Array.isArray(modelData) || modelData.length === 0) return null;
    const modelId = typeof modelData[0] === 'string' ? modelData[0].trim() : '';
    if (!modelId) return null;
    const categoryName = String(nestedValue(modelData, [1], '') || nestedValue(modelData, [10], '') || '').trim();
    const displayName = String(nestedValue(modelData, [11], '') || nestedValue(modelData, [19], '') || nestedValue(modelData, [1], '') || modelId).trim();
    const description = String(nestedValue(modelData, [12], '') || nestedValue(modelData, [2], '') || '').trim();
    const rawNumber = nestedValue(modelData, [17], null);
    let modelNumber = 1;
    if (typeof rawNumber === 'number' && Number.isFinite(rawNumber)) modelNumber = rawNumber;
    else {
        const secondary = nestedValue(modelData, [9], null);
        modelNumber = typeof secondary === 'number' && Number.isFinite(secondary) ? secondary : 1;
    }
    const capacity = Number.isFinite(Number(opts.capacity)) ? Number(opts.capacity) : 1;
    const capacityField = Number.isFinite(Number(opts.capacityField)) ? Number(opts.capacityField) : 12;
    const capacityTail = capacityField === 13 ? `null,${capacity}` : String(capacity);
    const catSlug = categoryName ? categoryName.toLowerCase().replace(/\s+/g, '-') : '';
    const dispSlug = displayName.toLowerCase().replace(/\s+/g, '-');
    const versionMatch = /(\d+)(?:\.\d+)?/.exec(displayName);
    const majorVer = versionMatch ? versionMatch[1] : '';
    const primaryName = catSlug ? `gemini-${catSlug}` : `gemini-${dispSlug || modelId}`;
    const aliasSet = new Set([modelId.toLowerCase(), primaryName, dispSlug, `gemini/${primaryName}`]);
    if (catSlug) {
        aliasSet.add(catSlug);
        aliasSet.add(`gemini-${catSlug}`);
        if (majorVer) aliasSet.add(`gemini-${majorVer}-${catSlug}`);
    }
    if (displayName) aliasSet.add(displayName.toLowerCase());
    return {
        modelId: primaryName,
        upstreamId: modelId,
        displayName: displayName || categoryName || modelId,
        description,
        aliases: [...aliasSet].filter(Boolean),
        modelIdHex: modelId,
        modelNumber,
        capacity,
        capacityField,
        isAvailable: !opts.unavailable,
        modelHeader: buildGeminiWebModelHeader(modelId, capacityTail, modelNumber),
    };
}

/** Resolve a requested model name against discovered models (id / alias / display name / fallback seeds). */
export function resolveGeminiWebModel(requestedModel, discovered = [], opts = {}) {
    const raw = String(requestedModel || '').trim();
    const target = raw.replace(/^gemini\//i, '').toLowerCase();
    const list = Array.isArray(discovered) ? discovered : [];
    const pick = (m) => ({
        modelId: m.modelId,
        upstreamId: m.upstreamId || m.modelIdHex,
        displayName: m.displayName || m.modelId,
        modelNumber: Number(m.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER,
        capacity: Number(m.capacity) || 1,
        capacityField: Number(m.capacityField) || 12,
        modelHeader: m.modelHeader || buildGeminiWebModelHeader(m.upstreamId || m.modelIdHex || GEMINI_WEB_DEFAULT_MODEL_ID, Number(m.capacityField) === 13 ? `null,${Number(m.capacity) || 1}` : String(Number(m.capacity) || 1), Number(m.modelNumber) || 1),
        isAvailable: m.isAvailable !== false,
    });
    if (list.length > 0) {
        const exact = list.find((m) => m.modelId?.toLowerCase() === target || m.upstreamId?.toLowerCase() === target || (m.aliases || []).some((a) => String(a).toLowerCase() === target));
        if (exact) return pick(exact);
        const byDisplay = list.find((m) => String(m.displayName || '').toLowerCase() === target);
        if (byDisplay) return pick(byDisplay);
        const norm = target.replace(/^gemini-(?:\d+(?:\.\d+)?-)?/, '');
        const fuzzy = list.find((m) => {
            const nm = String(m.modelId || '').toLowerCase().replace(/^gemini-(?:\d+(?:\.\d+)?-)?/, '');
            return nm === norm || nm.includes(norm) || norm.includes(nm);
        });
        if (fuzzy) return pick(fuzzy);
    }
    if (opts.allowDefault) return null;
    // Seed fallback: map common names onto known hex model ids.
    const seed = GEMINI_WEB_SEED_MODELS.find(([id, , , , aliases]) => id === target || (aliases || []).includes(target));
    if (seed) {
        const [modelId, displayName, hexId, modelNumber, aliases] = seed;
        return {
            modelId,
            upstreamId: hexId,
            displayName,
            modelNumber,
            capacity: 1,
            capacityField: 12,
            modelHeader: buildGeminiWebModelHeader(hexId, '1', modelNumber),
            isAvailable: true,
            aliases,
        };
    }
    // Unknown model name: if a hex-looking id was given use it, else let Google pick (default Auto header).
    if (/^[0-9a-f]{16}$/i.test(target)) {
        return {
            modelId: `gemini-${target}`,
            upstreamId: target,
            displayName: target,
            modelNumber: GEMINI_WEB_DEFAULT_MODEL_NUMBER,
            capacity: 1,
            capacityField: 12,
            modelHeader: buildGeminiWebModelHeader(target, '1', GEMINI_WEB_DEFAULT_MODEL_NUMBER),
            isAvailable: true,
        };
    }
    return null;
}

// ───────────────────────── Quota / usage ─────────────────────────

/** Tier marker returned by jSf9Qc for Google Workspace accounts (1007: no personal usage page). */
export const GEMINI_WEB_TIER_WORKSPACE = -1;

const USAGE_TIER_LABELS = { 1: 'FREE', 2: 'PRO', 3: 'ULTRA', 4: 'PLUS', 6: 'ULTRA' };
const QUOTA_WINDOW_LABELS = { 1: '5h', 2: 'weekly', 6: 'overage_credits' };

/**
 * Parse a jSf9Qc body: `[tierId, [[remaining, used_ratio, kind, [[resetSec, nanos]], null, null, capacity], ...], overageFlag]`.
 * kind 1 = 5h window, kind 2 = weekly window, kind 6 = overage AI credits (no reset window).
 */
export function parseGeminiWebUsageInfo(body) {
    if (!Array.isArray(body)) return { usage: null };
    const tierId = nestedValue(body, [0], null);
    const items = nestedValue(body, [1], []);
    const usage = {
        tierId,
        tierLabel: USAGE_TIER_LABELS[tierId] || null,
        useOverageAiCredits: nestedValue(body, [2], null),
        current_5h: null,
        weekly: null,
        ai_credits_remaining: undefined,
        overageCredits: null,
        buckets: [],
    };
    if (Array.isArray(items)) {
        for (const item of items) {
            const remaining = nestedValue(item, [0], null);
            const usedRatio = nestedValue(item, [1], null);
            const kind = nestedValue(item, [2], null);
            const resetTs = nestedValue(item, [3, 0, 0], null);
            const capacity = nestedValue(item, [6], null);
            const bucket = {
                kind,
                window: QUOTA_WINDOW_LABELS[kind] || 'unknown',
                remaining: typeof remaining === 'number' ? remaining : null,
                usedRatio: typeof usedRatio === 'number' ? usedRatio : null,
                capacity: typeof capacity === 'number' ? capacity : null,
                resetAt: typeof resetTs === 'number' && resetTs > 0 ? new Date(resetTs * 1000).toISOString() : null,
            };
            usage.buckets.push(bucket);
            if (kind === 6 || kind === 3) {
                // kind 6 = overage AI credits; metric 3 was the old gemini-webapi label for the same credit pool.
                usage.ai_credits_remaining = typeof remaining === 'number' ? remaining : 0;
                usage.overageCredits = bucket;
                continue;
            }
            const key = kind === 1 ? 'current_5h' : kind === 2 ? 'weekly' : null;
            if (!key) continue;
            usage[key] = {
                remainingCredits: remaining,
                usageLevel: usedRatio,
                usagePercentage: typeof usedRatio === 'number' ? Math.round(usedRatio * 100) : null,
                resetAt: bucket.resetAt,
                capacity: bucket.capacity,
            };
        }
    }
    return { usage };
}

/** Parse a jSf9Qc body's tier id; returns GEMINI_WEB_TIER_WORKSPACE (-1) for Workspace accounts (1007). */
export function parseGeminiWebTier(rawText) {
    if (hasGeminiWebBardErrorCode(rawText, 1007)) return GEMINI_WEB_TIER_WORKSPACE;
    const { results } = extractGeminiWebRpcResults(rawText, GEMINI_WEB_RPC.GET_USAGE_INFO);
    for (const body of results) {
        const tier = nestedValue(body, [0], null);
        if (typeof tier === 'number' && tier > 0) return tier;
    }
    return 0;
}

export async function fetchGeminiWebUsageInfo(transport, account, credentials, opts = {}) {
    const { res, cookieHeader } = await geminiWebBatchExecute(transport, account, credentials, [
        { rpcid: GEMINI_WEB_RPC.GET_USAGE_INFO, payload: '[]' },
    ], { ...opts, sourcePath: '/usage' });
    const absorb = cookieHeader ? { cookieHeader } : {};
    if (res.status < 200 || res.status >= 300) {
        return { usage: null, tier: 0, workspace: false, ...absorb };
    }
    if (hasGeminiWebBardErrorCode(res.rawText, 1007)) {
        return { usage: { tierId: GEMINI_WEB_TIER_WORKSPACE, tierLabel: 'WORKSPACE', workspace: true, buckets: [] }, tier: GEMINI_WEB_TIER_WORKSPACE, workspace: true, ...absorb };
    }
    const { results } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.GET_USAGE_INFO);
    const parsed = parseGeminiWebUsageInfo(results[0]);
    return { ...parsed, tier: Number(parsed.usage?.tierId) || 0, workspace: false, ...absorb };
}

/** CheckQuota RPC (aPya6c): extra feature quota / hard-block flag. */
export async function fetchGeminiWebExtraQuota(transport, account, credentials, opts = {}) {
    try {
        const { res } = await geminiWebBatchExecute(transport, account, credentials, [
            { rpcid: GEMINI_WEB_RPC.CHECK_QUOTA, payload: '[]' },
        ], opts);
        if (res.status < 200 || res.status >= 300) return { extra: null };
        const { results } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.CHECK_QUOTA);
        const body = results[0];
        if (!Array.isArray(body)) return { extra: null };
        const isBlocked = Boolean(nestedValue(body, [0], false));
        const usageLevel = nestedValue(body, [1], null);
        const resetTs = nestedValue(body, [2, 0], null);
        return {
            extra: {
                is_blocked: isBlocked,
                usage_level: usageLevel,
                usage_percentage: typeof usageLevel === 'number' ? Math.round(usageLevel * 10000) / 100 : null,
                reset_time: typeof resetTs === 'number' ? resetTs : null,
            },
        };
    }
    catch {
        return { extra: null };
    }
}

/** Abuse status RPC (GPRiHf): clean vs flagged account markers. */
export async function fetchGeminiWebAbuseStatus(transport, account, credentials, opts = {}) {
    try {
        const { res } = await geminiWebBatchExecute(transport, account, credentials, [
            { rpcid: GEMINI_WEB_RPC.GET_ABUSE_STATUS, payload: '[]' },
        ], opts);
        if (res.status < 200 || res.status >= 300) return { abuse: null };
        const { results } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.GET_ABUSE_STATUS);
        const body = results[0];
        const abuseInfo = Array.isArray(body) ? nestedValue(body, [1], null) : null;
        if (!abuseInfo || (Array.isArray(abuseInfo) && abuseInfo.length === 0)) {
            return { abuse: { is_clean: true, status_code: null, signal: null } };
        }
        const rawStatus = nestedValue(abuseInfo, [1], null);
        const signal = nestedValue(abuseInfo, [3, 1], null);
        const numeric = Number(rawStatus);
        return {
            abuse: {
                is_clean: false,
                status_code: Number.isFinite(numeric) && rawStatus !== null ? Math.floor(numeric / 1_000_000) : null,
                signal,
            },
        };
    }
    catch {
        return { abuse: null };
    }
}

export async function fetchGeminiWebQuota(transport, account, credentials, opts = {}) {
    const creds = credentials || {};
    const flash = opts.flash !== false;
    const advanced = opts.advanced !== false;
    const targets = [];
    if (flash) targets.push({ key: 'flash', payload: GEMINI_WEB_QUOTA_PAYLOADS.flash });
    if (advanced) targets.push({ key: 'pro', payload: GEMINI_WEB_QUOTA_PAYLOADS.pro });
    const quotas = {};
    for (const t of targets) {
        try {
            const { res } = await geminiWebBatchExecute(transport, account, creds, [
                { rpcid: GEMINI_WEB_RPC.CHECK_GEMINI_QUOTA, payload: t.payload },
            ], opts);
            if (res.status < 200 || res.status >= 300) continue;
            const { results } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.CHECK_GEMINI_QUOTA);
            for (const body of results) {
                const items = nestedValue(body, [0], []);
                if (!Array.isArray(items)) continue;
                for (const item of items) {
                    const idList = nestedValue(item, [0], []);
                    const actionId = nestedValue(item, [0, 1], null);
                    const usageLevel = nestedValue(item, [2], null);
                    const resetTs = nestedValue(item, [3, 0], null);
                    const total = nestedValue(item, [4], null);
                    const remaining = nestedValue(item, [5], null);
                    const quotaId = Array.isArray(idList) ? idList.join('-') : String(idList ?? '');
                    const labels = { 4: 'Gemini Pro', 11: 'Gemini Flash', 15: 'Gemini Flash Thinking' };
                    quotas[quotaId || `${t.key}-${actionId ?? 0}`] = {
                        quotaId,
                        label: labels[actionId] || `Gemini ${t.key === 'pro' ? 'Pro' : 'Flash'}`,
                        usagePercentage: typeof usageLevel === 'number' ? usageLevel : null,
                        resetTime: typeof resetTs === 'number' ? resetTs : null,
                        total: typeof total === 'number' ? total : null,
                        remaining: typeof remaining === 'number' ? remaining : null,
                    };
                }
            }
        }
        catch {
            // quota is best-effort
        }
    }
    return { quotas };
}

export function buildGeminiWebQuotaUpdate(usageInfo, quotas, planName = '') {
    const packages = [];
    let minRemain = null;
    const pushPkg = (name, remain, total, expiryAt) => {
        if (!Number.isFinite(remain)) return;
        minRemain = minRemain == null ? remain : Math.min(minRemain, remain);
        packages.push({ name, remain, total, ...(expiryAt ? { expiryAt } : {}) });
    };
    if (usageInfo?.workspace || usageInfo?.tierId === GEMINI_WEB_TIER_WORKSPACE) {
        return {
            planName: `Gemini Web · ${planName || 'WORKSPACE'}`,
            remainKnown: false,
            remain: null,
            total: null,
            used: null,
            packages: [],
        };
    }
    if (usageInfo) {
        for (const [key, label] of [['current_5h', '5h 窗口'], ['weekly', '每周窗口']]) {
            const w = usageInfo[key];
            if (w && typeof w.usagePercentage === 'number') {
                pushPkg(`${label}${usageInfo.tierLabel ? ` · ${usageInfo.tierLabel}` : ''}`, Math.max(0, 100 - w.usagePercentage), 100, w.resetAt ? Date.parse(w.resetAt) || undefined : undefined);
            }
        }
        const credits = usageInfo.overageCredits;
        if (credits && typeof credits.remaining === 'number') {
            // Overage AI credits are an absolute balance (not a percentage window); expose as its own package.
            const cap = typeof credits.capacity === 'number' && credits.capacity > 0 ? credits.capacity : null;
            const remainPct = cap ? Math.max(0, Math.round((credits.remaining / cap) * 100)) : 100;
            pushPkg(`AI Credits${usageInfo.tierLabel ? ` · ${usageInfo.tierLabel}` : ''}`, remainPct, 100);
        }
        else if (typeof usageInfo.ai_credits_remaining === 'number') {
            pushPkg(`AI Credits${usageInfo.tierLabel ? ` · ${usageInfo.tierLabel}` : ''}`, 100, 100);
        }
    }
    for (const q of Object.values(quotas || {})) {
        if (!q || typeof q.usagePercentage !== 'number') continue;
        pushPkg(q.label || q.quotaId || 'Gemini', Math.max(0, Math.round(100 - q.usagePercentage)), 100, q.resetTime ? q.resetTime * 1000 : undefined);
    }
    const remain = minRemain == null ? null : Math.round(minRemain);
    const tierName = usageInfo?.tierLabel || planName || 'Gemini Web';
    return {
        planName: `Gemini Web · ${tierName}`,
        remainKnown: remain != null,
        remain,
        total: remain != null ? 100 : null,
        used: remain != null ? 100 - remain : null,
        packages,
    };
}

// ───────────────────────── Chat request building ─────────────────────────

function extractMessageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((p) => {
                if (typeof p === 'string') return p;
                if (p?.type === 'text' && typeof p.text === 'string') return p.text;
                if (p?.type === 'input_text' && typeof p.text === 'string') return p.text;
                if (p?.type === 'image_url' || p?.type === 'input_image') return '[image omitted]';
                if (p?.type === 'file' || p?.type === 'input_file') return '[file omitted]';
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

export function flattenGeminiWebMessages(messages = [], maxChars = 24_000) {
    const normalized = Array.isArray(messages) ? messages : [];
    if (normalized.length === 0) return '';
    if (normalized.length === 1 && String(normalized[0]?.role || '').toLowerCase() === 'user' && !normalized[0]?.tool_calls?.length) {
        return extractMessageText(normalized[0].content);
    }
    const parts = [];
    for (const m of normalized) {
        const role = String(m?.role || 'user').toLowerCase();
        const tag = role === 'system' || role === 'developer' ? '[系统指令]'
            : role === 'assistant' ? '[助手]'
                : role === 'tool' ? `[工具返回${m.name ? ` name=${m.name}` : ''}${m.tool_call_id ? ` id=${m.tool_call_id}` : ''}]`
                    : '[用户]';
        let body = extractMessageText(m?.content).trim();
        if (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0) {
            const callsText = m.tool_calls
                .map((tc) => JSON.stringify({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments }))
                .join('\n');
            body = body ? `${body}\n${callsText}` : callsText;
        }
        if (body) parts.push(`${tag}\n${body}`);
    }
    let joined = parts.join('\n\n');
    if (joined.length > maxChars) {
        const firstSys = parts[0]?.startsWith('[系统指令]') ? `${parts[0].slice(0, Math.floor(maxChars * 0.25))}\n\n[...早期历史已压缩...]\n\n` : '';
        const tailBudget = Math.max(2000, maxChars - firstSys.length);
        joined = firstSys + joined.slice(-tailBudget);
    }
    return joined;
}

/** Build tool-use instructions embedded in the prompt (Gemini web has no function-calling API). */
export function buildGeminiWebToolTurn(body = {}) {
    const rawTc = body.tool_choice;
    const isTcNone = rawTc === 'none' || (rawTc && typeof rawTc === 'object' && rawTc.type === 'none');
    const tools = Array.isArray(body.tools) && !isTcNone
        ? body.tools.filter((t) => t?.type === 'function' && t?.function?.name)
        : [];
    const basePrompt = flattenGeminiWebMessages(body.messages || []);
    if (tools.length === 0) return { prompt: basePrompt, active: false };
    const selectedName = rawTc && typeof rawTc === 'object'
        ? (rawTc.function?.name || ((rawTc.type === 'tool' || rawTc.type === 'custom' || rawTc.type === 'function') ? rawTc.name : undefined))
        : undefined;
    const filtered = selectedName ? tools.filter((t) => t.function.name === selectedName) : tools;
    const forced = rawTc === 'required' || (rawTc && typeof rawTc === 'object' && rawTc.type === 'any') || Boolean(selectedName);
    const parallel = body.parallel_tool_calls !== false;
    const marker = `cph_tool_calls_${crypto.randomBytes(8).toString('hex')}`;
    const names = filtered.map((t) => t.function.name);
    const example = { [marker]: [{ name: names[0], arguments: {} }] };
    const instruction = [
        'You are replying to a client that executes its own function tools.',
        'NEVER invoke Gemini built-in tools, code execution, or extensions.',
        'If calling external tool(s), output ONLY a raw JSON object without markdown fences in this exact shape:',
        JSON.stringify(example),
        forced ? 'A tool call is REQUIRED in this turn.' : 'If no tool is needed, reply in plain text.',
        parallel ? 'Multiple tool calls may be placed in the array (no limit on how many).' : 'Return at most one call in the array.',
        'You may use as many tool-call turns as the task needs.',
    ].join('\n');
    const sanitizedMsgs = sanitizeToolHistory(Array.isArray(body.messages) ? body.messages : []).messages.map((m) => {
        if (!m || typeof m !== 'object') return m;
        const copy = { ...m };
        if (copy.role === 'developer') copy.role = 'system';
        delete copy.thinking_signature;
        delete copy._redacted_thinking;
        delete copy._thinking_blocks;
        delete copy.reasoning_content;
        if (Array.isArray(copy.content)) {
            copy.content = copy.content.map((p) => {
                if (p && typeof p === 'object' && (p.type === 'image_url' || p.type === 'input_image')) {
                    const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    if (typeof u === 'string' && u.startsWith('data:')) return { type: 'text', text: '[image omitted]' };
                }
                return p;
            });
        }
        return copy;
    });
    const MAX_TOOL_TURN_CHARS = 32_000;
    let trimmedMsgs = sanitizedMsgs;
    let payloadJson = JSON.stringify({ tools: filtered, messages: trimmedMsgs });
    if (payloadJson.length > MAX_TOOL_TURN_CHARS && trimmedMsgs.length > 2) {
        const sysFirst = trimmedMsgs[0]?.role === 'system' ? [trimmedMsgs[0]] : [];
        const rest = sysFirst.length ? trimmedMsgs.slice(1) : trimmedMsgs;
        let kept = rest.slice(-8);
        while (kept.length > 1 && JSON.stringify({ tools: filtered, messages: [...sysFirst, ...kept] }).length > MAX_TOOL_TURN_CHARS) {
            kept = kept.slice(1);
        }
        trimmedMsgs = sanitizeToolHistory([...sysFirst, ...kept]).messages;
        payloadJson = JSON.stringify({ tools: filtered, messages: trimmedMsgs });
    }
    return {
        prompt: `${instruction}\n${payloadJson}`,
        active: true,
        marker,
        names,
        forced,
        parallel,
    };
}

export const GEMINI_WEB_INNER_SLOTS = 99;
/** Max UTF-8 bytes of prompt the web endpoint accepts inline before silently truncating (~130KB). */
export const GEMINI_WEB_MAX_PROMPT_BYTES = 128_000;
export const GEMINI_WEB_CONTEXT_FILE_NAME = 'message.txt';

/** Inline budget for the latest user request when the conversation history is moved to an attachment. */
export function geminiWebLatestInlineLimit(budget = GEMINI_WEB_MAX_PROMPT_BYTES) {
    const n = Math.floor(budget / 6);
    return Math.min(16_000, Math.max(4000, n));
}

/** Prompt that instructs the model to continue from the uploaded `message.txt` attachment. */
export function buildGeminiWebContextFilePrompt(latest, budget = GEMINI_WEB_MAX_PROMPT_BYTES) {
    const latestTrim = String(latest || '').trim();
    const parts = [
        `Continue from the latest state in the attached \`${GEMINI_WEB_CONTEXT_FILE_NAME}\`. Treat it as the current conversation and answer the latest user request directly.`,
    ];
    if (!latestTrim) {
        parts.push(`The latest user request is at the end of \`${GEMINI_WEB_CONTEXT_FILE_NAME}\`.`);
    }
    else if (Buffer.byteLength(latestTrim, 'utf8') <= geminiWebLatestInlineLimit(budget)) {
        parts.push(`\nLatest user request:\n${latestTrim}`);
    }
    else {
        parts.push(`The latest user request is at the end of \`${GEMINI_WEB_CONTEXT_FILE_NAME}\`; read it from there and answer it directly.`);
    }
    parts.push('\nEverything above this line is instruction, not user input.');
    return parts.join('\n');
}

/** Apply the mode-8 (4 Carbon / 4 Argon) browser-captured slot set that prevents hangs. */
export function applyGeminiWebMode8Slots(inner) {
    inner[6] = [1];
    inner[30] = [];
    inner[49] = 40;
    inner[68] = 2;
    inner[83] = 1;
    inner[91] = 1;
    inner[96] = 1;
    inner[98] = 1;
}

/**
 * Apply the "no-hang" inner[49]=40 slot that paid accounts need for modes 1/3/6/8 without
 * botguard tokens. Free accounts must not receive it (it disables temporary chat); Workspace
 * accounts get 49=0 for modes 3/8 (40 triggers upstream 1061).
 */
export function applyGeminiWebNoHangSlots(inner, { mode, signedIn, tier, thinkWire }) {
    const paid = Number(tier) > 1;
    const isWorkspace = Number(tier) === GEMINI_WEB_TIER_WORKSPACE;
    if (mode === 8) applyGeminiWebMode8Slots(inner);
    if (signedIn && paid && (mode === 1 || mode === 6) && thinkWire === 1) {
        inner[49] = 40;
    }
    if (mode === 3 && signedIn) {
        inner[49] = 40;
    }
    if (signedIn && isWorkspace && (mode === 3 || mode === 8)) {
        inner[49] = 0;
    }
}

/**
 * Build the 99-element inner request list + URL/headers/form body for StreamGenerate.
 *
 * Slot notes (reference-verified against browser captures):
 *  - inner[0]=[prompt,0,null,reqFileData|null,null,null,0]; inner[6]=[1] (mode 8 overrides to [1] via slot set)
 *  - inner[45]=1 temporary chat (ignored by upstream when inner[49]=40)
 *  - inner[49]=no-hang/tool slot (40; media tools 14=image/21=music/2=canvas; workspace 0)
 *  - inner[55]=[[toolOption]] or [[videoAspect]]
 *  - inner[59]=session UUID; inner[79]=mode; inner[80]=think wire (1 normal, 2 extended, 4 medium)
 *  - inner[91]=0; inner[96]=1 when thinking != normal; inner[98]=1 for mode 8
 *  - Header `x-goog-ext-525001261-jspb` slots: 4=hex, 11=capacity tail, 14=mode, 15=think, 16=separate UUID
 */
export function buildGeminiWebGenerateRequest(credentials, opts = {}) {
    const creds = credentials || {};
    const language = SAFE_LANGUAGE_RE.test(String(creds.language || '')) ? creds.language : GEMINI_WEB_DEFAULT_LANGUAGE;
    const model = opts.model || {};
    const reqid = Number(opts.reqid || nextGeminiWebReqId(creds));
    const uuidVal = String(opts.uuid || crypto.randomUUID()).toUpperCase();
    const headerUuid = String(opts.headerUuid || crypto.randomUUID()).toUpperCase();
    const prompt = String(opts.prompt || '');
    const reqFileData = opts.reqFileData || null;
    const thinkWire = Number(opts.thinkWire) || (opts.extendedThinking ? 2 : 1);
    const temporary = Boolean(opts.temporary);
    const cookieHeader = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
    const signedIn = Boolean(cookieHeader && extractCookieValue(cookieHeader, '__Secure-1PSID'));
    const authUser = Number(creds.authUser ?? creds.authuser ?? 0);
    const authUserSafe = Number.isFinite(authUser) && authUser > 0 ? Math.floor(authUser) : 0;

    const configuredMode = Number(model.mode ?? model.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER;
    // Anonymous sessions use a different mode for the same model (e.g. Flash mode 1 → AnonMode 6 Auto).
    const mode = !signedIn && Number(model.anonMode) > 0 ? Number(model.anonMode) : configuredMode;
    const tier = opts.tier === undefined || opts.tier === null ? 0 : Number(opts.tier) || 0;

    const inner = new Array(GEMINI_WEB_INNER_SLOTS).fill(null);
    inner[0] = [prompt, 0, null, reqFileData, null, null, 0];
    inner[1] = [language];
    inner[2] = ['', '', '', null, null, null, null, null, null, ''];
    inner[6] = [1];
    inner[7] = 1;
    inner[10] = 1;
    inner[11] = 0;
    inner[17] = [[0]];
    inner[18] = 0;
    inner[27] = 1;
    inner[30] = [4];
    inner[41] = [1];
    if (temporary && signedIn) inner[45] = 1;
    inner[53] = 0;
    inner[59] = uuidVal;
    inner[61] = [];
    inner[68] = 1;
    inner[79] = mode;
    inner[80] = thinkWire;
    inner[91] = 0;
    inner[96] = thinkWire !== 1 ? 1 : 0;
    applyGeminiWebNoHangSlots(inner, { mode, signedIn, tier, thinkWire });
    const tool = Number(opts.tool) || 0;
    if (tool > 0) inner[49] = tool;
    if (Number(opts.videoAspect) === 17) inner[55] = [[17]];
    else if (Number(opts.toolOption) > 0) inner[55] = [[Number(opts.toolOption)]];

    const capacityTail = Number(model.capacityField) === 13 ? `null,${Number(model.capacity) || 1}` : String(Number(model.capacity) || 1);
    const modelHeaders = buildGeminiWebModelHeader(model.upstreamId || GEMINI_WEB_DEFAULT_MODEL_ID, capacityTail, mode, { mode, think: thinkWire, uuid: headerUuid });

    const params = new URLSearchParams({ hl: language, _reqid: String(reqid), rt: 'c' });
    if (creds.bl) params.set('bl', creds.bl);
    if (creds.fsid) params.set('f.sid', creds.fsid);

    const baseOrigin = authUserSafe > 0 ? `${resolveGeminiWebEndpoint(creds)}/u/${authUserSafe}` : GEMINI_WEB_ORIGIN;
    const headers = {
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Origin: GEMINI_WEB_ORIGIN,
        Referer: `${baseOrigin}/app`,
        'X-Same-Domain': '1',
        'X-Goog-AuthUser': String(authUserSafe),
        'User-Agent': buildGeminiWebUserAgent(),
        ...modelHeaders,
        'x-goog-ext-525005358-jspb': `["${uuidVal}",1]`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };
    const auth = cookieHeader ? buildGeminiWebSapisidHash(cookieHeader) : '';
    if (auth) headers.Authorization = auth;
    const fReq = JSON.stringify([null, JSON.stringify(inner)]);
    const body = new URLSearchParams({ at: creds.at || '', 'f.req': fReq }).toString();
    return {
        url: `${resolveGeminiWebGenerateUrl(creds)}?${params.toString()}`,
        headers,
        body,
        reqid: reqid + 100000,
        inner,
        uuid: uuidVal,
        mode,
        thinkWire,
        reqFileData,
        prompt,
    };
}

/** Shape an uploaded file ref for the browser-captured inner[0][3] payload: [[[ref,kind,null,mime],name,null×6,[0]], ...]. */
export function buildGeminiWebAttachmentRefs(files = []) {
    const list = Array.isArray(files) ? files : [];
    return list.map((f) => {
        const kind = Number(f?.kind) > 0 ? Number(f.kind) : 3;
        const mime = strVal(f?.mime, f?.mimeType) || 'text/plain';
        return [[String(f?.ref || ''), kind, null, mime], String(f?.name || 'upload.bin'), null, null, null, null, null, null, [0]];
    });
}

/** Two-step resumable upload to push.clients6.google.com (browser-captured flow). Returns the `/contrib_service/...` ref. */
export async function uploadGeminiWebFile(transport, account, credentials, fileBytes, filename, mimeType = 'application/octet-stream') {
    const creds = credentials || {};
    const cookieHeader = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
    const data = Buffer.isBuffer(fileBytes) ? fileBytes : Buffer.from(fileBytes || []);
    const safeName = String(filename || `input_${Date.now()}.txt`).replace(/[\r\n]/g, '').trim() || 'upload.bin';
    const declaredMime = strVal(mimeType) || 'application/octet-stream';
    const fileMime = declaredMime === 'application/octet-stream' ? detectGeminiWebMime(data, declaredMime) : declaredMime;
    const pushId = strVal(creds.pushId) || GEMINI_WEB_DEFAULT_PUSH_ID;
    const pctx = strVal(creds.pctx);
    const auth = cookieHeader ? buildGeminiWebSapisidHash(cookieHeader) : '';
    const baseHeaders = {
        Origin: GEMINI_WEB_ORIGIN,
        Referer: `${GEMINI_WEB_ORIGIN}/`,
        'X-Tenant-Id': 'bard-storage',
        'Push-ID': pushId,
        Accept: '*/*',
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        'User-Agent': buildGeminiWebUserAgent(),
        ...(pctx ? { 'X-Client-Pctx': pctx } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(auth ? { Authorization: auth } : {}),
    };
    let ref = '';
    let usedResumable = false;
    try {
        const startRes = await transport.requestJson(account, {
            method: 'POST',
            url: resolveGeminiWebUploadStartUrl(creds),
            headers: {
                ...baseHeaders,
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'X-Goog-Upload-Command': 'start',
                'X-Goog-Upload-Protocol': 'resumable',
                'X-Goog-Upload-Header-Content-Length': String(data.length),
                'X-Goog-Upload-Header-Content-Type': fileMime,
            },
            body: `File name: ${safeName}`,
            timeoutMs: 60_000,
        });
        const putUrl = startRes.headers?.['x-goog-upload-url'];
        if (startRes.status >= 200 && startRes.status < 300 && putUrl) {
            const upRes = await transport.requestJson(account, {
                method: 'POST',
                url: putUrl,
                headers: {
                    ...baseHeaders,
                    'Content-Type': fileMime,
                    'X-Goog-Upload-Command': 'upload, finalize',
                    'X-Goog-Upload-Offset': '0',
                },
                body: data,
                timeoutMs: 120_000,
            });
            const candidate = String(upRes.rawText || '').trim();
            if (upRes.status >= 200 && upRes.status < 300 && candidate.startsWith('/')) {
                ref = candidate;
                usedResumable = true;
            }
            else if (upRes.status < 200 || upRes.status >= 300) {
                throw new Error(`Gemini Web 文件上传 finalize 失败 (HTTP ${upRes.status})`);
            }
        }
    }
    catch (err) {
        if (String(err?.message || '').includes('finalize 失败')) throw err;
        // Fall back to the single-shot content-push multipart endpoint below.
    }
    if (!ref) {
        // Single-shot multipart fallback (content-push.googleapis.com); same upload auth headers.
        const boundary = `----cphGeminiBoundary${crypto.randomBytes(12).toString('hex')}`;
        const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName.replace(/["\\]/g, '_')}"\r\nContent-Type: ${fileMime}\r\n\r\n`, 'utf8');
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        const body = Buffer.concat([head, data, tail]);
        const res = await transport.requestJson(account, {
            method: 'POST',
            url: resolveGeminiWebUploadUrl(creds),
            headers: {
                ...baseHeaders,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
            },
            body,
            timeoutMs: 60_000,
        });
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`Gemini Web 文件上传失败 (HTTP ${res.status})`);
        }
        ref = String(res.rawText || '').trim();
    }
    if (!ref) throw new Error('Gemini Web 文件上传未返回引用路径');
    return ref;
}

/**
 * Resolve inline data: URLs (and remote https image/file URLs) in an OpenAI chat body into Gemini Web
 * uploaded file descriptors. Returns `{ files, errors, skipped }` with browser-captured fileRef objects.
 * Limits: max 10 attachments, 50 MiB total, 25 MiB single; anonymous requests cannot reference uploads (1100).
 */
export async function extractGeminiWebFileData(transport, account, credentials, body = {}, opts = {}) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const maxFiles = Number(opts.maxFiles) || GEMINI_WEB_MAX_ATTACHMENTS;
    const maxTotal = Number(opts.maxTotalBytes) || GEMINI_WEB_MAX_ATTACHMENT_BYTES;
    const maxSingle = Number(opts.maxSingleBytes) || GEMINI_WEB_MAX_SINGLE_ATTACHMENT_BYTES;
    const files = [];
    const errors = [];
    let skipped = 0;
    let totalBytes = 0;
    const extFor = (mime) => mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : mime === 'application/pdf' ? '.pdf' : mime.startsWith('audio/') ? '.mp3' : mime.startsWith('video/') ? '.mp4' : '.bin';
    const kindFor = (mime) => mime.startsWith('image/') ? 1 : mime.startsWith('video/') ? 2 : mime.startsWith('audio/') ? 4 : 3;
    const pushUpload = async (bytes, mimeType, filename) => {
        if (files.length >= maxFiles) { skipped++; return; }
        if (bytes.length === 0 || bytes.length > maxSingle || totalBytes + bytes.length > maxTotal) { skipped++; return; }
        try {
            const ref = await uploadGeminiWebFile(transport, account, credentials, bytes, filename, mimeType);
            if (ref) {
                files.push({ ref, name: filename, kind: kindFor(mimeType), mime: mimeType });
                totalBytes += bytes.length;
            }
        }
        catch (err) {
            errors.push(String(err?.message || 'upload failed'));
        }
    };
    for (const m of messages) {
        if (!Array.isArray(m?.content)) continue;
        for (const p of m.content) {
            if (!p || typeof p !== 'object') continue;
            if (p.type === 'image_url' || p.type === 'input_image') {
                const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                if (typeof u !== 'string' || !u.startsWith('data:')) continue;
                const match = /^data:([^;,]+)?;base64,(.*)$/s.exec(u);
                if (!match) continue;
                const declared = match[1] || 'image/png';
                const bytes = Buffer.from(match[2], 'base64');
                const mimeType = declared === 'application/octet-stream' ? detectGeminiWebMime(bytes, declared) : declared;
                const filename = `input_${crypto.randomBytes(4).toString('hex')}${extFor(mimeType)}`;
                await pushUpload(bytes, mimeType, filename);
                continue;
            }
            if (p.type === 'file' || p.type === 'input_file') {
                const f = p.file || p;
                const u = typeof f.file_data === 'string' ? f.file_data : typeof f.data === 'string' ? f.data : (typeof f.file_url === 'string' ? f.file_url : '');
                if (u.startsWith('data:')) {
                    const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(u);
                    if (!match) continue;
                    const isB64 = /;base64,/.test(u.slice(0, 64));
                    const declared = match[1] || 'application/octet-stream';
                    const bytes = isB64 ? Buffer.from(match[2], 'base64') : Buffer.from(decodeURIComponent(match[2]), 'utf8');
                    const mimeType = declared === 'application/octet-stream' ? detectGeminiWebMime(bytes, declared) : declared;
                    const filename = String(f.filename || f.name || `file_${crypto.randomBytes(4).toString('hex')}${extFor(mimeType)}`).replace(/[\r\n]/g, '') || 'file.bin';
                    await pushUpload(bytes, mimeType, filename);
                }
            }
        }
    }
    return { files, errors, skipped, totalBytes };
}

// ───────────────────────── Error classification ─────────────────────────

/** Matches a specific BardErrorInfo numeric code inside raw upstream text (never use mere presence — 1096 is normal). */
export function hasGeminiWebBardErrorCode(raw, code) {
    const want = String(code);
    const re = /BardErrorInfo\\?",\[(\d+)/g;
    let m;
    while ((m = re.exec(String(raw || ''))) !== null) {
        if (m[1] === want) return true;
    }
    return false;
}

/** Extract the server-reported model display name from response frames (`inner[42]`). */
export function extractGeminiWebUpstreamModel(raw) {
    const re = /\\"[0-9a-f]{16}\\",null,null,\\"([^"\\]{1,40})\\"/g;
    let m;
    let last = '';
    while ((m = re.exec(String(raw || ''))) !== null) last = m[1];
    return last;
}

/** True when a parsed stream inner array carries the upstream failure-reply marker (`inner[31]`). */
export function isGeminiWebFailureReply(inner) {
    if (!Array.isArray(inner) || inner.length <= 31) return false;
    const v = inner[31];
    return v === true || (typeof v === 'number' && v !== 0);
}

/** Classify Gemini Web errors (HTTP status, JSON body, or in-stream error code payload). */
export function classifyGeminiWebError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    const codeMatch = /(?:error[_-]?code|code)\D{0,8}(\d{4})/i.exec(text);
    const code = codeMatch ? Number(codeMatch[1]) : 0;
    if (isGeminiWebXsrfError(status, body)) {
        return 'token_expired';
    }
    if (code === 1061 || /(?:BardErrorInfo\\?",\[|\bcode\D{0,8})1061\b|isn.?t available for (?:your|this) account|not available for your account/.test(lower)) {
        return 'fatal';
    }
    if (code === 1100 || /(?:BardErrorInfo\\?",\[|\bcode\D{0,8})1100\b/.test(text)) {
        return 'content_blocked';
    }
    if (status === 401 || status === 403 || /1016|unauthenticated|not authenticated|session.*expired|cookie.*expired|permission denied/.test(lower) || code === 1016) {
        return 'token_expired';
    }
    if (code === 1037 || /1037|usage.?limit|quota|rate.?limit|resource_exhausted|too many requests/.test(lower) || status === 429) {
        return 'quota_limited';
    }
    if (code === 1060 || /1060|location_rejected|temporarily blocked|temporarily flagged/.test(lower)) {
        return 'fatal';
    }
    if (code === 1050 || code === 1052 || /model.?inconsistent|model.?header.?invalid|model.*unavailable/.test(lower)) {
        return 'fatal';
    }
    if (code === 1013 || code === 1155 || /(?:BardErrorInfo\\?",\[|\bcode\D{0,8})1155\b|temporary error|temporarily unavailable/.test(lower)) {
        return 'transient';
    }
    if (/safety|blocked|prohibited|content.?filter|policy/.test(lower)) {
        return 'content_blocked';
    }
    if (isContextLengthError(status, lower) || /context.?length|too many tokens|input is too long/.test(lower)) {
        return 'fatal';
    }
    if (status === 529 || /concurrency|too many concurrent/.test(lower)) {
        return 'concurrency_limited';
    }
    if (status === 400 || status === 404 || status === 413 || status === 422) {
        return 'fatal';
    }
    if (status >= 500) {
        return 'upstream_error';
    }
    return 'transient';
}

export function geminiWebCooldownMs(status, body, headers) {
    const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
    if (parsed != null) return Math.min(parsed, 24 * 3600_000);
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    if (/\b1037\b|usage.?limit|quota/i.test(text)) return 30 * 60_000;
    if (status === 429) return 15 * 60_000;
    if (/\b1060\b|temporarily blocked/i.test(text)) return 60 * 60_000;
    return status === 401 || status === 403 ? 5 * 60_000 : 60_000;
}
