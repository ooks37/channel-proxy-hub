import { ActivityJournal, beijingDayStart } from './activity-journal.js';
import { refreshCurrentAccount } from '../router/single-flight-refresh.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cron from 'node-cron';
import { refreshAllClientVersions } from '../disguise/version-sync.js';
import { CHANNEL_IDS } from '../../types/channel.js';
import { redactProxyUrl } from '../egress/proxy-agent-factory.js';
import { classifyActivity, getPrimaryCheckinActivity, isWithinScheduleWindow, isSkippedActivity } from './activity-catalog.js';
import { sanitizeDiagnosticMessage } from './account-diagnosis.js';
import { zcodeCaptchaPool } from '../../channels/zcode-shared/captcha-pool.js';
const TRAE_IAT_REFRESH_AGE_MS = 15 * 86400_000; // 15 days
const TRAE_EXPIRY_LEAD_MS = 24 * 3600_000; // 24 hours
const WORKBUDDY_EXPIRY_LEAD_MS = 5 * 86400_000; // 5 days (protect AT & RT before simultaneous expiry)
const WORKBUDDY_ROTATE_AGE_MS = 14 * 86400_000; // 14 days periodic rolling refresh
const RACCOON_EXPIRY_LEAD_MS = 7 * 86400_000; // 7 days (AT and RT expire at the exact same second!)
const RACCOON_ROTATE_AGE_MS = 10 * 86400_000; // 10 days periodic rolling refresh
const QODER_EXPIRY_LEAD_MS = 5 * 86400_000; // 5 days
const QODER_ROTATE_AGE_MS = 14 * 86400_000; // 14 days
const CODEX_EXPIRY_LEAD_MS = 24 * 3600_000; // 24 hours
const CODEX_ROTATE_AGE_MS = 7 * 86400_000; // 7 days (official <=8d rule)
const MUSE_KEY_REFRESH_AGE_MS = 12 * 3600_000; // 12 hours
const MUSE_AI_KEEPALIVE_AGE_MS = 12 * 3600_000; // 12 hours
const STANDARD_EXPIRY_LEAD_MS = 30 * 60_000; // 30 minutes for short-lived 30m-1h tokens (aws-quick, phanthy-work)
// Progressive full-day retry ladder (~10.8h span across the Beijing day; final slot clamps before 23:45 BJ).
export const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000, 180 * 60_000, 240 * 60_000];
export const DAILY_CATCHUP_CRON = '30 12,16,20,22 * * *';
const PERMANENT_AUTH_REVOKED_RE = /STS5\.1806|APIG\.0301|refresh token has been used|invalid_grant|expiredrefreshtoken|token[_\s-]?revoked|refresh token.*(?:expired|invalid|revoked)/i;
const ONE_TIME_ACTIVITY_IDS = new Set([
    'claim_rewards',
    'first_login_grant',
    'onboarding_tasks',
    'claim_trial',
    'desktop_register',
    'academic_writing_reward',
    'desktop_register_gift',
    'novice_tasks',
]);
const DAILY_SUITE_ORDER = [
    'growth_daily',
    'growth_tasks',
    'cat_travel',
    'streak_manager',
    'school_activity',
    'keepalive',
    'daily_claim',
    'weekly_claim',
    'promotion_probe',
    'claim_rewards',
    'first_login_grant',
    'invite_activity',
];
function isTestEnv() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
export function isActivityAuthFailure(msg) {
    return /HTTP[\/\s:]*(?:1\.[01]\s+)?401\b|\(\s*401\s*\)|\b401\s+(?:Authorization\s+Required|Unauthorized|Unauthenticated)\b|APIG\.030[13]|APIG\.0602|STS5\.180[46]|invalid_grant|expiredrefreshtoken|token_expired|token[_\s-]?revoked|session_revoked|TOKEN_INVALID|auth_required|authorization verify failed|\bcode\b\s*[=:]\s*["']?(?:10112|12153|200003|710012001|1001|1006)["']?|token.{0,12}expir|invalid[_\s-]?token|token[_\s-]?invalid|not[_\s-]?login|unauthorized|jwt.{0,8}失效|凭证.{0,8}(?:失效|过期)|凭据.{0,8}(?:失效|过期)|令牌.{0,8}(?:失效|过期)|登录(?:态)?(?:已)?(?:过期|失效)|未登录|请重新登录/i.test(String(msg || ''));
}
const NON_FATAL_ACTIVITY_RE = /暂无可领取|未检测到可领取|暂无新的可领|未开放新的|暂未开放|无投放|UMID|暂不支持|暂不满足|FREE_REWARD_REJECTED|按防封策略|\b9074\b|仅限|Free ?套餐|免费套餐.*无|未开放.*活动|无需签到|Link the web queue record|今日已签|已签过|已全部领取|无可领|活动未开始|活动已结束|未开启签到|ineligible/i;
export function isNonFatalActivityMessage(msg) {
    return NON_FATAL_ACTIVITY_RE.test(String(msg || ''));
}
export function beforeActivitySend(msg) {
    return /proxy connection timed out|connect ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|TLS.*handshake|ERR_TLS/i.test(String(msg || ''));
}
export function isDefiniteRetryableFailure(msg) {
    const s = String(msg || '');
    if (!s || isNonFatalActivityMessage(s) || /\b3007\b|验证码|captcha|每人限领|已领取|已达上限|未在开放期|企业账号不支持|缺少.*token|缺少.*jwt|缺少.*uid|不支持动作|防封/i.test(s))
        return false;
    if (isActivityAuthFailure(s))
        return false;
    if (beforeActivitySend(s))
        return true;
    return /\b5\d\d\b|\b429\b|HTTP 5\d\d|temporarily unavailable|service unavailable|bad gateway|gateway timeout|请求超时|超时\s*\(\d+ms\)|请稍后重试|系统繁忙|rate.?limit|too many requests/i.test(s);
}
export function isTransientCheckinFailure(msg) {
    const s = String(msg || '');
    if (!s || isNonFatalActivityMessage(s) || /\b3007\b|验证码|captcha|已达上限|未在开放期|防封/i.test(s))
        return false;
    if (isActivityAuthFailure(s))
        return false;
    return /\b5\d\d\b|\b429\b|HTTP 5\d\d|temporarily unavailable|service unavailable|bad gateway|gateway timeout|请求超时|超时|请稍后重试|timeout|timed\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|出站失败|aborted|network|繁忙/i.test(s);
}
export function isRetryableScheduledFailure(msg) {
    const s = String(msg || '');
    if (!s)
        return false;
    if (isNonFatalActivityMessage(s) || /\b3007\b|验证码|captcha|每人限领|已领取|已达上限|未在开放期|企业账号不支持|缺少.*token|缺少.*jwt|缺少.*uid|不支持动作|防封/i.test(s)) {
        return false;
    }
    if (isActivityAuthFailure(s))
        return false;
    return /\b5\d\d\b|\b429\b|HTTP 5\d\d|temporarily unavailable|service unavailable|bad gateway|gateway timeout|请求超时|超时|请稍后重试|timeout|timed\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|出站失败|network|aborted|繁忙|稍后|TLS|socket|connection closed/i.test(s);
}
export function getDailySuiteActivities(pod) {
    const cid = pod?.meta?.id || '';
    const acts = (pod?.meta?.activities || []).filter((a) => {
        const c = classifyActivity(cid, a);
        if (c.isPrimaryCheckin || c.includedInPrimaryCheckin) return false;
        if (c.scheduleKind === 'one_time' || c.scheduleKind === 'query') return false;
        if (c.scheduleKind === 'daily_checkin') return true;
        if (c.scheduleKind === 'scheduled_recurring') return c.frequency === 'daily';
        return false;
    });
    return [...acts].sort((a, b) => {
        const ia = DAILY_SUITE_ORDER.indexOf(a.id);
        const ib = DAILY_SUITE_ORDER.indexOf(b.id);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
}
function shuffleInPlace(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}
function decodeJwtIatAndExp(token) {
    const parts = token.trim().split('.');
    if (parts.length < 2)
        return {};
    try {
        const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        const iat = Number(p.iat ?? 0);
        const exp = Number(p.exp ?? 0);
        return {
            iatMs: iat > 0 ? (iat < 1e11 ? iat * 1000 : iat) : undefined,
            expMs: exp > 0 ? (exp < 1e11 ? exp * 1000 : exp) : undefined,
        };
    }
    catch {
        return {};
    }
}
function parseTimestampMsSafe(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? raw * 1000 : raw;
    }
    const s = String(raw).trim();
    if (!s) return undefined;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : undefined;
    }
    const d = Date.parse(s);
    return Number.isFinite(d) && d > 0 ? d : undefined;
}
export function shouldProactivelyRefreshAccount(channelId, account, now = Date.now()) {
    const refreshToken = String(account.credentials?.refreshToken || account.credentials?.refresh_token || '').trim();
    const personalToken = String(account.credentials?.personalToken || account.credentials?.personal_token || '').trim();
    const accessToken = String(account.credentials?.accessToken || account.credentials?.access_token || '').trim();
    const jwtTimes = accessToken ? decodeJwtIatAndExp(accessToken) : {};
    const rtJwtTimes = refreshToken ? decodeJwtIatAndExp(refreshToken) : {};
    const expMs = parseTimestampMsSafe(account.credentials?.expiresAt ?? account.credentials?.expires_at) ?? jwtTimes.expMs;
    const rtExpMs = parseTimestampMsSafe(account.credentials?.refreshExpiresAt ?? account.credentials?.refreshTokenExpiresAt ?? account.credentials?.refresh_expires_at) ?? rtJwtTimes.expMs;
    const earliestExpMs = [expMs, rtExpMs].filter((t) => typeof t === 'number' && t > 0).sort((a, b) => a - b)[0];
    const lastRefMs = parseTimestampMsSafe(account.credentials?.refreshedAt ?? account.credentials?.lastRefresh ?? account.credentials?.lastRefreshAt ?? account.credentials?.last_refresh)
        ?? jwtTimes.iatMs
        ?? parseTimestampMsSafe(account.createdAt)
        ?? 0;

    if (channelId === 'codex') {
        if (!refreshToken) return false;
        if (!accessToken) return true;
        if (expMs && expMs - now <= CODEX_EXPIRY_LEAD_MS) return true;
        return Boolean(lastRefMs > 0 && now - lastRefMs >= CODEX_ROTATE_AGE_MS);
    }
    if (channelId === 'aws-quick') {
        if (!refreshToken) return false;
        const idTok = String(account.credentials?.idToken || account.credentials?.id_token || '').trim();
        const expMsAq = expMs ?? decodeJwtIatAndExp(idTok || accessToken).expMs;
        if (!accessToken && !idTok) return true;
        return Boolean(expMsAq && expMsAq - now <= STANDARD_EXPIRY_LEAD_MS);
    }
    if (channelId === 'phanthy-work') {
        if (refreshToken && (!accessToken || (expMs && expMs - now <= STANDARD_EXPIRY_LEAD_MS))) {
            return true;
        }
        const deskExp = parseTimestampMsSafe(account.credentials?.desktopInferenceExpiresAt) ?? 0;
        if (accessToken && deskExp > 0 && deskExp - now <= STANDARD_EXPIRY_LEAD_MS) {
            return true;
        }
        return false;
    }
    if (channelId === 'muse') {
        if (!accessToken) return false;
        if (!String(account.credentials?.apiKey || '').trim()) return true;
        return Boolean(lastRefMs > 0 && now - lastRefMs >= MUSE_KEY_REFRESH_AGE_MS);
    }
    if (channelId === 'muse-ai') {
        const hasCookie = Boolean(String(account.credentials?.cookieHeader || account.credentials?.hatchSess || '').trim());
        if (!hasCookie) return false;
        return !lastRefMs || now - lastRefMs >= MUSE_AI_KEEPALIVE_AGE_MS;
    }
    const isQoderPat = (channelId === 'qoder-cn' || channelId === 'qoder-intl') &&
        (/^pt-/i.test(personalToken) || /^pt-/i.test(accessToken));
    if (!refreshToken && !isQoderPat)
        return false;
    if (isQoderPat && (!accessToken || /^pt-/i.test(accessToken)))
        return true;
    if (channelId === 'trae') {
        if (expMs && expMs - now <= TRAE_EXPIRY_LEAD_MS)
            return true;
        if (lastRefMs > 0 && now - lastRefMs >= TRAE_IAT_REFRESH_AGE_MS)
            return true;
        return false;
    }
    if (channelId === 'raccoon') {
        if (earliestExpMs && earliestExpMs - now <= RACCOON_EXPIRY_LEAD_MS)
            return true;
        if (lastRefMs > 0 && now - lastRefMs >= RACCOON_ROTATE_AGE_MS)
            return true;
        return false;
    }
    if (channelId === 'workbuddy-cn' || channelId === 'workbuddy-intl') {
        if (earliestExpMs && earliestExpMs - now <= WORKBUDDY_EXPIRY_LEAD_MS)
            return true;
        if (lastRefMs > 0 && now - lastRefMs >= WORKBUDDY_ROTATE_AGE_MS)
            return true;
        return false;
    }
    if (channelId === 'qoder-cn' || channelId === 'qoder-intl') {
        if (expMs && expMs - now <= QODER_EXPIRY_LEAD_MS)
            return true;
        if (lastRefMs > 0 && now - lastRefMs >= QODER_ROTATE_AGE_MS)
            return true;
        return false;
    }
    if (expMs && expMs - now <= STANDARD_EXPIRY_LEAD_MS)
        return true;
    return false;
}
function mergeQuotaDetail(prevDetail, quotaUpdate) {
    return {
        remain: quotaUpdate.remain !== undefined ? quotaUpdate.remain : (prevDetail?.remain ?? null),
        remainKnown: quotaUpdate.remainKnown !== undefined ? quotaUpdate.remainKnown : (prevDetail?.remainKnown ?? false),
        unlimited: quotaUpdate.unlimited !== undefined ? quotaUpdate.unlimited : prevDetail?.unlimited,
        total: quotaUpdate.total !== undefined ? quotaUpdate.total : (prevDetail?.total ?? null),
        used: quotaUpdate.used !== undefined ? quotaUpdate.used : (prevDetail?.used ?? null),
        planName: quotaUpdate.planName !== undefined ? quotaUpdate.planName : prevDetail?.planName,
        nearestExpiryAt: quotaUpdate.nearestExpiryAt !== undefined ? quotaUpdate.nearestExpiryAt : (prevDetail?.nearestExpiryAt ?? null),
        expiringRemain: quotaUpdate.expiringRemain !== undefined ? quotaUpdate.expiringRemain : (prevDetail?.expiringRemain ?? 0),
        packages: quotaUpdate.packages !== undefined ? quotaUpdate.packages : (prevDetail?.packages ?? []),
        updatedAt: Date.now(),
    };
}

function parseCronField(field, min, max, isDow = false) {
    const out = new Set();
    const parts = String(field || "*").trim().split(",");
    for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part) return null;
        let step = 1;
        let range = part;
        if (part.includes("/")) {
            const sp = part.split("/");
            if (sp.length !== 2) return null;
            range = sp[0];
            step = Number(sp[1]);
            if (!Number.isInteger(step) || step <= 0) return null;
        }
        let start = min;
        let end = max;
        if (range === "*" || range === "?") {
            start = min;
            end = max;
        } else if (range.includes("-")) {
            const rp = range.split("-");
            if (rp.length !== 2) return null;
            start = Number(rp[0]);
            end = Number(rp[1]);
            if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
        } else {
            const n = Number(range);
            if (!Number.isInteger(n)) return null;
            start = n;
            end = part.includes("/") ? max : n;
        }
        for (let v = start; v <= end; v += step) {
            const norm = isDow && v === 7 ? 0 : v;
            if (norm < min || norm > (isDow ? 6 : max)) return null;
            out.add(norm);
        }
    }
    return out.size > 0 ? out : null;
}

