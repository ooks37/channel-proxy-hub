import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const DOUBAO_ORIGIN = 'https://www.doubao.com';
export const DOUBAO_PASSPORT_ORIGIN = 'https://accounts.doubao.com';
export const DOUBAO_DEFAULT_BOT_ID = '7234781073513644036';
export const DOUBAO_WEB_AID = '497858';
export const DOUBAO_WORK_AID = '1044603';
export const DOUBAO_IDENTITY_AID = '582478';
export const DOUBAO_VERSION_CODE = '20800';
export const DOUBAO_RUNTIME_VERSION = '3.42.2';
export const DOUBAO_DEFAULT_PC_VERSION = '3.52.2';
export const DOUBAO_DEFAULT_MAX_HISTORY_CHARS = 24_000;

export const DOUBAO_ROUTES = Object.freeze({
    identity: '/passport/account/info/v2/',
    csrf: '/passport/safe/csrf_token/',
    qrcode: '/passport/web/get_qrcode/',
    qrcheck: '/passport/web/check_qrconnect/',
    launch: '/alice/user/launch',
    models: '/alice/slot/action_bar_v3/brief_list',
    quota: '/alice/commerce/sale/subscription/overview/',
    quotaName: '/alice/commerce/sale/subscription/entry/config/',
    campaignDetail: '/alice/ug/campaign/v3/detail/',
    campaignList: '/alice/ug/campaign/list/',
    campaignClaim: '/alice/ug/campaign/item/reward/claim/',
    landingCheckin: '/alice/ug/campaign/landing/checkin',
    chat: '/chat/completion',
});

export function getDoubaoPcVersion() {
    return getDynamicClientVersion('doubao', DOUBAO_DEFAULT_PC_VERSION);
}

export function getDoubaoUserAgent(isDesktop = false) {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    const major = String(chrome || '159').split('.')[0] || '159';
    const base = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    return isDesktop ? `${base} Doubao/${getDoubaoPcVersion()}` : base;
}

export function isValidDoubaoDeviceId(value) {
    const text = typeof value === 'string' ? value.trim() : (Number.isSafeInteger(value) ? String(value) : '');
    return text !== '0' && /^[A-Za-z0-9_-]{4,64}$/.test(text) ? text : '';
}

export function deterministicDoubaoDeviceId(seed = '') {
    const h = crypto.createHash('sha256').update(`doubao-dev:${seed || 'default'}`).digest('hex');
    const digits = Array.from(h.slice(0, 15), (c) => String(parseInt(c, 16) % 10)).join('');
    return '7' + digits;
}

export function extractCookieValue(cookieHeader, name) {
    if (!cookieHeader || !name) return '';
    const prefix = `${name}=`;
    for (const part of String(cookieHeader).split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length).trim();
    }
    return '';
}

const PROTECTED_DOUBAO_COOKIES = new Set([
    'sessionid',
    'sessionid_ss',
    'sid_tt',
    'sid_guard',
    'uid_tt',
    'uid_tt_ss',
    'passport_auth_status',
    'passport_auth_status_ss',
    'ttwid',
    'passport_csrf_token',
    'passport_csrf_token_default',
    's_v_web_id',
]);

export function generateDoubaoVerifyFp() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const rand = (n) => {
        const bytes = crypto.randomBytes(n);
        let out = '';
        for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length];
        return out;
    };
    const ts = Date.now().toString(36);
    return `verify_${ts}_${rand(8)}_${rand(4)}_4${rand(3)}_${rand(4)}_${rand(12)}`;
}

export function mergeCookieHeaders(existingHeader, setCookieHeaders = []) {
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
        const v = first.slice(idx + 1).trim();
        if (!k) continue;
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
            // Never let a subdomain cleanup Set-Cookie (e.g. Max-Age=0) wipe an already-valid auth cookie
            if (PROTECTED_DOUBAO_COOKIES.has(k.toLowerCase()) && pairs.get(k)) {
                continue;
            }
            pairs.delete(k);
            continue;
        }
        pairs.set(k, v);
    }
    return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function doubaoCookieDomainRank(domain) {
    const d = String(domain || '').trim().toLowerCase();
    if (d === 'www.doubao.com') return 4;
    if (d === '.doubao.com' || d === 'doubao.com') return 3;
    if (d.endsWith('.doubao.com') && d !== 'accounts.doubao.com') return 2;
    if (d === 'accounts.doubao.com') return 1;
    return 0;
}

export function normalizeDoubaoCookieString(raw) {
    if (Array.isArray(raw)) {
        const nowSec = Date.now() / 1000;
        const valid = raw
            .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string'
                && c.name.trim() !== '' && c.value.trim() !== ''
                && (!c.expires || c.expires < 0 || c.expires > nowSec))
            .sort((a, b) => doubaoCookieDomainRank(a.domain) - doubaoCookieDomainRank(b.domain));
        const pairs = new Map();
        for (const c of valid) {
            const k = c.name.trim();
            const v = c.value.trim();
            if (/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(k)) {
                pairs.set(k, v);
            }
        }
        return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let s = String(raw || '').trim();
    if (!s) return '';
    if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, '').trim();
    if (!s.includes('=') && /^[A-Za-z0-9._-]{16,}$/.test(s)) {
        return `sessionid=${s}`;
    }
    const pairs = new Map();
    for (const part of s.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf('=');
        if (idx <= 0) continue;
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(k)) {
            pairs.set(k, v);
        }
    }
    return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function parseDoubaoSessionInput(input = {}, { defaultProfile = 'web' } = {}) {
    let rawObj = {};
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) {
                    rawObj = { cookies: parsed };
                } else if (parsed && typeof parsed === 'object') {
                    if (Array.isArray(parsed.accounts) && parsed.accounts[0]) {
                        const first = parsed.accounts[0];
                        rawObj = { ...(first.session || first.pluginSecret || first), name: first.name };
                    } else if (parsed.session && typeof parsed.session === 'object') {
                        rawObj = { ...parsed.session, ...parsed };
                    } else {
                        rawObj = parsed;
                    }
                }
            } catch {
                rawObj = { cookieHeader: trimmed };
            }
        } else {
            rawObj = { cookieHeader: trimmed };
        }
    } else if (input && typeof input === 'object') {
        const cookieTrim = typeof input.cookieHeader === 'string' ? input.cookieHeader.trim() : '';
        const jsonSrc = (typeof input.sessionJson === 'string' && input.sessionJson.trim())
            ? input.sessionJson.trim()
            : ((cookieTrim.startsWith('{') || cookieTrim.startsWith('[')) ? cookieTrim : '');
        if (jsonSrc) {
            const inner = parseDoubaoSessionInput(jsonSrc, { defaultProfile });
            rawObj = { ...inner.credentials };
            for (const [k, v] of Object.entries(input)) {
                if (k === 'sessionJson') continue;
                if (k === 'cookieHeader' && typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) continue;
                if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '')) {
                    rawObj[k] = v;
                }
            }
        } else {
            rawObj = { ...input };
        }
    }

    const cookieSource = rawObj.cookies
        ?? rawObj.cookieHeader
        ?? rawObj.cookie_header
        ?? rawObj.cookie
        ?? rawObj.accessToken
        ?? rawObj.sessionid
        ?? rawObj.sessionId
        ?? '';
    const cookieHeader = normalizeDoubaoCookieString(cookieSource);
    const sessionid = extractCookieValue(cookieHeader, 'sessionid') || extractCookieValue(cookieHeader, 'sessionid_ss') || extractCookieValue(cookieHeader, 'sid_tt');
    const deviceId = isValidDoubaoDeviceId(rawObj.deviceId || rawObj.device_id || extractCookieValue(cookieHeader, 'device_id'));
    const webId = isValidDoubaoDeviceId(rawObj.webId || rawObj.web_id || extractCookieValue(cookieHeader, 'web_id') || deviceId);
    const fingerprint = String(
        rawObj.fingerprint
        || rawObj.fp
        || extractCookieValue(cookieHeader, 's_v_web_id')
        || extractCookieValue(cookieHeader, 'fp')
        || (deviceId ? `verify_${deviceId}` : ''),
    ).trim();
    const clientProfile = ['web', 'desktop'].includes(rawObj.clientProfile)
        ? rawObj.clientProfile
        : (defaultProfile === 'desktop'
            ? ((deviceId || String(rawObj.appId || '') === DOUBAO_WORK_AID) ? 'desktop' : 'web')
            : 'web');
    const appId = String(rawObj.appId || (clientProfile === 'desktop' ? DOUBAO_WORK_AID : DOUBAO_WEB_AID)).trim();
    const clientVersion = String(rawObj.clientVersion || rawObj.pcVersion || '').trim();
    const assistantBotId = String(rawObj.assistantBotId || rawObj.botId || '').trim();
    const userId = String(rawObj.userId || rawObj.uid || '').trim();
    const userAgent = String(rawObj.userAgent || '').trim();
    const modelCatalog = rawObj.modelCatalog && typeof rawObj.modelCatalog === 'object' ? rawObj.modelCatalog : undefined;

    const credentials = {
        cookieHeader,
        ...(sessionid ? { sessionid } : {}),
        clientProfile,
        appId,
        ...(deviceId ? { deviceId } : {}),
        ...(webId ? { webId } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(clientVersion ? { clientVersion } : {}),
        ...(assistantBotId ? { assistantBotId } : {}),
        ...(userId ? { userId } : {}),
        ...(userAgent ? { userAgent } : {}),
        ...(modelCatalog ? { modelCatalog } : {}),
    };

    return { credentials, hasSession: Boolean(sessionid), userId };
}

