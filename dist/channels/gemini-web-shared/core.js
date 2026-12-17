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
export const GEMINI_WEB_MODEL_HEADER_KEY = 'x-goog-ext-525001261-jspb';
export const GEMINI_WEB_DEFAULT_LANGUAGE = 'en-US';
export const GEMINI_WEB_DEFAULT_PUSH_ID = 'feeds/mcudyrk2a4khkz';
export const GEMINI_WEB_DEFAULT_MODEL_ID = 'cf41b0e0dd7d53e5'; // Auto (Flash-Lite default in guest sessions)
export const GEMINI_WEB_DEFAULT_MODEL_NUMBER = 6;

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
    ['gemini-auto', 'Auto', 'cf41b0e0dd7d53e5', 6, ['gemini-web-auto', 'gemini-auto']],
    ['gemini-flash', 'Gemini Flash', 'fbb127bbb056c959', 1, ['gemini-3-flash']],
    ['gemini-flash-lite', 'Gemini Flash-Lite', 'cf41b0e0dd7d53e5', 6, ['gemini-3.1-flash-lite']],
    ['gemini-pro', 'Gemini Pro', 'e6fa609c3fa255c0', 3, ['gemini-3-pro', 'gemini-2.5-pro']],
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
    return getDynamicClientVersion('chrome', '159.0.8154.59');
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

    const credentials = {
        cookieHeader,
        ...(psid ? { psid } : {}),
        ...(psidts ? { psidts } : {}),
        ...(language ? { language } : {}),
        ...(atToken ? { at: atToken } : {}),
        ...(buildLabel ? { bl: buildLabel } : {}),
        ...(sessionId ? { fsid: sessionId } : {}),
        ...(pushId ? { pushId } : {}),
        ...(email ? { email } : {}),
        ...(endpointRaw ? { endpoint: endpointRaw } : {}),
        ...(rotateUrlRaw ? { rotateUrl: rotateUrlRaw } : {}),
        ...(uploadUrlRaw ? { uploadUrl: uploadUrlRaw } : {}),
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

const GEMINI_WEB_ALLOWED_HOSTS = new Set(['gemini.google.com', 'content-push.googleapis.com']);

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

export function resolveGeminiWebInitUrl(credentials = {}) {
    return `${resolveGeminiWebEndpoint(credentials)}/app`;
}

export function resolveGeminiWebGenerateUrl(credentials = {}) {
    return `${resolveGeminiWebEndpoint(credentials)}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`;
}

export function resolveGeminiWebBatchExecUrl(credentials = {}) {
    return `${resolveGeminiWebEndpoint(credentials)}/_/BardChatUi/data/batchexecute`;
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

/**
 * Fetch /app and extract session tokens. Returns `{ tokens, setCookie, status }`; throws on non-2xx.
 * Note: /app response headers are ~30KB — the transport must support maxHeaderSize >= 64KB.
 */
export async function initGeminiWebSession(transport, account, credentials = {}) {
    const cookieHeader = normalizeGeminiWebCookieString(credentials.cookieHeader || credentials.cookies || '');
    const url = resolveGeminiWebInitUrl(credentials);
    const res = await transport.requestJson(account, {
        method: 'GET',
        url,
        headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'User-Agent': buildGeminiWebUserAgent(),
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        maxHeaderSize: 131072,
        timeoutMs: 30_000,
    });
    if (res.status === 429) {
        const err = new Error('Gemini Web 初始化被限流 (HTTP 429)，请更换代理或稍后重试');
        err.status = 429;
        throw err;
    }
    if (res.status < 200 || res.status >= 300) {
        const err = new Error(`Gemini Web 初始化失败 (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
    }
    const tokens = extractGeminiWebInitTokens(res.rawText);
    if (!tokens) {
        throw new Error('Gemini Web 初始化响应未包含会话令牌（Cookie 可能已失效或页面结构变更）');
    }
    const mergedCookies = mergeGeminiWebSetCookies(cookieHeader, res.headers?.['set-cookie']);
    return { tokens, setCookie: res.headers?.['set-cookie'], cookieHeader: mergedCookies };
}

/** Rotate __Secure-1PSIDTS via accounts.google.com/RotateCookies. Returns updated cookie header or null. */
export async function rotateGeminiWebCookies(transport, account, credentials = {}) {
    const cookieHeader = normalizeGeminiWebCookieString(credentials.cookieHeader || credentials.cookies || '');
    if (!extractCookieValue(cookieHeader, '__Secure-1PSID')) return null;
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: resolveGeminiWebRotateUrl(credentials),
        headers: {
            'Content-Type': 'application/json',
            Origin: 'https://accounts.google.com',
            Referer: 'https://accounts.google.com/',
            'User-Agent': buildGeminiWebUserAgent(),
            Cookie: cookieHeader,
        },
        body: '[000,"-0000000000000000000"]',
        timeoutMs: 20_000,
    });
    if (res.status === 401) {
        const err = new Error('Gemini Web Cookie 已失效 (RotateCookies 401)，请重新登录并更新 Cookie');
        err.status = 401;
        throw err;
    }
    if (res.status < 200 || res.status >= 300) return null;
    const setCookies = res.headers?.['set-cookie'];
    if (!setCookies) return null;
    const merged = mergeGeminiWebSetCookies(cookieHeader, setCookies);
    const nextPsidts = extractCookieValue(merged, '__Secure-1PSIDTS');
    const prevPsidts = extractCookieValue(cookieHeader, '__Secure-1PSIDTS');
    if (!nextPsidts || nextPsidts === prevPsidts) return null;
    return { cookieHeader: merged, psidts: nextPsidts };
}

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

    // Rotate __Secure-1PSIDTS opportunistically when it is older than 30 minutes (best-effort).
    const lastRotate = Number(next.lastRotateAt || 0);
    if (next.cookieHeader && now - lastRotate > 30 * 60_000) {
        try {
            const rotated = await rotateGeminiWebCookies(transport, account, next);
            if (rotated) {
                next.cookieHeader = rotated.cookieHeader;
                next.psidts = rotated.psidts;
                changed = true;
            }
            next.lastRotateAt = now;
            changed = true;
        }
        catch (err) {
            if (err?.status === 401) throw err;
            // best effort: keep existing cookie
        }
    }

    const hasTokens = Boolean(next.at && next.bl && next.fsid);
    const stale = !lastInit || now - lastInit > ttlMs;
    if (!hasTokens || stale) {
        const init = await initGeminiWebSession(transport, account, next);
        next = {
            ...next,
            cookieHeader: init.cookieHeader || next.cookieHeader,
            at: init.tokens.at || next.at || '',
            bl: init.tokens.bl || next.bl || '',
            fsid: init.tokens.fsid || next.fsid || '',
            language: init.tokens.language && SAFE_LANGUAGE_RE.test(init.tokens.language) ? init.tokens.language : (next.language || GEMINI_WEB_DEFAULT_LANGUAGE),
            pushId: init.tokens.pushId || next.pushId || GEMINI_WEB_DEFAULT_PUSH_ID,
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
    try {
        const rotated = await rotateGeminiWebCookies(transport, account, next);
        if (rotated) {
            next.cookieHeader = rotated.cookieHeader;
            next.psidts = rotated.psidts;
        }
        next.lastRotateAt = Date.now();
    }
    catch (err) {
        if (err?.status === 401) throw err;
    }
    const init = await initGeminiWebSession(transport, account, next);
    const psid = extractCookieValue(init.cookieHeader, '__Secure-1PSID');
    const psidts = extractCookieValue(init.cookieHeader, '__Secure-1PSIDTS');
    next = {
        ...next,
        cookieHeader: init.cookieHeader || next.cookieHeader,
        at: init.tokens.at || '',
        bl: init.tokens.bl || '',
        fsid: init.tokens.fsid || '',
        language: init.tokens.language && SAFE_LANGUAGE_RE.test(init.tokens.language) ? init.tokens.language : (next.language || GEMINI_WEB_DEFAULT_LANGUAGE),
        pushId: init.tokens.pushId || next.pushId || GEMINI_WEB_DEFAULT_PUSH_ID,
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
    const modelHeader = ['[1,null,null,null,null,null,null,null,[4,5,6,8],null,null,null,null,null,null,null]'];
    modelHeader.push(buildGeminiWebSessionId(creds));
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        Origin: GEMINI_WEB_ORIGIN,
        Referer: `${GEMINI_WEB_ORIGIN}/`,
        'X-Same-Domain': '1',
        'User-Agent': buildGeminiWebUserAgent(),
        [GEMINI_WEB_MODEL_HEADER_KEY]: JSON.stringify(modelHeader),
        'x-goog-ext-73010989-jspb': '[0]',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };
    const fReq = JSON.stringify([payloads.map((p) => [p.rpcid, p.payload, null, p.identifier || 'generic'])]);
    const body = new URLSearchParams({ at: creds.at || '', 'f.req': fReq }).toString();
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: `${resolveGeminiWebBatchExecUrl(creds)}?${params.toString()}`,
        headers,
        body,
        timeoutMs: opts.timeoutMs || 30_000,
    });
    return { res, reqid: reqid + 100000 };
}

/** Fetch GetUserStatus RPC → account status + available models. */
export async function fetchGeminiWebUserStatus(transport, account, credentials, opts = {}) {
    const { res, reqid } = await geminiWebBatchExecute(transport, account, credentials, [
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
        return { statusCode: rejected ? 1016 : 1000, models: [], rejected, reqid, raw: null };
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
    return { statusCode, models, rejected, reqid, raw: body };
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

export function buildGeminiWebModelHeader(modelId, capacityTail, modelNumber) {
    const tail = String(capacityTail);
    return {
        [GEMINI_WEB_MODEL_HEADER_KEY]: `[1,null,null,null,"${modelId}",null,null,0,[4,5,6,8],null,null,${tail}, null,null,${Number(modelNumber) || 1}]`,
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

export async function fetchGeminiWebUsageInfo(transport, account, credentials, opts = {}) {
    const { res } = await geminiWebBatchExecute(transport, account, credentials, [
        { rpcid: GEMINI_WEB_RPC.GET_USAGE_INFO, payload: '[]' },
    ], { ...opts, sourcePath: '/usage' });
    if (res.status < 200 || res.status >= 300) {
        return { usage: null };
    }
    const { results } = extractGeminiWebRpcResults(res.rawText, GEMINI_WEB_RPC.GET_USAGE_INFO);
    const body = results[0];
    if (!Array.isArray(body)) return { usage: null };
    const tierLabels = { 1: 'FREE', 2: 'PRO', 3: 'ULTRA', 4: 'PLUS', 6: 'ULTRA' };
    const tierId = nestedValue(body, [0], null);
    const items = nestedValue(body, [1], []);
    const usage = {
        tierId,
        tierLabel: tierLabels[tierId] || null,
        useOverageAiCredits: nestedValue(body, [2], null),
        current_5h: null,
        weekly: null,
        ai_credits_remaining: undefined,
    };
    if (Array.isArray(items)) {
        for (const item of items) {
            const remaining = nestedValue(item, [0], null);
            const metricType = nestedValue(item, [2], null);
            const usageLevel = nestedValue(item, [1], null);
            const resetTs = nestedValue(item, [3, 0, 0], null);
            if (metricType === 3) {
                usage.ai_credits_remaining = remaining;
                continue;
            }
            const key = metricType === 1 ? 'current_5h' : metricType === 2 ? 'weekly' : null;
            if (!key) continue;
            usage[key] = {
                remainingCredits: remaining,
                usageLevel,
                usagePercentage: typeof usageLevel === 'number' ? Math.round(usageLevel * 100) : null,
                resetAt: typeof resetTs === 'number' ? new Date(resetTs * 1000).toISOString() : null,
            };
        }
    }
    return { usage };
}

export function buildGeminiWebQuotaUpdate(usageInfo, quotas, planName = '') {
    const packages = [];
    let minRemain = null;
    if (usageInfo) {
        for (const [key, label] of [['current_5h', '5h 窗口'], ['weekly', '每周窗口']]) {
            const w = usageInfo[key];
            if (w && typeof w.usagePercentage === 'number') {
                const remain = Math.max(0, 100 - w.usagePercentage);
                minRemain = minRemain == null ? remain : Math.min(minRemain, remain);
                packages.push({
                    name: `${label}${usageInfo.tierLabel ? ` · ${usageInfo.tierLabel}` : ''}`,
                    remain,
                    total: 100,
                    ...(w.resetAt ? { expiryAt: Date.parse(w.resetAt) || undefined } : {}),
                });
            }
        }
    }
    for (const q of Object.values(quotas || {})) {
        if (!q || typeof q.usagePercentage !== 'number') continue;
        const remain = Math.max(0, Math.round(100 - q.usagePercentage));
        minRemain = minRemain == null ? remain : Math.min(minRemain, remain);
        packages.push({
            name: q.label || q.quotaId || 'Gemini',
            remain,
            total: 100,
            ...(q.resetTime ? { expiryAt: q.resetTime * 1000 } : {}),
        });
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
        parallel ? 'Multiple tool calls may be placed in the array.' : 'Return at most one call in the array.',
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

/** Build the 81-element inner request list + request URL/headers/form body for StreamGenerate. */
export function buildGeminiWebGenerateRequest(credentials, opts = {}) {
    const creds = credentials || {};
    const language = SAFE_LANGUAGE_RE.test(String(creds.language || '')) ? creds.language : GEMINI_WEB_DEFAULT_LANGUAGE;
    const model = opts.model || {};
    const reqid = Number(opts.reqid || nextGeminiWebReqId(creds));
    const uuidVal = String(opts.uuid || crypto.randomUUID()).toUpperCase();
    const prompt = String(opts.prompt || '');
    const reqFileData = opts.reqFileData || null;
    const extendedThinking = Boolean(opts.extendedThinking);
    const temporary = Boolean(opts.temporary);

    const inner = new Array(81).fill(null);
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
    if (temporary) inner[45] = 1;
    inner[53] = 0;
    inner[59] = uuidVal;
    inner[61] = [];
    inner[68] = 1;
    inner[79] = Number(model.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER;
    inner[80] = extendedThinking ? 2 : 1;

    const modelHeaders = { ...(model.modelHeader || buildGeminiWebModelHeader(model.upstreamId || GEMINI_WEB_DEFAULT_MODEL_ID, Number(model.capacityField) === 13 ? `null,${Number(model.capacity) || 1}` : String(Number(model.capacity) || 1), inner[79])) };
    const headerArr = JSON.parse(modelHeaders[GEMINI_WEB_MODEL_HEADER_KEY]);
    if (Array.isArray(headerArr)) {
        const num = headerArr[headerArr.length - 1];
        if (typeof num === 'number' && Number.isFinite(num)) inner[79] = num;
        headerArr.push(extendedThinking ? 2 : 1);
        headerArr.push(buildGeminiWebSessionId(creds));
        modelHeaders[GEMINI_WEB_MODEL_HEADER_KEY] = JSON.stringify(headerArr);
    }

    const params = new URLSearchParams({ hl: language, _reqid: String(reqid), rt: 'c' });
    if (creds.bl) params.set('bl', creds.bl);
    if (creds.fsid) params.set('f.sid', creds.fsid);

    const cookieHeader = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        Origin: GEMINI_WEB_ORIGIN,
        Referer: `${GEMINI_WEB_ORIGIN}/`,
        'X-Same-Domain': '1',
        'User-Agent': buildGeminiWebUserAgent(),
        ...modelHeaders,
        'x-goog-ext-525005358-jspb': `["${uuidVal}",1]`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };
    const fReq = JSON.stringify([null, JSON.stringify(inner)]);
    const body = new URLSearchParams({ at: creds.at || '', 'f.req': fReq }).toString();
    return {
        url: `${resolveGeminiWebGenerateUrl(creds)}?${params.toString()}`,
        headers,
        body,
        reqid: reqid + 100000,
        inner,
        uuid: uuidVal,
    };
}

/** Upload a file to Google's content-push endpoint (used for image/file inputs). Returns file URL string. */
export async function uploadGeminiWebFile(transport, account, credentials, fileBytes, filename, mimeType = 'application/octet-stream') {
    const creds = credentials || {};
    const cookieHeader = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
    const boundary = `----cphGeminiBoundary${crypto.randomBytes(12).toString('hex')}`;
    const safeName = String(filename || `input_${Date.now()}.txt`).replace(/["\r\n]/g, '_');
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mimeType}\r\n\r\n`, 'utf8');
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, Buffer.isBuffer(fileBytes) ? fileBytes : Buffer.from(fileBytes), tail]);
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: resolveGeminiWebUploadUrl(creds),
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            Origin: GEMINI_WEB_ORIGIN,
            Referer: `${GEMINI_WEB_ORIGIN}/`,
            'X-Tenant-Id': 'bard-storage',
            'Push-ID': creds.pushId || GEMINI_WEB_DEFAULT_PUSH_ID,
            'User-Agent': buildGeminiWebUserAgent(),
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        body,
        timeoutMs: 60_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`Gemini Web 文件上传失败 (HTTP ${res.status})`);
    }
    return String(res.rawText || '').trim();
}