/**
 * Compute up to `count` upcoming trigger timestamps (epoch ms) for a 5-field
 * Beijing Time (UTC+8) cron expression. Pure JS, zero dependencies.
 */
export function computeNextCronRunsMs(expr, count = 3, fromMs = Date.now(), windowMeta = null) {
    const fields = String(expr || "").trim().split(/\s+/);
    if (fields.length !== 5) return [];
    const mins = parseCronField(fields[0], 0, 59);
    const hrs = parseCronField(fields[1], 0, 23);
    const doms = parseCronField(fields[2], 1, 31);
    const mons = parseCronField(fields[3], 1, 12);
    const dows = parseCronField(fields[4], 0, 7, true);
    if (!mins || !hrs || !doms || !mons || !dows) return [];
    const domAny = fields[2].trim() === "*" || fields[2].trim() === "?";
    const dowAny = fields[4].trim() === "*" || fields[4].trim() === "?";
    const BJ_OFFSET = 8 * 3600_000;
    // Start from the next whole minute in Beijing time
    let cursor = Math.floor((fromMs + BJ_OFFSET) / 60_000) * 60_000 + 60_000;
    const maxLimit = cursor + 366 * 86400_000;
    const hits = [];
    let guard = 0;
    while (hits.length < count && cursor <= maxLimit && guard < 600_000) {
        guard++;
        const d = new Date(cursor);
        const mon = d.getUTCMonth() + 1;
        if (!mons.has(mon)) {
            const nextMon = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0);
            cursor = nextMon;
            continue;
        }
        const dom = d.getUTCDate();
        const dow = d.getUTCDay();
        const dayOk = (!domAny && !dowAny) ? (doms.has(dom) || dows.has(dow)) : (doms.has(dom) && dows.has(dow));
        if (!dayOk) {
            cursor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), dom + 1, 0, 0, 0);
            continue;
        }
        const hr = d.getUTCHours();
        if (!hrs.has(hr)) {
            cursor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), dom, hr + 1, 0, 0);
            continue;
        }
        const min = d.getUTCMinutes();
        if (mins.has(min)) {
            const epoch = cursor - BJ_OFFSET;
            if (!windowMeta || isWithinScheduleWindow(windowMeta, epoch)) {
                hits.push(epoch);
            }
        }
        cursor += 60_000;
    }
    return hits;
}

