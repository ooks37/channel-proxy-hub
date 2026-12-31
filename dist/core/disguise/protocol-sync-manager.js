// Built-in optional Protocol Update & External-Key Push/Sync Hub for channel-proxy-hub.
// Supports:
//   1. Extensible per-client protocol catalog (all 25 channels + custom clients with version/UA/headers/probe).
//   2. Real-time hot application to runtime version-sync & outbound gateway headers (persisted in SQLite app_meta).
//   3. External-Key Federation (opt-in, default off):
//      - Publisher mode: issue external API keys (cph_ps_...) for downstream instances to pull (/feed) or
//        register push webhooks (/subscribe); auto-push whenever local DisguiseWatch detects updates or admin publishes.
//      - Subscriber / Receiver mode: connect to an upstream instance using its external key, auto-register this
//        machine's callback (/receive) for instant push delivery, plus optional periodic pull fallback for NAT hosts.

import crypto from 'node:crypto';
import { CLIENT_VERSION_DEFAULTS, clearDynamicClientVersion, compareSemver, getDynamicClientVersion, setDynamicClientVersion } from './version-sync.js';
import { assertSafeOutboundUrl, assertSafeResolvedHost } from '../egress/ssrf-guard.js';

const META_KEY = 'protocol_sync_state_v1';
const VALID_PULL_INTERVALS = new Set([0, 5, 15, 30, 60, 120, 360, 720, 1440]);
const HISTORY_LIMIT = 60;
// CR/LF/NUL etc. in a header value make undici reject the whole outbound request.
const HEADER_CTRL_RE = /[\x00-\x1f\x7f]/;
// Push fan-out: a slow/dead subscriber must not serialize the whole broadcast.
const PUSH_CONCURRENCY = 4;
const PUSH_RETRY_DELAYS_MS = process.env.NODE_ENV === 'test' ? [5, 10] : [1000, 3000];
// Not unref'd: a pending retry (<= 4s total) must keep the push promise alive.
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FORBIDDEN_OVERRIDE_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'x-auth-token',
    'x-access-token',
    'x-session-token',
    'x-protocol-sync-key',
    'chatgpt-account-id',
    'cookie',
    'set-cookie',
    'host',
    'origin',
    'referer',
    'content-length',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'te',
    'trailer',
    'upgrade',
    'expect',
]);
const FORBIDDEN_OVERRIDE_PREFIXES = ['proxy-', 'x-forwarded-', 'x-real-', 'forwarded', 'via', 'cf-connecting-', 'cf-ray', 'x-original-', 'x-rewrite-'];

function isForbiddenOverrideHeader(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower) return true;
    if (FORBIDDEN_OVERRIDE_HEADERS.has(lower)) return true;
    return FORBIDDEN_OVERRIDE_PREFIXES.some((p) => lower === p || lower.startsWith(p));
}

function hashSyncKey(key) {
    return crypto.createHash('sha256').update(String(key || ''), 'utf8').digest('hex');
}

/** Return whichever of two version strings is higher (either may be empty). */
function pickHigherVersion(a, b) {
    const x = String(a || '').trim();
    const y = String(b || '').trim();
    if (!x) return y;
    if (!y) return x;
    return compareSemver(x, y) >= 0 ? x : y;
}

export const BUILTIN_CLIENT_CATALOG = Object.freeze([
    { key: 'workbuddyCn', label: 'WorkBuddy 国内版', channelId: 'workbuddy-cn', version: CLIENT_VERSION_DEFAULTS.workbuddyCn.version, autoProbe: true },
    { key: 'workbuddyIntl', label: 'WorkBuddy 国际版', channelId: 'workbuddy-intl', version: CLIENT_VERSION_DEFAULTS.workbuddyIntl.version, autoProbe: true },
    { key: 'autoclawCn', label: 'AutoClaw 国内版', channelId: 'autoclaw-cn', version: CLIENT_VERSION_DEFAULTS.autoclawCn.version, autoProbe: true },
    { key: 'autoclawIntl', label: 'AutoClaw 国际版', channelId: 'autoclaw-intl', version: CLIENT_VERSION_DEFAULTS.autoclawIntl.version, autoProbe: true },
    { key: 'raccoon', label: 'Raccoon 商汤小浣熊', channelId: 'raccoon', version: CLIENT_VERSION_DEFAULTS.raccoon.version, autoProbe: true },
    { key: 'codearts', label: 'CodeArts 华为云码道', channelId: 'codearts', version: CLIENT_VERSION_DEFAULTS.codearts.version, autoProbe: true },
    { key: 'modelscopeSdk', label: 'ModelScope 魔搭 SDK', channelId: 'modelscope-cn', channelIds: ['modelscope-cn', 'modelscope-intl'], version: CLIENT_VERSION_DEFAULTS.modelscopeSdk.version, autoProbe: true },
    { key: 'qoder', label: 'Qoder CLI', channelId: 'qoder-cn', channelIds: ['qoder-cn', 'qoder-intl'], version: CLIENT_VERSION_DEFAULTS.qoder.version, autoProbe: true },
    { key: 'opencode', label: 'OpenCode CLI', channelId: 'opencode', version: CLIENT_VERSION_DEFAULTS.opencode.version, autoProbe: true },
    { key: 'zcode', label: 'ZCode Desktop', channelId: 'zcode-cn', channelIds: ['zcode-cn', 'zcode-intl'], version: CLIENT_VERSION_DEFAULTS.zcode.version, autoProbe: true },
    { key: 'doubao', label: '豆包 / 豆包工作 PC', channelId: 'doubao', channelIds: ['doubao', 'doubao-work'], version: CLIENT_VERSION_DEFAULTS.doubao.version, autoProbe: true },
    { key: 'phanthyWork', label: 'PhanthyWork 桌面端', channelId: 'phanthy-work', version: CLIENT_VERSION_DEFAULTS.phanthyWork.version, autoProbe: true },
    { key: 'phanthyLauncher', label: 'Phanthy Code Launcher', channelId: 'phanthy-work', version: CLIENT_VERSION_DEFAULTS.phanthyLauncher.version, autoProbe: true },
    { key: 'chrome', label: 'Chrome Stable', channelId: '*', version: CLIENT_VERSION_DEFAULTS.chrome.version, autoProbe: true },
    // Extended built-in clients so every channel in channel-proxy-hub can be managed & synced
    { key: 'trae', label: 'Trae 国际 IDE', channelId: 'trae', version: CLIENT_VERSION_DEFAULTS.trae.version, autoProbe: true },
    { key: 'loomy', label: '讯飞 Loomy 桌面端', channelId: 'loomy', version: CLIENT_VERSION_DEFAULTS.loomy.version, autoProbe: true },
    { key: 'officeace', label: '果办 OfficeAce', channelId: 'officeace', version: '1.0.0', autoProbe: false },
    { key: 'stepcode', label: '阶跃星辰 StepCode', channelId: 'stepcode', version: '1.0.1', autoProbe: false },
    { key: 'kimiWork', label: 'Kimi Work 桌面端', channelId: 'kimi-work', version: '3.2.20', autoProbe: false },
    { key: 'kimiCodeCli', label: 'Kimi Code CLI', channelId: 'kimi-work', version: CLIENT_VERSION_DEFAULTS.kimiCodeCli.version, autoProbe: true },
    { key: 'kiro', label: 'AWS Kiro IDE', channelId: 'kiro', version: CLIENT_VERSION_DEFAULTS.kiro.version, autoProbe: true },
    { key: 'awsQuick', label: 'Amazon Quick Suite', channelId: 'aws-quick', version: '1.2.4660', autoProbe: false },
    { key: 'bohrium', label: 'Bohrium 玻尔·科学空间', channelId: 'bohrium', version: '1.0.0', autoProbe: false },
    { key: 'openaiJs', label: 'OpenAI JS SDK (ModelScope)', channelId: 'modelscope-cn', channelIds: ['modelscope-cn', 'modelscope-intl'], version: CLIENT_VERSION_DEFAULTS.openaiJs.version, autoProbe: true },
    { key: 'aiSdkUtils', label: 'AI SDK Provider Utils (OpenCode)', channelId: 'opencode', version: CLIENT_VERSION_DEFAULTS.aiSdkUtils.version, autoProbe: true },
    { key: 'codex', label: 'OpenAI Codex CLI', channelId: 'codex', version: CLIENT_VERSION_DEFAULTS.codex.version, autoProbe: true },
    { key: 'gemini', label: 'Gemini Web (gemini.google.com)', channelId: 'gemini', version: CLIENT_VERSION_DEFAULTS.gemini.version, autoProbe: false },
    { key: 'geminiCli', label: 'Gemini CLI (CloudCode reference)', channelId: 'antigravity', version: CLIENT_VERSION_DEFAULTS.geminiCli.version, autoProbe: true },
    { key: 'antigravity', label: 'Antigravity CLI (agy)', channelId: 'antigravity', version: CLIENT_VERSION_DEFAULTS.antigravity.version, autoProbe: false },
    { key: 'modelscopeIntl', label: 'ModelScope 国际版', channelId: 'modelscope-intl', version: CLIENT_VERSION_DEFAULTS.modelscopeSdk.version, autoProbe: false },
    { key: 'qoderIntl', label: 'Qoder 国际版', channelId: 'qoder-intl', version: CLIENT_VERSION_DEFAULTS.qoder.version, autoProbe: false },
    { key: 'zcodeIntl', label: 'ZCode 国际版', channelId: 'zcode-intl', version: CLIENT_VERSION_DEFAULTS.zcode.version, autoProbe: false },
    { key: 'muse', label: 'Meta Muse Code', channelId: 'muse', version: CLIENT_VERSION_DEFAULTS.muse.version, autoProbe: true },
    { key: 'githubCopilot', label: 'GitHub Copilot Chat', channelId: 'github-copilot', version: CLIENT_VERSION_DEFAULTS.githubCopilot.version, autoProbe: true },
    { key: 'minimaxCodeCn', label: 'MiniMax Code 国内版', channelId: 'minimax-code-cn', version: '1.0.0', autoProbe: false },
    { key: 'minimaxCodeIntl', label: 'MiniMax Code 国际版', channelId: 'minimax-code-intl', version: '1.0.0', autoProbe: false },
    { key: 'mobook', label: '书灵墨宝 MoBook', channelId: 'mobook', version: '1.0.0', autoProbe: false },
    { key: 'meoo', label: '秒悟 Meoo', channelId: 'meoo', version: '1.0.0', autoProbe: false },
    { key: 'bailucode', label: '白鹿 BAILU', channelId: 'bailucode', version: '1.0.0', autoProbe: false },
    { key: 'opendesign', label: 'Open Design CLI', channelId: 'opendesign', version: CLIENT_VERSION_DEFAULTS.opendesign.version, autoProbe: true },
    { key: 'cline', label: 'Cline', channelId: 'cline', version: CLIENT_VERSION_DEFAULTS.cline.version, autoProbe: true },
    { key: 'factory', label: 'Factory Droid CLI', channelId: 'factory', version: CLIENT_VERSION_DEFAULTS.factory.version, autoProbe: true },
    { key: 'nous', label: 'Nous Portal', channelId: 'nous', version: '1.0.0', autoProbe: false },
    { key: 'jimeng', label: '即梦 AI (生图/生视频)', channelId: 'jimeng', version: '5.8.0', autoProbe: false },
    { key: 'museAi', label: 'Muse.ai (生图/生视频/对话)', channelId: 'muse-ai', version: '2.0.0', autoProbe: false },
]);

