// Amazon Quick Account / QBS APIs over ZYAPI's proxy-enforced AccountTransport:
// profile/usage, api/ws-rpc (get_settings), Gateway /v1/discovery cellHost, and attachment uploads.

import crypto from 'node:crypto';
import { isGatewayProvider, QUICK_APP_VERSION, getQuickAppVersion, QUICK_SURFACE } from './oauth.js';

export const RECHECK_SECS = 30 * 60;
const SETTINGS_MS = 2 * 60_000;
const DLP_DONE = new Set(['COMPLETED', 'SKIPPED', 'NOT_APPLICABLE']);
const PLANS = {
    QUICK_LITE_FREE_TRIAL: 'Free Trial',
    QUICK_LITE_FREE_TIER: 'Free Tier',
    FREE_TRIAL: 'Free Trial',
    FREE_TIER: 'Free Tier',
    FREE: 'Free',
    PRO: 'Pro',
    TEAM: 'Team',
    ENTERPRISE: 'Enterprise',
};

const cells = new Map();
const settingsCache = new Map();

export class QbsError extends Error {
    constructor(message, status = 0) {
        super(message);
        this.status = status;
    }
}

function baseUrl(account) {
    const c = account?.credentials || {};
    const url = String(c.tenantUrl || c.tenant_url || '').trim().replace(/\/+$/, '');
    if (!url) throw new QbsError('Amazon Quick 账号缺少 tenantUrl，请重新登录', 401);
    return url.includes('://') ? url : `https://${url}`;
}

function bearerToken(account) {
    const c = account?.credentials || {};
    return String(c.accessToken || c.access_token || c.access || c.idToken || c.id_token || '').trim();
}

function tryJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}

export function unwrapQbs(text) {
    const outer = typeof text === 'string' ? tryJson(text) : text;
    let inner = outer?.eventResponse?.invokeAgentResponse ?? outer?.invokeAgentResponse ?? outer;
    if (typeof inner === 'string') inner = tryJson(inner) ?? inner;
    if (!inner || typeof inner !== 'object') return { status: 200, body: inner };
    const status = Number(inner.status ?? inner.statusCode) || 200;
    let body = 'body' in inner ? inner.body : inner;
    if (typeof body === 'string') body = tryJson(body) ?? body;
    return { status, body };
}