export function extractDoubaoUpstreamCode(payload) {
    if (!payload || typeof payload !== 'object') return 0;
    const candidates = [
        payload.upstream_code,
        payload.error_code,
        payload.error?.upstream_code,
        payload.error?.code,
        payload.data?.error_code,
        payload.code,
        payload.status_code,
    ];
    for (const c of candidates) {
        if (String(c) === '710022004') return 710022004;
    }
    for (const c of candidates) {
        if (/^\d{1,12}$/.test(String(c ?? '')) && Number(c) !== 0) return Number(c);
    }
    return 0;
}

export function isDoubaoVerifyDecision(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (extractDoubaoUpstreamCode(payload) === 710022004) return true;
    let dec = payload.extra?.decision ?? payload.decision;
    if (typeof dec === 'string' && dec.length <= 65536) {
        try { dec = JSON.parse(dec); } catch { dec = null; }
    }
    return dec?.type === 'verify';
}

function isDoubaoQuotaExhausted(status, low) {
    return status === 402 || /quota|usage.?exhausted|额度不足|次数已用完/i.test(low);
}

export function classifyDoubaoUpstreamError(status, body) {
    const obj = typeof body === 'object' && body !== null ? body : (() => {
        try { return JSON.parse(String(body || '')); } catch { return {}; }
    })();
    const code = extractDoubaoUpstreamCode(obj);
    const text = typeof body === 'string' ? body : JSON.stringify(obj || '');
    const low = text.toLowerCase();
    if (code === 710012001 || status === 401 || /login.?required|session.?expired|未登录|登录已失效/i.test(low)) {
        return 'token_expired';
    }
    if (status === 529) {
        return 'concurrency_limited';
    }
    if (code === 710022004 || isDoubaoVerifyDecision(obj)) {
        return 'quota_limited';
    }
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感|审核/i.test(low)) {
        return 'content_blocked';
    }
    if (status === 429 || code === 710022002 || (!isContextLengthError(status, low) && /rate.?limit|too many requests|频率|限流/i.test(low))) {
        return 'quota_limited';
    }
    if (!isContextLengthError(status, low) && isDoubaoQuotaExhausted(status, low)) {
        return 'quota_limited';
    }
    if (status === 403) {
        return 'token_expired';
    }
    if (status === 404 || /model.?not.?found/i.test(low)) {
        return 'fatal';
    }
    if (status >= 500 || status === 408 || status === 0) return 'transient';
    return 'fatal';
}

export function getDoubaoCooldownMs(status, body, headers = {}) {
    const obj = typeof body === 'object' && body !== null ? body : (() => {
        try { return JSON.parse(String(body || '')); } catch { return {}; }
    })();
    const code = extractDoubaoUpstreamCode(obj);
    const text = typeof body === 'string' ? body : JSON.stringify(obj || '');
    const low = text.toLowerCase();
    if (code === 710022004 || isDoubaoVerifyDecision(obj)) {
        return 10 * 60_000;
    }
    const retryAfter = Number(headers?.['retry-after'] || headers?.['Retry-After'] || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30 * 60_000, Math.max(5_000, Math.round(retryAfter * 1000)));
    }
    const cls = classifyDoubaoUpstreamError(status, obj);
    if (cls === 'quota_limited') {
        return isDoubaoQuotaExhausted(status, low) ? 30 * 60_000 : 2 * 60_000;
    }
    if (cls === 'token_expired') return 10 * 60_000;
    if (cls === 'transient') return 25_000;
    return 20_000;
}

export function buildDoubaoEndpointUrl(route, creds = {}, { isWork = false } = {}) {
    const pathname = DOUBAO_ROUTES[route] || route;
    const u = new URL(pathname, DOUBAO_ORIGIN);
    const pcVersion = creds.clientVersion || getDoubaoPcVersion();
    const isWebProfile = !isWork || creds.clientProfile === 'web';
    let q;
    if (route === 'identity') {
        q = {
            account_sdk_source: 'web',
            sdk_version: '2.2.5',
            aid: DOUBAO_IDENTITY_AID,
            real_aid: DOUBAO_IDENTITY_AID,
            device_platform: 'web',
            samantha_web: '1',
            'use-olympus-account': '1',
        };
    } else if (isWebProfile) {
        const aid = creds.appId && /^\d+$/.test(String(creds.appId)) ? String(creds.appId) : DOUBAO_WEB_AID;
        const lang = extractCookieValue(creds.cookieHeader, 'i18next') || 'zh';
        const region = extractCookieValue(creds.cookieHeader, 'flow_user_country') || 'CN';
        q = {
            aid,
            real_aid: aid,
            device_platform: 'web',
            web_platform: 'browser',
            doubao_device_platform: 'web',
            version_code: DOUBAO_VERSION_CODE,
            pkg_type: 'release_version',
            pc_version: pcVersion,
            doubao_pc_version: pcVersion,
            samantha_web: '1',
            'use-olympus-account': '1',
            language: lang,
            region,
            sys_region: region,
        };
    } else {
        q = {
            aid: DOUBAO_WORK_AID,
            real_aid: DOUBAO_WORK_AID,
            device_platform: 'web',
            version_code: DOUBAO_VERSION_CODE,
            samantha_web: '1',
            web_platform: 'desktop',
            doubao_device_platform: 'desktop',
            client_platform: 'pc_client',
            pkg_type: 'release_version',
            runtime: 'web',
            runtime_version: DOUBAO_RUNTIME_VERSION,
            pc_version: pcVersion,
            doubao_pc_version: pcVersion,
            'use-olympus-account': '1',
            language: 'zh',
            region: 'CN',
            sys_region: 'CN',
        };
    }

    const deviceId = isValidDoubaoDeviceId(creds.deviceId) || extractCookieValue(creds.cookieHeader, 'device_id');
    const webId = isValidDoubaoDeviceId(creds.webId) || extractCookieValue(creds.cookieHeader, 'web_id') || deviceId;
    const fp = creds.fingerprint || extractCookieValue(creds.cookieHeader, 's_v_web_id') || extractCookieValue(creds.cookieHeader, 'fp') || (deviceId ? `verify_${deviceId}` : '');
    if (deviceId) q.device_id = deviceId;
    if (webId) q.web_id = webId;
    if (fp) q.fp = fp;

    for (const [k, v] of Object.entries(q)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
            u.searchParams.set(k, String(v));
        }
    }
    return u.href;
}