export class ChannelScheduler {
    registry;
    accountRepo;
    configRepo;
    proxyRepo;
    statsRepo;
    refreshMutex;
    globalSettingsRepo;
    cooldownRepo;
    notifier;
    jobs = new Map();
    retryTimers = new Map();
    retryPlans = new Map();
    planning = new Set();
    recoveryTimer = null;
    heartbeatTimer = null;
    dailyCatchupJob = null;
    recoveryRunning = false;
    catchupRunning = false;
    recovering = new Map();
    catchupStats = new Map();
    proactiveRefreshBackoffUntil = new Map();
    revocationStrikesMem = new Map();
    runningActivities = new Set();
    proactiveRefreshJob = null;
    logRetentionJob = null;
    proxyProbeJob = null;
    versionSyncJob = null;
    quarantineProbeJob = null;
    bootQuarantineTimer = null;
    quarantineManager = null;
    proxyProber = null;
    agentFactory = null;
    dbPath = null;
    proactiveRefreshRunning = false;
    stopped = false;
    constructor(registry, accountRepo, configRepo, proxyRepo, statsRepo, refreshMutex, globalSettingsRepo, cooldownRepo, notifier) {
        this.registry = registry;
        this.accountRepo = accountRepo;
        this.configRepo = configRepo;
        this.proxyRepo = proxyRepo;
        this.statsRepo = statsRepo;
        this.journal = new ActivityJournal(statsRepo?.db);
        this.refreshMutex = refreshMutex;
        this.globalSettingsRepo = globalSettingsRepo;
        this.cooldownRepo = cooldownRepo;
        this.notifier = notifier;
    }
    setProxyProber(fn) {
        this.proxyProber = typeof fn === 'function' ? fn : null;
    }
    setAgentFactory(factory) {
        this.agentFactory = factory || null;
    }
    setDbPath(dbPath) {
        this.dbPath = typeof dbPath === 'string' ? dbPath : null;
    }
    setQuarantineManager(qm) {
        this.quarantineManager = qm || null;
    }
    startAll() {
        this.stopped = false;
        for (const channelId of CHANNEL_IDS) {
            this.reloadChannel(channelId);
        }
        if (!isTestEnv() && this.journal.db) {
            clearInterval(this.heartbeatTimer);
            clearTimeout(this.recoveryTimer);
            const boot = Date.now();
            const since = this.journal.heartbeat(boot);
            this.heartbeatTimer = setInterval(() => {
                try { this.journal.heartbeat(); } catch { console.error('[scheduler] heartbeat write failed'); }
            }, 60000);
            this.heartbeatTimer.unref?.();
            if (since !== null) {
                this.recoveryTimer = setTimeout(() => {
                    this.recoveryTimer = null;
                    void this.recoverMissed(since, boot).catch(() => console.error('[scheduler] recovery failed'));
                }, 15000);
                this.recoveryTimer.unref?.();
            }
        }
        this.startProactiveRefreshKeepalive();
        this.startDailyCatchupMonitor();
        // Recover eligible missed daily jobs and renewed sessions without waiting for the next large sweep.
        clearInterval(this.dailyRecoveryTimer);
        if (!isTestEnv()) {
            const sweep = () => {
                if (!this.stopped) void this.runDailyCatchupSweep({ recoveryOnly: true }).catch(() => console.error('[scheduler] daily recovery failed'));
            };
            clearTimeout(this.bootCatchupTimer);
            this.bootCatchupTimer = setTimeout(sweep, 90_000);
            this.bootCatchupTimer.unref?.();
            this.dailyRecoveryTimer = setInterval(sweep, 10 * 60_000);
            this.dailyRecoveryTimer.unref?.();
        }
        this.startLogRetentionCleanup();
        this.startProxyHealthMonitor();
        this.startClientVersionSync();
        this.startQuarantineProbeMonitor();
    }
    /** Periodic quiet unban/recovery probe for quarantined 401 & risk-blocked accounts (every 6h, respects per-account 7d interval) */
    startQuarantineProbeMonitor() {
        if (this.quarantineProbeJob) {
            this.quarantineProbeJob.stop();
            this.quarantineProbeJob = null;
        }
        clearTimeout(this.bootQuarantineTimer);
        this.bootQuarantineTimer = null;
        if (!this.quarantineManager) return;
        this.quarantineProbeJob = cron.schedule('17 */6 * * *', () => {
            if (!this.stopped && this.quarantineManager) {
                void this.quarantineManager.runDueProbes({ dueOnly: true }).catch(() => console.error('[scheduler] quarantine probe sweep failed'));
            }
        }, { timezone: 'Asia/Shanghai' });
        if (!isTestEnv()) {
            this.bootQuarantineTimer = setTimeout(() => {
                this.bootQuarantineTimer = null;
                if (!this.stopped && this.quarantineManager) {
                    void this.quarantineManager.runDueProbes({ dueOnly: true }).catch(() => console.error('[scheduler] boot quarantine probe failed'));
                }
            }, 5 * 60_000);
            this.bootQuarantineTimer.unref?.();
        }
    }
    /** Intra-day fault-tolerance catch-up sweep (12:30, 16:30, 20:30, 22:30 Asia/Shanghai) */
    startDailyCatchupMonitor() {
        if (this.dailyCatchupJob) {
            this.dailyCatchupJob.stop();
            this.dailyCatchupJob = null;
        }
        this.dailyCatchupJob = cron.schedule(DAILY_CATCHUP_CRON, () => {
            if (!this.stopped) {
                void this.runDailyCatchupSweep().catch(() => console.error('[scheduler] daily catchup sweep failed'));
            }
        }, { timezone: 'Asia/Shanghai' });
    }
    async runDailyCatchupSweep({ now = Date.now(), channelIds = null, force = false, recoveryOnly = false } = {}) {
        if (this.stopped || this.catchupRunning) return { ok: false, skipped: this.stopped ? 'stopped' : 'running', results: [] };
        this.catchupRunning = true;
        const summary = [];
        try {
            const allowChannels = Array.isArray(channelIds) && channelIds.length > 0 ? new Set(channelIds) : null;
            const dayStart = beijingDayStart(now);
            for (const [jobKey, spec] of this.scheduleSpecs) {
                if (this.stopped) break;
                try {
                    const { channelId, expr, windowMeta, activityIds } = spec;
                    if (allowChannels && !allowChannels.has(channelId)) continue;
                    if (windowMeta && !isWithinScheduleWindow(windowMeta, now)) continue;
                    if (!force) {
                        // Wait until this schedule's first trigger of the current Beijing day has already passed
                        const [firstDueToday] = computeNextCronRunsMs(expr, 1, dayStart - 60_000, windowMeta);
                        if (!firstDueToday || firstDueToday > now || beijingDayStart(firstDueToday) !== dayStart) continue;
                        if (recoveryOnly && now - firstDueToday < 2 * 60_000) continue;
                    }
                    const pod = this.registry[channelId];
                    if (!pod) continue;
                    const latestByAcc = this.statsRepo?.getLatestActivitiesByChannel?.(channelId) || {};
                    const enabledAccounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
                    if (!enabledAccounts.length) continue;

                    for (const activityId of activityIds) {
                        if (this.stopped || this.scheduleSpecs.get(jobKey) !== spec) break;
                        const act = (pod.meta?.activities || []).find((a) => a.id === activityId);
                        if (!act) continue;
                        const meta = classifyActivity(channelId, act);
                        const isDailyCatchupTarget = meta.scheduleKind === 'daily_checkin'
                            || (meta.scheduleKind === 'scheduled_recurring' && meta.frequency === 'daily');
                        if (!isDailyCatchupTarget) continue;

                        const journalRows = this.journal.entries(channelId, now);
                        const eligibleIds = [];
                        for (const acc of enabledAccounts) {
                            const last = latestByAcc?.[acc.id]?.[activityId];
                            if (last && (last.isTodaySuccess || (last.isToday && last.success)) && !last.rawDetail?.inProgress) continue;
                            const prior = journalRows.find((e) => e.activityId === activityId && e.accountId === acc.id);
                            if (prior && ['running', 'uncertain'].includes(prior.state)) continue;
                            if (!force && prior?.state === 'retry' && Number(prior.dueAt) > now) continue;
                            if (last?.isToday && last.alreadyCompleted && !last.rawDetail?.inProgress) continue;
                            if (prior?.state === 'captcha_required') continue;
                            // Do NOT hammer upstream every 10 minutes for normal window-not-open (e.g. ZCode before 19:00),
                            // clean ineligible/skipped activities (e.g. Qoder Free / Doubao Web), or in-progress timers (e.g. cat_travel en route)!
                            if (last?.isToday && last.rawDetail?.windowNotOpen) continue;
                            if (last?.isToday && last.rawDetail?.inProgress) {
                                const nextAt = Number(last.rawDetail?.nextCheckAt || 0);
                                if (!nextAt || nextAt > now) continue;
                            }
                            if (last?.isToday && !last.rawDetail?.inProgress && isSkippedActivity(last)) continue;
                            if (recoveryOnly && prior?.state === 'retry') continue;
                            if (recoveryOnly && !last?.isToday && prior) continue;
                            if (last?.isToday && !last.success) {
                                const msg = String(last.message || '');
                                if (last.rawDetail?.captchaRequired || /\b3007\b|验证码|captcha|滑块/i.test(msg)) continue;
                                if (isActivityAuthFailure(msg)) {
                                    const credsRenewed = Number(acc.checkinState?.credentialsChangedAt || 0) > Number(last.createdAt || 0);
                                    if (recoveryOnly && !credsRenewed) continue;
                                    if (PERMANENT_AUTH_REVOKED_RE.test(msg) && !credsRenewed) continue;
                                    if (!credsRenewed) {
                                        if (!pod.refreshCredentials) continue;
                                        // A 401 is not a transport failure. Do not resend an unchanged rejected session.
                                        try {
                                            const renewed = await this.refreshAccountLocked(channelId, pod, acc, { requireEnabled: true });
                                            if (!renewed?.account || JSON.stringify(renewed.account.credentials) === JSON.stringify(acc.credentials)) continue;
                                        } catch { continue; }
                                    }
                                } else if (recoveryOnly) continue;
                            }
                            eligibleIds.push(acc.id);
                        }
                        if (!eligibleIds.length || this.stopped || this.scheduleSpecs.get(jobKey) !== spec) continue;
                        // Clear stale terminal failed/exhausted/expired journal markers so catch-up executes cleanly
                        const clearable = eligibleIds.filter((id) => {
                            const p = journalRows.find((e) => e.activityId === activityId && e.accountId === id);
                            return p && ['failed', 'exhausted', 'expired', 'retry'].includes(p.state);
                        });
                        const currentRows = this.journal.entries(channelId, now);
                        const unchanged = eligibleIds.filter(id => {
                            const matches = e => e.activityId === activityId && e.accountId === id;
                            return currentRows.find(matches) === journalRows.find(matches);
                        });
                        if (!unchanged.length) continue;
                        const remove = clearable.filter(id => unchanged.includes(id));
                        if (remove.length) this.journal.set(channelId, activityId, remove, null);

                        const res = await this.runBatchActivity(channelId, activityId, undefined, {
                            isScheduled: true,
                            onlyPending: true,
                            onlyAccountIds: unchanged,
                            retryRound: 0,
                            jobKey,
                            expectedSpec: spec,
                        });
                        const okCount = res.filter((r) => r.success && !r.data?.skipped).length;
                        const entry = { channelId, activityId, at: Date.now(), attempted: res.length, ok: okCount };
                        this.catchupStats.set(channelId, entry);
                        summary.push(entry);
                    }
                } catch {
                    summary.push({ channelId: spec.channelId, error: 'schedule_failed' });
                    console.error('[scheduler] isolated catchup failure', spec.channelId);
                }
            }
            return { ok: !summary.some(row => row.error), results: summary };
        }
        finally {
            this.catchupRunning = false;
        }
    }
    startClientVersionSync() {
        if (this.versionSyncJob) {
            this.versionSyncJob.stop();
            this.versionSyncJob = null;
        }
        this.versionSyncJob = cron.schedule('30 */12 * * *', () => {
            if (!this.stopped) {
                void refreshAllClientVersions({ force: false, apply: false }).catch(() => {});
            }
        }, { timezone: 'Asia/Shanghai' });
        if (!isTestEnv()) {
            const bootTimer = setTimeout(() => {
                if (!this.stopped) {
                    void refreshAllClientVersions({ force: false, apply: false }).catch(() => {});
                }
            }, 25_000);
            bootTimer.unref?.();
        }
    }
    startProxyHealthMonitor() {
        if (this.proxyProbeJob) {
            this.proxyProbeJob.stop();
            this.proxyProbeJob = null;
        }
        const runProbePass = async (onlyUntested = false) => {
            if (this.stopped || !this.proxyProber || !this.proxyRepo)
                return;
            const list = this.proxyRepo.listAll().filter((p) => !onlyUntested || p.probeOk == null);
            for (const p of list) {
                if (this.stopped)
                    break;
                try {
                    await this.proxyProber(p.id);
                }
                catch {
                    // probeProxy already records failure & alerts
                }
            }
        };
        this.proxyProbeJob = cron.schedule('15 */2 * * *', () => {
            void runProbePass(false);
        }, { timezone: 'Asia/Shanghai' });
        if (!isTestEnv()) {
            const bootTimer = setTimeout(() => {
                void runProbePass(true);
            }, 8_000);
            bootTimer.unref?.();
        }
    }
    /** Daily automatic log retention cleanup at 03:30 Asia/Shanghai */
    startLogRetentionCleanup() {
        if (this.logRetentionJob) {
            this.logRetentionJob.stop();
            this.logRetentionJob = null;
        }
        this.logRetentionJob = cron.schedule('30 3 * * *', () => {
            try {
                const days = this.globalSettingsRepo?.get().logRetentionDays ?? 30;
                if (days > 0) {
                    this.statsRepo.clearLogs({ olderThanDays: days });
                }
                const okDebugHours = this.globalSettingsRepo?.get().debugOkRetentionHours ?? 24;
                this.statsRepo.deduplicateBlockedLogs?.(30_000);
                this.statsRepo.runMaintenance?.({ okDebugRetentionHours: okDebugHours, errDebugRetentionDays: 7 });
                this.cooldownRepo?.pruneExpired?.();
                if (this.dbPath && this.dbPath !== ':memory:') {
                    const dataDir = path.dirname(this.dbPath);
                    Promise.resolve(this.statsRepo.createHotBackup?.(path.join(dataDir, 'backups'), 5, 2))
                        .catch(() => { /* best-effort nightly hot backup */ });
                    // Prune stale downloaded installer packages in data/disguise-downloads older than 24 hours
                    try {
                        const dlRoot = path.join(dataDir, 'disguise-downloads');
                        const dlCutoff = Date.now() - 24 * 3600_000;
                        const pruneDir = (dir) => {
                            if (!fs.existsSync(dir)) return;
                            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                                const full = path.join(dir, ent.name);
                                if (ent.isDirectory()) {
                                    pruneDir(full);
                                    try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* ignore */ }
                                }
                                else if (ent.isFile()) {
                                    try {
                                        if (fs.statSync(full).mtimeMs < dlCutoff) {
                                            fs.rmSync(full, { force: true });
                                        }
                                    }
                                    catch { /* ignore */ }
                                }
                            }
                        };
                        pruneDir(dlRoot);
                    }
                    catch { /* ignore download prune error */ }
                }
            }
            catch {
                // ignore retention cleanup error
            }
        }, { timezone: 'Asia/Shanghai' });
    }
    /** Background proactive token refresh keepalive (runs every 15 minutes via each account's bound proxy) */
    startProactiveRefreshKeepalive() {
        if (this.proactiveRefreshJob) {
            this.proactiveRefreshJob.stop();
            this.proactiveRefreshJob = null;
        }
        this.proactiveRefreshJob = cron.schedule('*/15 * * * *', () => {
            void this.runProactiveTokenRefreshPass(true);
        }, { timezone: 'Asia/Shanghai' });
    }
    _revocationCredHash(acc) {
        try {
            return crypto.createHash('sha256').update(JSON.stringify(acc?.credentials || {})).digest('hex').slice(0, 16);
        }
        catch {
            return '';
        }
    }
    _readRevocationStrikes() {
        const db = this.statsRepo?.db;
        if (!db?.prepare) {
            return Object.fromEntries(this.revocationStrikesMem.entries());
        }
        try {
            const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('account_refresh_revocation_v1');
            if (!row?.value) return {};
            const parsed = JSON.parse(row.value);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        }
        catch {
            return {};
        }
    }
    _writeRevocationStrikes(map) {
        const db = this.statsRepo?.db;
        if (!db?.prepare) {
            this.revocationStrikesMem = new Map(Object.entries(map || {}));
            return;
        }
        try {
            db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run('account_refresh_revocation_v1', JSON.stringify(map || {}));
        }
        catch {
            // best-effort persistence
        }
    }
    _clearRevocationStrike(accountId) {
        if (!accountId) return;
        const map = this._readRevocationStrikes();
        if (Object.prototype.hasOwnProperty.call(map, accountId)) {
            delete map[accountId];
            this._writeRevocationStrikes(map);
        }
    }
    _hasRecentLiveChatSuccess(accountId, windowMs = 24 * 3600_000) {
        const db = this.statsRepo?.db;
        if (!db?.prepare || !accountId) return false;
        try {
            const row = db.prepare(
                `SELECT count(*) AS cnt FROM channel_request_logs
                 WHERE account_id = ? AND created_at >= ? AND status_code BETWEEN 200 AND 299
                   AND COALESCE(is_test, 0) = 0`,
            ).get(accountId, Date.now() - windowMs);
            return Number(row?.cnt || 0) > 0;
        }
        catch {
            return false;
        }
    }
    _recordPermanentRefreshStrike(channelId, acc, kind, errMsg = '') {
        const threshold = kind === 'revoked' ? 2 : 3;
        const map = this._readRevocationStrikes();
        const credHash = this._revocationCredHash(acc);
        const prev = map[acc.id];
        const sameCreds = Boolean(prev && prev.credHash === credHash);
        const count = (sameCreds ? Number(prev.count || 0) : 0) + 1;
        const now = Date.now();
        if (count >= threshold && !this._hasRecentLiveChatSuccess(acc.id, 24 * 3600_000)) {
            delete map[acc.id];
            this._writeRevocationStrikes(map);
            this.proactiveRefreshBackoffUntil.delete(acc.id);
            if (this.quarantineManager) {
                const qCfg = typeof this.quarantineManager.getConfig === 'function' ? this.quarantineManager.getConfig() : null;
                if (qCfg && (!qCfg.enabled || qCfg.auth401Enabled === false)) {
                    const reasonSuffix = errMsg ? `（${String(errMsg).slice(0, 120)}）` : '';
                    this.accountRepo.update(channelId, acc.id, {
                        lastError: `刷新令牌可能已失效（401 自动隔断已关闭，保留启用）${reasonSuffix}`,
                    });
                    return { quarantined: false, disabledByConfig: true, count, threshold };
                }
                const reason = errMsg || (kind === 'revoked' ? '刷新令牌已吊销/失效' : '自动续期返回空令牌');
                if (typeof this.quarantineManager.confirmAndQuarantine === 'function') {
                    // Mandatory confirmation: verify access token / inference is actually dead before disabling!
                    void this.quarantineManager.confirmAndQuarantine(channelId, acc.id, {
                        category: 'auth_401',
                        reason,
                        source: 'proactive_refresh',
                        expectedCredHash: credHash,
                        skipRefresh: true,
                    }).catch(() => {});
                    return { quarantined: false, pendingConfirmation: true, count, threshold };
                }
                this.quarantineManager.quarantineAccount(channelId, acc, {
                    category: 'auth_401',
                    reason,
                    source: 'proactive_refresh',
                });
                return { quarantined: true, count, threshold };
            }
            else {
                const reasonSuffix = errMsg ? `（${String(errMsg).slice(0, 120)}）` : '';
                this.accountRepo.update(channelId, acc.id, {
                    enabled: false,
                    cooldownUntil: null,
                    lastError: `刷新令牌已吊销/失效，已自动停用隔离（凭据已保留，重新登录后自动恢复）${reasonSuffix}`,
                });
                try { this.agentFactory?.evictAccount?.(acc.id); } catch {}
                return { quarantined: true, count, threshold };
            }
        }
        map[acc.id] = { count, kind, credHash, updatedAt: now };
        this._writeRevocationStrikes(map);
        return { quarantined: false, count, threshold };
    }
    async runProactiveTokenRefreshPass(isScheduled = false) {
        if (this.proactiveRefreshRunning)
            return { checked: 0, refreshed: 0, failed: 0 };
        this.proactiveRefreshRunning = true;
        let checked = 0;
        let refreshed = 0;
        let failed = 0;
        const now = Date.now();
        const activeAccountIds = new Set();
        try {
            for (const channelId of CHANNEL_IDS) {
                if (this.stopped)
                    break;
                const pod = this.registry[channelId];
                if (!pod.refreshCredentials)
                    continue;
                const accounts = shuffleInPlace(this.accountRepo.listByChannel(channelId).filter((a) => a.enabled));
                for (const acc of accounts) {
                    activeAccountIds.add(acc.id);
                    if (this.stopped)
                        break;
                    checked++;
                    if (!shouldProactivelyRefreshAccount(channelId, acc, now))
                        continue;
                    const backoffUntil = this.proactiveRefreshBackoffUntil.get(acc.id) ?? 0;
                    if (isScheduled && backoffUntil > now)
                        continue;
                    if (isScheduled && !isTestEnv()) {
                        await sleep(1000 + crypto.randomInt(0, 2500));
                    }
                    const latestAcc = this.accountRepo.getById(channelId, acc.id);
                    if (!latestAcc || !latestAcc.enabled) {
                        continue;
                    }
                    try {
                        if (channelId === 'workbuddy-cn' && !shouldProactivelyRefreshAccount(channelId, latestAcc)) continue;
                        const result = await this.refreshAccountLocked(channelId, pod, latestAcc, { requireEnabled: true, explicitRefresh: true });
                        if (result?.skippedDisabled) {
                            continue;
                        }
                        if (result?.credentials) {
                            refreshed++;
                            this.proactiveRefreshBackoffUntil.delete(acc.id);
                            this._clearRevocationStrike(acc.id);
                        }
                        else {
                            failed++;
                            const strike = this._recordPermanentRefreshStrike(channelId, latestAcc, 'empty_token', '自动续期返回空令牌');
                            if (strike.quarantined) {
                                if (!this.quarantineManager) {
                                    void this.notifier?.notify({
                                        event: 'token_refresh_failed',
                                        level: 'info',
                                        targetId: acc.id,
                                        title: `[${channelId}] 已自动停用失效账号`,
                                        message: `账号 ${latestAcc.name} (${acc.id}) 连续 ${strike.count} 次自动续期返回空令牌且近 24h 无成功对话，已自动停用隔离并保留凭据。`,
                                        details: { channelId, accountId: acc.id, accountName: latestAcc.name, quarantined: true },
                                    });
                                }
                            }
                            else {
                                this.proactiveRefreshBackoffUntil.set(acc.id, Date.now() + 2 * 3600_000);
                                this.accountRepo.update(channelId, acc.id, {
                                    lastError: '后台自动续期返回空令牌（刷新令牌可能已吊销，请重新登录，2 小时后重试）',
                                });
                                void this.notifier?.notify({
                                    event: 'token_refresh_failed',
                                    level: 'critical',
                                    targetId: acc.id,
                                    title: `[${channelId}] 自动续期失败，需要人工重登`,
                                    message: `账号 ${latestAcc.name} (${acc.id}) 自动续期返回空令牌，请尽快前往面板重新登录。`,
                                    details: { channelId, accountId: acc.id, accountName: latestAcc.name },
                                });
                            }
                        }
                    }
                    catch (err) {
                        failed++;
                        const errMsg = err?.message || String(err);
                        const isPermanentRevoked = /STS5\.1806|refresh token has been used|invalid_grant|expiredrefreshtoken|token[_\s-]?revoked|refresh token.*(?:expired|invalid|revoked)/i.test(errMsg);
                        if (isPermanentRevoked) {
                            const strike = this._recordPermanentRefreshStrike(channelId, latestAcc, 'revoked', errMsg);
                            if (strike.quarantined) {
                                if (!this.quarantineManager) {
                                    void this.notifier?.notify({
                                        event: 'token_refresh_failed',
                                        level: 'info',
                                        targetId: acc.id,
                                        title: `[${channelId}] 已自动停用失效账号`,
                                        message: `账号 ${latestAcc.name} (${acc.id}) 刷新令牌已吊销/失效且近 24h 无成功对话，已自动停用隔离并保留凭据。`,
                                        details: { channelId, accountId: acc.id, accountName: latestAcc.name, quarantined: true },
                                    });
                                }
                                continue;
                            }
                        }
                        const expLeftMs = (() => {
                            const e = parseTimestampMsSafe(latestAcc.credentials?.expiresAt ?? latestAcc.credentials?.expires_at);
                            return e ? e - Date.now() : Infinity;
                        })();
                        const backoffMs = isPermanentRevoked
                            ? 12 * 3600_000
                            : (expLeftMs <= 2 * 3600_000 ? 2 * 60_000 : 10 * 60_000);
                        this.proactiveRefreshBackoffUntil.set(acc.id, Date.now() + backoffMs);
                        this.accountRepo.update(channelId, acc.id, {
                            lastError: isPermanentRevoked
                                ? `后台自动续期失败（刷新令牌已失效/吊销，需重新登录，12 小时后重试）: ${errMsg}`
                                : `后台自动续期失败: ${errMsg}`,
                        });
                        void this.notifier?.notify({
                            event: 'token_refresh_failed',
                            level: isPermanentRevoked ? 'critical' : 'warn',
                            targetId: acc.id,
                            title: isPermanentRevoked
                                ? `[${channelId}] 刷新令牌已失效，需重新登录`
                                : `[${channelId}] 自动续期异常`,
                            message: `账号 ${acc.name}: ${errMsg}`,
                            details: { channelId, accountId: acc.id, accountName: acc.name },
                        });
                    }
                }
            }
            return { checked, refreshed, failed };
        }
        finally {
            const pruneNow = Date.now();
            for (const [accId, until] of this.proactiveRefreshBackoffUntil.entries()) {
                if (until <= pruneNow || !activeAccountIds.has(accId)) {
                    this.proactiveRefreshBackoffUntil.delete(accId);
                }
            }
            try { this.cooldownRepo?.pruneExpired?.(); } catch {}
            try { this.agentFactory?.pruneIdle?.(30 * 60_000); } catch {}
            this.proactiveRefreshRunning = false;
        }
    }
    automationStatus(now = Date.now()) {
        const retries = [...this.retryPlans.values()];
        const running = this.runningActivities.size;
        const preparing = this.planning.size + Number(this.recoveryRunning || this.catchupRunning || Boolean(this.recoveryTimer));
        let nextAt = retries.reduce((v,p) => Math.min(v,p.dueAt), Infinity);
        for (const {expr, windowMeta} of this.scheduleSpecs.values()) {
            if (!isWithinScheduleWindow(windowMeta, now) && !isWithinScheduleWindow(windowMeta, now + 180000)) continue;
            const [next] = computeNextCronRunsMs(expr, 1, now);
            if (next) nextAt = Math.min(nextAt, next);
        }
        const quarantineProbing = Boolean(this.quarantineManager?._running);
        return { running, preparing, retries: retries.length, scheduled: this.jobs.size, refreshing: this.proactiveRefreshRunning,
            quarantineProbing,
            nextAt: Number.isFinite(nextAt) ? nextAt : null,
            busy: Boolean(running || preparing || this.proactiveRefreshRunning || quarantineProbing || nextAt <= now + 180000) };
    }
    scheduleSpecs = new Map();
    async recoverMissed(since, boot) {
        if (this.stopped || this.recoveryRunning || since == null) return;
        this.recoveryRunning = true;
        try {
            for (const [jobKey, spec] of this.scheduleSpecs) {
                if (this.stopped || beijingDayStart(Date.now()) !== beijingDayStart(boot)) break;
                const {channelId, expr, windowMeta, activityIds} = spec;
                const cfg = this.configRepo.getOrCreate(channelId);
                // Skip high-frequency step crons (*/N); recover explicit daily/multi-window/weekday schedules.
                if (/\//.test(expr)) continue;
                const [due] = computeNextCronRunsMs(expr, 1, Math.max(since - 1, cfg.updatedAt || 0));
                if (!due || due > boot || !isWithinScheduleWindow(windowMeta, due) || !isWithinScheduleWindow(windowMeta)) continue;
                for (const id of activityIds) {
                    const act = this.registry[channelId].meta.activities.find(a => a.id === id);
                    if (!act || classifyActivity(channelId, act).scheduleKind !== 'daily_checkin' || this.stopped || this.scheduleSpecs.get(jobKey) !== spec) continue;
                    const latest = this.statsRepo.getLatestActivitiesByChannel(channelId);
                    // Only filter by createdAt <= due (NOT updatedAt, which advances on routine quota/token refreshes).
                    const ids = this.accountRepo.listByChannel(channelId).filter(a => a.enabled && (!a.createdAt || a.createdAt <= due) &&
                        !latest[a.id]?.[id]?.isToday).map(a => a.id);
                    if (!ids.length) continue;
                    const results = await this.runBatchActivity(channelId, id, undefined, {isScheduled:true, onlyPending:true, onlyAccountIds:ids, jobKey, expectedSpec:spec});
                    this.recovering.set(channelId,{at:Date.now(), activityId:id, attempted:results.length, ok:results.filter(r=>r.success).length});
                }
            }
        } finally { this.recoveryRunning = false; }
    }
    scheduleDelayedRetry(channelId, activityId, ids, retryRound, customDelayMs, jobKey) {
        if (this.stopped || !ids.length || (jobKey && !this.scheduleSpecs.has(jobKey))) return;
        const delays = isTestEnv() ? [25, 50, 75] : RETRY_DELAYS_MS;
        if (customDelayMs === undefined && retryRound >= delays.length) {
            this.journal.set(channelId, activityId, ids, {state:'exhausted'});
            void this.notifier?.notify({event:'activity_retry_exhausted', level:'warn', targetId:`${channelId}:${activityId}`,
                title:`[${channelId}] 活动重试已达本轮上限（将由兜底补签继续跟进）`, message:`${activityId} 仍有 ${ids.length} 个账号失败，后续仍会在今日兜底补签时段自动重试。`});
            return;
        }
        const now = Date.now();
        const delay = customDelayMs ?? delays[retryRound] + (isTestEnv() ? 0 : crypto.randomInt(5000,30000));
        let dueAt = now + delay;
        const dayStart = beijingDayStart(now);
        const dayCutoff = dayStart + 23 * 3600_000 + 45 * 60_000;
        const spec = this.scheduleSpecs.get(jobKey);
        if (beijingDayStart(dueAt) !== dayStart) {
            // Clamp the final attempt of the day to 23:40 BJ instead of giving up early when a long backoff crosses midnight.
            if (!isTestEnv() && now + 5 * 60_000 < dayCutoff) {
                dueAt = dayStart + 23 * 3600_000 + 40 * 60_000;
            } else {
                this.journal.set(channelId,activityId,ids,{state:'expired'});
                return;
            }
        }
        if (!isWithinScheduleWindow(spec?.windowMeta, dueAt)) {
            this.journal.set(channelId,activityId,ids,{state:'expired'});
            return;
        }
        const round = customDelayMs === undefined ? retryRound + 1 : retryRound;
        this.journal.set(channelId, activityId, ids, {state:'retry', dueAt, round, jobKey, schedule:spec?.signature});
        this.armRetry({channelId,activityId,ids,round,jobKey,dueAt});
    }
    armRetry(plan) {
        const {channelId,activityId,ids,round,jobKey,dueAt} = plan;
        const key = `${channelId}:${activityId}:${round}:${dueAt}:${jobKey || ''}`;
        const spec = this.scheduleSpecs.get(jobKey);
        const prev = this.retryPlans.get(key);
        if (prev) { prev.ids = [...new Set([...prev.ids,...ids])]; return; }
        this.retryPlans.set(key,plan);
        const timer = setTimeout(() => {
            this.retryTimers.delete(key);
            this.retryPlans.delete(key);
            if (beijingDayStart(dueAt) !== beijingDayStart(Date.now()) || this.stopped || (jobKey && (!spec || this.scheduleSpecs.get(jobKey) !== spec)) || !isWithinScheduleWindow(spec?.windowMeta)) return;
            const targets = this.journal.entries(channelId).filter(e => e.state === 'retry' && e.activityId === activityId && e.dueAt === dueAt && e.jobKey === jobKey && plan.ids.includes(e.accountId)).map(e=>e.accountId);
            if (!targets.length) return;
            void this.runBatchActivity(channelId,activityId,undefined,{isScheduled:true,onlyAccountIds:targets,retryRound:round,retryDueAt:dueAt,jobKey,expectedSpec:spec})
                .catch(() => console.error('[scheduler] retry failed',channelId,activityId));
        }, Math.max(1,dueAt-Date.now()));
        timer.unref?.();
        this.retryTimers.set(key,timer);
    }
    restoreRetries(channelId) {
        const rows = this.journal.entries(channelId);
        const keep = [];
        for (const row of rows) {
            if (row.state !== 'retry') { keep.push(row); continue; }
            const spec = this.scheduleSpecs.get(row.jobKey);
            if (!spec || row.schedule !== spec.signature || !spec.activityIds.includes(row.activityId) ||
                !Number.isFinite(row.dueAt) || row.round > RETRY_DELAYS_MS.length || !isWithinScheduleWindow(spec.windowMeta)) continue;
            keep.push(row);
            this.armRetry({channelId,activityId:row.activityId,ids:[row.accountId],round:row.round,jobKey:row.jobKey,dueAt:row.dueAt});
        }
        if (keep.length !== rows.length) this.journal.save(channelId,keep);
    }
    scheduleActivityCron(key, expr, channelId, activityId, windowMeta = null) {
        const prev = this.jobs.get(key);
        if (prev) {
            prev.stop();
            this.jobs.delete(key);
        }
        const activityIds = key.endsWith(':claim-suite') ? getDailySuiteActivities(this.registry[channelId]).map(a => a.id) : [activityId];
        const spec = {channelId, expr, windowMeta, activityIds, signature:JSON.stringify([expr,windowMeta?.windowStart,windowMeta?.windowEnd,activityIds])};
        this.scheduleSpecs.set(key,spec);
        const task = cron.schedule(expr, () => {
            this.planning.add(key);
            void (async () => {
                if (windowMeta && !isWithinScheduleWindow(windowMeta, Date.now())) {
                    return;
                }
                if (!isTestEnv()) {
                    const jitterMs = crypto.randomInt(3_000, 90_000);
                    await sleep(jitterMs);
                }
                if (this.stopped || this.jobs.get(key) !== task)
                    return;
                if (windowMeta && !isWithinScheduleWindow(windowMeta, Date.now())) {
                    return;
                }
                const opts = { isScheduled: true, retryRound: 0, jobKey:key, expectedSpec:spec };
                if (key.endsWith(':claim-suite')) await this.runDailySuite(channelId,opts);
                else await this.runBatchActivity(channelId, activityId, undefined, opts);
            })().catch(() => console.error('[scheduler] scheduled job failed',key)).finally(() => this.planning.delete(key));
        }, { timezone: 'Asia/Shanghai' });
        this.jobs.set(key, task);
    }
    reloadChannel(channelId) {
        this.stopChannel(channelId);
        const pod = this.registry[channelId];
        const cfg = this.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        if (cfg.autoCheckinEnabled && cron.validate(cfg.checkinCron)) {
            const checkinActivity = getPrimaryCheckinActivity(pod);
            if (checkinActivity) {
                this.scheduleActivityCron(`${channelId}:checkin`, cfg.checkinCron, channelId, checkinActivity.id);
            }
        }
        if (cfg.autoClaimEnabled && cron.validate(cfg.claimCron)) {
            const suiteActs = getDailySuiteActivities(pod);
            if (suiteActs.length > 0) {
                this.scheduleActivityCron(`${channelId}:claim-suite`, cfg.claimCron, channelId, '__daily_suite__');
            }
        }
        // Expanded custom scheduled activities (unique key per index, supports optional windowStart/windowEnd)
        (cfg.extraSchedules || []).forEach((extra, idx) => {
            if (!extra?.enabled || !extra.activityId || !cron.validate(extra.cron))
                return;
            if (!pod.meta.activities.some((a) => a.id === extra.activityId))
                return;
            this.scheduleActivityCron(`${channelId}:extra:${idx}:${extra.activityId}`, extra.cron, channelId, extra.activityId, extra);
        });
        this.restoreRetries(channelId);
    }
    async runDailySuite(channelId, opts) {
        const pod = this.registry[channelId];
        const suiteActs = getDailySuiteActivities(pod);
        const allResults = [];
        for (let i = 0; i < suiteActs.length; i++) {
            if (opts?.isScheduled) {
                if (this.stopped)
                    break;
                const liveCfg = this.configRepo.getOrCreate(channelId);
                if (!liveCfg.autoClaimEnabled)
                    break;
            }
            const act = suiteActs[i];
            if (i > 0 && !isTestEnv()) {
                await sleep(2_000 + crypto.randomInt(0, 3_000));
            }
            const res = await this.runBatchActivity(channelId, act.id, undefined, {
                isScheduled: Boolean(opts?.isScheduled),
                isSuiteStep: true, jobKey:opts?.jobKey, expectedSpec:opts?.expectedSpec,
                retryRound: 0,
            });
            allResults.push({ activityId: act.id, activityName: act.name, results: res });
        }
        return allResults;
    }
    /**
     * Unified one-stop daily check-in + gift/reward execution for a channel:
     * runs primaryCheckin (e.g. ZCode unified daily_claim, WorkBuddy checkin) followed by
     * daily gift suite + enabled daily extraSchedules (e.g. WorkBuddy growth/cat_travel/streak_manager).
     */
    async runChannelDailyAll(channelId, opts = {}) {
        const pod = this.registry[channelId];
        if (!pod) return [];
        const cfg = this.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const onlyPending = opts.onlyPending !== false;
        const primary = getPrimaryCheckinActivity(pod);
        const suite = getDailySuiteActivities(pod);
        const now = Date.now();
        const extraDaily = (cfg.extraSchedules || [])
            .filter((ex) => ex?.enabled && ex.activityId && isWithinScheduleWindow(ex, now))
            .map((ex) => (pod.meta.activities || []).find((a) => a.id === ex.activityId))
            .filter((a) => {
                if (!a) return false;
                const m = classifyActivity(channelId, a);
                return m.scheduleKind === 'daily_checkin' || (m.scheduleKind === 'scheduled_recurring' && m.frequency === 'daily');
            });

        const ordered = [];
        const seen = new Set();
        for (const a of [primary, ...suite, ...extraDaily]) {
            if (!a || !a.id || seen.has(a.id)) continue;
            seen.add(a.id);
            ordered.push(a);
        }
        const steps = [];
        for (let i = 0; i < ordered.length; i++) {
            const act = ordered[i];
            if (i > 0 && !isTestEnv()) {
                await sleep(1_200 + crypto.randomInt(0, 1_500));
            }
            const res = await this.runBatchActivity(channelId, act.id, undefined, {
                isScheduled: Boolean(opts.isScheduled),
                onlyPending,
                ...(Array.isArray(opts.onlyAccountIds) && opts.onlyAccountIds.length > 0 ? { onlyAccountIds: opts.onlyAccountIds } : {}),
                retryRound: 0,
            });
            steps.push({ activityId: act.id, activityName: act.name, results: res });
        }
        return steps;
    }
    async refreshAccountLocked(channelId, pod, acc, opts) {
        if (!pod?.refreshCredentials)
            return null;
        // Background probes cannot establish that a WorkBuddy login has expired.
        if (channelId === 'workbuddy-cn' && !opts?.explicitRefresh) return null;
        const requireEnabled = opts?.requireEnabled !== false;
        const doRefresh = () => refreshCurrentAccount(this, channelId, acc, fresh => pod.refreshCredentials(fresh), requireEnabled);
        const res = this.refreshMutex
            ? await this.refreshMutex.runExclusive(acc.id, doRefresh)
            : await doRefresh();
        if (res && typeof res === 'object')
            return res;
        // Defensive fallback if another caller returned truthy boolean after updating repo
        if (res === true) {
            const latest = this.accountRepo.getById(channelId, acc.id);
            if (latest)
                return { account: latest, credentials: latest.credentials, alreadyRotated: true };
        }
        return null;
    }
    recordQuotaOutcome(channelId, acc, act, result) {
        try {
            this.statsRepo.recordActivity({channelId,accountId:acc.id,accountName:acc.name,proxyId:acc.proxyId ?? null,
                activityId:act.id,activityName:act.name || act.id,success:Boolean(result?.success),
                message:result?.success ? '额度已核对' : String(result?.message || '额度核对失败').slice(0,240)});
        } catch { console.error('[scheduler] quota log failed',channelId); }
    }
    async refreshAccountQuotaBestEffort(channelId, pod, acc) {
        const quotaAct = pod?.meta?.activities?.find((a) => a.category === 'quota');
        if (!quotaAct)
            return null;
        try {
            if (!isTestEnv())
                await sleep(1500);
            let fresh = this.accountRepo.getById(channelId, acc.id);
            if (!fresh?.enabled) return null;
            let qRes = await pod.executeActivity(quotaAct.id, fresh, {});
            if (!qRes?.success && isActivityAuthFailure(qRes?.message) && pod.refreshCredentials) {
                try {
                    const refreshed = await this.refreshAccountLocked(channelId, pod, fresh, { requireEnabled: false });
                    if (refreshed?.account) {
                        fresh = refreshed.account;
                        qRes = await pod.executeActivity(quotaAct.id, fresh, {});
                    }
                }
                catch {
                    // ignore refresh retry failure
                }
            }
            else if (!qRes?.success && isRetryableScheduledFailure(qRes?.message)) {
                if (!isTestEnv())
                    await sleep(1500);
                qRes = await pod.executeActivity(quotaAct.id, fresh, {});
            }
            const current = this.accountRepo.getById(channelId, acc.id);
            if (!current?.enabled || JSON.stringify(current.credentials) !== JSON.stringify(fresh.credentials)) return null;
            if (qRes?.updatedCredentials && typeof qRes.updatedCredentials === 'object') {
                this.accountRepo.update(channelId, fresh.id, { credentials: qRes.updatedCredentials });
            }
            if (qRes?.quotaUpdate) {
                const nextRemain = qRes.quotaUpdate.remainCredits !== undefined
                    ? qRes.quotaUpdate.remainCredits
                    : (qRes.quotaUpdate.remain !== undefined ? qRes.quotaUpdate.remain : fresh.remainCredits);
                const nextDetail = mergeQuotaDetail(fresh.quotaDetail, qRes.quotaUpdate);
                this.accountRepo.update(channelId, fresh.id, {
                    remainCredits: nextRemain,
                    nearestExpiryAt: qRes.quotaUpdate.nearestExpiryAt !== undefined ? qRes.quotaUpdate.nearestExpiryAt : fresh.nearestExpiryAt,
                    quotaDetail: nextDetail,
                });
                this.statsRepo?.recordCreditSnapshot?.({
                    channelId,
                    accountId: fresh.id,
                    remainCredits: nextRemain,
                    usedCredits: qRes.quotaUpdate.used ?? nextDetail?.used ?? null,
                });
                const threshold = Number(this.globalSettingsRepo?.get?.().alertCreditThreshold || 0);
                if (threshold > 0 && nextRemain !== null && Number.isFinite(Number(nextRemain)) && !nextDetail?.unlimited && Number(nextRemain) <= threshold) {
                    void this.notifier?.notify({
                        event: 'low_credits',
                        level: 'warn',
                        targetId: fresh.id,
                        title: `[${channelId}] 账号积分低于阈值 (${threshold})`,
                        message: `账号 ${fresh.name} 当前剩余积分 ${nextRemain}，已触及预警线 ${threshold}。`,
                        details: { channelId, accountId: fresh.id, remainCredits: nextRemain, threshold },
                    }, { dedupeMs: 6 * 3600_000 });
                }
                this.recordQuotaOutcome(channelId, fresh, quotaAct, qRes);
                return qRes.quotaUpdate;
            }
            this.recordQuotaOutcome(channelId, fresh, quotaAct, {success:false,message:qRes?.message});
        }
        catch (err) {
            this.recordQuotaOutcome(channelId, acc, quotaAct, {success:false,message:err?.message});
        }
        return null;
    }
    finishActivity(channelId, activityId, accountId, result, opts = {}) {
        const pending = !result.success && !result.alreadyCompleted && !result.data?.windowNotOpen && !result.data?.inProgress && !result.data?.skipped && !isNonFatalActivityMessage(result.message);
        const scheduled = opts.isScheduled && !this.stopped && (!opts.expectedSpec || this.scheduleSpecs.get(opts.jobKey) === opts.expectedSpec);
        if (pending && scheduled && !result.data?.captchaRequired && isRetryableScheduledFailure(result.message) &&
            (!opts.uncertain || beforeActivitySend(result.message) || isDefiniteRetryableFailure(result.message))) {
            this.scheduleDelayedRetry(channelId,activityId,[accountId],opts.retryRound ?? 0,undefined,opts.jobKey);
        } else {
            this.journal.set(channelId,activityId,[accountId],pending ? {state:result.data?.captchaRequired ? 'captcha_required' : opts.uncertain ? 'uncertain' : isActivityAuthFailure(result.message) ? 'auth_required' : 'failed'} : null);
        }
    }
    async runBatchActivity(channelId, activityId, params, opts) {
        const lockKey = `${channelId}:${activityId}`;
        if (this.runningActivities.has(lockKey)) {
            if (opts?.isScheduled) {
                const retryIds = Array.isArray(opts.onlyAccountIds) && opts.onlyAccountIds.length > 0
                    ? opts.onlyAccountIds
                    : this.accountRepo.listByChannel(channelId).filter((a) => a.enabled).map((a) => a.id);
                const waiting = retryIds.filter(id => !this.journal.entries(channelId).some(e => e.activityId === activityId && e.accountId === id && !(e.state === 'retry' && e.dueAt === opts.retryDueAt)));
                if (waiting.length > 0) {
                    this.scheduleDelayedRetry(channelId, activityId, waiting, opts.retryRound ?? 0, isTestEnv() ? 40 : 60_000, opts.jobKey);
                }
            }
            return [];
        }
        this.runningActivities.add(lockKey);
        try {
            const pod = this.registry[channelId];
            const actSpec = pod.meta.activities.find((a) => a.id === activityId);
            const filterIds = Array.isArray(opts?.onlyAccountIds) && opts.onlyAccountIds.length > 0
                ? new Set(opts.onlyAccountIds)
                : null;
            const actMeta = classifyActivity(channelId, actSpec || { id: activityId });
            const needHistoryFilter = Boolean(opts?.isScheduled || opts?.onlyPending);
            const latestByAcc = needHistoryFilter && this.statsRepo.getLatestActivitiesByChannel
                ? this.statsRepo.getLatestActivitiesByChannel(channelId)
                : {};
            let accounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
            if (filterIds) {
                accounts = accounts.filter((a) => filterIds.has(a.id));
            }
            if (needHistoryFilter) {
                accounts = accounts.filter((a) => {
                    const last = latestByAcc?.[a.id]?.[activityId];
                    if (!last)
                        return true;
                    // In-progress multi-step activities (e.g. cat_travel traveling or partial onboarding) remain eligible for subsequent windows
                    if (last.rawDetail?.inProgress) return true;
                    if (last.isToday && last.alreadyCompleted && !last.rawDetail?.windowNotOpen) return false;
                    // One-time activities: once permanently succeeded, always skip on scheduled or onlyPending runs
                    if (actMeta.scheduleKind === 'one_time' || ONE_TIME_ACTIVITY_IDS.has(activityId)) {
                        if (last.everSucceeded || (last.success && last.alreadyCompleted)) {
                            return false;
                        }
                    }
                    // Manual onlyPending or delayed retries or scheduled daily check-in: skip accounts already succeeded today
                    if (opts?.onlyPending && (last.isTodaySuccess || (last.isToday && last.success))) {
                        return false;
                    }
                    if (opts?.isScheduled && actMeta.scheduleKind === 'daily_checkin' && (last.isTodaySuccess || (last.isToday && last.success))) {
                        return false;
                    }
                    if (opts?.isScheduled && (opts.retryRound ?? 0) > 0 && (last.isTodaySuccess || (last.isToday && last.success))) {
                        return false;
                    }
                    return true;
                });
            }
            if (opts?.retryDueAt) {
                const active = new Set(accounts.map(a => a.id));
                const skipped = this.journal.entries(channelId).filter(e => e.state === 'retry' && e.dueAt === opts.retryDueAt &&
                    e.activityId === activityId && filterIds?.has(e.accountId) && !active.has(e.accountId));
                if (skipped.length) this.journal.set(channelId,activityId,skipped.map(e => e.accountId),null);
            }
            if (opts?.isScheduled && accounts.length > 1) {
                shuffleInPlace(accounts);
            }
            const results = [];
            const isWrite = actMeta.scheduleKind !== 'query';
            for (let i = 0; i < accounts.length; i++) {
                if (this.stopped && opts?.isScheduled)
                    break;
                if (i > 0 && opts?.isScheduled && !isTestEnv()) {
                    await sleep(2_000 + crypto.randomInt(0, 4_000));
                }
                else if (i > 0 && channelId.startsWith('zcode-') && !isTestEnv()) {
                    await sleep(600 + crypto.randomInt(0, 500));
                }
                if (opts?.isScheduled && (this.stopped || (opts.expectedSpec && this.scheduleSpecs.get(opts.jobKey) !== opts.expectedSpec) || !isWithinScheduleWindow(opts.expectedSpec?.windowMeta))) break;
                let acc = this.accountRepo.getById ? this.accountRepo.getById(channelId, accounts[i].id) : accounts[i];
                if (!acc?.enabled) continue;
                const prior = this.journal.entries(channelId).find(e => e.activityId === activityId && e.accountId === acc.id);
                if (opts?.retryDueAt && (prior?.state !== 'retry' || prior.dueAt !== opts.retryDueAt)) continue;
                const zcodePoolReady = channelId.startsWith('zcode-')
                    ? Number(zcodeCaptchaPool.getStats(channelId === 'zcode-intl' ? 'intl' : 'cn')?.ready || 0) > 0
                    : false;
                // Manual user-triggered runs (!isScheduled) must include captcha_required accounts so the user can complete
                // the official interactive slider directly in the visible UI; background scheduled runs keep skipping them.
                const allowCaptchaResume = Boolean(!opts?.isScheduled || params?.captchaVerifyParam || params?.planId || opts?.includeCaptchaPending || zcodePoolReady);
                if ((opts?.isScheduled || opts?.onlyPending) && prior && (['running','uncertain'].includes(prior.state) || (prior.state === 'captcha_required' && !allowCaptchaResume) || (prior.state === 'retry' && !opts.retryDueAt))) continue;
                this.journal.set(channelId,activityId,[acc.id],{state:'running'});
                const proxy = acc.proxyMode === 'bound' && acc.proxyId ? this.proxyRepo.getById(acc.proxyId) : null;
                const safeProxyUrl = redactProxyUrl(proxy?.url);
                let triedRefresh = false;
                const tryRefreshAcc = async () => {
                    if (triedRefresh || !pod.refreshCredentials)
                        return false;
                    triedRefresh = true;
                    try {
                        const refreshed = await this.refreshAccountLocked(channelId, pod, acc, { requireEnabled: true });
                        if (refreshed?.account && JSON.stringify(refreshed.account.credentials) !== JSON.stringify(acc.credentials)) {
                            acc = refreshed.account;
                            return true;
                        }
                    }
                    catch {
                        // ignore refresh failure
                    }
                    return false;
                };
                const canImmediateRetry = !isWrite && actSpec?.category !== 'maintenance';
                const isIdempotentDaily = actMeta.scheduleKind === 'daily_checkin' || (actMeta.scheduleKind === 'scheduled_recurring' && actMeta.frequency === 'daily');
                try {
                    let res;
                    try {
                        res = await pod.executeActivity(activityId, acc, params);
                    }
                    catch (firstErr) {
                        const firstMsg = firstErr?.message || String(firstErr);
                        if (isActivityAuthFailure(firstMsg) && (await tryRefreshAcc())) {
                            res = await pod.executeActivity(activityId, acc, params);
                        }
                        else if ((canImmediateRetry || beforeActivitySend(firstMsg) || isDefiniteRetryableFailure(firstMsg)) && isTransientCheckinFailure(firstMsg)) {
                            if (beforeActivitySend(firstMsg)) {
                                try { this.agentFactory?.evictAccount?.(acc.id); } catch { /* ignore */ }
                            }
                            await sleep(isTestEnv() ? 30 : 1500 + crypto.randomInt(0, 1000));
                            res = await pod.executeActivity(activityId, acc, params);
                        }
                        else {
                            throw firstErr;
                        }
                    }
                    if (!res.success && !res.alreadyCompleted && !res.data?.captchaRequired && isActivityAuthFailure(res.message) && (await tryRefreshAcc())) {
                        res = await pod.executeActivity(activityId, acc, params);
                    }
                    else if (!res.success && !res.alreadyCompleted && !res.data?.captchaRequired && (canImmediateRetry || beforeActivitySend(res.message) || isDefiniteRetryableFailure(res.message)) && isTransientCheckinFailure(res.message)) {
                        if (beforeActivitySend(res.message)) {
                            try { this.agentFactory?.evictAccount?.(acc.id); } catch { /* ignore */ }
                        }
                        await sleep(isTestEnv() ? 30 : 1500 + crypto.randomInt(0, 1000));
                        res = await pod.executeActivity(activityId, acc, params);
                    }
                    const isWindowNotOpen = Boolean(res.data?.windowNotOpen);
                    const isInProgress = Boolean(res.data?.inProgress);
                    if (!isWindowNotOpen && !isInProgress && isSkippedActivity(res)) res = { ...res, alreadyCompleted: true, data: { ...res.data, skipped: true } };
                    if (!isWindowNotOpen && !isInProgress && res.alreadyCompleted && !res.data?.captchaRequired && !res.success) res = { ...res, success: true };
                    const current = this.accountRepo.getById ? this.accountRepo.getById(channelId, acc.id) : acc;
                    if (!current?.enabled || JSON.stringify(current.credentials) !== JSON.stringify(acc.credentials)) {
                        this.journal.set(channelId,activityId,[acc.id],{state:'uncertain'});
                        results.push({accountId:acc.id, success:false, message:'账号已变更，原任务结果待核对'});
                        continue;
                    }
                    acc = current;
                    if (res.updatedCredentials && typeof res.updatedCredentials === 'object') {
                        this.accountRepo.update(channelId, acc.id, { credentials: res.updatedCredentials });
                    }
                    if (res.quotaUpdate) {
                        const nowQuo = Date.now();
                        const nextRemain = res.quotaUpdate.remainCredits !== undefined
                            ? res.quotaUpdate.remainCredits
                            : (res.quotaUpdate.remain !== undefined ? res.quotaUpdate.remain : acc.remainCredits);
                        const cleanedPrevExp = acc.nearestExpiryAt && acc.nearestExpiryAt > nowQuo ? acc.nearestExpiryAt : null;
                        const nextExpiry = res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : cleanedPrevExp;
                        const nextDetail = mergeQuotaDetail(acc.quotaDetail, { ...res.quotaUpdate, nearestExpiryAt: nextExpiry });
                        this.accountRepo.update(channelId, acc.id, {
                            remainCredits: nextRemain,
                            nearestExpiryAt: nextExpiry,
                            quotaDetail: nextDetail,
                            lastError: res.success ? null : (isNonFatalActivityMessage(res.message) || isWindowNotOpen || isInProgress || res.data?.skipped || res.data?.captchaRequired ? acc.lastError : res.message),
                        });
                        this.statsRepo?.recordCreditSnapshot?.({
                            channelId,
                            accountId: acc.id,
                            remainCredits: nextRemain,
                            usedCredits: res.quotaUpdate.used ?? nextDetail?.used ?? null,
                        });
                    }
                    else if (res.success && acc.lastError) {
                        this.accountRepo.update(channelId, acc.id, { lastError: null });
                    }
                    else if (!res.success && res.message && !isNonFatalActivityMessage(res.message) && !isWindowNotOpen && !isInProgress && !res.data?.skipped) {
                        const cleanErr = sanitizeDiagnosticMessage(res.message, 240);
                        if (!res.data?.captchaRequired) {
                            this.accountRepo.update(channelId, acc.id, { lastError: cleanErr });
                            this.quarantineManager?.recordActivityFailure?.(channelId, acc, {
                                statusCode: Number(res.data?.statusCode || res.status || 0),
                                message: cleanErr,
                                activityId,
                            });
                        }
                    }
                    const isCheckinAct = (actSpec?.category === 'checkin' && activityId !== 'get_activity_status') || activityId.includes('checkin') || (channelId.startsWith('zcode-') && activityId === 'daily_claim');
                    if (isCheckinAct) {
                        const isNeutralState = isWindowNotOpen || isInProgress || Boolean(res.data?.skipped);
                        const lastState = isInProgress ? 'in_progress' : isWindowNotOpen ? 'window_closed' : res.data?.skipped ? 'skipped' : res.data?.captchaRequired ? 'captcha_required' : (res.success ? 'ok' : 'error');
                        this.accountRepo.update(channelId, acc.id, {
                            checkinState: {
                                ...acc.checkinState,
                                lastRunAt: Date.now(),
                                lastState,
                                lastSuccess: isNeutralState ? (acc.checkinState?.lastSuccess ?? true) : Boolean(res.success),
                                lastMessage: res.message,
                            },
                        });
                    }
                    // Post-reward (or stale-expiry / unknown-balance) quota sync so remainCredits & expiry stay accurate
                    const needsStaleQuotaSync = Boolean((acc.nearestExpiryAt && acc.nearestExpiryAt <= Date.now()) || (acc.remainCredits === null && !acc.quotaDetail?.unlimited));
                    const nonFatalSkip = !isWindowNotOpen && !isInProgress && !res.success && isNonFatalActivityMessage(res.message);
                    const finalRawDetail = isWindowNotOpen
                        ? { ...(res.data || {}), windowNotOpen: true, skipped: true }
                        : isInProgress
                            ? { ...(res.data || {}), inProgress: true, skipped: true }
                            : (res.data ?? null);
                    this.statsRepo.recordActivity({
                        channelId,
                        accountId: acc.id,
                        accountName: acc.name,
                        proxyId: acc.proxyId,
                        proxyUrl: safeProxyUrl,
                        activityId,
                        activityName: actSpec?.name ?? activityId,
                        success: !isWindowNotOpen && !isInProgress && !res.data?.skipped && (res.success || nonFatalSkip),
                        alreadyCompleted: !isWindowNotOpen && !isInProgress && Boolean(res.alreadyCompleted || nonFatalSkip),
                        rewardSummary: res.rewardSummary ?? null,
                        message: res.message,
                        rawDetail: finalRawDetail,
                    });
                    if (!res.success && opts?.isScheduled && res.data?.captchaRequired) {
                        const planIdLabel = String(res.data.planName || res.data.planId || activityId);
                        void this.notifier?.notify({
                            event: 'zcode_captcha_required',
                            level: 'warn',
                            targetId: `${channelId}:${res.data.planId || activityId}`,
                            title: `[${channelId}] 发现可领礼包，等待滑块验证`,
                            message: `账号 ${acc.name} 发现可领套餐 [${planIdLabel}]，触发上游人机验证 (3007)。请及时前往管理后台完成滑块验证并领取（或向滑块池注入验证码并开启自动领取）。`,
                            details: { channelId, accountId: acc.id, accountName: acc.name, planId: res.data.planId || null, activityId },
                        }, { dedupeMs: 2 * 3600_000 });
                    }
                    const definiteRetryableRes = beforeActivitySend(res.message) || isDefiniteRetryableFailure(res.message);
                    const uncertainRes = isWrite && !definiteRetryableRes && !isIdempotentDaily && isTransientCheckinFailure(res.message);
                    this.finishActivity(channelId,activityId,acc.id,res,{...opts,uncertain:uncertainRes});
                    // Commit the reward result before the separate quota request. A failed read never replays a claim.
                    if (res.success && !res.data?.skipped && !res.quotaUpdate && actSpec?.category !== 'quota' && actSpec?.category !== 'maintenance' && (!res.alreadyCompleted || Boolean(res.rewardSummary) || needsStaleQuotaSync)) {
                        await this.refreshAccountQuotaBestEffort(channelId, pod, acc);
                    }
                    results.push({
                        accountId: acc.id,
                        accountName: acc.name,
                        success: res.success && !res.data?.skipped,
                        skipped: Boolean(res.data?.skipped),
                        message: res.message,
                        rewardSummary: res.rewardSummary,
                        data: res.data,
                    });
                }
                catch (err) {
                    const message = sanitizeDiagnosticMessage(err?.message || String(err), 240);
                    if (!isNonFatalActivityMessage(message)) {
                        this.accountRepo.update(channelId, acc.id, { lastError: message });
                        this.quarantineManager?.recordActivityFailure?.(channelId, acc, {
                            statusCode: Number(err?.statusCode || err?.status || 0),
                            message,
                            activityId,
                        });
                    }
                    const isCheckinActErr = (actSpec?.category === 'checkin' && activityId !== 'get_activity_status') || activityId.includes('checkin') || (channelId.startsWith('zcode-') && activityId === 'daily_claim');
                    if (isCheckinActErr) {
                        this.accountRepo.update(channelId, acc.id, {
                            checkinState: {
                                ...acc.checkinState,
                                lastRunAt: Date.now(),
                                lastSuccess: false,
                                lastMessage: message,
                            },
                        });
                    }
                    this.statsRepo.recordActivity({
                        channelId,
                        accountId: acc.id,
                        accountName: acc.name,
                        proxyId: acc.proxyId,
                        proxyUrl: safeProxyUrl,
                        activityId,
                        activityName: actSpec?.name ?? activityId,
                        success: false,
                        message,
                    });
                    const definiteRetryableErr = beforeActivitySend(message) || isDefiniteRetryableFailure(message);
                    this.finishActivity(channelId,activityId,acc.id,{success:false,message},{...opts,uncertain:isWrite && !definiteRetryableErr && !isActivityAuthFailure(message)});
                    results.push({ accountId: acc.id, accountName: acc.name, success: false, message });
                }
            }
            return results;
        }
        finally {
            this.runningActivities.delete(lockKey);
        }
    }

    getChannelScheduleStatus(channelId) {
        const pod = this.registry[channelId];
        if (!pod) return { now: Date.now(), jobs: [], running: [], pendingRetries: [], taskPlan: { daily: [], recurring: [], oneTime: [], query: [], unconfiguredRecommendedCount: 0 } };
        const cfg = this.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const now = Date.now();
        const jobs = [];
        const primaryCheckin = getPrimaryCheckinActivity(pod);
        let checkinJob = null;
        if (primaryCheckin) {
            const valid = cron.validate(cfg.checkinCron || "");
            const mounted = this.jobs.has(`${channelId}:checkin`);
            const nextRuns = cfg.autoCheckinEnabled && valid ? computeNextCronRunsMs(cfg.checkinCron, 3, now) : [];
            checkinJob = {
                key: `${channelId}:checkin`,
                kind: "checkin",
                activityId: primaryCheckin.id,
                activityName: primaryCheckin.name,
                cron: cfg.checkinCron || "",
                validCron: valid,
                enabled: Boolean(cfg.autoCheckinEnabled),
                mounted,
                inWindow: true,
                nextRunAt: nextRuns[0] || null,
                nextRuns,
            };
            jobs.push(checkinJob);
        }
        const suiteActs = getDailySuiteActivities(pod);
        let suiteJob = null;
        if (suiteActs.length > 0) {
            const valid = cron.validate(cfg.claimCron || "");
            const mounted = this.jobs.has(`${channelId}:claim-suite`);
            const nextRuns = cfg.autoClaimEnabled && valid ? computeNextCronRunsMs(cfg.claimCron, 3, now) : [];
            suiteJob = {
                key: `${channelId}:claim-suite`,
                kind: "claim-suite",
                activityId: "__daily_suite__",
                activityName: `每日周期套件 (${suiteActs.length} 项)`,
                suiteActivityIds: suiteActs.map((a) => a.id),
                suiteActivityNames: suiteActs.map((a) => a.name),
                cron: cfg.claimCron || "",
                validCron: valid,
                enabled: Boolean(cfg.autoClaimEnabled),
                mounted,
                inWindow: true,
                nextRunAt: nextRuns[0] || null,
                nextRuns,
            };
            jobs.push(suiteJob);
        }
        const extraJobsByAct = new Map();
        (cfg.extraSchedules || []).forEach((extra, idx) => {
            if (!extra || !extra.activityId) return;
            const act = (pod.meta.activities || []).find((a) => a.id === extra.activityId);
            const key = `${channelId}:extra:${idx}:${extra.activityId}`;
            const valid = cron.validate(extra.cron || "");
            const inWindow = isWithinScheduleWindow(extra, now);
            const mounted = this.jobs.has(key);
            const nextRuns = extra.enabled && valid ? computeNextCronRunsMs(extra.cron, 3, now, extra) : [];
            const jobObj = {
                key,
                extraIndex: idx,
                kind: "extra",
                activityId: extra.activityId,
                activityName: act?.name || extra.activityId,
                label: extra.label || "",
                cron: extra.cron || "",
                validCron: valid,
                enabled: Boolean(extra.enabled),
                mounted,
                inWindow,
                windowStart: extra.windowStart || "",
                windowEnd: extra.windowEnd || "",
                nextRunAt: nextRuns[0] || null,
                nextRuns,
            };
            jobs.push(jobObj);
            if (!extraJobsByAct.has(extra.activityId)) extraJobsByAct.set(extra.activityId, []);
            extraJobsByAct.get(extra.activityId).push(jobObj);
        });

        // Build 4-track lifecycle taskPlan
        const enabledAccounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
        const latestByAcc = this.statsRepo?.getLatestActivitiesByChannel?.(channelId) || {};
        const taskPlan = { daily: [], recurring: [], oneTime: [], query: [], unconfiguredRecommendedCount: 0 };
        const suiteIdSet = new Set(suiteActs.map((a) => a.id));

        for (const rawAct of (pod.meta.activities || [])) {
            const meta = classifyActivity(channelId, rawAct);
            const act = { ...rawAct, ...meta };
            const extras = extraJobsByAct.get(act.id) || [];
            if (meta.scheduleKind === "one_time") {
                const claimedAccounts = [];
                const unclaimedAccounts = [];
                for (const acc of enabledAccounts) {
                    const last = latestByAcc[acc.id]?.[act.id] || null;
                    if (last && (last.everSucceeded || last.success)) {
                        claimedAccounts.push({ id: acc.id, name: acc.name, at: last.lastSuccessAt || last.createdAt, reward: last.rewardSummary || "" });
                    } else {
                        unclaimedAccounts.push({ id: acc.id, name: acc.name, lastError: last && !last.success ? last.message : "" });
                    }
                }
                taskPlan.oneTime.push({
                    activityId: act.id,
                    name: act.name,
                    description: act.description || "",
                    windowHint: act.windowHint || "",
                    policyLabel: "单号仅领一次 · 新号入库自动领 · 领完永久归档",
                    totalEnabled: enabledAccounts.length,
                    claimedCount: claimedAccounts.length,
                    unclaimedCount: unclaimedAccounts.length,
                    allClaimed: enabledAccounts.length > 0 && unclaimedAccounts.length === 0,
                    claimedAccounts,
                    unclaimedAccounts,
                });
            } else if (meta.scheduleKind === "query") {
                taskPlan.query.push({
                    activityId: act.id,
                    name: act.name,
                    description: act.description || "",
                    frequencyLabel: act.frequencyLabel || "按需查询",
                    policyLabel: "只读运维探测 · 按需手动执行",
                    extras,
                });
            } else if (meta.scheduleKind === "daily_checkin" || (meta.scheduleKind === "scheduled_recurring" && meta.frequency === "daily")) {
                const isPrimary = Boolean(meta.isPrimaryCheckin);
                const incPrimary = Boolean(meta.includedInPrimaryCheckin);
                const inSuite = suiteIdSet.has(act.id);
                const activeExtra = extras.find((x) => x.enabled) || extras[0] || null;
                const boundJob = isPrimary ? checkinJob : (activeExtra || (inSuite ? suiteJob : null));
                const active = incPrimary ? Boolean(checkinJob?.enabled) : Boolean(boundJob?.enabled);
                if (!incPrimary && !active) taskPlan.unconfiguredRecommendedCount++;
                taskPlan.daily.push({
                    activityId: act.id,
                    name: act.name,
                    description: act.description || "",
                    frequency: meta.frequency,
                    frequencyLabel: act.frequencyLabel || "每日任务",
                    windowHint: act.windowHint || "",
                    recommendedCron: act.recommendedCron || cfg.checkinCron || "10 9 * * *",
                    isPrimaryCheckin: isPrimary,
                    includedInPrimaryCheckin: incPrimary,
                    inDailySuite: inSuite,
                    policyLabel: incPrimary ? "已随每日主签到自动执行" : (isPrimary ? "每日 00:00 重置 · 主定时打卡" : "每日固定时段执行"),
                    boundJob,
                    extras,
                    active,
                });
            } else {
                // Long-term weekly / seasonal event-window tasks
                const primaryExtra = extras.find((x) => x.enabled) || extras[0] || null;
                const isEvent = meta.frequency === "event";
                const active = Boolean(primaryExtra?.enabled && primaryExtra?.mounted);
                if (!isEvent && !active) taskPlan.unconfiguredRecommendedCount++;
                taskPlan.recurring.push({
                    activityId: act.id,
                    name: act.name,
                    description: act.description || "",
                    frequency: meta.frequency,
                    frequencyLabel: act.frequencyLabel || (isEvent ? "限时窗口活动" : "每周周期活动"),
                    windowHint: act.windowHint || "",
                    recommendedCron: act.recommendedCron || "10 19 * * 1",
                    isEventWindow: isEvent,
                    policyLabel: isEvent ? "阶段性限时活动 · 需配置起止日期窗口（过期自动休眠）" : "长期周期任务 · 按周/固定周期独立调度",
                    boundJob: primaryExtra,
                    extras,
                    active,
                });
            }
        }

        const prefix = `${channelId}:`;
        const running = Array.from(this.runningActivities)
            .filter((k) => k.startsWith(prefix))
            .map((k) => k.slice(prefix.length));
        const pendingRetries = [...this.retryPlans.values()].filter(p => p.channelId === channelId)
            .map(p => ({activityId:p.activityId, accountCount:p.ids.length, round:p.round, dueAt:p.dueAt}));
        const names = new Map(enabledAccounts.map(a => [a.id,a.name]));
        const review = this.journal.entries(channelId).filter(e => names.has(e.accountId) && e.state !== 'retry' && !running.includes(e.activityId))
            .map(e => {
                const last = latestByAcc[e.accountId]?.[e.activityId];
                const state = e.state === 'failed' && last?.isToday && isActivityAuthFailure(last.message) ? 'auth_required' : e.state;
                return {activityId:e.activityId,accountName:names.get(e.accountId),at:e.at,state};
            });
        return { now, jobs, running, pendingRetries, taskPlan, recovery:this.recovering.get(channelId) || null, catchup:this.catchupStats.get(channelId) || null, catchupCron:DAILY_CATCHUP_CRON, review };
    }

    applyRecommendedSchedules(channelId) {
        const pod = this.registry[channelId];
        if (!pod) throw new Error(`未知专区: ${channelId}`);
        const cfg = this.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const primaryCheckin = getPrimaryCheckinActivity(pod);
        const suiteActs = getDailySuiteActivities(pod);
        const actions = [];

        const nextPatch = {};
        if (primaryCheckin) {
            const targetCron = cron.validate(cfg.checkinCron || "") ? cfg.checkinCron : (classifyActivity(channelId, primaryCheckin).recommendedCron || pod.meta.defaultCheckinCron || "10 9 * * *");
            nextPatch.autoCheckinEnabled = true;
            nextPatch.checkinCron = targetCron;
            actions.push(`每日主签到 (${targetCron})`);
        }
        if (suiteActs.length > 0) {
            const targetCron = cron.validate(cfg.claimCron || "") ? cfg.claimCron : (pod.meta.defaultClaimCron || "15 9 * * *");
            nextPatch.autoClaimEnabled = true;
            nextPatch.claimCron = targetCron;
            actions.push(`每日日常套件 ${suiteActs.length} 项 (${targetCron})`);
        }

        // Remove any stale cron mistakenly bound to one_time activities, and ensure weekly recurring tasks get dedicated independent schedules
        const curExtras = Array.isArray(cfg.extraSchedules) ? [...cfg.extraSchedules] : [];
        const cleanExtras = curExtras.filter((ex) => {
            if (!ex || !ex.activityId) return false;
            const rawAct = (pod.meta.activities || []).find((a) => a.id === ex.activityId);
            if (!rawAct) return false;
            return classifyActivity(channelId, rawAct).scheduleKind !== "one_time";
        });
        for (const rawAct of (pod.meta.activities || [])) {
            const meta = classifyActivity(channelId, rawAct);
            if (meta.scheduleKind !== "scheduled_recurring" || meta.frequency === "daily") continue;
            const existingIdx = cleanExtras.findIndex((x) => x.activityId === rawAct.id);
            const recCron = meta.recommendedCron || (meta.frequency === "weekly" ? "10 19 * * 1" : "30 9 * * *");
            if (existingIdx >= 0) {
                if (meta.frequency === "weekly" && !cleanExtras[existingIdx].enabled) {
                    cleanExtras[existingIdx] = { ...cleanExtras[existingIdx], enabled: true };
                    actions.push(`已重新启用周期任务 ${rawAct.name}`);
                }
            } else {
                const isEvent = meta.frequency === "event";
                cleanExtras.push({
                    activityId: rawAct.id,
                    cron: recCron,
                    enabled: !isEvent, // Weekly recurring enabled immediately; seasonal event pre-created paused until user confirms date window
                    label: isEvent ? `${rawAct.name}（请确认生效日期窗口后开启）` : `${rawAct.name}（推荐周期）`,
                });
                actions.push(isEvent ? `已预置限时任务模板 ${rawAct.name}（待设窗口）` : `独立周期任务 ${rawAct.name} (${recCron})`);
            }
        }
        nextPatch.extraSchedules = cleanExtras;
        const updatedConfig = this.configRepo.update(channelId, nextPatch);
        this.reloadChannel(channelId);
        return {
            config: updatedConfig,
            scheduleStatus: this.getChannelScheduleStatus(channelId),
            appliedSummary: actions,
        };
    }

    triggerOneTimeActivitiesForAccount(channelId, accountId) {
        if (isTestEnv() || this.stopped) return;
        const pod = this.registry[channelId];
        if (!pod) return;
        const oneTimes = (pod.meta.activities || []).filter((a) => classifyActivity(channelId, a).scheduleKind === "one_time");
        if (oneTimes.length === 0) return;
        const timer = setTimeout(() => {
            void (async () => {
                if (this.stopped) return;
                const latestByAcc = this.statsRepo?.getLatestActivitiesByChannel?.(channelId) || {};
                for (const act of oneTimes) {
                    const last = latestByAcc[accountId]?.[act.id];
                    if (last && (last.everSucceeded || last.success)) continue;
                    try {
                        await this.runBatchActivity(channelId, act.id, {}, {
                            isScheduled: false,
                            onlyAccountIds: [accountId],
                            onlyPending: true,
                        });
                    } catch {
                        // best-effort on account add
                    }
                }
            })();
        }, 2500);
        timer.unref?.();
    }

    stopChannel(channelId) {
        const prefix = `${channelId}:`;
        for (const [key, job] of Array.from(this.jobs.entries())) {
            if (key.startsWith(prefix)) {
                job.stop();
                this.jobs.delete(key);
                this.scheduleSpecs.delete(key);
            }
        }
        for (const [key, timer] of Array.from(this.retryTimers.entries())) {
            if (key.startsWith(prefix)) {
                clearTimeout(timer);
                this.retryTimers.delete(key);
            }
        }
        for (const key of Array.from(this.retryPlans.keys())) {
            if (key.startsWith(prefix)) {
                this.retryPlans.delete(key);
            }
        }
    }
    stopAll() {
        this.stopped = true;
        clearTimeout(this.bootCatchupTimer);
        clearInterval(this.dailyRecoveryTimer);
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
        if (this.proactiveRefreshJob) {
            this.proactiveRefreshJob.stop();
            this.proactiveRefreshJob = null;
        }
        if (this.dailyCatchupJob) {
            this.dailyCatchupJob.stop();
            this.dailyCatchupJob = null;
        }
        if (this.logRetentionJob) {
            this.logRetentionJob.stop();
            this.logRetentionJob = null;
        }
        if (this.proxyProbeJob) {
            this.proxyProbeJob.stop();
            this.proxyProbeJob = null;
        }
        clearTimeout(this.bootQuarantineTimer);
        this.bootQuarantineTimer = null;
        if (this.quarantineProbeJob) {
            this.quarantineProbeJob.stop();
            this.quarantineProbeJob = null;
        }
        if (this.versionSyncJob) {
            this.versionSyncJob.stop();
            this.versionSyncJob = null;
        }
        for (const job of this.jobs.values()) {
            job.stop();
        }
        this.jobs.clear();
        for (const timer of this.retryTimers.values()) {
            clearTimeout(timer);
        }
        this.retryTimers.clear();
        this.retryPlans.clear();
        this.scheduleSpecs.clear();
    }
}