/** Resolve inline data: URLs in an OpenAI chat body into Gemini Web uploaded file descriptors. */
export async function extractGeminiWebFileData(transport, account, credentials, body = {}) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const files = [];
    for (const m of messages) {
        if (!Array.isArray(m?.content)) continue;
        for (const p of m.content) {
            if (!p || typeof p !== 'object') continue;
            const isImage = p.type === 'image_url' || p.type === 'input_image';
            if (!isImage) continue;
            const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
            if (typeof u !== 'string' || !u.startsWith('data:')) continue;
            const match = /^data:([^;,]+)?;base64,(.*)$/s.exec(u);
            if (!match) continue;
            const mimeType = match[1] || 'image/png';
            const bytes = Buffer.from(match[2], 'base64');
            if (bytes.length === 0 || bytes.length > 8 * 1024 * 1024) continue;
            const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/jpeg' ? '.jpg' : mimeType === 'image/webp' ? '.webp' : mimeType === 'application/pdf' ? '.pdf' : '.bin';
            const filename = `input_${crypto.randomBytes(4).toString('hex')}${ext}`;
            try {
                const url = await uploadGeminiWebFile(transport, account, credentials, bytes, filename, mimeType);
                if (url) files.push([[url], filename]);
            }
            catch {
                // best effort: skip failed uploads
            }
        }
    }
    return files.length > 0 ? files : null;
}

// ───────────────────────── Error classification ─────────────────────────

/** Classify Gemini Web errors (HTTP status, JSON body, or in-stream error code payload). */
export function classifyGeminiWebError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    const codeMatch = /(?:error[_-]?code|code)\D{0,8}(\d{4})/i.exec(text);
    const code = codeMatch ? Number(codeMatch[1]) : 0;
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
    if (code === 1013 || /temporary error|temporarily unavailable/.test(lower)) {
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