export function buildDoubaoHeaders(creds = {}, { isWork = false, isStream = false } = {}) {
    const isDesktop = isWork && creds.clientProfile !== 'web';
    const csrf = extractCookieValue(creds.cookieHeader, 'passport_csrf_token')
        || extractCookieValue(creds.cookieHeader, 'passport_csrf_token_default');
    const headers = {
        Cookie: creds.cookieHeader || '',
        Origin: DOUBAO_ORIGIN,
        Referer: `${DOUBAO_ORIGIN}/chat/`,
        'Agw-Js-Conv': 'str',
        Accept: isStream ? 'text/event-stream, application/json' : 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': creds.userAgent || getDoubaoUserAgent(isDesktop),
    };
    if (csrf) headers['X-Tt-Passport-Csrf-Token'] = csrf;
    return headers;
}

export function parseDoubaoCatalog(reply) {
    const index = new Map();
    const str = (v) => (typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''));
    const clean = (v) => str(v).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100);
    const arr = (v) => (Array.isArray(v) ? v : []);
    const plain = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

    function record(entry, mode = {}) {
        const id = str(entry?.model_item_key ?? entry?.item_id);
        if (!/^[\w.:/%+-]{1,160}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) return;
        const agentMode = Number(mode.agent_mode ?? entry.agent_mode) || 0;
        const modeId = str(mode.mode_id ?? entry.default_mode);
        const depth = Number(entry.menu_type ?? entry.item_id ?? id) || 0;
        let extra = entry.model_extra_params;
        if (typeof extra === 'string') {
            try { extra = JSON.parse(extra); } catch { extra = null; }
        }
        const model = {
            id,
            name: clean(entry.name) || id,
            modeId,
            agentMode,
            modeName: clean(mode.name),
            deepThink: modeId === '2' && depth === 4 ? 3 : depth,
            extra: plain(extra) ? extra : {},
        };
        if (!index.has(id)) index.set(id, new Map());
        index.get(id).set(`${modeId}|${agentMode}`, model);
    }

    for (const item of arr(reply?.data?.entry_list)) {
        const config = item?.active_switch_conf;
        if (!config) continue;
        if (!config.use_menu_conf_v2) {
            for (const entry of arr(config.menu_conf?.item_list)) record(entry);
            continue;
        }
        const v2 = config.menu_conf_v2;
        const modes = arr(v2?.mode_list?.item_list);
        for (const mode of modes) {
            for (const model of arr(mode?.model_list?.item_list)) record(model, mode);
        }
        for (const model of arr(v2?.model_list?.item_list)) {
            const id = str(model?.model_item_key ?? model?.item_id);
            const supported = modes.filter((m) => {
                const modeId = str(m?.mode_id);
                const listed = (r) => str(r?.model_item_key ?? r?.item_id ?? r);
                return (!Array.isArray(model?.conversation_mode_list) || model.conversation_mode_list.map(str).includes(modeId))
                    && (!Array.isArray(m?.support_models) || m.support_models.map(listed).includes(id));
            });
            const rank = (m) => (m.mode_id == null
                ? 0
                : str(m.mode_id) === str(model.default_mode)
                    ? 3
                    : str(m.mode_id) === str(v2?.default_select_mode_map?.new_chat?.mode_id)
                        ? 2
                        : Number(m.agent_mode) === 2 ? 1 : 0);
            if (supported.length) record(model, supported.reduce((a, b) => (rank(a) >= rank(b) ? a : b)));
            else if (!modes.length) record(model);
        }
    }

    const result = Object.create(null);
    for (const [id, group] of index) {
        if (group.size === 1) {
            result[id] = group.values().next().value;
            continue;
        }
        for (const m of group.values()) {
            const tag = encodeURIComponent(m.modeId || `agent-${m.agentMode}`);
            result[`${tag}::${encodeURIComponent(id)}`] = m;
        }
    }
    return result;
}

export function parseDoubaoQuota(overview, entry = {}) {
    const data = overview?.data ?? overview ?? {};
    const arr = (v) => (Array.isArray(v) ? v : []);
    const clean = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100).trim();
    const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);
    const limits = (section) => arr(section?.window_limit_groups).flatMap((g) => arr(g?.window_limits).map((w) => ({
        group: clean(g?.feature_group_name),
        window: w,
    })));
    const subOnly = (section) => limits(section).filter(({ window: w }) => [1, 2, 4].includes(Number(w?.window_type)));
    const usable = (section) => !section?.usage_exhausted && subOnly(section).length > 0;
    const personal = data.member_info?.hasActiveSubscription === true;
    const enterprise = data.member_info?.hasEnterpriseSubscription === true
        && (!personal || usable(data.enterprise_window_limit_section) || !usable(data.window_limit_section));
    const rows = subOnly(enterprise ? data.enterprise_window_limit_section : (personal ? data.window_limit_section : null));
    if (!enterprise) {
        rows.push(...limits(data.quota_package_section).filter(({ window: w }) => Number(w?.window_type) === 3));
    }

    let totalCredits = 0;
    let usedCredits = 0;
    let remainKnown = false;
    const windows = rows.map(({ group, window: w }) => {
        const type = Number(w.window_type);
        const timeLabel = { 1: '5 小时', 2: '近 7 天', 4: '每月' }[type] || '订阅额度';
        const pct = num(w.used_percent);
        const used = num(w.used_amount);
        const total = num(w.total_amount);
        const unlimited = w.unlimited === true || (type === 1 && w.exemption?.active === true);
        if (!unlimited && total !== undefined && used !== undefined) {
            totalCredits += total;
            usedCredits += Math.min(total, used);
            remainKnown = true;
        }
        return {
            label: [group, timeLabel].filter(Boolean).join(' '),
            unlimited,
            usedPercent: unlimited ? 0 : (pct ?? (used !== undefined && total > 0 ? Math.round((used / total) * 100) : undefined)),
            used,
            total,
            remain: !unlimited && total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined,
        };
    });

    if (!enterprise) {
        const bonus = limits(data.incentive_quota_section).find(({ window: w }) => Number(w?.window_type) === 3)?.window;
        if (bonus) {
            const total = num(bonus.total_amount);
            const used = num(bonus.used_amount);
            const balance = total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined;
            if (balance !== undefined) {
                totalCredits += total;
                usedCredits += Math.min(total, used);
                remainKnown = true;
            }
            windows.push({ label: '奖励额度', unlimited: false, used, total, remain: balance });
        }
    }

    const planName = clean(
        entry?.data?.membership_display_name
        ?? entry?.data?.current_subscription?.display?.short_name
        ?? data.membership_display_name
        ?? data.current_subscription?.display?.short_name,
    ) || (enterprise ? '豆包企业版' : personal ? '豆包会员' : '豆包免费版');

    const remain = remainKnown ? Math.max(0, Math.round((totalCredits - usedCredits) * 100) / 100) : null;
    return {
        planName,
        remainKnown,
        remain,
        total: remainKnown ? Math.round(totalCredits * 100) / 100 : null,
        used: remainKnown ? Math.round(usedCredits * 100) / 100 : null,
        windows,
    };
}

