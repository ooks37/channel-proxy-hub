import crypto from 'node:crypto';
import { getDynamicClientVersion, setDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const DOUBAO_ORIGIN = 'https://www.doubao.com';
export const DOUBAO_DEFAULT_BOT_ID = '7234781073513644036';
export const DOUBAO_WEB_AID = '497858';
export const DOUBAO_WORK_AID = '1044603';
export const DOUBAO_IDENTITY_AID = '582478';
export const DOUBAO_VERSION_CODE = '20800';
export const DOUBAO_RUNTIME_VERSION = '3.42.2';
export const DOUBAO_DEFAULT_PC_VERSION = '3.48.6';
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
    const chrome = getDynamicClientVersion('chrome', '158.0.8127.107');
    const major = String(chrome || '158').split('.')[0] || '158';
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

export function mergeCookieHeaders(existingHeader, setCookieHeaders = []) {
    const pairs = new Map();
    for (const part of String(existingHeader || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) pairs.set(k, v);
    }
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
    for (const raw of list) {
        const first = String(raw || '').split(';')[0].trim();
        const idx = first.indexOf('=');
        if (idx <= 0) continue;
        const k = first.slice(0, idx).trim();
        const v = first.slice(idx + 1).trim();
        if (k) pairs.set(k, v);
    }
    return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function normalizeDoubaoCookieString(raw) {
    if (Array.isArray(raw)) {
        const nowSec = Date.now() / 1000;
        return raw
            .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && (!c.expires || c.expires < 0 || c.expires > nowSec))
            .map((c) => `${c.name.trim()}=${c.value.trim()}`)
            .join('; ');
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
        if (typeof input.sessionJson === 'string' && input.sessionJson.trim()) {
            const inner = parseDoubaoSessionInput(input.sessionJson, { defaultProfile });
            rawObj = { ...inner.credentials, ...input };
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
    const sessionid = extractCookieValue(cookieHeader, 'sessionid') || extractCookieValue(cookieHeader, 'sessionid_ss');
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
        : (defaultProfile === 'desktop' && (deviceId || rawObj.appId === DOUBAO_WORK_AID) ? 'desktop' : defaultProfile);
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
    if (code === 710022004 || isDoubaoVerifyDecision(obj)) {
        return 'rate_limit';
    }
    if (status === 429 || code === 710022002 || /rate.?limit|too many|频率|限流/i.test(low)) {
        return 'rate_limit';
    }
    if (/quota|usage.?exhausted|额度不足|次数已用完/i.test(low)) {
        return 'quota_exhausted';
    }
    if (status === 404 || /model.?not.?found/i.test(low)) {
        return 'model_not_found';
    }
    if (status >= 500 || status === 0) return 'server_error';
    return 'unknown';
}

export function getDoubaoCooldownMs(status, body, headers = {}) {
    const obj = typeof body === 'object' && body !== null ? body : (() => {
        try { return JSON.parse(String(body || '')); } catch { return {}; }
    })();
    if (isDoubaoVerifyDecision(obj)) {
        return 10 * 60_000;
    }
    const retryAfter = Number(headers?.['retry-after'] || headers?.['Retry-After'] || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30 * 60_000, Math.max(5_000, Math.round(retryAfter * 1000)));
    }
    const cls = classifyDoubaoUpstreamError(status, obj);
    if (cls === 'quota_exhausted') return 30 * 60_000;
    if (cls === 'rate_limit') return 2 * 60_000;
    if (cls === 'token_expired') return 10 * 60_000;
    if (cls === 'server_error') return 25_000;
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
    if (pcVersion) {
        setDynamicClientVersion('doubao', pcVersion);
    }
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
    // Ensure fresh device context & pc_version if web profile or missing deviceId
    if (!isWork || next.clientProfile === 'web' || !isValidDoubaoDeviceId(next.deviceId)) {
        try {
            const webCtx = await readDoubaoWebContext(doRequest, next);
            next = {
                ...next,
                ...webCtx,
                clientProfile: isWork && isValidDoubaoDeviceId(creds.deviceId) && creds.clientProfile === 'desktop' ? 'desktop' : 'web',
                appId: isWork && isValidDoubaoDeviceId(creds.deviceId) && creds.clientProfile === 'desktop' ? DOUBAO_WORK_AID : webCtx.appId,
            };
        } catch {
            // Best effort: fall back to existing/deterministic context
        }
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
    const tools = Array.isArray(body.tools) && body.tool_choice !== 'none'
        ? body.tools.filter((t) => t?.type === 'function' && t?.function?.name)
        : [];
    const basePrompt = flattenDoubaoMessages(body.messages || []);
    if (tools.length === 0) {
        if (!isWork) return { prompt: basePrompt, active: false };
        const guard = '[API运行约束] 当前处于纯文本 API 对话环境，严禁调用豆包内置的本地/云端工具、技能文档（skill）、文件读写、终端命令或沙箱环境；请勿创建外部文件或后台等待，直接把完整回答与代码输出在当前回复正文中。\n\n';
        return { prompt: `${guard}${basePrompt}`, active: false };
    }
    const selectedName = body.tool_choice && typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
    const filtered = selectedName ? tools.filter((t) => t.function.name === selectedName) : tools;
    const forced = body.tool_choice === 'required' || Boolean(selectedName);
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
    return {
        prompt: `${instruction}\n${JSON.stringify({ tools: filtered, messages: body.messages || [] })}`,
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

export async function runDoubaoWorkCheckin(doRequest, creds) {
    const isWebOnly = creds.clientProfile === 'web' && String(creds.appId || '') === DOUBAO_WEB_AID && !isValidDoubaoDeviceId(creds.deviceId);
    if (isWebOnly) {
        return {
            success: true,
            alreadyCompleted: true,
            message: '当前为网页版 Cookie（aid=497858），跳过桌面端签到接口以防触发 710010702 活动风控；对话与模型同步完全正常',
            rewardSummary: '网页态跳过',
        };
    }

    // Step 1: Discover campaign group via /alice/user/launch
    const launchRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('launch', creds, { isWork: true }),
        headers: buildDoubaoHeaders(creds, { isWork: true }),
        body: {},
        timeoutMs: 20_000,
    });
    const groupCode = String(launchRes.data?.data?.ug_campaign_info?.campaign_group_code || 'pc_incentive_task_mvp_v3').trim();

    // Step 2: Try landing checkin endpoint (verified in yyydsz/doubao2api)
    const landingRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl('landingCheckin', creds, { isWork: true }),
        headers: buildDoubaoHeaders(creds, { isWork: true }),
        body: { scene: groupCode, biz_params: {} },
        timeoutMs: 20_000,
    });
    const lp = landingRes.data && typeof landingRes.data === 'object' ? landingRes.data : {};
    const lpCode = Number(lp.code ?? lp.error_code ?? 0);
    if (landingRes.status >= 200 && landingRes.status < 300 && lpCode === 0) {
        const d = lp.data || {};
        if (d.idempotent) {
            return {
                success: true,
                alreadyCompleted: true,
                message: `豆包工作今日已签到${d.continuous_days ? `（连续 ${d.continuous_days} 天）` : ''}`,
                rewardSummary: d.reward_amount ? `+${d.reward_amount} 积分(已领)` : '今日已签',
                data: lp,
            };
        }
        if (d.checked_in) {
            return {
                success: true,
                message: `豆包工作每日签到成功${d.reward_amount ? `，获得 +${d.reward_amount} 积分` : ''}${d.continuous_days ? `（连续 ${d.continuous_days} 天）` : ''}`,
                rewardSummary: d.reward_amount ? `+${d.reward_amount} 积分` : '签到成功',
                data: lp,
            };
        }
    }
    if (lpCode === 710010702) {
        return { success: true, alreadyCompleted: true, message: '当前账号暂无可用签到活动（710010702）', rewardSummary: '无活动' };
    }

    // Step 3: Fallback to campaign detail/list + item reward claim (verified in 3294798852/magpie-doubao-work)
    const detailRoute = groupCode === 'pc_incentive_task_mvp_v3' ? 'campaignDetail' : 'campaignList';
    const detailRes = await doRequest({
        method: 'POST',
        url: buildDoubaoEndpointUrl(detailRoute, creds, { isWork: true }),
        headers: buildDoubaoHeaders(creds, { isWork: true }),
        body: { campaign_group_code: groupCode },
        timeoutMs: 20_000,
    });
    if (detailRes.status >= 200 && detailRes.status < 300 && detailRes.data) {
        const tasks = [];
        const visit = (o, current, depth) => {
            if (!o || typeof o !== 'object' || Array.isArray(o) || depth > 8 || tasks.length > 20) return;
            const g = o.campaign_group_code || o.campaign_code || current;
            for (const key of ['tasks', 'campaigns', 'milestones']) {
                for (const t of Array.isArray(o[key]) ? o[key] : []) {
                    if (typeof t?.campaign_code !== 'string' || typeof t.daily_checkin?.checked_in_today !== 'boolean') continue;
                    const cg = t.campaign_group_code || g;
                    const direct = Number(t.reward_mode) === 2 || key === 'milestones';
                    const st = Number(t.task_status);
                    const claimable = st === 2 || (direct && [1, 4].includes(st));
                    const body = claimable ? (direct ? { task_id: '', campaign_group_code: cg, campaign_item_code: t.campaign_code } : (t.task_id ? { task_id: t.task_id } : null)) : null;
                    tasks.push({ group: cg, code: t.campaign_code, checked: t.daily_checkin.checked_in_today, body });
                }
            }
            visit(o.campaign_group, g, depth + 1);
            for (const c of Array.isArray(o.campaign_groups) ? o.campaign_groups : []) visit(c, g, depth + 1);
        };
        visit(detailRes.data.data || detailRes.data, groupCode, 0);
        if (tasks.length > 0) {
            const t = tasks[0];
            if (t.checked) {
                return { success: true, alreadyCompleted: true, message: '豆包工作今日已完成签到', rewardSummary: '今日已签' };
            }
            if (t.body) {
                const claimRes = await doRequest({
                    method: 'POST',
                    url: buildDoubaoEndpointUrl('campaignClaim', creds, { isWork: true }),
                    headers: buildDoubaoHeaders(creds, { isWork: true }),
                    body: t.body,
                    timeoutMs: 20_000,
                });
                if (claimRes.status >= 200 && claimRes.status < 300 && Number(claimRes.data?.code ?? 0) === 0) {
                    return { success: true, message: '豆包工作每日签到奖励领取成功', rewardSummary: '签到成功', data: claimRes.data };
                }
            }
        }
    }

    return {
        success: false,
        message: `豆包工作签到未成功 (HTTP ${landingRes.status}, code=${lpCode}): ${String(lp.message || lp.msg || landingRes.rawText || '').slice(0, 160)}`,
    };
}

// ── Native Doubao QR Code Login (no Playwright needed!) ──────────────────────

export async function initDoubaoQrLogin(doRequest) {
    const ua = getDoubaoUserAgent(false);
    const baseHeaders = {
        'User-Agent': ua,
        Accept: 'application/json, text/plain, */*',
        Referer: `${DOUBAO_ORIGIN}/chat/login`,
        Origin: DOUBAO_ORIGIN,
    };
    let cookieJar = '';

    // 1. Collect base ttwid / passport_csrf_token
    const csrfRes = await doRequest({
        method: 'GET',
        url: `${DOUBAO_ORIGIN}${DOUBAO_ROUTES.csrf}?aid=${DOUBAO_WEB_AID}`,
        headers: baseHeaders,
        timeoutMs: 15_000,
    });
    cookieJar = mergeCookieHeaders(cookieJar, csrfRes.headers?.['set-cookie']);
    const csrfToken = String(
        csrfRes.data?.data?.passport_csrf_token
        || extractCookieValue(cookieJar, 'passport_csrf_token')
        || extractCookieValue(cookieJar, 'passport_csrf_token_default')
        || '',
    ).trim();

    // 2. Request QR code PNG (base64) + polling token
    const nextUrl = encodeURIComponent(DOUBAO_ORIGIN);
    const qrRes = await doRequest({
        method: 'GET',
        url: `${DOUBAO_ORIGIN}${DOUBAO_ROUTES.qrcode}?next=${nextUrl}&aid=${DOUBAO_WEB_AID}`,
        headers: {
            ...baseHeaders,
            ...(csrfToken ? { 'x-tt-passport-csrf-token': csrfToken } : {}),
            ...(cookieJar ? { Cookie: cookieJar } : {}),
        },
        timeoutMs: 15_000,
    });
    cookieJar = mergeCookieHeaders(cookieJar, qrRes.headers?.['set-cookie']);
    const qrData = qrRes.data?.data || {};
    const errCode = Number(qrData.error_code ?? qrRes.data?.error_code ?? -1);
    const token = String(qrData.token || '').trim();
    if (errCode !== 0 || !token) {
        throw new Error(`获取豆包登录二维码失败 (error_code=${errCode}): ${String(qrData.description || qrRes.data?.message || '').slice(0, 120)}`);
    }
    const rawQr = String(qrData.qrcode || '').trim();
    const qrDataUrl = rawQr
        ? (rawQr.startsWith('data:') ? rawQr : `data:image/png;base64,${rawQr}`)
        : String(qrData.qrcode_url || '').trim();
    return {
        token,
        csrfToken,
        cookieJar,
        qrDataUrl,
        authUrl: `${DOUBAO_ORIGIN}/chat/login`,
    };
}

export async function pollDoubaoQrLogin(doRequest, state) {
    const ua = getDoubaoUserAgent(false);
    const nextUrl = encodeURIComponent(DOUBAO_ORIGIN);
    const headers = {
        'User-Agent': ua,
        Accept: 'application/json, text/plain, */*',
        Referer: `${DOUBAO_ORIGIN}/chat/login`,
        Origin: DOUBAO_ORIGIN,
        ...(state.csrfToken ? { 'x-tt-passport-csrf-token': state.csrfToken } : {}),
        ...(state.cookieJar ? { Cookie: state.cookieJar } : {}),
    };
    const res = await doRequest({
        method: 'GET',
        url: `${DOUBAO_ORIGIN}${DOUBAO_ROUTES.qrcheck}?next=${nextUrl}&token=${encodeURIComponent(state.token)}&aid=${DOUBAO_WEB_AID}`,
        headers,
        timeoutMs: 15_000,
    });
    state.cookieJar = mergeCookieHeaders(state.cookieJar, res.headers?.['set-cookie']);
    const qrData = res.data?.data || {};
    const status = String(qrData.status || '').trim();
    if (status === 'expired') {
        return { state: 'expired', error: '豆包登录二维码已过期，请重新发起' };
    }
    if (status === 'scanned') {
        return { state: 'scanned', hint: '已扫码，请在手机豆包 App 上确认登录…' };
    }
    if (status !== 'confirmed') {
        return { state: 'pending' };
    }
    const redirectUrl = String(qrData.redirect_url || '').trim();
    if (redirectUrl && /^https?:\/\//i.test(redirectUrl)) {
        // Follow redirect chain (up to 6 hops) collecting all Set-Cookie headers
        let current = redirectUrl;
        for (let hop = 0; hop < 6; hop++) {
            const hopRes = await doRequest({
                method: 'GET',
                url: current,
                headers: {
                    'User-Agent': ua,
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
                current = new URL(loc, current).href;
                continue;
            }
            break;
        }
    }
    return {
        state: 'confirmed',
        cookieHeader: state.cookieJar,
        sessionid: extractCookieValue(state.cookieJar, 'sessionid') || extractCookieValue(state.cookieJar, 'sessionid_ss'),
    };
}