// Work is a channel of the same desktop client, not a second release. Never widen a legacy channel-only override.
const retiredClient = key => key === 'doubaoWork' || key === 'doubao-work';
const BUILTIN_BY_KEY = new Map(BUILTIN_CLIENT_CATALOG.map((c) => [c.key, c]));

const FORBIDDEN_QUERY_PARAMS = new Set([
    'token', 'access_token', 'refresh_token', 'api_key', 'apikey', 'key', 'secret',
    'password', 'sig', 'signature', 'auth', 'authorization', 'cookie', 'session',
]);
const FORBIDDEN_BODY_FIELDS = new Set([
    'messages', 'input', 'prompt', 'model', 'tools', 'tool_choice', 'functions', 'function_call',
    'stream', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'system',
    'temperature', 'top_p', 'top_k', 'stop', 'response_format', 'thinking', 'reasoning',
    'api_key', 'apikey', 'token', 'access_token', 'refresh_token', 'password', 'secret', 'authorization', 'cookie',
]);

// Runtime in-memory channel override registry (queried on every outbound gateway request with zero DB hit)
const runtimeChannelOverrides = new Map();
// Runtime auxiliary version overrides per client key (e.g. chrome, electron, bun, cli, vscode, version_code)
const runtimeVersionOverrides = new Map();

export function getDynamicRuntimeVersion(key, runtimeName, fallback = '') {
    const k = String(key || '').trim();
    const rn = String(runtimeName || '').trim().toLowerCase();
    if (!k || !rn) return fallback;
    const map = runtimeVersionOverrides.get(k);
    if (map && typeof map[rn] === 'string' && map[rn]) return map[rn];
    return fallback;
}

export function getRuntimeProtocolOverride(channelId) {
    if (!channelId) return null;
    return runtimeChannelOverrides.get(channelId) || null;
}

function interpolateTemplate(val, ver, runtimeVersions) {
    let out = String(val ?? '').replace(/\{\{\s*version\s*\}\}/gi, ver || '');
    if (runtimeVersions && typeof runtimeVersions === 'object') {
        out = out.replace(/\{\{\s*runtime\.([A-Za-z0-9_.-]+)\s*\}\}/gi, (_m, name) => {
            const rv = runtimeVersions[String(name || '').toLowerCase()];
            return typeof rv === 'string' ? rv : '';
        });
    }
    return out;
}

export function sanitizeRemoveHeadersList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        const name = String(item || '').trim();
        if (!name || !/^[A-Za-z0-9-]+$/.test(name) || name.length > 64) continue;
        if (isForbiddenOverrideHeader(name)) continue;
        const lower = name.toLowerCase();
        if (lower === 'content-type' || lower === 'accept' || lower === 'accept-encoding') continue;
        if (!out.some((x) => x.toLowerCase() === lower)) out.push(name);
        if (out.length >= 20) break;
    }
    return out;
}

export function sanitizeRuntimeVersionsMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const name = String(k || '').trim().toLowerCase();
        const ver = String(v ?? '').trim();
        if (!name || !/^[a-z][a-z0-9_.-]{0,31}$/.test(name)) continue;
        if (!ver || !/^[0-9A-Za-z._-]{1,36}$/.test(ver) || HEADER_CTRL_RE.test(ver)) continue;
        out[name] = ver;
        if (Object.keys(out).length >= 12) break;
    }
    return out;
}

export function sanitizePathRewritesList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const rule of raw) {
        if (!rule || typeof rule !== 'object') continue;
        const from = String(rule.from || '').trim();
        const to = String(rule.to || '').trim();
        if (!from || !to || from === to) continue;
        if (!from.startsWith('/') || !to.startsWith('/')) continue;
        if (from.length > 200 || to.length > 200) continue;
        if (HEADER_CTRL_RE.test(from) || HEADER_CTRL_RE.test(to)) continue;
        if (from.includes('://') || to.includes('://') || from.includes('..') || to.includes('..')) continue;
        if (/^\/\//.test(from) || /^\/\//.test(to) || from.includes('?') || to.includes('?') || from.includes('#') || to.includes('#')) continue;
        if (!out.some((r) => r.from === from)) out.push({ from, to });
        if (out.length >= 8) break;
    }
    return out;
}

export function sanitizeQueryParamsMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const name = String(k || '').trim();
        const val = String(v ?? '').trim();
        if (!name || !/^[A-Za-z0-9._-]{1,48}$/.test(name)) continue;
        if (FORBIDDEN_QUERY_PARAMS.has(name.toLowerCase())) continue;
        if (!val || val.length > 160 || HEADER_CTRL_RE.test(val)) continue;
        out[name] = val;
        if (Object.keys(out).length >= 10) break;
    }
    return out;
}

export function sanitizeBodyDefaultsMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const name = String(k || '').trim();
        if (!name || !/^[A-Za-z0-9_.-]{1,48}$/.test(name)) continue;
        if (FORBIDDEN_BODY_FIELDS.has(name.toLowerCase()) || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
        if (typeof v === 'string') {
            const clean = v.trim();
            if (!clean || clean.length > 200 || HEADER_CTRL_RE.test(clean)) continue;
            out[name] = clean;
        } else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') {
            out[name] = v;
        } else {
            continue;
        }
        if (Object.keys(out).length >= 12) break;
    }
    return out;
}

function hasEffectiveProtocolOverride(entry) {
    if (!entry) return false;
    return Boolean(
        entry.userAgent
        || (entry.headers && Object.keys(entry.headers).length > 0)
        || (Array.isArray(entry.removeHeaders) && entry.removeHeaders.length > 0)
        || (entry.runtimeVersions && Object.keys(entry.runtimeVersions).length > 0)
        || (Array.isArray(entry.pathRewrites) && entry.pathRewrites.length > 0)
        || (entry.queryParams && Object.keys(entry.queryParams).length > 0)
        || (entry.bodyDefaults && Object.keys(entry.bodyDefaults).length > 0),
    );
}

export function applyRuntimeProtocolOverrides(channelId, prepared) {
    if (!channelId || !prepared || typeof prepared !== 'object') return prepared;
    const entries = runtimeChannelOverrides.get(channelId);
    if (!Array.isArray(entries) || entries.length === 0) return prepared;
    const headers = { ...(prepared.headers || {}) };
    let headersMutated = false;
    const deleteHeader = (name) => {
        const lower = name.toLowerCase();
        for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === lower) {
                delete headers[k];
                headersMutated = true;
            }
        }
    };
    // Case-insensitive set: never leave both `user-agent` and `User-Agent` (or any other duplicate) behind.
    const setHeader = (name, val) => {
        const lower = name.toLowerCase();
        for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === lower) delete headers[k];
        }
        headers[lower === 'user-agent' ? 'User-Agent' : name] = val;
        headersMutated = true;
    };
    let effectiveUrl = typeof prepared.url === 'string' ? prepared.url : null;
    let urlMutated = false;
    let effectiveBody = prepared.body;
    let bodyMutated = false;
    const tags = [];
    for (const entry of entries) {
        if (!entry || entry.enabled === false) continue;
        const ver = String(entry.version || '').trim();
        const rvs = entry.runtimeVersions || {};
        const interpolate = (val) => interpolateTemplate(val, ver, rvs);
        if (Array.isArray(entry.removeHeaders) && entry.removeHeaders.length > 0) {
            for (const hk of entry.removeHeaders) {
                const name = String(hk || '').trim();
                if (!name || isForbiddenOverrideHeader(name)) continue;
                deleteHeader(name);
            }
        }
        if (entry.userAgent && String(entry.userAgent).trim()) {
            const ua = interpolate(entry.userAgent).trim();
            if (ua && !HEADER_CTRL_RE.test(ua)) setHeader('User-Agent', ua);
        }
        if (entry.headers && typeof entry.headers === 'object') {
            for (const [hk, hv] of Object.entries(entry.headers)) {
                const name = String(hk || '').trim();
                if (!name || !/^[A-Za-z0-9-]+$/.test(name)) continue;
                if (isForbiddenOverrideHeader(name)) continue;
                const val = interpolate(hv).trim();
                if (val && !HEADER_CTRL_RE.test(val)) setHeader(name, val);
            }
        }
        // Same-origin path rewrites + safe query params (never changes origin/host/protocol)
        if (effectiveUrl && ((Array.isArray(entry.pathRewrites) && entry.pathRewrites.length > 0) || (entry.queryParams && Object.keys(entry.queryParams).length > 0))) {
            try {
                const u = new URL(effectiveUrl);
                if (u.protocol === 'https:' || u.protocol === 'http:') {
                    let changed = false;
                    for (const rule of entry.pathRewrites || []) {
                        if (!rule?.from || !rule?.to) continue;
                        if (u.pathname === rule.from) {
                            u.pathname = rule.to;
                            changed = true;
                            break;
                        }
                        if (u.pathname.startsWith(rule.from + '/')) {
                            u.pathname = rule.to + u.pathname.slice(rule.from.length);
                            changed = true;
                            break;
                        }
                    }
                    if (entry.queryParams && typeof entry.queryParams === 'object') {
                        for (const [qk, qv] of Object.entries(entry.queryParams)) {
                            if (FORBIDDEN_QUERY_PARAMS.has(String(qk || '').toLowerCase())) continue;
                            const val = interpolate(qv).trim();
                            if (val && !HEADER_CTRL_RE.test(val) && !u.searchParams.has(qk)) {
                                u.searchParams.set(qk, val);
                                changed = true;
                            }
                        }
                    }
                    if (changed) {
                        effectiveUrl = u.toString();
                        urlMutated = true;
                    }
                }
            }
            catch { /* keep original url */ }
        }
        // Additive non-secret JSON body defaults (never overwrites caller fields or core LLM fields)
        if (entry.bodyDefaults && Object.keys(entry.bodyDefaults).length > 0
            && effectiveBody && typeof effectiveBody === 'object' && !Array.isArray(effectiveBody) && !Buffer.isBuffer(effectiveBody)) {
            let cloned = bodyMutated ? effectiveBody : null;
            for (const [bk, bv] of Object.entries(entry.bodyDefaults)) {
                if (FORBIDDEN_BODY_FIELDS.has(String(bk || '').toLowerCase())) continue;
                if (Object.prototype.hasOwnProperty.call(effectiveBody, bk)) continue;
                const val = typeof bv === 'string' ? interpolate(bv).trim() : bv;
                if (typeof val === 'string' && (!val || HEADER_CTRL_RE.test(val))) continue;
                if (!cloned) cloned = { ...effectiveBody };
                cloned[bk] = val;
            }
            if (cloned) {
                effectiveBody = cloned;
                bodyMutated = true;
            }
        }
        if (ver) tags.push(`${entry.key}@${ver}`);
    }
    if (tags.length === 0) return prepared;
    if (headersMutated) prepared.headers = headers;
    if (urlMutated) prepared.url = effectiveUrl;
    if (bodyMutated) prepared.body = effectiveBody;
    const tagStr = `[协议同步:${tags.slice(0, 2).join(',')}]`;
    if (prepared.disguiseReport && !String(prepared.disguiseReport).includes(tagStr)) {
        prepared.disguiseReport = `${prepared.disguiseReport} ${tagStr}`;
    }
    return prepared;
}