export async function readDoubaoWebContext(doRequest, creds) {
    const res = await doRequest({
        method: 'GET',
        url: `${DOUBAO_ORIGIN}/chat/`,
        headers: {
            Cookie: creds.cookieHeader || '',
            Accept: 'text/html',
            'User-Agent': creds.userAgent || getDoubaoUserAgent(false),
        },
        timeoutMs: 25_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`无法从豆包官网获取设备上下文 (HTTP ${res.status})`);
    }
    const html = String(res.rawText || '');
    const m = /window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/.exec(html);
    if (!m) throw new Error('豆包官网页面结构已变化，未找到 _ROUTER_DATA');
    let parsed;
    try {
        parsed = JSON.parse(m[1].trim().replace(/;$/, ''));
    } catch {
        throw new Error('豆包官网 _ROUTER_DATA JSON 解析失败');
    }
    const layout = parsed?.loaderData?.chat_layout?.chat_layout || {};
    const webId = isValidDoubaoDeviceId(layout?.launchCore?.web_id);
    const appId = String(layout?.aid || DOUBAO_WEB_AID);
    const pcVersion = typeof layout?.pc_version === 'string' && layout.pc_version.trim() ? layout.pc_version.trim() : getDoubaoPcVersion();
    // Session observations must not mutate the shared, release-managed version.
    const setCookies = res.headers?.['set-cookie'] || [];
    const cookieHeader = mergeCookieHeaders(creds.cookieHeader || '', setCookies);
    return {
        cookieHeader,
        ...(webId ? { deviceId: creds.deviceId || webId, webId } : {}),
        appId: /^\d+$/.test(appId) ? appId : DOUBAO_WEB_AID,
        clientVersion: pcVersion,
        fingerprint: creds.fingerprint || extractCookieValue(cookieHeader, 's_v_web_id') || extractCookieValue(cookieHeader, 'fp') || (webId ? `verify_${webId}` : ''),
    };
}

export async function fetchDoubaoIdentity(doRequest, creds) {
    const url = buildDoubaoEndpointUrl('identity', creds, { isWork: false });
    const res = await doRequest({
        method: 'GET',
        url,
        headers: buildDoubaoHeaders(creds, { isWork: false }),
        timeoutMs: 15_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`豆包身份校验失败 (HTTP ${res.status})`);
    }
    const d = res.data?.data || res.data || {};
    const uid = String(d.user_id_str || (Number.isSafeInteger(d.user_id) ? d.user_id : '') || '').trim();
    if (!uid || (res.data?.message && res.data.message !== 'success')) {
        throw new Error('豆包 Cookie 会话已失效，请重新扫码或导入 Cookie');
    }
    return {
        userId: uid,
        identity: `${uid}:${String(d.passport_enterprise_user_type || '0')}`,
        name: String(d.name || d.screen_name || '').trim() || `豆包-${uid.slice(-4)}`,
    };
}

export async function bootstrapDoubaoSession(doRequest, creds, { isWork = false } = {}) {
    let next = { ...creds };
    const hasDedicatedDesktopDevice = Boolean(
        isValidDoubaoDeviceId(creds.deviceId) &&
        (!creds.webId || String(creds.deviceId) !== String(creds.webId))
    );
    const keepDesktop = isWork && (creds.clientProfile === 'desktop' || hasDedicatedDesktopDevice);
    // Ensure fresh device context & pc_version if web profile or missing deviceId
    if (!isWork || next.clientProfile === 'web' || !isValidDoubaoDeviceId(next.deviceId)) {
        try {
            const webCtx = await readDoubaoWebContext(doRequest, next);
            next = {
                ...next,
                ...webCtx,
                clientProfile: keepDesktop ? 'desktop' : 'web',
                appId: keepDesktop ? DOUBAO_WORK_AID : webCtx.appId,
            };
        } catch {
            // Best effort: fall back to existing/deterministic context
        }
    }
    if (keepDesktop && isValidDoubaoDeviceId(next.deviceId)) {
        next.clientProfile = 'desktop';
        next.appId = DOUBAO_WORK_AID;
    }
    // Launch to obtain assistant_bot_id & campaign_group_code
    let campaignGroupCode = '';
    try {
        const launchRes = await doRequest({
            method: 'POST',
            url: buildDoubaoEndpointUrl('launch', next, { isWork }),
            headers: buildDoubaoHeaders(next, { isWork }),
            body: {},
            timeoutMs: 20_000,
        });
        if (launchRes.status >= 200 && launchRes.status < 300 && launchRes.data) {
            const bot = String(launchRes.data?.data?.assistant_bot_id || launchRes.data?.assistant_bot_id || '').trim();
            if (bot) next.assistantBotId = bot;
            campaignGroupCode = String(launchRes.data?.data?.ug_campaign_info?.campaign_group_code || '').trim();
        }
    } catch {
        // Ignore transient launch failure
    }
    // Fetch live model catalog if we have a bot_id
    const botId = next.assistantBotId || DOUBAO_DEFAULT_BOT_ID;
    try {
        const catRes = await doRequest({
            method: 'POST',
            url: buildDoubaoEndpointUrl('models', next, { isWork }),
            headers: buildDoubaoHeaders(next, { isWork }),
            body: { language_code: 'zh', bot_id: botId },
            timeoutMs: 20_000,
        });
        if (catRes.status >= 200 && catRes.status < 300 && catRes.data) {
            const parsed = parseDoubaoCatalog(catRes.data);
            if (Object.keys(parsed).length > 0) {
                next.modelCatalog = parsed;
            }
        }
    } catch {
        // Ignore transient catalog failure
    }
    return { credentials: next, campaignGroupCode };
}

function extractMessageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((p) => (typeof p === 'string' ? p : (p?.type === 'text' && typeof p.text === 'string' ? p.text : '')))
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

export function flattenDoubaoMessages(messages = [], maxChars = DOUBAO_DEFAULT_MAX_HISTORY_CHARS) {
    const normalized = Array.isArray(messages) ? messages : [];
    if (normalized.length === 0) return '';
    if (normalized.length === 1 && String(normalized[0]?.role || '').toLowerCase() === 'user' && !normalized[0]?.tool_calls?.length) {
        return extractMessageText(normalized[0].content);
    }
    const parts = [];
    for (const m of normalized) {
        const role = String(m?.role || 'user').toLowerCase();
        const roleTag = role === 'system' || role === 'developer' ? '[系统指令]'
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
        if (body) parts.push(`${roleTag}\n${body}`);
    }
    let joined = parts.join('\n\n');
    if (joined.length > maxChars) {
        // Keep system prompt (if first) + tail budget
        const firstSys = parts[0]?.startsWith('[系统指令]') ? `${parts[0].slice(0, Math.floor(maxChars * 0.25))}\n\n[...早期历史已压缩...]\n\n` : '';
        const tailBudget = Math.max(2000, maxChars - firstSys.length);
        joined = firstSys + joined.slice(-tailBudget);
    }
    return joined;
}