export async function cellHost(transport, account, signal) {
    const tenant = baseUrl(account);
    const known = cells.get(tenant);
    if (known && Date.now() < known.until) return known.host;
    let host = '';
    const token = bearerToken(account);
    if (!token) return '';
    try {
        const res = await transport.requestJson(account, {
            method: 'GET',
            url: `${tenant}/v1/discovery`,
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${token}`,
                'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
            },
            timeoutMs: 10_000,
            signal,
        });
        if (res.status >= 200 && res.status < 300 && typeof res.data?.cellHost === 'string') {
            host = res.data.cellHost.trim();
        }
    }
    catch {
        // fallback to tenant host
    }
    if (signal?.aborted) return '';
    cells.set(tenant, { host, until: Date.now() + (host ? 60 : 5) * 60_000 });
    return host;
}

export function forgetCell(account) {
    try {
        cells.delete(baseUrl(account));
    }
    catch {
        // ignore
    }
}

export async function invokeQbs(transport, account, path, method = 'GET', body = {}, { signal, timeoutMs = 15_000 } = {}) {
    const cleanPath = String(path).replace(/^\/+/, '');
    const c = account?.credentials || {};
    const token = bearerToken(account);
    if (!token) throw new QbsError('Amazon Quick 账号缺少访问令牌', 401);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
    };
    const tenant = baseUrl(account);
    const gateway = isGatewayProvider(c.quickProvider || c.provider);

    let res;
    if (gateway) {
        const query = new URLSearchParams({
            innerPath: cleanPath,
            _method: method,
            surfaceType: QUICK_SURFACE,
            appVersion: getQuickAppVersion(),
        });
        const awsId = encodeURIComponent(String(c.awsAccountId || c.aws_account_id || 'default'));
        res = await transport.requestJson(account, {
            method: 'POST',
            url: `${tenant}/accounts/${awsId}/invocations/rpc?${query}`,
            headers,
            body: body ?? {},
            timeoutMs,
            signal,
        });
    }
    else {
        const event = {
            eventType: 'invokeAgent',
            eventBody: {
                invokeAgent: {
                    path: cleanPath,
                    queryParams: {
                        _method: method,
                        surfaceType: QUICK_SURFACE,
                        appVersion: getQuickAppVersion(),
                    },
                    body: body ?? {},
                },
            },
        };
        res = await transport.requestJson(account, {
            method: 'POST',
            url: `${tenant}/integration/quick-work/qbs-event`,
            headers,
            body: event,
            timeoutMs,
            signal,
        });
    }

    if (res.status < 200 || res.status >= 300) {
        throw new QbsError(`Amazon Quick answered ${res.status}${res.rawText ? `: ${res.rawText.slice(0, 200)}` : ''}`, res.status);
    }
    const unwrapped = unwrapQbs(res.data ?? res.rawText);
    if (unwrapped.status >= 400) {
        throw new QbsError(`Amazon Quick answered ${unwrapped.status} for ${cleanPath}`, unwrapped.status);
    }
    return unwrapped.body;
}

function parseTimestampMs(value) {
    let ms = NaN;
    if (typeof value === 'number' && value > 0) ms = value < 1e11 ? value * 1000 : value;
    else if (typeof value === 'string' && value.trim()) {
        const s = value.trim();
        ms = /^\d+(\.\d+)?$/.test(s) ? Number(s) * (Number(s) < 1e11 ? 1000 : 1) : Date.parse(s);
    }
    return Number.isFinite(ms) ? ms : null;
}

const usedUp = (q) => {
    if (!q || typeof q !== 'object') return false;
    const limit = Number(q.limit) || 0;
    return limit > 0 ? Number(q.used) >= limit : Number(q.percent) >= 100;
};

export function spentAllowance(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object') return null;
    const secs = (q) => {
        const at = parseTimestampMs(q?.resets_at);
        if (at !== null) return Math.max(0, Math.ceil((at - now) / 1000));
        return Number(q?.resume_in_minutes) > 0 ? Math.round(Number(q.resume_in_minutes) * 60) : RECHECK_SECS;
    };
    const found = [];
    if (usedUp(raw.session)) found.push({ name: 'session', secs: secs(raw.session) });
    const overage = raw.overage_monthly;
    if (usedUp(raw.monthly) && !(Number(overage?.limit) > 0 && !usedUp(overage))) {
        found.push({ name: 'monthly', secs: secs(raw.monthly) });
    }
    return found.sort((a, b) => b.secs - a.secs)[0] ?? null;
}

export function buildQuotaUpdateFromProfile(raw) {
    const subType = String(raw?.subscription?.subscription_type ?? '').trim();
    const planName = PLANS[subType.toUpperCase()] ?? (subType || 'Amazon Quick');
    const monthly = raw?.monthly && typeof raw.monthly === 'object' ? raw.monthly : null;
    const session = raw?.session && typeof raw.session === 'object' ? raw.session : null;
    const overage = raw?.overage_monthly && typeof raw.overage_monthly === 'object' ? raw.overage_monthly : null;

    const pickBucket = (q, label) => {
        if (!q) return null;
        const limit = Number(q.limit);
        const used = Number(q.used);
        const pct = Number(q.percent);
        const resetsAt = parseTimestampMs(q.resets_at);
        if (Number.isFinite(limit) && limit > 0) {
            const u = Number.isFinite(used) ? used : 0;
            const remain = Math.max(0, Math.round((limit - u) * 100) / 100);
            return { label, total: limit, used: u, remain, resetsAt };
        }
        if (Number.isFinite(pct)) {
            const u = Math.max(0, Math.min(100, pct));
            return { label, total: 100, used: u, remain: Math.round((100 - u) * 100) / 100, resetsAt };
        }
        return null;
    };

    const mB = pickBucket(monthly, '月度额度');
    const sB = pickBucket(session, '会话窗口');
    const oB = pickBucket(overage, '月度超额');
    const primary = mB || sB;

    const trialExpiry = parseTimestampMs(raw?.subscription?.free_trial_metadata?.expiry_date);
    const nearestExpiryAt = trialExpiry ?? mB?.resetsAt ?? sB?.resetsAt ?? null;
    const packages = [mB, sB, oB].filter(Boolean).map((b) => ({
        name: b.label,
        total: b.total,
        used: b.used,
        remain: b.remain,
        expiresAt: b.resetsAt,
    }));

    return {
        remainKnown: Boolean(primary),
        remain: primary ? primary.remain : null,
        remainCredits: primary ? primary.remain : null,
        total: primary ? primary.total : null,
        used: primary ? primary.used : null,
        planName,
        nearestExpiryAt,
        expiringRemain: primary && nearestExpiryAt ? primary.remain : 0,
        packages,
        updatedAt: Date.now(),
    };
}

export async function fetchUsageProfile(transport, account, opts = {}) {
    return invokeQbs(transport, account, 'profile/usage', 'GET', {}, opts);
}

export async function fetchSpentAllowance(transport, account) {
    try {
        const raw = await fetchUsageProfile(transport, account, { timeoutMs: 5_000 });
        return spentAllowance(raw);
    }
    catch {
        return null;
    }
}

export async function fetchAccountSettings(transport, account, opts = {}) {
    const key = `${account?.id || ''}|${account?.credentials?.tenantUrl || ''}`;
    const hit = settingsCache.get(key);
    if (hit && Date.now() - hit.at < SETTINGS_MS && !opts.force) return hit.value;
    const res = await invokeQbs(transport, account, 'api/ws-rpc', 'POST', { type: 'get_settings', payload: {} }, opts);
    const frames = Array.isArray(res?.frames) ? res.frames : [];
    const value = frames.find((f) => f?.type === 'settings')?.payload ?? res?.payload ?? null;
    if (value && typeof value === 'object') {
        if (settingsCache.size > 64) settingsCache.delete(settingsCache.keys().next().value);
        settingsCache.set(key, { at: Date.now(), value });
    }
    return value;
}

export async function uploadAttachment(transport, account, { name, mimeType, bytes, threadId }, { signal } = {}) {
    if (isGatewayProvider(account?.credentials?.quickProvider)) {
        throw new QbsError('Gateway 企业账号暂不支持附件上传', 400);
    }
    const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const data = bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(String(bytes), 'utf8');
    if (!data.byteLength) throw new QbsError('附件内容为空', 400);
    const token = bearerToken(account);
    const tenant = baseUrl(account);
    const query = new URLSearchParams({
        name,
        contentType: cleanMime,
        contentLength: String(data.byteLength),
    });

    const upRes = await transport.requestJson(account, {
        method: 'POST',
        url: `${tenant}/integration/quick-work/upload-attachment?${query}`,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
        },
        body: data,
        timeoutMs: 60_000,
        signal,
    });
    if (upRes.status < 200 || upRes.status >= 300) {
        throw new QbsError(`附件上传失败 HTTP ${upRes.status}`, upRes.status);
    }
    const attachmentId = String(upRes.data?.attachmentId ?? '');
    if (!attachmentId) throw new QbsError('Amazon Quick 未返回 attachmentId', 502);

    for (let i = 0; i < 20; i++) {
        if (signal?.aborted) break;
        const dlpRes = await transport.requestJson(account, {
            method: 'GET',
            url: `${tenant}/integration/quick-work/attachment-dlp-status?${new URLSearchParams({ attachmentId })}`,
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
            timeoutMs: 15_000,
            signal,
        });
        if (dlpRes.status === 401 || dlpRes.status === 403) {
            throw new QbsError(`DLP 检查鉴权失败 HTTP ${dlpRes.status}`, dlpRes.status);
        }
        const dlp = dlpRes.data || {};
        const status = String(dlp.dlpJobStatus ?? dlp.DlpJobStatus ?? '').toUpperCase();
        const action = String(dlp.policyAction ?? dlp.PolicyAction ?? '').toUpperCase();
        if (DLP_DONE.has(status)) {
            if (action && action !== 'ALLOW' && action !== 'WARN') {
                throw new QbsError(`Amazon Quick DLP 策略拦截了附件 (${action})`, 400);
            }
            break;
        }
        if (status === 'FAILED' || status === 'ERROR') {
            throw new QbsError(`Amazon Quick 附件扫描失败 (${status})`, 400);
        }
        await new Promise((r) => setTimeout(r, 600));
    }

    const delivered = await invokeQbs(transport, account, `files/upload/${encodeURIComponent(threadId)}`, 'POST', { attachmentId }, { signal });
    return {
        type: cleanMime.startsWith('image/') ? 'image' : 'file',
        name,
        size: data.byteLength,
        mimeType: cleanMime,
        path: String(delivered?.path ?? delivered?.files?.[0]?.path ?? '') || name,
        attachmentId,
        contentSha256: crypto.createHash('sha256').update(data).digest('hex'),
    };
}