function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function timingSafeStrEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length === 0 || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

export async function validatePushCallbackUrl(rawUrl, opts = {}) {
    const parsed = new URL(String(rawUrl || '').trim());
    assertSafeOutboundUrl(parsed, opts);
    await assertSafeResolvedHost(parsed.hostname, opts);
    return parsed.toString();
}

export function generateSyncKey(prefix = 'cph_ps_') {
    return `${prefix}${crypto.randomBytes(20).toString('hex')}`;
}

export function maskSyncKey(key) {
    const s = String(key || '').trim();
    if (!s) return '';
    if (s.length <= 12) return '****';
    return `${s.slice(0, 10)}****${s.slice(-4)}`;
}

function sanitizeClientKey(raw) {
    const s = String(raw || '').trim();
    if (!s || !/^[A-Za-z][A-Za-z0-9_-]{1,48}$/.test(s)) {
        throw new Error('客户端标识 key 必须以字母开头，仅含字母/数字/下划线/连字符 (2-49位)');
    }
    return s;
}

function sanitizeHeadersMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const name = String(k || '').trim();
        if (!name || !/^[A-Za-z0-9-]+$/.test(name)) continue;
        if (isForbiddenOverrideHeader(name)) continue;
        const val = String(v ?? '').trim();
        if (val && !HEADER_CTRL_RE.test(val)) out[name.toLowerCase() === 'user-agent' ? 'User-Agent' : name] = val.slice(0, 512);
    }
    return out;
}

function sanitizeClientFilter(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return ['*'];
    const cleaned = raw.map((x) => String(x || '').trim()).filter(Boolean);
    if (cleaned.length === 0 || cleaned.includes('*')) return ['*'];
    return Array.from(new Set(cleaned)).slice(0, 100);
}

function matchesClientFilter(filterList, clientKey) {
    if (!Array.isArray(filterList) || filterList.length === 0 || filterList.includes('*')) return true;
    return filterList.includes(clientKey);
}

function normalizeUrlOrThrow(raw, label = 'URL', { allowLocalInTest = true, stripSyncEndpoint = false } = {}) {
    let s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s) throw new Error(`${label} 不能为空`);
    if (stripSyncEndpoint) {
        s = s.replace(/\/api\/protocol-sync\/(?:receive|feed|subscribe|unsubscribe)\/?$/i, '').replace(/\/+$/, '');
    }
    let parsed;
    try {
        parsed = new URL(s);
    } catch {
        throw new Error(`${label} 格式无效`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`${label} 仅支持 http/https`);
    }
    const isLocalTest = allowLocalInTest && process.env.NODE_ENV === 'test' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (!isLocalTest) {
        assertSafeOutboundUrl(parsed);
    }
    return s;
}

function extractBearerOrHeaderKey(req) {
    const auth = String(req?.headers?.authorization || '').trim();
    if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
    const xk = String(req?.headers?.['x-protocol-sync-key'] || '').trim();
    if (xk) return xk;
    return '';
}

function readJsonPath(obj, dotPath) {
    const parts = String(dotPath || '').split('.').map((p) => p.trim()).filter(Boolean);
    let cur = obj;
    for (const p of parts) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[p];
    }
    return cur;
}

export class ProtocolSyncManager {
    constructor(deps = {}) {
        this.db = deps.db || null;
        this.notifier = deps.notifier || null;
        this.reviewFor = deps.reviewFor || (() => null);
        this.fetcher = deps.fetcher || null;
        this.pushRetryDelaysMs = Array.isArray(deps.pushRetryDelaysMs) ? deps.pushRetryDelaysMs : PUSH_RETRY_DELAYS_MS;
        this._pullTimer = null;
        this._state = this._loadState();
        this._syncRuntimeOverrides();
    }

    // SQLite transactions do not undo process-local maps. Only synchronous writes belong here.
    withReleaseTransaction(key, fn) {
        const before = structuredClone(this._state);
        const version = getDynamicClientVersion(key);
        try {
            return this.db.transaction(() => {
                const result = fn();
                if (typeof result?.then === 'function') throw new Error('发布事务不能包含异步操作');
                return result;
            });
        } catch (err) {
            this._state = before;
            this._syncRuntimeOverrides();
            if (version) setDynamicClientVersion(key, version, { allowDowngrade: true });
            else clearDynamicClientVersion(key);
            throw err;
        }
    }

    _defaultState() {
        return {
            config: {
                enabled: false,
                publisherEnabled: false,
                receiverEnabled: false,
                autoPushOnDetect: true,
                autoApplyIncoming: true,
                notifyWebhook: true,
                nodeName: 'channel-proxy-hub',
                selfPublicUrl: '',
                receiveKey: '',
                receiveAllowedClients: ['*'],
                pullIntervalMin: 30,
            },
            revision: 1,
            clients: {}, // key -> { key, label, channelId, version, userAgent, headers, probeUrl, probeMode, probePath, notes, enabled, source, updatedAt, revision }
            publishKeys: [], // { id, label, key, enabled, allowedClients, createdAt, lastUsedAt, useCount }
            subscribers: [], // { id, name, callbackUrl, callbackKey, clientKeys, enabled, source, createdAt, lastPushAt, lastPushStatus, lastPushError, keyId }
            upstreams: [], // { id, name, baseUrl, apiKey, clientFilter, enabled, autoRegisterPush, autoApply, createdAt, lastSyncAt, lastSyncStatus, lastSyncError, lastRevision, subscribed }
            incomingPending: [], // { key, label, channelId, version, previousVersion, userAgent, headers, notes, source, receivedAt }
            history: [],
        };
    }