export function buildDoubaoToolTurn(body = {}, { isWork = false } = {}) {
    const rawTc = body.tool_choice;
    const isTcNone = rawTc === 'none' || (rawTc && typeof rawTc === 'object' && rawTc.type === 'none');
    const tools = Array.isArray(body.tools) && !isTcNone
        ? body.tools.filter((t) => t?.type === 'function' && t?.function?.name)
        : [];
    const basePrompt = flattenDoubaoMessages(body.messages || []);
    if (tools.length === 0) {
        if (!isWork) return { prompt: basePrompt, active: false };
        const guard = '[API运行约束] 当前处于纯文本 API 对话环境，严禁调用豆包内置的本地/云端工具、技能文档（skill）、文件读写、终端命令或沙箱环境；请勿创建外部文件或后台等待，直接把完整回答与代码输出在当前回复正文中。\n\n';
        return { prompt: `${guard}${basePrompt}`, active: false };
    }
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
        'NEVER invoke Doubao built-in sandbox, terminal, file or skill tools.',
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
                    if (typeof u === 'string' && u.startsWith('data:')) {
                        return { type: 'text', text: '[image omitted]' };
                    }
                }
                return p;
            });
        }
        return copy;
    });
    // Trim oversized conversation history to keep Doubao single-turn text block within safe bounds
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

export function buildDoubaoChatPayload({ account, creds, req, isWork = false, resolvedModelInfo = {} }) {
    const nowMs = Date.now();
    const msgId = crypto.randomUUID();
    const localDigits = Array.from(crypto.randomBytes(16), (b) => String(b % 10)).join('');
    const turn = buildDoubaoToolTurn(req.body || {}, { isWork });
    const botId = creds.assistantBotId || DOUBAO_DEFAULT_BOT_ID;
    const deepThink = Number.isFinite(Number(resolvedModelInfo.deepThink))
        ? Number(resolvedModelInfo.deepThink)
        : (isWork ? 10001 : 2);
    const modeId = String(resolvedModelInfo.modeId || (isWork ? '3' : ''));
    const agentMode = Number.isFinite(Number(resolvedModelInfo.agentMode))
        ? Number(resolvedModelInfo.agentMode)
        : (isWork ? 1 : 0);
    const modelItemKey = String(resolvedModelInfo.modelItemKey || '');
    const extraParams = resolvedModelInfo.extra && typeof resolvedModelInfo.extra === 'object' ? resolvedModelInfo.extra : {};

    const block = {
        block_type: 10000,
        content: {
            text_block: { text: turn.prompt || '你好', icon_url: '', icon_url_dark: '', summary: '' },
            pc_event_block: '',
        },
        block_id: crypto.randomUUID(),
        parent_id: '',
        meta_info: [],
        append_fields: [],
    };

    const option = {
        create_time_ms: nowMs,
        need_create_conversation: true,
        conversation_init_option: { need_ack_conversation: true },
        need_deep_think: deepThink,
        is_audio: false,
        answer_with_suggest: false,
        tts_switch: false,
        is_regen: false,
        is_replace: false,
        unique_key: crypto.randomUUID(),
        start_seq: 0,
        sse_recv_event_options: { support_chunk_delta: true },
        recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(nowMs / 1000), append_sse_event_scene: 0 },
        message_storage_type: 0,
    };

    const ext = {
        use_deep_think: String(deepThink),
        sub_conv_firstmet_type: '1',
        commerce_credit_config_enable: '0',
    };

    if (isWork || agentMode > 0 || modelItemKey) {
        const effKey = modelItemKey || '9';
        option.agent_mode = agentMode;
        option.model_config = { model_item_key: effKey, model_extra_params: extraParams };
        option.aggregate_params = {
            mode_id: modeId || '3',
            model_item_key: effKey,
            agent_mode: String(agentMode),
            ...(extraParams.provider_id ? { provider_id: extraParams.provider_id } : {}),
        };
        ext.agent_mode = String(agentMode);
        if (isWork) {
            ext.is_finish = '1';
        }
    }

    const payload = {
        client_meta: {
            local_conversation_id: `local_${localDigits}`,
            conversation_id: '',
            bot_id: botId,
            last_section_id: '',
            last_message_index: null,
        },
        messages: [{ local_message_id: msgId, content_block: [block], message_status: 0 }],
        option,
        user_context: [],
        ext,
    };

    return { payload, toolTurn: turn.active ? turn : null };
}

export function extractDoubaoCampaignTasks(payload, fallbackGroupCode = 'pc_incentive_task_mvp_v3') {
    const tasks = [];
    const seen = new Set();
    const visit = (o, current, depth) => {
        if (!o || typeof o !== 'object' || Array.isArray(o) || depth > 8 || tasks.length > 40) return;
        const g = String(o.campaign_group_code || o.campaign_code || current || fallbackGroupCode).trim();
        for (const key of ['tasks', 'campaigns', 'milestones']) {
            for (const t of Array.isArray(o[key]) ? o[key] : []) {
                if (!t || typeof t !== 'object') continue;
                const code = String(t.campaign_code || t.campaign_item_code || '').trim();
                if (!code) continue;
                const cg = String(t.campaign_group_code || g || fallbackGroupCode).trim();
                const uniqKey = `${cg}:${code}`;
                if (seen.has(uniqKey)) continue;
                seen.add(uniqKey);
                const isDaily = code === 'daily_signin' || typeof t.daily_checkin?.checked_in_today === 'boolean' || /daily[_-]?(?:signin|checkin)/i.test(code);
                const isMilestone = key === 'milestones' || /^points_milestone_/i.test(code);
                if (!isDaily && !isMilestone) continue;
                const direct = Number(t.reward_mode) === 2 || isMilestone;
                const st = Number(t.task_status);
                const checked = t.daily_checkin?.checked_in_today === true || st === 3;
                // daily_signin with reward_mode=2 is directly claimable at status 1/2/4;
                // milestones are only claimable when completed (status 2), not while still accumulating (status 1)
                const claimable = !checked && (isDaily ? (st === 2 || (direct && [1, 4].includes(st))) : st === 2);
                const body = claimable
                    ? (direct ? { task_id: String(t.task_id || ''), campaign_group_code: cg, campaign_item_code: code } : (t.task_id ? { task_id: String(t.task_id) } : null))
                    : null;
                tasks.push({
                    group: cg,
                    code,
                    title: String(t.title || code),
                    subtitle: String(t.subtitle || ''),
                    kind: isDaily ? 'daily' : 'milestone',
                    taskStatus: st,
                    rewardMode: Number(t.reward_mode || 0),
                    checked,
                    claimable: Boolean(body),
                    body,
                });
            }
        }
        visit(o.campaign_group, g, depth + 1);
        for (const c of Array.isArray(o.campaign_groups) ? o.campaign_groups : []) visit(c, g, depth + 1);
    };
    visit(payload?.data || payload, fallbackGroupCode, 0);
    return tasks;
}

export async function previewDoubaoWorkCampaigns(doRequest, creds) {
    const effDeviceId = isValidDoubaoDeviceId(creds.deviceId) || isValidDoubaoDeviceId(creds.webId);
    if (!effDeviceId) {
        return {
            daily_checkin: {
                activityId: 'daily_checkin',
                status: 'ineligible',
                label: '网页态跳过',
                detail: '当前账号无 deviceId / webId（网页版 aid=497858），桌面签到已保护跳过',
                checkedAt: Date.now(),
            },
        };
    }
    const desktopCreds = { ...creds, deviceId: effDeviceId, clientProfile: 'desktop', appId: DOUBAO_WORK_AID };
    const launchRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('launch', desktopCreds, { isWork: true }),
        headers: buildDoubaoHeaders(desktopCreds, { isWork: true }),
        body: {},
        timeoutMs: 15_000,
    });
    const groupCode = String(launchRes.data?.data?.ug_campaign_info?.campaign_group_code || 'pc_incentive_task_mvp_v3').trim();
    const listRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('campaignList', desktopCreds, { isWork: true }),
        headers: buildDoubaoHeaders(desktopCreds, { isWork: true }),
        body: { campaign_group_code: groupCode },
        timeoutMs: 15_000,
    });
    if (listRes.status < 200 || listRes.status >= 300) {
        return {
            daily_checkin: {
                activityId: 'daily_checkin',
                status: 'error',
                label: `探测失败(${listRes.status})`,
                detail: String(listRes.data?.msg || listRes.data?.message || `HTTP ${listRes.status}`),
                checkedAt: Date.now(),
            },
        };
    }
    const tasks = extractDoubaoCampaignTasks(listRes.data, groupCode);
    const dailyTask = tasks.find((t) => t.kind === 'daily');
    const claimableMilestones = tasks.filter((t) => t.kind === 'milestone' && t.claimable);
    if (!dailyTask && claimableMilestones.length === 0) {
        return {
            daily_checkin: {
                activityId: 'daily_checkin',
                status: 'ineligible',
                label: '暂无可用活动',
                detail: `活动组 ${groupCode} 当前未返回每日签到或可领里程碑`,
                checkedAt: Date.now(),
            },
        };
    }
    const items = tasks.map((t) => ({
        name: t.title,
        passed: t.checked,
        status: t.checked ? '已领取' : t.claimable ? '可领取' : '累计中',
        detail: t.subtitle || t.code,
    }));
    if (dailyTask?.claimable || claimableMilestones.length > 0) {
        const msHint = claimableMilestones.length > 0 ? ` + ${claimableMilestones.length}项里程碑` : '';
        return {
            daily_checkin: {
                activityId: 'daily_checkin',
                status: 'claimable',
                label: `可签到${msHint}`,
                detail: `桌面模式 (${groupCode}) 检测到可领奖励：${[dailyTask?.claimable ? dailyTask.title : '', ...claimableMilestones.map((m) => m.title)].filter(Boolean).join('、')}`,
                items,
                checkedAt: Date.now(),
            },
        };
    }
    return {
        daily_checkin: {
            activityId: 'daily_checkin',
            status: 'completed',
            label: '今日已签到',
            detail: `桌面模式 (${groupCode}) 今日每日签到已完成`,
            items,
            checkedAt: Date.now(),
        },
    };
}

export async function runDoubaoWorkCheckin(doRequest, creds) {
    const effDeviceId = isValidDoubaoDeviceId(creds.deviceId) || isValidDoubaoDeviceId(creds.webId);
    const hasDeviceId = Boolean(effDeviceId);
    if (!hasDeviceId && creds.clientProfile === 'web' && String(creds.appId || '') === DOUBAO_WEB_AID) {
        return {
            success: true,
            alreadyCompleted: true,
            message: '当前为网页版 Cookie（aid=497858），跳过桌面端签到接口以防触发 710010702 活动风控；对话与模型同步完全正常',
            rewardSummary: '网页态跳过',
            data: { skipped: true, reason: 'web_only' },
        };
    }

    // Use desktop campaign context (aid=1044603) whenever a valid deviceId/webId exists;
    // only persist desktop profile heal if the account had a dedicated desktop deviceId (distinct from webId).
    const hasDedicatedDesktopDevice = Boolean(
        isValidDoubaoDeviceId(creds.deviceId) &&
        (!creds.webId || String(creds.deviceId) !== String(creds.webId))
    );
    const needsProfileHeal = hasDedicatedDesktopDevice && (creds.clientProfile !== 'desktop' || String(creds.appId || '') !== DOUBAO_WORK_AID);
    const workCreds = hasDeviceId
        ? { ...creds, deviceId: effDeviceId, clientProfile: 'desktop', appId: DOUBAO_WORK_AID }
        : creds;
    const credPatch = needsProfileHeal ? { updatedCredentials: workCreds } : {};

    // Step 1: Discover campaign group via /alice/user/launch
    const launchRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('launch', workCreds, { isWork: true }),
        headers: buildDoubaoHeaders(workCreds, { isWork: true }),
        body: {},
        timeoutMs: 20_000,
    });
    const groupCode = String(launchRes.data?.data?.ug_campaign_info?.campaign_group_code || 'pc_incentive_task_mvp_v3').trim();

    // Step 2: Try landing checkin endpoint (verified in yyydsz/doubao2api)
    const landingRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('landingCheckin', workCreds, { isWork: true }),
        headers: buildDoubaoHeaders(workCreds, { isWork: true }),
        body: { scene: groupCode, biz_params: {} },
        timeoutMs: 20_000,
    });
    const lp = landingRes.data && typeof landingRes.data === 'object' ? landingRes.data : {};
    const lpCode = Number(lp.code ?? lp.error_code ?? 0);
    let landingOutcome = null;
    if (landingRes.status >= 200 && landingRes.status < 300 && lpCode === 0) {
        const d = lp.data || {};
        if (d.idempotent) {
            landingOutcome = {
                success: true,
                alreadyCompleted: true,
                message: `豆包工作今日已签到${d.continuous_days ? `（连续 ${d.continuous_days} 天）` : ''}`,
                rewardSummary: d.reward_amount ? `+${d.reward_amount} 积分(已领)` : '今日已签',
                data: lp,
                ...credPatch,
            };
        } else if (d.checked_in) {
            landingOutcome = {
                success: true,
                message: `豆包工作每日签到成功${d.reward_amount ? `，获得 +${d.reward_amount} 积分` : ''}${d.continuous_days ? `（连续 ${d.continuous_days} 天）` : ''}`,
                rewardSummary: d.reward_amount ? `+${d.reward_amount} 积分` : '签到成功',
                data: lp,
                ...credPatch,
            };
        }
    }

    // Step 3: Always query /alice/ug/campaign/list/ to claim daily_signin (if landingCheckin didn't cover it, e.g. 710010702)
    // AND claim any unlocked points_milestone_* bonus rewards!
    const listRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('campaignList', workCreds, { isWork: true }),
        headers: buildDoubaoHeaders(workCreds, { isWork: true }),
        body: { campaign_group_code: groupCode },
        timeoutMs: 20_000,
    }).catch(() => ({ status: 0, data: null }));

    const tasks = listRes.status >= 200 && listRes.status < 300 && listRes.data
        ? extractDoubaoCampaignTasks(listRes.data, groupCode)
        : [];

    const claimNotes = [];
    let totalClaimedReward = 0;
    let dailyClaimedViaList = false;
    let dailyAlreadyViaList = false;

    for (const t of tasks) {
        if (t.kind === 'daily') {
            if (landingOutcome) continue;
            if (t.checked) {
                dailyAlreadyViaList = true;
                continue;
            }
            if (!t.body) continue;
            const claimRes = await doRequest({
                method: 'POST',
                url: buildDoubaoEndpointUrl('campaignClaim', workCreds, { isWork: true }),
                headers: buildDoubaoHeaders(workCreds, { isWork: true }),
                body: t.body,
                timeoutMs: 20_000,
            }).catch(() => ({ status: 0, data: null }));
            const cData = claimRes.data && typeof claimRes.data === 'object' ? claimRes.data : {};
            const cCode = Number(cData.code ?? cData.error_code ?? 0);
            const cMsg = String(cData.message || cData.msg || '');
            if (claimRes.status >= 200 && claimRes.status < 300 && cCode === 0) {
                dailyClaimedViaList = true;
                const amt = Number(cData.data?.reward_amount ?? cData.data?.amount ?? cData.data?.points ?? 0) || 0;
                totalClaimedReward += amt;
                claimNotes.push(`${t.title}${amt > 0 ? ` (+${amt}点)` : '已领取'}`);
            } else if (/已签|已领|already|idempotent|repeat/i.test(cMsg)) {
                dailyAlreadyViaList = true;
            }
        } else if (t.kind === 'milestone' && t.claimable && t.body) {
            const claimRes = await doRequest({
                method: 'POST',
                url: buildDoubaoEndpointUrl('campaignClaim', workCreds, { isWork: true }),
                headers: buildDoubaoHeaders(workCreds, { isWork: true }),
                body: t.body,
                timeoutMs: 20_000,
            }).catch(() => ({ status: 0, data: null }));
            const cData = claimRes.data && typeof claimRes.data === 'object' ? claimRes.data : {};
            if (claimRes.status >= 200 && claimRes.status < 300 && Number(cData.code ?? 0) === 0) {
                const amt = Number(cData.data?.reward_amount ?? cData.data?.amount ?? cData.data?.points ?? 0) || 0;
                totalClaimedReward += amt;
                claimNotes.push(`${t.title}${amt > 0 ? ` (+${amt}点)` : (t.subtitle ? ` (${t.subtitle})` : '已领')}`);
            }
        }
    }

    if (landingOutcome) {
        if (claimNotes.length > 0) {
            return {
                ...landingOutcome,
                alreadyCompleted: false,
                message: `${landingOutcome.message}；额外领取：${claimNotes.join('、')}`,
                rewardSummary: totalClaimedReward > 0 ? `+${totalClaimedReward} 积分` : landingOutcome.rewardSummary,
                data: { landing: lp, claimed: claimNotes, tasksCount: tasks.length },
            };
        }
        return landingOutcome;
    }

    if (dailyClaimedViaList || claimNotes.length > 0) {
        return {
            success: true,
            message: `豆包工作活动领取成功：${claimNotes.join('、')}`,
            rewardSummary: totalClaimedReward > 0 ? `+${totalClaimedReward} 积分` : '签到成功',
            data: { groupCode, claimed: claimNotes, tasksCount: tasks.length },
            ...credPatch,
        };
    }

    if (dailyAlreadyViaList) {
        return {
            success: true,
            alreadyCompleted: true,
            message: '豆包工作今日已完成签到',
            rewardSummary: '今日已签',
            data: { groupCode, tasksCount: tasks.length },
            ...credPatch,
        };
    }

    if (lpCode === 710010702) {
        return {
            success: true,
            alreadyCompleted: true,
            message: '当前账号暂无可用签到活动（710010702）',
            rewardSummary: '无活动',
            data: { skipped: true, reason: 'no_campaign', groupCode, tasksCount: tasks.length },
            ...credPatch,
        };
    }

    return {
        success: false,
        message: `豆包工作签到未成功 (HTTP ${landingRes.status}, code=${lpCode}): ${String(lp.message || lp.msg || landingRes.rawText || '').slice(0, 160)}`,
        ...credPatch,
    };
}