    _loadState() {
        const def = this._defaultState();
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(META_KEY);
            if (!row?.value) return def;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object') return def;
            return {
                config: { ...def.config, ...(parsed.config || {}) },
                revision: Number.isFinite(Number(parsed.revision)) ? Number(parsed.revision) : 1,
                clients: parsed.clients && typeof parsed.clients === 'object' ? parsed.clients : {},
                publishKeys: Array.isArray(parsed.publishKeys) ? parsed.publishKeys : [],
                subscribers: Array.isArray(parsed.subscribers) ? parsed.subscribers : [],
                upstreams: Array.isArray(parsed.upstreams) ? parsed.upstreams : [],
                incomingPending: Array.isArray(parsed.incomingPending) ? parsed.incomingPending.slice(0, 200) : [],
                history: Array.isArray(parsed.history) ? parsed.history.slice(0, HISTORY_LIMIT) : [],
            };
        } catch {
            return def;
        }
    }

    /** Persist state. Returns false (and logs) on failure instead of silently pretending it was saved. */
    _saveState() {
        try {
            this._state.history = (this._state.history || []).slice(0, HISTORY_LIMIT);
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(
                META_KEY,
                JSON.stringify(this._state),
            );
            this._lastSaveError = null;
            return true;
        } catch (err) {
            this._lastSaveError = err?.message || String(err);
            console.error(`[protocol-sync] state persist failed: ${this._lastSaveError}`);
            return false;
        }
    }

    /** A deleted/disabled override that set the live runtime version hands the client back to its baseline. */
    _releaseRuntimeVersion(prev) {
        if (!prev || !prev.version || (!Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, prev.key) && !BUILTIN_BY_KEY.has(prev.key))) return;
        if (getDynamicClientVersion(prev.key, '') === prev.version) clearDynamicClientVersion(prev.key);
    }

    _pushHistory(entry) {
        this._state.history.unshift({ at: new Date().toISOString(), ...entry });
        this._state.history = this._state.history.slice(0, HISTORY_LIMIT);
    }

    _syncRuntimeOverrides() {
        runtimeChannelOverrides.clear();
        runtimeVersionOverrides.clear();
        for (const entry of Object.values(this._state.clients || {})) {
            if (!entry || entry.enabled === false || retiredClient(entry.key)) continue;
            if ((Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, entry.key) || BUILTIN_BY_KEY.has(entry.key)) && entry.version) {
                setDynamicClientVersion(entry.key, entry.version, { allowDowngrade: Boolean(entry.allowDowngrade) });
            }
            const rvs = sanitizeRuntimeVersionsMap(entry.runtimeVersions);
            if (Object.keys(rvs).length > 0) {
                runtimeVersionOverrides.set(entry.key, rvs);
            }
            const builtinMeta = BUILTIN_BY_KEY.get(entry.key);
            const rawCids = Array.isArray(entry.channelIds) && entry.channelIds.length > 0
                ? entry.channelIds
                : Array.isArray(builtinMeta?.channelIds) && builtinMeta.channelIds.length > 0
                    ? builtinMeta.channelIds
                    : [entry.channelId];
            const targetCids = [...new Set(rawCids.map((x) => String(x || '').trim()).filter((x) => x && x !== '*'))];
            if (targetCids.length > 0 && hasEffectiveProtocolOverride(entry)) {
                const overrideObj = {
                    key: entry.key,
                    version: entry.version || '',
                    userAgent: entry.userAgent || '',
                    headers: entry.headers || {},
                    removeHeaders: sanitizeRemoveHeadersList(entry.removeHeaders),
                    runtimeVersions: rvs,
                    pathRewrites: sanitizePathRewritesList(entry.pathRewrites),
                    queryParams: sanitizeQueryParamsMap(entry.queryParams),
                    bodyDefaults: sanitizeBodyDefaultsMap(entry.bodyDefaults),
                    enabled: true,
                };
                for (const cid of targetCids) {
                    const list = runtimeChannelOverrides.get(cid) || [];
                    list.push(overrideObj);
                    runtimeChannelOverrides.set(cid, list);
                }
            }
        }
    }

    /** Capture a clean snapshot of all current client overrides (version + UA + headers + protocol patches) for rollback. */
    getClientOverridesSnapshot() {
        const snap = {};
        for (const [key, entry] of Object.entries(this._state.clients || {})) {
            if (!entry) continue;
            const removeHeaders = sanitizeRemoveHeadersList(entry.removeHeaders);
            const runtimeVersions = sanitizeRuntimeVersionsMap(entry.runtimeVersions);
            const pathRewrites = sanitizePathRewritesList(entry.pathRewrites);
            const queryParams = sanitizeQueryParamsMap(entry.queryParams);
            const bodyDefaults = sanitizeBodyDefaultsMap(entry.bodyDefaults);
            snap[key] = {
                version: entry.version || '',
                userAgent: entry.userAgent || '',
                headers: entry.headers && typeof entry.headers === 'object' ? { ...entry.headers } : {},
                ...(removeHeaders.length ? { removeHeaders } : {}),
                ...(Object.keys(runtimeVersions).length ? { runtimeVersions } : {}),
                ...(pathRewrites.length ? { pathRewrites } : {}),
                ...(Object.keys(queryParams).length ? { queryParams } : {}),
                ...(Object.keys(bodyDefaults).length ? { bodyDefaults } : {}),
                notes: entry.notes || '',
                enabled: entry.enabled !== false,
            };
        }
        return snap;
    }

    /** Restore client overrides (including clearing bad UA/headers/protocol patches introduced after snapshot). */
    restoreClientOverridesSnapshot(snapshot, onlyKey = null) {
        if (!snapshot || typeof snapshot !== 'object') return { restored: 0, cleared: 0 };
        const before = structuredClone(this._state.clients);
        const removed = [];
        let restored = 0;
        let cleared = 0;
        for (const [key, existing] of Object.entries(this._state.clients || {})) {
            if (onlyKey && key !== onlyKey) continue;
            const target = snapshot[key];
            if (!target) {
                // Only clear overrides introduced by disguise deploys or prior rollbacks; keep unrelated custom probes intact
                if (existing?.source === 'disguise-ai-upgrade' || existing?.source === 'disguise-deploy' || existing?.source === 'protocol-watch-rollback') {
                    removed.push(existing);
                    delete this._state.clients[key];
                    cleared++;
                }
                continue;
            }
            existing.version = target.version || existing.version;
            existing.userAgent = target.userAgent || '';
            existing.headers = target.headers && typeof target.headers === 'object' ? { ...target.headers } : {};
            existing.removeHeaders = sanitizeRemoveHeadersList(target.removeHeaders);
            existing.runtimeVersions = sanitizeRuntimeVersionsMap(target.runtimeVersions);
            existing.pathRewrites = sanitizePathRewritesList(target.pathRewrites);
            existing.queryParams = sanitizeQueryParamsMap(target.queryParams);
            existing.bodyDefaults = sanitizeBodyDefaultsMap(target.bodyDefaults);
            existing.notes = target.notes || '';
            existing.enabled = target.enabled !== false;
            existing.allowDowngrade = true;
            existing.source = 'protocol-watch-rollback';
            existing.updatedAt = new Date().toISOString();
            restored++;
        }
        if (!this._saveState()) {
            this._state.clients = before;
            throw new Error('回滚配置写入失败');
        }
        for (const entry of removed) this._releaseRuntimeVersion(entry);
        this._syncRuntimeOverrides();
        return { restored, cleared };
    }

    /** DNS-level SSRF check (hostname resolving to loopback/private/metadata), same policy as push callbacks. */
    async _assertResolvedSafe(rawUrl) {
        const parsed = new URL(String(rawUrl || ''));
        assertSafeOutboundUrl(parsed);
        await assertSafeResolvedHost(parsed.hostname);
    }

    _doFetch(url, init = {}) {
        const f = this.fetcher || globalThis.fetch;
        const ctrl = new AbortController();
        const timeoutMs = Number(init.timeoutMs) || 15_000;
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        timer.unref?.();
        const { timeoutMs: _ignore, redirect: _redirect, signal: extSignal, ...rest } = init;
        // Link an optional caller signal (e.g. shutdown abort) into this request's controller.
        if (extSignal) {
            if (extSignal.aborted) ctrl.abort();
            else if (typeof extSignal.addEventListener === 'function') {
                extSignal.addEventListener('abort', () => { try { ctrl.abort(); } catch { /* ignore */ } }, { once: true });
            }
        }
        if (!this._inflightFetches) this._inflightFetches = new Set();
        this._inflightFetches.add(ctrl);
        // Redirects are disallowed by default on federation calls to prevent redirect-based SSRF.
        return Promise.resolve()
            .then(() => f(url, { ...rest, redirect: 'error', signal: ctrl.signal }))
            .finally(() => {
                clearTimeout(timer);
                this._inflightFetches?.delete(ctrl);
            });
    }

    /** Abort every in-flight federation request (used during graceful shutdown). */
    abortInFlightFetches() {
        for (const ctrl of this._inflightFetches || []) {
            try { ctrl.abort(); } catch { /* ignore */ }
        }
        this._inflightFetches?.clear();
    }

    listEffectiveClients() {
        const merged = new Map();
        for (const b of BUILTIN_CLIENT_CATALOG) {
            const activeVer = Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, b.key)
                ? getDynamicClientVersion(b.key, b.version)
                : b.version;
            merged.set(b.key, {
                key: b.key,
                label: b.label,
                channelId: b.channelId,
                channelIds: b.channelIds || [b.channelId],
                version: activeVer,
                builtinVersion: b.version,
                builtin: true,
                autoProbe: Boolean(b.autoProbe),
                userAgent: '',
                headers: {},
                removeHeaders: [],
                runtimeVersions: {},
                pathRewrites: [],
                queryParams: {},
                bodyDefaults: {},
                probeUrl: '',
                probeMode: 'none',
                probePath: '',
                notes: '',
                enabled: true,
                source: 'builtin',
                updatedAt: null,
                revision: 0,
            });
        }
        for (const [key, custom] of Object.entries(this._state.clients || {})) {
            if (retiredClient(key)) continue;
            const base = merged.get(key);
            merged.set(key, {
                ...(base || {
                    key,
                    label: key,
                    channelId: '',
                    builtinVersion: '',
                    builtin: false,
                    autoProbe: false,
                }),
                ...custom,
                headers: custom.headers && typeof custom.headers === 'object' ? custom.headers : {},
                builtin: Boolean(base),
            });
        }
        return Array.from(merged.values());
    }

    getRoleMode() {
        const cfg = this._state.config || {};
        if (!cfg.enabled || (!cfg.receiverEnabled && !cfg.publisherEnabled)) return 'off';
        if (cfg.receiverEnabled && cfg.publisherEnabled) return 'relay';
        return cfg.receiverEnabled ? 'receiver' : 'publisher';
    }

    getStatus() {
        const cfg = this._state.config;
        const roleMode = this.getRoleMode();
        return {
            ok: true,
            roleMode,
            config: {
                ...cfg,
                roleMode,
                hasReceiveKey: Boolean(cfg.receiveKey),
                receiveKeyMasked: maskSyncKey(cfg.receiveKey),
                receiveKey: undefined,
            },
            revision: this._state.revision,
            clients: this.listEffectiveClients(),
            publishKeys: (this._state.publishKeys || []).map((k) => ({
                id: k.id,
                label: k.label,
                keyMasked: k.keyMasked || maskSyncKey(k.key),
                enabled: k.enabled !== false,
                allowedClients: k.allowedClients || ['*'],
                createdAt: k.createdAt,
                lastUsedAt: k.lastUsedAt || null,
                useCount: Number(k.useCount || 0),
            })),
            subscribers: (this._state.subscribers || []).map((s) => ({
                id: s.id,
                name: s.name,
                callbackUrl: s.callbackUrl,
                hasCallbackKey: Boolean(s.callbackKey),
                callbackKeyMasked: maskSyncKey(s.callbackKey),
                clientKeys: s.clientKeys || ['*'],
                enabled: s.enabled !== false,
                source: s.source || 'manual',
                createdAt: s.createdAt,
                lastPushAt: s.lastPushAt || null,
                lastPushStatus: s.lastPushStatus || null,
                lastPushError: s.lastPushError || null,
            })),
            upstreams: (this._state.upstreams || []).map((u) => ({
                id: u.id,
                name: u.name,
                baseUrl: u.baseUrl,
                hasApiKey: Boolean(u.apiKey),
                apiKeyMasked: maskSyncKey(u.apiKey),
                clientFilter: u.clientFilter || ['*'],
                enabled: u.enabled !== false,
                autoRegisterPush: u.autoRegisterPush !== false,
                autoApply: u.autoApply !== false,
                createdAt: u.createdAt,
                lastSyncAt: u.lastSyncAt || null,
                lastSyncStatus: u.lastSyncStatus || null,
                lastSyncError: u.lastSyncError || null,
                lastRevision: u.lastRevision || 0,
                subscribed: Boolean(u.subscribed),
            })),
            incomingPending: (this._state.incomingPending || []).map((x) => ({
                key: x.key,
                label: x.label || x.key,
                channelId: x.channelId || '',
                version: x.version,
                previousVersion: x.previousVersion || null,
                userAgent: x.userAgent || '',
                headers: x.headers || {},
                notes: x.notes || '',
                source: x.source || '',
                receivedAt: x.receivedAt || null,
            })),
            history: (this._state.history || []).slice(0, 30),
        };
    }

    saveConfig(patch = {}) {
        const next = { ...this._state.config };
        if (typeof patch.roleMode === 'string') {
            const mode = patch.roleMode.trim().toLowerCase();
            if (mode === 'off') {
                next.enabled = false;
                next.receiverEnabled = false;
                next.publisherEnabled = false;
            } else if (mode === 'receiver') {
                next.enabled = true;
                next.receiverEnabled = true;
                next.publisherEnabled = false;
            } else if (mode === 'publisher') {
                next.enabled = true;
                next.receiverEnabled = false;
                next.publisherEnabled = true;
            } else if (mode === 'relay') {
                next.enabled = true;
                next.receiverEnabled = true;
                next.publisherEnabled = true;
            } else {
                throw new Error('roleMode 仅支持 off / receiver / publisher / relay');
            }
        }
        if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
        if (patch.publisherEnabled !== undefined) next.publisherEnabled = Boolean(patch.publisherEnabled);
        if (patch.receiverEnabled !== undefined) next.receiverEnabled = Boolean(patch.receiverEnabled);
        // Master switch follows the roles unless set explicitly: enabling a role turns the module on,
        // turning both roles off turns it off. Prevents "role shown on but every endpoint 403".
        if (patch.enabled === undefined && patch.roleMode === undefined) {
            if (patch.publisherEnabled === true || patch.receiverEnabled === true) next.enabled = true;
            else if ((patch.publisherEnabled !== undefined || patch.receiverEnabled !== undefined) && !next.publisherEnabled && !next.receiverEnabled) next.enabled = false;
        }
        if (patch.autoPushOnDetect !== undefined) next.autoPushOnDetect = Boolean(patch.autoPushOnDetect);
        if (patch.autoApplyIncoming !== undefined) next.autoApplyIncoming = Boolean(patch.autoApplyIncoming);
        if (patch.notifyWebhook !== undefined) next.notifyWebhook = Boolean(patch.notifyWebhook);
        if (patch.nodeName !== undefined) next.nodeName = String(patch.nodeName || '').trim().slice(0, 64) || 'channel-proxy-hub';
        if (patch.selfPublicUrl !== undefined) {
            const raw = String(patch.selfPublicUrl || '').trim();
            next.selfPublicUrl = raw ? normalizeUrlOrThrow(raw, '本机公网地址', { stripSyncEndpoint: true }) : '';
        }
        if (patch.receiveAllowedClients !== undefined) {
            next.receiveAllowedClients = sanitizeClientFilter(patch.receiveAllowedClients);
        }
        if (patch.pullIntervalMin !== undefined) {
            const n = Number(patch.pullIntervalMin);
            if (!VALID_PULL_INTERVALS.has(n)) {
                throw new Error(`拉取周期仅支持 ${[...VALID_PULL_INTERVALS].join(' / ')} 分钟（0 表示关闭定时拉取）`);
            }
            next.pullIntervalMin = n;
        }
        let generatedReceiveKey = null;
        if (patch.rotateReceiveKey || (next.receiverEnabled && !next.receiveKey && !patch.receiveKey)) {
            next.receiveKey = generateSyncKey('cph_rx_');
            generatedReceiveKey = next.receiveKey;
        } else if (typeof patch.receiveKey === 'string' && patch.receiveKey.trim()) {
            const rk = patch.receiveKey.trim();
            if (rk.length < 24) throw new Error('接收密钥长度不能少于 24 位（建议留空由系统生成）');
            next.receiveKey = rk;
        }
        const prevConfig = this._state.config;
        this._state.config = next;
        if (!this._saveState()) {
            this._state.config = prevConfig;
            throw new Error(`协议同步配置写入数据库失败：${this._lastSaveError || 'unknown'}`);
        }
        this.startSchedule();
        return {
            ...this.getStatus(),
            ...(generatedReceiveKey ? { generatedReceiveKey } : {}),
        };
    }

    revealReceiveKey() {
        if (!this._state.config.receiveKey) {
            this._state.config.receiveKey = generateSyncKey('cph_rx_');
            this._saveState();
        }
        return { ok: true, receiveKey: this._state.config.receiveKey };
    }

    // ── Client Protocol CRUD (any built-in or custom client) ──────────────
    upsertClientProtocol(input = {}, opts = {}) {
        const key = sanitizeClientKey(input.key);
        if (retiredClient(key)) throw new Error('豆包工作与豆包共用 doubao 客户端，不能创建独立版本');
        if (opts.source !== 'protocol-watch-rollback' && this.reviewFor(key)) throw new Error('该客户端有未完成的兼容性审核');
        const builtin = BUILTIN_BY_KEY.get(key);
        const prev = this._state.clients[key] || {};
        const version = String(input.version ?? prev.version ?? builtin?.version ?? '').trim();
        if (!version || !/^[0-9A-Za-z._-]{1,48}$/.test(version)) {
            throw new Error('版本号格式无效（仅支持字母/数字/./_/-）');
        }
        const probeUrl = input.probeUrl !== undefined
            ? (String(input.probeUrl || '').trim() ? normalizeUrlOrThrow(input.probeUrl, '探测源 URL') : '')
            : (prev.probeUrl || '');
        const probeMode = ['none', 'json', 'regex', 'yaml', 'npm', 'pypi', 'github'].includes(String(input.probeMode || prev.probeMode || 'none'))
            ? String(input.probeMode || prev.probeMode || 'none')
            : 'none';
        if (input.userAgent !== undefined && HEADER_CTRL_RE.test(String(input.userAgent || ''))) {
            throw new Error('User-Agent 不能包含换行或控制字符');
        }
        this._state.revision += 1;
        const entry = {
            key,
            label: String(input.label ?? prev.label ?? builtin?.label ?? key).trim().slice(0, 80) || key,
            channelId: String(input.channelId ?? prev.channelId ?? builtin?.channelId ?? '').trim().slice(0, 48),
            version,
            userAgent: input.userAgent !== undefined ? String(input.userAgent || '').trim().slice(0, 512) : (prev.userAgent || ''),
            headers: input.headers !== undefined ? sanitizeHeadersMap(input.headers) : (prev.headers || {}),
            removeHeaders: input.removeHeaders !== undefined ? sanitizeRemoveHeadersList(input.removeHeaders) : sanitizeRemoveHeadersList(prev.removeHeaders),
            runtimeVersions: input.runtimeVersions !== undefined ? sanitizeRuntimeVersionsMap(input.runtimeVersions) : sanitizeRuntimeVersionsMap(prev.runtimeVersions),
            pathRewrites: input.pathRewrites !== undefined ? sanitizePathRewritesList(input.pathRewrites) : sanitizePathRewritesList(prev.pathRewrites),
            queryParams: input.queryParams !== undefined ? sanitizeQueryParamsMap(input.queryParams) : sanitizeQueryParamsMap(prev.queryParams),
            bodyDefaults: input.bodyDefaults !== undefined ? sanitizeBodyDefaultsMap(input.bodyDefaults) : sanitizeBodyDefaultsMap(prev.bodyDefaults),
            probeUrl,
            probeMode,
            probePath: input.probePath !== undefined ? String(input.probePath || '').trim().slice(0, 200) : (prev.probePath || ''),
            notes: input.notes !== undefined ? String(input.notes || '').trim().slice(0, 500) : (prev.notes || ''),
            enabled: input.enabled !== undefined ? Boolean(input.enabled) : (prev.enabled !== false),
            allowDowngrade: input.allowDowngrade !== undefined ? Boolean(input.allowDowngrade) : Boolean(prev.allowDowngrade),
            source: opts.source || 'local',
            updatedAt: new Date().toISOString(),
            revision: this._state.revision,
        };
        const oldHistory = this._state.history.slice();
        this._state.clients[key] = entry;
        this._pushHistory({
            type: 'client-updated',
            source: entry.source,
            key: entry.key,
            version: entry.version,
            channelId: entry.channelId,
        });
        if (!this._saveState()) {
            this._state.revision--;
            this._state.history = oldHistory;
            if (prev.key) this._state.clients[key] = prev;
            else delete this._state.clients[key];
            throw new Error('协议配置写入失败，未应用到运行时');
        }
        if (prev.enabled !== false && entry.enabled === false) this._releaseRuntimeVersion(prev);
        this._syncRuntimeOverrides();
        return entry;
    }

    deleteClientProtocol(key) {
        const clean = String(key || '').trim();
        if (!clean || !this._state.clients[clean]) {
            throw new Error(`未找到自定义/覆写客户端记录: ${clean}`);
        }
        this._releaseRuntimeVersion(this._state.clients[clean]);
        delete this._state.clients[clean];
        this._state.revision += 1;
        this._syncRuntimeOverrides();
        this._pushHistory({ type: 'client-removed', key: clean });
        this._saveState();
        return { ok: true, key: clean };
    }

    async probeCustomClient(key, opts = {}) {
        const entry = this._state.clients[key];
        if (!entry || !entry.probeUrl || entry.probeMode === 'none') {
            throw new Error(`客户端 ${key} 未配置自定义探测源 URL`);
        }
        await this._assertResolvedSafe(entry.probeUrl);
        const res = await this._doFetch(entry.probeUrl, {
            method: 'GET',
            headers: { Accept: 'application/json, text/plain, */*', 'User-Agent': 'ChannelProxyHub-ProtocolSync/1.0' },
            timeoutMs: 12_000,
        });
        if (!res.ok) throw new Error(`探测源返回 HTTP ${res.status}`);
        let discovered = '';
        if (entry.probeMode === 'json' || entry.probeMode === 'npm' || entry.probeMode === 'pypi' || entry.probeMode === 'github') {
            const data = await res.json();
            const defaultPath = entry.probeMode === 'npm' ? 'version' : entry.probeMode === 'pypi' ? 'info.version' : entry.probeMode === 'github' ? 'tag_name' : (entry.probePath || 'version');
            discovered = String(readJsonPath(data, entry.probePath || defaultPath) || '').trim().replace(/^v/i, '');
        } else {
            const text = await res.text();
            const pattern = entry.probePath || (entry.probeMode === 'yaml' ? '^version:\\s*([^\\s]+)' : '([0-9]+\\.[0-9]+\\.[0-9]+)');
            const m = new RegExp(pattern, 'm').exec(text);
            discovered = String(m?.[1] || m?.[0] || '').trim().replace(/^v/i, '');
        }
        if (!discovered) throw new Error('未能从探测响应中解析出版本号');
        const changed = compareSemver(discovered, entry.version) > 0;
        // Detect-only by default: only an explicit commit=true applies the discovered version.
        let applied = false;
        if (changed && opts.commit === true) {
            this.upsertClientProtocol({ ...entry, version: discovered }, { source: 'auto-probe' });
            applied = true;
            if (this._state.config.enabled && this._state.config.publisherEnabled && this._state.config.autoPushOnDetect) {
                void this.pushToSubscribers({ clientKeys: [key], trigger: 'auto-probe' }).catch(() => {});
            }
        }
        return { ok: true, key, previousVersion: entry.version, discovered, changed, applied };
    }

    // ── Publisher External Keys ───────────────────────────────────────────
    createPublishKey(input = {}) {
        const label = String(input.label || '').trim().slice(0, 64) || `外部同步密钥-${this._state.publishKeys.length + 1}`;
        const allowedClients = sanitizeClientFilter(input.allowedClients);
        const key = generateSyncKey('cph_ps_');
        // Only a SHA-256 digest + masked display prefix are persisted; the plaintext is returned once.
        const rec = {
            id: `psk-${crypto.randomBytes(6).toString('hex')}`,
            label,
            keyHash: hashSyncKey(key),
            keyMasked: maskSyncKey(key),
            enabled: true,
            allowedClients,
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            useCount: 0,
        };
        this._state.publishKeys.unshift(rec);
        this._saveState();
        return { ok: true, keyRecord: { ...rec }, plainKey: key };
    }

    updatePublishKey(id, patch = {}) {
        const rec = this._state.publishKeys.find((k) => k.id === id);
        if (!rec) throw new Error('外接同步密钥不存在');
        if (patch.label !== undefined) rec.label = String(patch.label || '').trim().slice(0, 64) || rec.label;
        if (patch.enabled !== undefined) rec.enabled = Boolean(patch.enabled);
        if (patch.allowedClients !== undefined) rec.allowedClients = sanitizeClientFilter(patch.allowedClients);
        this._saveState();
        return { ok: true };
    }

    deletePublishKey(id) {
        const idx = this._state.publishKeys.findIndex((k) => k.id === id);
        if (idx < 0) throw new Error('外接同步密钥不存在');
        this._state.publishKeys.splice(idx, 1);
        this._saveState();
        return { ok: true };
    }

    verifyPublishKey(req) {
        if (!this._state.config.enabled || !this._state.config.publisherEnabled) {
            return { ok: false, status: 403, error: '当前实例未开启协议更新对外同步服务' };
        }
        const token = extractBearerOrHeaderKey(req);
        if (!token) return { ok: false, status: 401, error: '缺少外接协议同步 Key (Authorization: Bearer / X-Protocol-Sync-Key)' };
        const tokenHash = hashSyncKey(token);
        const matched = this._state.publishKeys.find((k) => {
            if (k.enabled === false) return false;
            if (k.keyHash) return timingSafeStrEqual(k.keyHash, tokenHash);
            return Boolean(k.key) && timingSafeStrEqual(k.key, token);
        });
        if (!matched) return { ok: false, status: 401, error: '外接协议同步 Key 无效或已停用' };
        if (!matched.keyHash && matched.key) {
            // Lazy migration: replace legacy plaintext keys with their digest on first successful use.
            matched.keyHash = hashSyncKey(matched.key);
            matched.keyMasked = matched.keyMasked || maskSyncKey(matched.key);
            delete matched.key;
        }
        const now = Date.now();
        matched.lastUsedAt = new Date(now).toISOString();
        matched.useCount = Number(matched.useCount || 0) + 1;
        // Throttle persistence: at most one write per 5s for high-frequency feeds.
        if (!this._lastKeyUseSaveAt || now - this._lastKeyUseSaveAt > 5_000) {
            this._lastKeyUseSaveAt = now;
            this._saveState();
        }
        return { ok: true, keyRecord: matched };
    }

    // ── Downstream Push Subscribers ───────────────────────────────────────
    addSubscriber(input = {}, opts = {}) {
        let callbackUrl = normalizeUrlOrThrow(input.callbackUrl, '下游推送地址');
        try {
            const parsedCb = new URL(callbackUrl);
            if (!parsedCb.pathname || parsedCb.pathname === '/') {
                callbackUrl = `${parsedCb.origin}/api/protocol-sync/receive`;
            }
        } catch { /* already validated */ }
        const callbackKey = String(input.callbackKey || '').trim();
        if (!callbackKey || callbackKey.length < 12) {
            throw new Error('下游接收密钥长度不能少于 12 位');
        }
        const clientKeys = sanitizeClientFilter(input.clientKeys);
        const name = String(input.name || input.subscriberName || '').trim().slice(0, 64) || new URL(callbackUrl).host;
        const existing = this._state.subscribers.find((s) => s.callbackUrl === callbackUrl);
        if (existing) {
            // A different external key must NOT hijack another key's/manual subscriber; the owner
            // may only tighten (never widen) its own registration. The stored callbackKey requires proof.
            // Ownership proof: same registering key wins; an unclaimed/manual entry may only be
            // adopted by proving the existing callback secret. A different key can never take over.
            let sameOwner = false;
            if (opts.keyId) {
                sameOwner = existing.keyId ? existing.keyId === opts.keyId : Boolean(existing.callbackKey && timingSafeStrEqual(existing.callbackKey, callbackKey));
            }
            else {
                sameOwner = Boolean(existing.callbackKey && timingSafeStrEqual(existing.callbackKey, callbackKey));
            }
            if (!sameOwner) {
                const err = new Error('该推送回调地址已被其它订阅者占用');
                err.statusCode = 409;
                throw err;
            }
            if (opts.keyId && !existing.keyId) existing.keyId = opts.keyId;
            // Intersect rather than overwrite: an existing narrower filter must stay narrow.
            const prevKeys = Array.isArray(existing.clientKeys) && existing.clientKeys.length ? existing.clientKeys : ['*'];
            if (!prevKeys.includes('*')) {
                const narrowed = clientKeys.includes('*') ? prevKeys : clientKeys.filter((k) => prevKeys.includes(k));
                existing.clientKeys = narrowed.length > 0 ? narrowed : prevKeys;
            }
            else if (!clientKeys.includes('*')) {
                existing.clientKeys = clientKeys;
            }
            existing.name = existing.name || name;
            existing.callbackKey = callbackKey;
            existing.enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled !== false;
            this._saveState();
            return existing;
        }
        const rec = {
            id: `sub-${crypto.randomBytes(6).toString('hex')}`,
            name,
            callbackUrl,
            callbackKey,
            clientKeys,
            enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
            source: opts.source || 'manual',
            keyId: opts.keyId || null,
            createdAt: new Date().toISOString(),
            lastPushAt: null,
            lastPushStatus: null,
            lastPushError: null,
        };
        this._state.subscribers.unshift(rec);
        this._pushHistory({ type: 'subscriber-added', name: rec.name, callbackUrl: rec.callbackUrl, source: rec.source });
        this._saveState();
        return rec;
    }

    removeSubscriber(idOrUrl, { keyId = null } = {}) {
        const idx = this._state.subscribers.findIndex((s) => {
            // An external key may only remove subscribers it registered itself (never manual/admin or other keys' entries).
            if (keyId && s.keyId !== keyId) return false;
            return s.id === idOrUrl || s.callbackUrl === idOrUrl;
        });
        if (idx < 0) throw new Error('下游推送目标不存在');
        const [removed] = this._state.subscribers.splice(idx, 1);
        this._pushHistory({ type: 'subscriber-removed', name: removed.name, callbackUrl: removed.callbackUrl });
        this._saveState();
        return { ok: true };
    }

    /** True when a push would actually reach someone: publisher role on and at least one enabled subscriber. */
    hasPushTargets() {
        const cfg = this._state.config || {};
        return Boolean(cfg.enabled && cfg.publisherEnabled && (this._state.subscribers || []).some((s) => s.enabled !== false));
    }

    buildFeedPayload({ allowedClients = ['*'], onlyKeys = null, overrideVersions = null } = {}) {
        const all = this.listEffectiveClients();
        const overrides = overrideVersions && typeof overrideVersions === 'object' ? overrideVersions : null;
        const items = all.filter((c) => {
            if (!matchesClientFilter(allowedClients, c.key) || this.reviewFor(c.key)) return false;
            if (Array.isArray(onlyKeys) && onlyKeys.length > 0 && !onlyKeys.includes(c.key)) return false;
            return true;
        }).map((c) => ({
            key: c.key,
            label: c.label,
            channelId: c.channelId,
            version: (overrides && typeof overrides[c.key] === 'string' && overrides[c.key].trim()) ? overrides[c.key].trim() : c.version,
            userAgent: c.userAgent || '',
            headers: c.headers || {},
            ...(Array.isArray(c.removeHeaders) && c.removeHeaders.length ? { removeHeaders: c.removeHeaders } : {}),
            ...(c.runtimeVersions && Object.keys(c.runtimeVersions).length ? { runtimeVersions: c.runtimeVersions } : {}),
            ...(Array.isArray(c.pathRewrites) && c.pathRewrites.length ? { pathRewrites: c.pathRewrites } : {}),
            ...(c.queryParams && Object.keys(c.queryParams).length ? { queryParams: c.queryParams } : {}),
            ...(c.bodyDefaults && Object.keys(c.bodyDefaults).length ? { bodyDefaults: c.bodyDefaults } : {}),
            notes: c.notes || '',
            enabled: c.enabled !== false,
            updatedAt: c.updatedAt,
            revision: Number.isFinite(Number(c.revision)) ? Number(c.revision) : 0,
        }));
        return {
            ok: true,
            protocolVersion: 1,
            sourceNode: this._state.config.nodeName || 'channel-proxy-hub',
            sourceOrigin: this._state.config.selfPublicUrl ? (() => { try { return new URL(this._state.config.selfPublicUrl).origin; } catch { return ''; } })() : '',
            revision: this._state.revision,
            generatedAt: new Date().toISOString(),
            clients: items,
        };
    }

    async pushToSubscribers({ clientKeys = null, trigger = 'manual', subscriberId = null, overrideVersions = null, excludeOrigins = null } = {}) {
        if (!this._state.config.enabled || !this._state.config.publisherEnabled) {
            return { ok: false, skipped: 'publisher_disabled', results: [] };
        }
        const excludedSet = excludeOrigins
            ? new Set(Array.from(excludeOrigins).map((o) => String(o || '').trim().toLowerCase()).filter(Boolean))
            : null;
        const targets = (this._state.subscribers || []).filter((s) => {
            if (s.enabled === false) return false;
            if (subscriberId && s.id !== subscriberId) return false;
            if (excludedSet && excludedSet.size > 0) {
                try {
                    const subOrigin = new URL(s.callbackUrl).origin.toLowerCase();
                    if (excludedSet.has(subOrigin)) return false;
                } catch { /* ignore */ }
            }
            return true;
        });
        if (targets.length === 0) {
            return { ok: true, pushedCount: 0, totalTargets: 0, results: [] };
        }
        const onlyKeys = Array.isArray(clientKeys) && clientKeys.length > 0 ? clientKeys : null;
        // Bounded-concurrency fan-out; result order follows the target order.
        const results = new Array(targets.length);
        let cursor = 0;
        const worker = async () => {
            while (cursor < targets.length) {
                const i = cursor++;
                results[i] = await this._pushOneSubscriber(targets[i], { onlyKeys, trigger, overrideVersions });
            }
        };
        await Promise.all(Array.from({ length: Math.min(PUSH_CONCURRENCY, targets.length) }, worker));
        // Skipped targets (no matching clients) are not counted as push targets so the UI ratio is truthful.
        const effective = results.filter((r) => r && !r.skipped);
        const okCount = effective.filter((r) => r.ok).length;
        const pendingCount = effective.reduce((sum, r) => sum + (Number(r.pendingCount) || 0), 0);
        this._pushHistory({
            type: 'push-broadcast',
            trigger,
            totalTargets: effective.length,
            okCount,
            pendingCount,
            clientKeys: clientKeys || ['*'],
        });
        this._saveState();
        return { ok: true, pushedCount: okCount, totalTargets: effective.length, pendingCount, results };
    }

    /** One HTTP attempt. `retryable` is true only for transient failures (network/timeout, 429, 5xx). */
    async _pushAttempt(sub, body, trigger) {
        try {
            // Re-validate callback target at push time (defends against DNS rebinding after registration).
            await validatePushCallbackUrl(sub.callbackUrl);
        }
        catch (err) {
            return { ok: false, retryable: false, error: err?.message || String(err) };
        }
        try {
            const res = await this._doFetch(sub.callbackUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: `Bearer ${sub.callbackKey}`,
                    'X-Protocol-Sync-Key': sub.callbackKey,
                    'X-Protocol-Sync-Trigger': trigger,
                },
                body,
                timeoutMs: 15_000,
            });
            const text = await res.text().catch(() => '');
            const parsed = safeJsonParse(text, null);
            if (res.ok) return { ok: true, status: res.status, parsed };
            return {
                ok: false,
                status: res.status,
                retryable: res.status === 429 || res.status >= 500,
                error: parsed?.error || text.slice(0, 200) || `HTTP ${res.status}`,
            };
        }
        catch (err) {
            return { ok: false, retryable: true, error: err?.message || String(err) };
        }
    }

    async _pushOneSubscriber(sub, { onlyKeys, trigger, overrideVersions = null }) {
        const payload = this.buildFeedPayload({ allowedClients: sub.clientKeys || ['*'], onlyKeys, overrideVersions });
        if (payload.clients.length === 0) {
            return { id: sub.id, name: sub.name, ok: true, skipped: 'no_matching_clients' };
        }
        const body = JSON.stringify({ ...payload, trigger });
        const delays = Array.isArray(this.pushRetryDelaysMs) ? this.pushRetryDelaysMs : [];
        const t0 = Date.now();
        let r = null;
        let attempts = 0;
        for (let i = 0; i <= delays.length; i++) {
            if (i > 0) await sleepMs(Number(delays[i - 1]) || 0);
            attempts++;
            r = await this._pushAttempt(sub, body, trigger);
            if (r.ok || !r.retryable) break;
        }
        sub.lastPushAt = new Date().toISOString();
        const latencyMs = Date.now() - t0;
        if (r.ok) {
            sub.lastPushStatus = 'ok';
            sub.lastPushError = null;
            return {
                id: sub.id,
                name: sub.name,
                ok: true,
                status: r.status,
                confirmed: r.parsed?.ok === true && r.parsed?.appliedCount === payload.clients.length && !r.parsed?.pendingCount,
                appliedCount: Number(r.parsed?.appliedCount ?? 0),
                pendingCount: Number(r.parsed?.pendingCount ?? 0) || 0,
                attempts,
                latencyMs,
            };
        }
        sub.lastPushStatus = r.status ? `HTTP ${r.status}` : 'error';
        sub.lastPushError = r.error;
        return { id: sub.id, name: sub.name, ok: false, ...(r.status ? { status: r.status } : {}), error: r.error, attempts, latencyMs };
    }

    // ── Inbound Push Receiver (authenticated by this machine's receiveKey) ──
    /** Header-only receive-key check, usable from an onRequest hook before the body is parsed. */
    verifyReceiveKey(req) {
        if (!this._state.config.enabled || !this._state.config.receiverEnabled) {
            return { ok: false, status: 403, error: '当前实例未开启协议更新接收端' };
        }
        const expected = String(this._state.config.receiveKey || '').trim();
        if (!expected) {
            return { ok: false, status: 403, error: '当前实例尚未生成接收密钥' };
        }
        const token = extractBearerOrHeaderKey(req);
        if (!token || !timingSafeStrEqual(expected, token)) {
            return { ok: false, status: 401, error: '协议推送接收密钥校验失败' };
        }
        return { ok: true };
    }

    receivePush(req, body = {}) {
        const auth = this.verifyReceiveKey(req);
        if (!auth.ok) return auth;
        const rawItems = Array.isArray(body?.clients) ? body.clients : [];
        const items = rawItems.slice(0, 500); // hard cap per push payload
        const sourceNode = String(body?.sourceNode || 'upstream').slice(0, 64);
        const applied = this._applyIncomingClients(items, {
            filter: this._state.config.receiveAllowedClients || ['*'],
            source: `push:${sourceNode}`,
            autoApply: this._state.config.autoApplyIncoming !== false,
        });
        this._pushHistory({
            type: 'push-received',
            sourceNode,
            receivedCount: items.length,
            appliedCount: applied.applied.length,
            skippedCount: applied.skipped.length,
        });
        this._saveState();
        if (applied.applied.length > 0 && this._state.config.notifyWebhook) {
            const summary = applied.applied.slice(0, 5).map((a) => `${a.key}→${a.version}`).join('、');
            void this.notifier?.notify({
                event: 'protocol_sync_received',
                level: 'info',
                targetId: sourceNode,
                title: `[协议同步] 收到来自 ${sourceNode} 的 ${applied.applied.length} 项客户端协议更新`,
                message: `已实时热生效：${summary}${applied.applied.length > 5 ? ` 等共 ${applied.applied.length} 项` : ''}。`,
                details: { sourceNode, applied: applied.applied },
            });
        }
        if (applied.applied.length > 0 && this._state.config.enabled && this._state.config.publisherEnabled && this._state.config.autoPushOnDetect) {
            const excludeOrigins = [];
            if (body?.sourceOrigin) excludeOrigins.push(String(body.sourceOrigin));
            if (this._state.config.selfPublicUrl) {
                try { excludeOrigins.push(new URL(this._state.config.selfPublicUrl).origin); } catch { /* ignore */ }
            }
            void this.pushToSubscribers({
                clientKeys: applied.applied.map((a) => a.key),
                trigger: 'cascade-receive',
                excludeOrigins,
            }).catch(() => {});
        }
        return {
            ok: true,
            status: 200,
            sourceNode,
            appliedCount: applied.applied.length,
            pendingCount: applied.skipped.filter((x) => x.reason === 'pending_manual_apply').length,
            skippedCount: applied.skipped.length,
            applied: applied.applied,
            revision: this._state.revision,
        };
    }

    _applyIncomingClients(items, { filter = ['*'], source = 'upstream-pull', autoApply = true } = {}) {
        const applied = [];
        const skipped = [];
        for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const rawKey = String(item.key || '').trim();
            if (!rawKey || !/^[A-Za-z][A-Za-z0-9_-]{1,48}$/.test(rawKey)) {
                skipped.push({ key: rawKey, reason: 'invalid_key' });
                continue;
            }
            if (retiredClient(rawKey)) {
                skipped.push({ key: rawKey, reason: 'shared_client_doubao' });
                continue;
            }
            if (!matchesClientFilter(filter, rawKey)) {
                skipped.push({ key: rawKey, reason: 'filtered_out' });
                continue;
            }
            const ver = String(item.version || '').trim();
            if (!ver) {
                skipped.push({ key: rawKey, reason: 'missing_version' });
                continue;
            }
            if (!/^[0-9A-Za-z._-]{1,48}$/.test(ver)) {
                skipped.push({ key: rawKey, reason: 'invalid_version' });
                continue;
            }
            if (!this._state.clients[rawKey] && !BUILTIN_BY_KEY.has(rawKey) && Object.keys(this._state.clients || {}).length >= 200) {
                skipped.push({ key: rawKey, reason: 'client_limit' });
                continue;
            }
            const existing = this._state.clients[rawKey];
            const builtin = BUILTIN_BY_KEY.get(rawKey);
            const runtimeVer = Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, rawKey) ? getDynamicClientVersion(rawKey) : '';
            const curVer = pickHigherVersion(existing?.version, runtimeVer) || builtin?.version || '';
            const sameMeta = existing
                && existing.version === ver
                && (existing.userAgent || '') === String(item.userAgent || '')
                && JSON.stringify(existing.headers || {}) === JSON.stringify(sanitizeHeadersMap(item.headers))
                && JSON.stringify(sanitizeRemoveHeadersList(existing.removeHeaders)) === JSON.stringify(sanitizeRemoveHeadersList(item.removeHeaders))
                && JSON.stringify(sanitizeRuntimeVersionsMap(existing.runtimeVersions)) === JSON.stringify(sanitizeRuntimeVersionsMap(item.runtimeVersions))
                && JSON.stringify(sanitizePathRewritesList(existing.pathRewrites)) === JSON.stringify(sanitizePathRewritesList(item.pathRewrites))
                && JSON.stringify(sanitizeQueryParamsMap(existing.queryParams)) === JSON.stringify(sanitizeQueryParamsMap(item.queryParams))
                && JSON.stringify(sanitizeBodyDefaultsMap(existing.bodyDefaults)) === JSON.stringify(sanitizeBodyDefaultsMap(item.bodyDefaults));
            if (sameMeta) {
                skipped.push({ key: rawKey, reason: 'unchanged' });
                continue;
            }
            if (!autoApply || this.reviewFor(rawKey)) {
                // Selective mode: keep the incoming item as a pending decision for the admin to apply or dismiss.
                // Only one pending entry per client key is kept: a newer version replaces older ones, an older
                // version never displaces a newer pending version (prevents apply-order downgrades).
                const pendingList = this._state.incomingPending || (this._state.incomingPending = []);
                const sameKey = pendingList.filter((x) => x.key === rawKey);
                const bestPending = sameKey.reduce((best, x) => (!best || compareSemver(x.version, best) > 0 ? x.version : best), '');
                if (bestPending && compareSemver(ver, bestPending) < 0) {
                    skipped.push({ key: rawKey, reason: 'older_than_pending', pendingVersion: bestPending });
                    continue;
                }
                const entry = {
                    key: rawKey,
                    label: String(item.label || existing?.label || builtin?.label || rawKey).slice(0, 80),
                    // A remote may never re-target a builtin/existing client to another channel.
                    channelId: builtin?.channelId ?? existing?.channelId ?? String(item.channelId ?? '').slice(0, 48),
                    version: ver,
                    previousVersion: curVer || null,
                    userAgent: String(item.userAgent ?? '').slice(0, 512),
                    headers: sanitizeHeadersMap(item.headers),
                    removeHeaders: sanitizeRemoveHeadersList(item.removeHeaders),
                    runtimeVersions: sanitizeRuntimeVersionsMap(item.runtimeVersions),
                    pathRewrites: sanitizePathRewritesList(item.pathRewrites),
                    queryParams: sanitizeQueryParamsMap(item.queryParams),
                    bodyDefaults: sanitizeBodyDefaultsMap(item.bodyDefaults),
                    notes: String(item.notes ?? '').slice(0, 500),
                    source,
                    receivedAt: new Date().toISOString(),
                };
                // Drop older pending entries for the same key, then upsert this one at the head.
                this._state.incomingPending = [entry, ...pendingList.filter((x) => x.key !== rawKey)];
                if (this._state.incomingPending.length > 200) this._state.incomingPending.length = 200;
                skipped.push({ key: rawKey, reason: 'pending_manual_apply' });
                continue;
            }
            // Never downgrade from a remote source: attaching a UA/headers must not bypass this check.
            if (curVer && compareSemver(ver, curVer) < 0) {
                skipped.push({ key: rawKey, reason: 'older_version' });
                continue;
            }
            // A successfully auto-applied update supersedes any stale pending entry for the same client key.
            if (Array.isArray(this._state.incomingPending) && this._state.incomingPending.length > 0) {
                this._state.incomingPending = this._state.incomingPending.filter((x) => x.key !== rawKey || compareSemver(x.version, ver) > 0);
            }
            const saved = this.upsertClientProtocol({
                key: rawKey,
                label: item.label || existing?.label || builtin?.label || rawKey,
                channelId: builtin?.channelId ?? existing?.channelId ?? String(item.channelId ?? ''),
                version: ver,
                userAgent: item.userAgent ?? existing?.userAgent ?? '',
                headers: item.headers ?? existing?.headers ?? {},
                ...(item.removeHeaders !== undefined ? { removeHeaders: item.removeHeaders } : {}),
                ...(item.runtimeVersions !== undefined ? { runtimeVersions: item.runtimeVersions } : {}),
                ...(item.pathRewrites !== undefined ? { pathRewrites: item.pathRewrites } : {}),
                ...(item.queryParams !== undefined ? { queryParams: item.queryParams } : {}),
                ...(item.bodyDefaults !== undefined ? { bodyDefaults: item.bodyDefaults } : {}),
                notes: item.notes ?? existing?.notes ?? '',
                enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
            }, { source });
            applied.push({ key: saved.key, from: curVer || null, version: saved.version, channelId: saved.channelId });
        }
        return { applied, skipped };
    }

    applyIncomingPending({ keys = null, apply = true } = {}) {
        const list = this._state.incomingPending || [];
        if (list.length === 0) return { ok: true, applied: [], skipped: [], remaining: 0 };
        // Keys may be "key@version" (exact row, as the UI sends) or a bare key (all versions of that key).
        const rawWanted = Array.isArray(keys) && keys.length > 0
            ? keys.map((k) => typeof k === 'string' ? k : `${k?.key}@${k?.version}`).filter(Boolean)
            : null;
        const wantedIds = rawWanted ? new Set(rawWanted.filter((s) => s.includes('@'))) : null;
        const wantedKeys = rawWanted ? new Set(rawWanted.filter((s) => !s.includes('@'))) : null;
        const selected = [];
        const rest = [];
        for (const item of list) {
            const id = `${item.key}@${item.version}`;
            if (!rawWanted || wantedIds.has(id) || wantedKeys.has(item.key)) selected.push(item);
            else rest.push(item);
        }
        if (!apply) {
            this._state.incomingPending = rest;
            this._pushHistory({ type: 'incoming-dismissed', keys: selected.map((x) => `${x.key}@${x.version}`) });
            this._saveState();
            return { ok: true, dismissed: selected.length, remaining: rest.length };
        }
        const applied = [];
        const skipped = [];
        // Apply the highest version first per key so a stale lower-version row can never overwrite a newer one.
        const ordered = [...selected].sort((a, b) => compareSemver(b.version, a.version));
        for (const item of ordered) {
            const existing = this._state.clients[item.key];
            const builtin = BUILTIN_BY_KEY.get(item.key);
            const runtimeVer = Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, item.key) ? getDynamicClientVersion(item.key) : '';
            const curVer = pickHigherVersion(existing?.version, runtimeVer) || builtin?.version || '';
            if (curVer && compareSemver(item.version, curVer) < 0) {
                // Stale pending entry (runtime already moved past it): drop it instead of downgrading.
                skipped.push({ key: item.key, version: item.version, reason: 'older_version', current: curVer });
                continue;
            }
            try {
                const saved = this.upsertClientProtocol({
                    key: item.key,
                    label: item.label,
                    channelId: item.channelId,
                    version: item.version,
                    userAgent: item.userAgent,
                    headers: item.headers,
                    ...(item.removeHeaders !== undefined ? { removeHeaders: item.removeHeaders } : {}),
                    ...(item.runtimeVersions !== undefined ? { runtimeVersions: item.runtimeVersions } : {}),
                    ...(item.pathRewrites !== undefined ? { pathRewrites: item.pathRewrites } : {}),
                    ...(item.queryParams !== undefined ? { queryParams: item.queryParams } : {}),
                    ...(item.bodyDefaults !== undefined ? { bodyDefaults: item.bodyDefaults } : {}),
                    notes: item.notes,
                    enabled: true,
                }, { source: item.source || 'incoming-manual' });
                applied.push({ key: saved.key, from: item.previousVersion, version: saved.version, channelId: saved.channelId });
            }
            catch (err) {
                rest.push({ ...item, error: err?.message || String(err) });
            }
        }
        // Drop any remaining pending rows for keys that were applied at >= their version.
        const appliedVerByKey = new Map(applied.map((a) => [a.key, a.version]));
        const leftover = rest.filter((x) => {
            const av = appliedVerByKey.get(x.key);
            return !(av && compareSemver(x.version, av) <= 0);
        });
        this._state.incomingPending = leftover;
        this._pushHistory({ type: 'incoming-applied', applied: applied.map((a) => `${a.key}@${a.version}`), skipped: skipped.map((x) => `${x.key}@${x.version}`), dismissed: 0 });
        this._saveState();
        if (applied.length > 0 && this._state.config.enabled && this._state.config.publisherEnabled && this._state.config.autoPushOnDetect) {
            const excludeOrigins = [];
            if (this._state.config.selfPublicUrl) {
                try { excludeOrigins.push(new URL(this._state.config.selfPublicUrl).origin); } catch { /* ignore */ }
            }
            void this.pushToSubscribers({
                clientKeys: applied.map((a) => a.key),
                trigger: 'cascade-apply',
                excludeOrigins,
            }).catch(() => {});
        }
        return { ok: true, applied, skipped, remaining: leftover.length };
    }

    // ── Outbound Upstream Sources (connect using someone else's external Key!) ──
    addUpstream(input = {}) {
        const baseUrl = normalizeUrlOrThrow(input.baseUrl, '上游同步源地址', { stripSyncEndpoint: true });
        const apiKey = String(input.apiKey || '').trim();
        if (!apiKey || apiKey.length < 8) {
            throw new Error('请输入有效的上游外接 Key');
        }
        const name = String(input.name || '').trim().slice(0, 64) || new URL(baseUrl).host;
        const clientFilter = sanitizeClientFilter(input.clientFilter);
        const rec = {
            id: `ups-${crypto.randomBytes(6).toString('hex')}`,
            name,
            baseUrl,
            apiKey,
            clientFilter,
            enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
            autoRegisterPush: input.autoRegisterPush !== false,
            autoApply: input.autoApply !== false,
            createdAt: new Date().toISOString(),
            lastSyncAt: null,
            lastSyncStatus: null,
            lastSyncError: null,
            lastRevision: 0,
            subscribed: false,
        };
        this._state.upstreams.unshift(rec);
        this._saveState();
        this.startSchedule();
        return rec;
    }

    deleteUpstream(id) {
        const idx = this._state.upstreams.findIndex((u) => u.id === id);
        if (idx < 0) throw new Error('上游同步源不存在');
        this._state.upstreams.splice(idx, 1);
        this._saveState();
        this.startSchedule();
        return { ok: true };
    }

    async syncFromUpstream(id, { registerPush = null } = {}) {
        const ups = this._state.upstreams.find((u) => u.id === id);
        if (!ups) throw new Error('上游同步源不存在');
        // Fail closed when the receiver is switched off: registering a push callback on the upstream while
        // our own /receive answers 403 only produces failed pushes on the upstream side.
        if (!this._state.config.enabled || !this._state.config.receiverEnabled) {
            const err = new Error('当前实例未开启协议更新接收端（总开关与接收端开关均需开启）');
            err.statusCode = 409;
            throw err;
        }
        const cfg0 = this._state.config;
        const wantsPush = Boolean(registerPush ?? ups.autoRegisterPush);
        const shouldRegisterPush = wantsPush && Boolean(cfg0.selfPublicUrl) && Boolean(cfg0.receiverEnabled);
        let pushWarning = (wantsPush && !cfg0.selfPublicUrl)
            ? '未配置本机公网地址，已降级为纯拉取模式（填写本机公网地址后可自动注册实时推送）'
            : null;
        let res;
        let usedMode = 'pull';
        try {
            await this._assertResolvedSafe(ups.baseUrl);
            if (shouldRegisterPush) {
                // Re-read the live config after the await: saveConfig may have replaced this._state.config.
                // Mutating a stale object would lose a freshly generated receiveKey while the upstream
                // has already registered the callback with it.
                if (!this._state.config.receiveKey) {
                    this._state.config.receiveKey = generateSyncKey('cph_rx_');
                    this._saveState();
                }
                const cfg = this._state.config;
                usedMode = 'subscribe+pull';
                const callbackUrl = `${String(cfg.selfPublicUrl || '').replace(/\/+$/, '')}/api/protocol-sync/receive`;
                res = await this._doFetch(`${ups.baseUrl}/api/protocol-sync/subscribe`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                        Authorization: `Bearer ${ups.apiKey}`,
                        'X-Protocol-Sync-Key': ups.apiKey,
                    },
                    body: JSON.stringify({
                        subscriberName: cfg.nodeName || 'channel-proxy-hub',
                        callbackUrl,
                        callbackKey: cfg.receiveKey,
                        clientKeys: ups.clientFilter || ['*'],
                    }),
                    timeoutMs: 15_000,
                });
                // Graceful fallback: if the upstream cannot register a push callback (e.g. URL unreachable
                // from upstream / SSRF block / subscribe rejected), still pull the feed so sync keeps working.
                if (!res.ok) {
                    usedMode = 'pull-fallback';
                    pushWarning = `上游实时推送订阅失败 (HTTP ${res.status})，已自动降级为拉取模式并完成同步`;
                    ups.subscribed = false;
                    res = await this._doFetch(`${ups.baseUrl}/api/protocol-sync/feed`, {
                        method: 'GET',
                        headers: {
                            Accept: 'application/json',
                            Authorization: `Bearer ${ups.apiKey}`,
                            'X-Protocol-Sync-Key': ups.apiKey,
                        },
                        timeoutMs: 15_000,
                    });
                }
            } else {
                res = await this._doFetch(`${ups.baseUrl}/api/protocol-sync/feed`, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                        Authorization: `Bearer ${ups.apiKey}`,
                        'X-Protocol-Sync-Key': ups.apiKey,
                    },
                    timeoutMs: 15_000,
                });
            }
            const text = await res.text().catch(() => '');
            const data = safeJsonParse(text, null);
            // The upstream entry object itself is part of the live state; re-locate it defensively in case a
            // concurrent saveConfig replaced the state object during the network awaits.
            const liveUps = this._state.upstreams.find((u) => u.id === id) || ups;
            liveUps.lastSyncAt = new Date().toISOString();
            if (!res.ok || !data?.ok) {
                const errMsg = data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
                liveUps.lastSyncStatus = `HTTP ${res.status}`;
                liveUps.lastSyncError = errMsg;
                this._saveState();
                throw new Error(`同步上游 [${liveUps.name}] 失败: ${errMsg}`);
            }
            const items = Array.isArray(data.clients) ? data.clients : [];
            const applied = this._applyIncomingClients(items, {
                filter: liveUps.clientFilter || ['*'],
                source: `upstream:${liveUps.name}`,
                autoApply: liveUps.autoApply !== false,
            });
            liveUps.lastSyncStatus = 'ok';
            liveUps.lastSyncError = null;
            liveUps.lastRevision = Number(data.revision || liveUps.lastRevision || 0);
            if (shouldRegisterPush && usedMode === 'subscribe+pull') liveUps.subscribed = true;
            this._pushHistory({
                type: 'upstream-sync',
                mode: usedMode,
                upstreamName: liveUps.name,
                receivedCount: items.length,
                appliedCount: applied.applied.length,
            });
            this._saveState();
            return {
                ok: true,
                mode: usedMode,
                subscribed: Boolean(liveUps.subscribed),
                ...(pushWarning ? { pushWarning } : {}),
                receivedCount: items.length,
                appliedCount: applied.applied.length,
                applied: applied.applied,
                pendingCount: applied.skipped.filter((x) => x.reason === 'pending_manual_apply').length,
                skippedCount: applied.skipped.length,
                revision: liveUps.lastRevision,
            };
        } catch (err) {
            const liveUps = this._state.upstreams.find((u) => u.id === id) || ups;
            liveUps.lastSyncAt = new Date().toISOString();
            if (!liveUps.lastSyncStatus || liveUps.lastSyncStatus === 'ok') {
                liveUps.lastSyncStatus = 'error';
            }
            liveUps.lastSyncError = err?.message || String(err);
            this._saveState();
            throw err;
        }
    }

    async syncAllUpstreams() {
        if (!this._state.config.enabled || !this._state.config.receiverEnabled) return { ok: true, skipped: 'disabled', results: [] };
        const enabled = (this._state.upstreams || []).filter((u) => u.enabled !== false);
        const results = [];
        for (const u of enabled) {
            try {
                const r = await this.syncFromUpstream(u.id);
                results.push({ id: u.id, name: u.name, ...r });
            } catch (err) {
                results.push({ id: u.id, name: u.name, ok: false, error: err?.message || String(err) });
            }
        }
        return { ok: true, results };
    }

    startSchedule() {
        this.stopSchedule();
        const cfg = this._state.config;
        if (!cfg.enabled || !cfg.receiverEnabled || !cfg.pullIntervalMin || cfg.pullIntervalMin <= 0) return;
        const gen = (this._scheduleGen = (this._scheduleGen || 0) + 1);
        const enabledUpstreams = (this._state.upstreams || []).filter((u) => u.enabled !== false);
        if (enabledUpstreams.length === 0) return;
        const intervalMs = cfg.pullIntervalMin * 60_000;
        const scheduleNext = (delayMs) => {
            this._pullTimer = setTimeout(async () => {
                try {
                    await this.syncAllUpstreams();
                } catch {
                    // ignore transient pull errors
                }
                // A newer startSchedule() owns the timer now: this stale chain must stop instead of forking.
                if (gen === this._scheduleGen && this._state.config.enabled && this._state.config.pullIntervalMin > 0 && this._pullTimer) {
                    scheduleNext(this._state.config.pullIntervalMin * 60_000);
                }
            }, delayMs);
            this._pullTimer.unref?.();
        };
        scheduleNext(Math.min(intervalMs, 60_000));
    }

    stopSchedule() {
        if (this._pullTimer) {
            clearTimeout(this._pullTimer);
            this._pullTimer = null;
        }
    }
}