// ── Native Doubao QR Code Login (no Playwright needed!) ──────────────────────

export async function initDoubaoQrLogin(doRequest) {
    const ua = getDoubaoUserAgent(false);
    const baseHeaders = {
        'User-Agent': ua,
        Accept: 'application/json, text/plain, */*',
        Referer: `${DOUBAO_ORIGIN}/`,
        Origin: DOUBAO_ORIGIN,
    };
    let cookieJar = '';
    let webId = '';

    // 1. Visit /chat/ first to collect real ttwid / hook_slardar_session_id & live pc_version
    try {
        const chatRes = await doRequest({
            method: 'GET',
            url: `${DOUBAO_ORIGIN}/chat/`,
            headers: {
                'User-Agent': ua,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'zh-CN,zh;q=0.9',
            },
            timeoutMs: 15_000,
        });
        cookieJar = mergeCookieHeaders(cookieJar, chatRes.headers?.['set-cookie']);
        const html = String(chatRes.rawText || '');
        const m = /window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/.exec(html);
        if (m) {
            try {
                const parsed = JSON.parse(m[1].trim().replace(/;$/, ''));
                const layout = parsed?.loaderData?.chat_layout?.chat_layout || {};
                webId = isValidDoubaoDeviceId(layout?.launchCore?.web_id);

            } catch {}
        }
    } catch {
        // Best effort: proceed even if /chat/ warm-up failed
    }

    const fp = extractCookieValue(cookieJar, 's_v_web_id') || generateDoubaoVerifyFp();
    const commonQs = `aid=${DOUBAO_WEB_AID}&device_platform=web&account_sdk_source=web&language=zh&multi_login=1&fp=${encodeURIComponent(fp)}&verifyFp=${encodeURIComponent(fp)}`;
    const nextUrl = encodeURIComponent(DOUBAO_ORIGIN);

    // 2. Try accounts.doubao.com (2026 official passport host) first, falling back to www.doubao.com
    let lastError = '';
    for (const passportOrigin of [DOUBAO_PASSPORT_ORIGIN, DOUBAO_ORIGIN]) {
        let localJar = cookieJar;
        try {
            const csrfRes = await doRequest({
                method: 'GET',
                url: `${passportOrigin}${DOUBAO_ROUTES.csrf}?${commonQs}`,
                headers: {
                    ...baseHeaders,
                    ...(localJar ? { Cookie: localJar } : {}),
                },
                timeoutMs: 15_000,
            });
            localJar = mergeCookieHeaders(localJar, csrfRes.headers?.['set-cookie']);
            const csrfToken = String(
                csrfRes.data?.data?.passport_csrf_token
                || extractCookieValue(localJar, 'passport_csrf_token')
                || extractCookieValue(localJar, 'passport_csrf_token_default')
                || '',
            ).trim();

            const qrRes = await doRequest({
                method: 'GET',
                url: `${passportOrigin}${DOUBAO_ROUTES.qrcode}?next=${nextUrl}&${commonQs}`,
                headers: {
                    ...baseHeaders,
                    ...(csrfToken ? { 'x-tt-passport-csrf-token': csrfToken } : {}),
                    ...(localJar ? { Cookie: localJar } : {}),
                },
                timeoutMs: 15_000,
            });
            localJar = mergeCookieHeaders(localJar, qrRes.headers?.['set-cookie']);
            const qrData = qrRes.data?.data || {};
            const errCode = Number(qrData.error_code ?? qrRes.data?.error_code ?? -1);
            const token = String(qrData.token || '').trim();
            if (errCode !== 0 || !token) {
                lastError = `error_code=${errCode}: ${String(qrData.description || qrRes.data?.message || '').slice(0, 120)}`;
                continue;
            }
            const rawQr = String(qrData.qrcode || '').trim();
            const qrDataUrl = rawQr
                ? (rawQr.startsWith('data:') ? rawQr : `data:image/png;base64,${rawQr}`)
                : String(qrData.qrcode_url || '').trim();
            const expireSec = Number(qrData.expire_time || 0);
            const nowMs = Date.now();
            const expireAtMs = expireSec > 0
                ? Math.min(nowMs + 180_000, Math.max(nowMs + 45_000, expireSec * 1000))
                : nowMs + 90_000;
            return {
                token,
                csrfToken,
                cookieJar: localJar,
                qrDataUrl,
                passportOrigin,
                fp,
                ...(webId ? { webId } : {}),
                expireAtMs,
                authUrl: `${DOUBAO_ORIGIN}/chat/`,
            };
        } catch (err) {
            lastError = err?.message || String(err);
        }
    }
    throw new Error(`获取豆包登录二维码失败 (${lastError || '未知错误'})`);
}

export async function pollDoubaoQrLogin(doRequest, state) {
    const ua = getDoubaoUserAgent(false);
    const passportOrigin = state.passportOrigin || DOUBAO_PASSPORT_ORIGIN;
    const nextUrl = encodeURIComponent(DOUBAO_ORIGIN);
    const fpQs = state.fp ? `&fp=${encodeURIComponent(state.fp)}&verifyFp=${encodeURIComponent(state.fp)}` : '';
    const headers = {
        'User-Agent': ua,
        Accept: 'application/json, text/plain, */*',
        Referer: `${DOUBAO_ORIGIN}/`,
        Origin: DOUBAO_ORIGIN,
        ...(state.csrfToken ? { 'x-tt-passport-csrf-token': state.csrfToken } : {}),
        ...(state.cookieJar ? { Cookie: state.cookieJar } : {}),
    };
    const res = await doRequest({
        method: 'GET',
        url: `${passportOrigin}${DOUBAO_ROUTES.qrcheck}?next=${nextUrl}&token=${encodeURIComponent(state.token)}&aid=${DOUBAO_WEB_AID}&device_platform=web&account_sdk_source=web&language=zh&multi_login=1${fpQs}`,
        headers,
        timeoutMs: 15_000,
    });
    state.cookieJar = mergeCookieHeaders(state.cookieJar, res.headers?.['set-cookie']);
    const latestCsrf = extractCookieValue(state.cookieJar, 'passport_csrf_token') || extractCookieValue(state.cookieJar, 'passport_csrf_token_default');
    if (latestCsrf) state.csrfToken = latestCsrf;

    if (res.status >= 400) {
        return { state: 'failed', error: `豆包扫码状态检查异常 (HTTP ${res.status})，建议改用「云端官方页面登录」` };
    }

    const qrData = res.data?.data || {};
    const msg = String(res.data?.message || '').trim().toLowerCase();
    const errCode = Number(qrData.error_code ?? res.data?.error_code ?? 0);
    const desc = String(qrData.description || res.data?.description || '').trim();
    const status = String(qrData.status ?? '').trim().toLowerCase();

    if (errCode !== 0 || msg === 'error' || Boolean(qrData.captcha) || Boolean(qrData.verify_decision) || Boolean(qrData.decision_conf)) {
        if (errCode === 1009 || errCode === 1057 || /过期|expire/i.test(desc)) {
            return { state: 'expired', error: desc || '豆包登录二维码已过期，请重新发起或切换「云端官方页面登录」' };
        }
        return {
            state: 'failed',
            error: `豆包纯接口扫码触发安全校验/风控 (code=${errCode}${desc ? `: ${desc}` : ''})，请切换为「云端官方页面登录」完成登录`,
        };
    }

    if (status === 'expired' || status === '5' || status === 'timeout') {
        return { state: 'expired', error: '豆包登录二维码已过期（有效期约 60 秒），请重新发起或切换「云端官方页面登录」' };
    }
    if (status === 'refused' || status === 'cancel' || status === 'canceled' || status === 'cancelled' || status === '4') {
        return { state: 'failed', error: '手机端已取消或拒绝本次豆包登录' };
    }
    if (status === 'scanned' || status === '2') {
        return { state: 'scanned', hint: '已扫码，请在手机「豆包」App 上点击确认登录…' };
    }
    if (status !== 'confirmed' && status !== '3' && status !== 'success') {
        return { state: 'pending' };
    }

    const rawRedirect = String(qrData.redirect_url || res.data?.redirect_url || '').trim();
    let landedVerifyChallenge = false;
    if (rawRedirect) {
        let current = '';
        try {
            current = new URL(rawRedirect, passportOrigin).href;
        } catch {
            current = '';
        }
        for (let hop = 0; hop < 10 && current; hop++) {
            if (/\/(verify|captcha|security|risk|two_step|2fa)\b/i.test(current)) {
                landedVerifyChallenge = true;
            }
            const hopRes = await doRequest({
                method: 'GET',
                url: current,
                headers: {
                    'User-Agent': ua,
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    Referer: `${DOUBAO_ORIGIN}/`,
                    ...(state.cookieJar ? { Cookie: state.cookieJar } : {}),
                },
                redirect: 'manual',
                timeoutMs: 15_000,
            }).catch(() => null);
            if (!hopRes) break;
            state.cookieJar = mergeCookieHeaders(state.cookieJar, hopRes.headers?.['set-cookie']);
            const loc = hopRes.headers?.location || hopRes.headers?.Location;
            if (hopRes.status >= 300 && hopRes.status < 400 && loc) {
                try {
                    current = new URL(loc, current).href;
                    continue;
                } catch {
                    break;
                }
            }
            break;
        }
    }

    let sessionid = extractCookieValue(state.cookieJar, 'sessionid')
        || extractCookieValue(state.cookieJar, 'sessionid_ss')
        || extractCookieValue(state.cookieJar, 'sid_tt');

    // Final best-effort settle on www.doubao.com/chat/ if redirect did not land on www.doubao.com
    if (!sessionid) {
        const settleRes = await doRequest({
            method: 'GET',
            url: `${DOUBAO_ORIGIN}/chat/`,
            headers: {
                'User-Agent': ua,
                Accept: 'text/html',
                ...(state.cookieJar ? { Cookie: state.cookieJar } : {}),
            },
            timeoutMs: 12_000,
        }).catch(() => null);
        if (settleRes) {
            state.cookieJar = mergeCookieHeaders(state.cookieJar, settleRes.headers?.['set-cookie']);
            sessionid = extractCookieValue(state.cookieJar, 'sessionid')
                || extractCookieValue(state.cookieJar, 'sessionid_ss')
                || extractCookieValue(state.cookieJar, 'sid_tt');
        }
    }

    if (!sessionid) {
        return {
            state: 'failed',
            error: landedVerifyChallenge
                ? '扫码已确认，但豆包要求完成二次安全验证（纯接口模式无法弹窗验证），请切换为「云端官方页面登录」'
                : '扫码已确认，但未采集到有效 sessionid Cookie（可能被官网风控拦截），请切换为「云端官方页面登录」或手动粘贴 Cookie',
        };
    }

    return {
        state: 'confirmed',
        cookieHeader: state.cookieJar,
        sessionid,
    };
}
