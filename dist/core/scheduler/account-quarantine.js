// Account Risk-Control & 401 Circuit-Breaker Quarantine Manager.
// Isolates accounts hit by repeated 401/auth revocation or upstream risk-control/ban signals
// (setting enabled=false while strictly preserving credentials & balances), probes them
// non-destructively every 7 days (configurable 1–30 days), and automatically returns
// recovered/unbanned accounts back into the active routing pool with zero alert spam.

import crypto from 'node:crypto';
import { CHANNEL_IDS } from '../../types/channel.js';
import { parseUpstreamStreamToCanonical, openGatedCanonicalStream } from '../protocol/stream-translator.js';
import { executeMuseAiChatCanonical } from '../protocol/muse-ai-hatch.js';
import {
    RISK_OR_BAN_PATTERN,
    DEFINITIVE_RISK_CODE_PATTERN,
    STRICT_AUTH_401_PATTERN,
    AUTH_REVOKED_CODE_PATTERN,
    TOKEN_REVOKED_PATTERN,
    PROXY_MISSING_PATTERN,
    LOCAL_ENGINE_PATTERN,
    LIMIT_DISABLE_PATTERN,
    isCloudflareOrWafError,
    isAmbiguousGateway401,
    isDefinitiveAuthRejection,
    sanitizeDiagnosticMessage,
    extractAccountFailureEvidence,
} from './account-diagnosis.js';
import { refreshCurrentAccount } from '../router/single-flight-refresh.js';
import { parseCustomApiKeys, countHealthyCustomApiKeys } from '../../channels/custom-api/index.js';

export const QUARANTINE_STATE_META_KEY = 'account_quarantine_v1';
export const QUARANTINE_CONFIG_META_KEY = 'account_quarantine_config_v1';

export const DEFAULT_PROBE_INTERVAL_DAYS = 7;
export const DEFAULT_AUTH_FAILURE_THRESHOLD = 3;
export const DEFAULT_RISK_FAILURE_THRESHOLD = 1;
export const DEFAULT_TRANSIENT_RETRY_HOURS = 6;
export const DEFAULT_MIN_STRIKE_GAP_MS = 15_000;
export const DEFAULT_CONFIRM_BACKOFF_MS = 10 * 60_000;
const MAX_RECENT_RECOVERIES = 50;
const PROBE_TIMEOUT_MS = 20_000;

const LEGACY_ACC_FIRST_CHANNELS = new Set([]);

const RISK_OR_BAN_RE = RISK_OR_BAN_PATTERN;

const AUTH_401_RE = new RegExp(`${STRICT_AUTH_401_PATTERN.source}|${TOKEN_REVOKED_PATTERN.source}`, 'i');

// Only core auth/quota/session/primary-checkin activities may trigger the 401 confirmation gate.
// Secondary marketing/growth/promo/gift endpoints can return 401/404 independently while chat still works.
const CORE_AUTH_ACTIVITY_IDS = new Set([
    'get_balance',
    'get_user_resource_summary',
    'get_quota',
    'quota',
    'check_session',
    'keepalive',
    'checkin',
    'daily_checkin',
]);

const NON_QUARANTINE_DISABLED_RE = new RegExp(`${PROXY_MISSING_PATTERN.source}|${LIMIT_DISABLE_PATTERN.source}|${LOCAL_ENGINE_PATTERN.source}|手动停用`, 'i');

const TRANSIENT_PROBE_ERR_RE = /proxy connection timed out|connect ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|TLS|socket hang up|fetch failed|timed?\s*out|请求超时|超时|50[0234]\b|HTTP 5\d\d|service unavailable|bad gateway|gateway timeout|429\b|too many requests|rate.?limit|限流|并发/i;

function parseCredExpiryMs(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? raw * 1000 : raw;
    }
    const s = String(raw).trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : null;
    }
    const d = Date.parse(s);
    return Number.isFinite(d) && d > 0 ? d : null;
}

function areCredentialsPastExpiry(acc, now = Date.now()) {
    const creds = acc?.credentials || {};
    const atExp = parseCredExpiryMs(creds.expiresAt ?? creds.expires_at);
    const rtExp = parseCredExpiryMs(creds.refreshExpiresAt ?? creds.refresh_expires_at);
    if (rtExp && rtExp < now - 60_000) return true;
    if (atExp && atExp < now - 60_000 && !creds.refreshToken && !creds.refresh_token) return true;
    return false;
}

function isTestEnv() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, ms, label = '探活超时') {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} (${ms}ms)`)), ms);
            timer.unref?.();
        }),
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

function fmtBjShort(ts) {
    if (!ts || !Number.isFinite(Number(ts))) return '-';
    const d = new Date(Number(ts) + 8 * 3600_000);
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mi = String(d.getUTCMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
}

export function normalizeQuarantineConfig(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const daysRaw = Number(src.probeIntervalDays);
    const authThRaw = Number(src.authFailureThreshold);
    const riskThRaw = Number(src.riskFailureThreshold);
    const transRaw = Number(src.transientRetryHours);
    const gapRaw = Number(src.minStrikeGapMs);
    return {
        enabled: src.enabled !== false,
        auth401Enabled: src.auth401Enabled !== false,
        probeIntervalDays: Number.isFinite(daysRaw) && daysRaw >= 1 && daysRaw <= 30 ? Math.round(daysRaw) : DEFAULT_PROBE_INTERVAL_DAYS,
        authFailureThreshold: Number.isFinite(authThRaw) && authThRaw >= 1 && authThRaw <= 10 ? Math.round(authThRaw) : DEFAULT_AUTH_FAILURE_THRESHOLD,
        riskFailureThreshold: Number.isFinite(riskThRaw) && riskThRaw >= 1 && riskThRaw <= 5 ? Math.round(riskThRaw) : DEFAULT_RISK_FAILURE_THRESHOLD,
        transientRetryHours: Number.isFinite(transRaw) && transRaw >= 1 && transRaw <= 48 ? Math.round(transRaw) : DEFAULT_TRANSIENT_RETRY_HOURS,
        minStrikeGapMs: Number.isFinite(gapRaw) && gapRaw >= 0 && gapRaw <= 300_000 ? Math.round(gapRaw) : DEFAULT_MIN_STRIKE_GAP_MS,
        requireAuthConfirmation: src.requireAuthConfirmation !== false,
    };
}

/**
 * Strictly classify whether an upstream failure is an account-level risk-control/ban or 401/auth candidate
 * eligible to enter circuit-breaker evaluation.
 * Generic HTTP 403 (WAF/Cloudflare/permission/region), bare 401 digits, 429, 5xx, and proxy errors return null.
 * Returns 'risk_blocked' | 'auth_401' | null.
 */
export function classifyQuarantineReason({ statusCode = 0, errKind = '', message = '', isProxyErr = false, source = 'gateway' } = {}) {
    if (isProxyErr) return null;
    const status = Number(statusCode || 0);
    const kind = String(errKind || '').trim().toLowerCase();
    const msg = String(message || '').trim();
    if (kind === 'content_blocked' || kind === 'concurrency_limited' || kind === 'auth_unconfirmed') return null;
    if (isCloudflareOrWafError(msg)) return null;
    if (/context.?length|too many tokens|maximum context|model.?not.?found|unsupported model/i.test(msg)) return null;

    // Risk-control / ban / security verify takes precedence (even if a channel mapped 710022004 to quota_limited)
    if (source === 'activity_failure') {
        if (DEFINITIVE_RISK_CODE_PATTERN.test(msg)) return 'risk_blocked';
    } else if (kind === 'risk_blocked' || RISK_OR_BAN_RE.test(msg)) {
        if ((status === 400 || status === 404) && !DEFINITIVE_RISK_CODE_PATTERN.test(msg)) {
            return null;
        }
        return 'risk_blocked';
    }

    if (kind === 'quota_limited' || status === 429 || status >= 500 || status === 408) return null;

    // Auth 401 eligibility MUST be strict: never treat generic HTTP 403/400/404 as 401 just because a channel returned token_expired!
    if (kind === 'session_revoked' || AUTH_REVOKED_CODE_PATTERN.test(msg) || TOKEN_REVOKED_PATTERN.test(msg)) {
        return 'auth_401';
    }
    if (status === 401) {
        return 'auth_401';
    }
    if (status === 0 && source === 'activity_failure' && STRICT_AUTH_401_PATTERN.test(msg)) {
        return 'auth_401';
    }
    return null;
}

function pickReadOnlyProbeActivity(pod, channelId) {
    const list = Array.isArray(pod?.meta?.activities) ? pod.meta.activities : [];
    const preferred = channelId === 'muse-ai'
        ? ['check_session', 'keepalive']
        : ['get_balance', 'get_user_resource_summary', 'get_quota', 'quota', 'check_session'];
    for (const id of preferred) {
        if (list.some((a) => a?.id === id)) return id;
    }
    const quota = list.find((a) => a?.category === 'quota' && a?.id);
    return quota?.id || null;
}

async function invokePodActivitySafe(pod, channelId, activityId, account) {
    if (typeof pod?.executeActivity !== 'function') return null;
    const raw = LEGACY_ACC_FIRST_CHANNELS.has(channelId)
        ? await pod.executeActivity(account, activityId)
        : await pod.executeActivity(activityId, account, {});
    if (!raw || typeof raw !== 'object') {
        return { success: false, message: '空活动响应', raw };
    }
    const ok = Boolean(raw.success ?? raw.ok);
    const skipped = Boolean(raw.data?.skipped || /网页态跳过|仅配置了直连|不支持动作/i.test(String(raw.message || '')));
    return {
        success: ok && !skipped,
        skipped,
        message: String(raw.message || (ok ? 'ok' : 'failed')),
        updatedCredentials: raw.updatedCredentials,
        quotaUpdate: raw.quotaUpdate,
        raw,
    };
}

function isDefinitelyBlockedProbeMessage(msg, statusCode = 0, errKind = '') {
    const text = String(msg || '').trim();
    if (isCloudflareOrWafError(text)) return false;
    if (text && (RISK_OR_BAN_RE.test(text) || DEFINITIVE_RISK_CODE_PATTERN.test(text))) return true;
    return isDefinitiveAuthRejection({ statusCode, errKind, message: text, allowGatewayHtml401: false });
}

export class AccountQuarantineManager {
    constructor({
        db,
        registry,
        accountRepo,
        proxyRepo,
        modelRepo,
        cooldownRepo,
        refreshMutex,
        transport,
        notifier,
        responseCache,
        probeInferenceFn = null,
    } = {}) {
        this.db = db || null;
        this.registry = registry || {};
        this.accountRepo = accountRepo;
        this.proxyRepo = proxyRepo;
        this.modelRepo = modelRepo;
        this.cooldownRepo = cooldownRepo;
        this.refreshMutex = refreshMutex;
        this.transport = transport;
        this.notifier = notifier;
        this.responseCache = responseCache;
        this.probeInferenceFn = typeof probeInferenceFn === 'function' ? probeInferenceFn : null;
        this._memState = null;
        this._memConfig = null;
        this._running = false;
        this._probingAccountIds = new Set();
        this._confirmingAccountIds = new Set();
        this._pendingConfirmations = new Map();
        this._lastLiveSuccessAt = new Map();
    }

    _credHash(acc) {
        try {
            return crypto.createHash('sha256').update(JSON.stringify(acc?.credentials || {})).digest('hex').slice(0, 16);
        } catch {
            return '';
        }
    }

    getConfig() {
        if (!this.db?.prepare) {
            return normalizeQuarantineConfig(this._memConfig);
        }
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(QUARANTINE_CONFIG_META_KEY);
            if (!row?.value) return normalizeQuarantineConfig(null);
            return normalizeQuarantineConfig(JSON.parse(row.value));
        } catch {
            return normalizeQuarantineConfig(null);
        }
    }

    updateConfig(patch = {}) {
        const prev = this.getConfig();
        const next = normalizeQuarantineConfig({ ...prev, ...(patch && typeof patch === 'object' ? patch : {}) });
        if (!this.db?.prepare) {
            this._memConfig = next;
        } else {
            this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(QUARANTINE_CONFIG_META_KEY, JSON.stringify(next));
        }
        const state = this._readState();
        let dirty = false;
        // If probeIntervalDays changed, recalculate nextProbeAt for pending entries relative to lastProbedAt || quarantinedAt
        if (next.probeIntervalDays !== prev.probeIntervalDays) {
            const intervalMs = next.probeIntervalDays * 86400_000;
            for (const entry of Object.values(state.entries)) {
                const anchor = Number(entry.lastProbedAt || entry.quarantinedAt || Date.now());
                entry.nextProbeAt = anchor + intervalMs;
                dirty = true;
            }
        }
        // Clear pending strikes when manually turned off so stale counts never fire upon re-enable
        if (!next.enabled && Object.keys(state.liveStrikes).length > 0) {
            state.liveStrikes = {};
            dirty = true;
        } else if (!next.auth401Enabled) {
            for (const [id, st] of Object.entries(state.liveStrikes)) {
                if (!st || st.category === 'auth_401') {
                    delete state.liveStrikes[id];
                    dirty = true;
                }
            }
        }
        if (dirty) this._writeState(state);
        return next;
    }

    _readState() {
        if (!this.db?.prepare) {
            return this._memState ? JSON.parse(JSON.stringify(this._memState)) : { entries: {}, liveStrikes: {}, recentRecoveries: [] };
        }
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(QUARANTINE_STATE_META_KEY);
            if (!row?.value) return { entries: {}, liveStrikes: {}, recentRecoveries: [] };
            const parsed = JSON.parse(row.value);
            return {
                entries: parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {},
                liveStrikes: parsed?.liveStrikes && typeof parsed.liveStrikes === 'object' && !Array.isArray(parsed.liveStrikes) ? parsed.liveStrikes : {},
                recentRecoveries: Array.isArray(parsed?.recentRecoveries) ? parsed.recentRecoveries.slice(0, MAX_RECENT_RECOVERIES) : [],
            };
        } catch {
            return { entries: {}, liveStrikes: {}, recentRecoveries: [] };
        }
    }

    _writeState(state) {
        const clean = {
            entries: state?.entries || {},
            liveStrikes: state?.liveStrikes || {},
            recentRecoveries: Array.isArray(state?.recentRecoveries) ? state.recentRecoveries.slice(0, MAX_RECENT_RECOVERIES) : [],
        };
        if (!this.db?.prepare) {
            this._memState = JSON.parse(JSON.stringify(clean));
            return;
        }
        try {
            this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(QUARANTINE_STATE_META_KEY, JSON.stringify(clean));
        } catch {
            // best-effort persistence
        }
    }

    _hasMissingBoundProxy(acc) {
        if (!acc || acc.proxyMode !== 'bound') return false;
        if (!acc.proxyId) return true;
        if (!this.proxyRepo?.getById) return false;
        return !this.proxyRepo.getById(acc.proxyId);
    }

    /**
     * Circuit-break an account out of the active pool (enabled=false, credentials/balance preserved)
     * and schedule periodic unban/recovery probing (default: 7 days).
     */
    quarantineAccount(channelId, acc, {
        category = 'auth_401',
        reason = '',
        source = 'gateway',
        now = Date.now(),
        alreadyDisabled = false,
        confirmed = null,
        confirmationMethod = null,
        confirmationDetail = null,
    } = {}) {
        if (!channelId || !acc?.id || !this.accountRepo) return null;
        const cfg = this.getConfig();
        const intervalMs = cfg.probeIntervalDays * 86400_000;
        const cleanCategory = category === 'risk_blocked' ? 'risk_blocked' : 'auth_401';
        const shortReason = String(reason || (cleanCategory === 'risk_blocked' ? '上游风控/封禁拦截' : '401 鉴权/令牌失效')).trim().slice(0, 180);
        const state = this._readState();
        const existing = state.entries[acc.id];
        const nextProbeAt = now + intervalMs;
        const isConfirmed = confirmed === null ? (cleanCategory === 'risk_blocked' || Boolean(existing?.confirmed)) : Boolean(confirmed);

        const entry = {
            accountId: acc.id,
            channelId,
            accountName: acc.name || acc.id,
            category: cleanCategory,
            reason: shortReason,
            credHash: this._credHash(acc),
            quarantinedAt: existing?.quarantinedAt || now,
            nextProbeAt,
            lastProbedAt: existing?.lastProbedAt || null,
            probeCount: Number(existing?.probeCount || 0),
            lastProbeResult: existing?.lastProbeResult || 'quarantined',
            lastProbeMessage: shortReason,
            source,
            confirmed: isConfirmed,
            confirmedAt: isConfirmed ? (existing?.confirmedAt || now) : null,
            confirmationMethod: confirmationMethod || existing?.confirmationMethod || (isConfirmed ? source : null),
            confirmationDetail: confirmationDetail ? String(confirmationDetail).slice(0, 220) : (existing?.confirmationDetail || null),
        };
        state.entries[acc.id] = entry;
        delete state.liveStrikes[acc.id];
        this._writeState(state);

        const catLabel = cleanCategory === 'risk_blocked' ? '风控隔断' : '401 隔断';
        const confirmTag = isConfirmed && cleanCategory === 'auth_401' ? '·已确认' : '';
        const formattedErr = `[${catLabel}${confirmTag}·${cfg.probeIntervalDays}天自动试探] ${shortReason}（凭据已保留，下次试探：${fmtBjShort(nextProbeAt)}）`;
        if (!alreadyDisabled || acc.enabled) {
            try {
                this.accountRepo.update(channelId, acc.id, {
                    enabled: false,
                    cooldownUntil: null,
                    lastError: formattedErr,
                });
            } catch {}
        }
        try { this.cooldownRepo?.clearAccountCooldowns?.(acc.id); } catch {}
        try { this.transport?.agentFactory?.evictAccount?.(acc.id); } catch {}

        if (!existing) {
            void this.notifier?.notify({
                event: 'account_quarantined',
                level: 'info',
                targetId: acc.id,
                title: `[${channelId}] 账号已触发${catLabel}${confirmTag}，${cfg.probeIntervalDays} 天后自动试探解封`,
                message: `账号 ${acc.name || acc.id} (${acc.id}) 因「${shortReason}」${isConfirmed ? '经二次确认无误后' : ''}已自动隔断停用（凭据与余额完整保留），系统将于 ${fmtBjShort(nextProbeAt)} 自动试探解封，恢复后将重新投入号池。`,
                details: { channelId, accountId: acc.id, accountName: acc.name || acc.id, category: cleanCategory, confirmed: isConfirmed, confirmationMethod: entry.confirmationMethod, nextProbeAt },
            });
        }
        return entry;
    }

    _hasHealthyCustomApiSibling(channelId, acc) {
        if (channelId !== 'custom-api' || !acc) return false;
        try {
            const keys = parseCustomApiKeys(acc?.credentials?.apiKey || acc?.credentials?.accessToken);
            if (keys.length <= 1) return false;
            return countHealthyCustomApiKeys(acc) > 0;
        } catch {
            return false;
        }
    }

    _setConfirmBackoff(accountId, credHash, category, detail = '', now = Date.now(), backoffMs = DEFAULT_CONFIRM_BACKOFF_MS) {
        const state = this._readState();
        state.liveStrikes[accountId] = {
            count: 0,
            category,
            credHash,
            updatedAt: now,
            lastStrikeAt: now,
            confirmBackoffUntil: now + backoffMs,
            lastReason: sanitizeDiagnosticMessage(detail, 140),
        };
        this._writeState(state);
    }

    _scheduleConfirmation(channelId, accountId, opts) {
        if (this._pendingConfirmations.has(accountId)) {
            return this._pendingConfirmations.get(accountId);
        }
        const task = this.confirmAndQuarantine(channelId, accountId, opts)
            .catch((err) => ({
                confirmed: false,
                quarantined: false,
                outcome: 'confirm_error',
                message: String(err?.message || err).slice(0, 180),
            }))
            .finally(() => {
                this._pendingConfirmations.delete(accountId);
            });
        this._pendingConfirmations.set(accountId, task);
        return task;
    }

    async waitForPendingConfirmations() {
        const pending = [...this._pendingConfirmations.values()];
        if (!pending.length) return [];
        return Promise.all(pending);
    }

    /**
     * Mandatory confirmation gate before isolating any account for 401/auth failure ("必须确定才可以").
     * Runs single-flight: re-reads DB -> skips multi-key healthy siblings -> tries refreshCredentials ->
     * runs read-only quota/session check -> runs minimal live inference probe -> quarantines ONLY on
     * unambiguous HTTP 401 / upstream revocation confirmation.
     */
    async confirmAndQuarantine(channelId, accountId, {
        category = 'auth_401',
        reason = '',
        source = 'live_gateway',
        expectedCredHash = '',
        skipRefresh = false,
        now = Date.now(),
    } = {}) {
        if (!channelId || !accountId || !this.accountRepo) {
            return { confirmed: false, quarantined: false, outcome: 'invalid_args', message: '缺少渠道或账号 ID' };
        }
        const cfg = this.getConfig();
        if (!cfg.enabled || (category === 'auth_401' && !cfg.auth401Enabled)) {
            return { confirmed: false, quarantined: false, outcome: 'disabled', message: '401 自动隔断已手动关闭' };
        }
        if (this._confirmingAccountIds.has(accountId) || this._probingAccountIds.has(accountId)) {
            return { confirmed: false, quarantined: false, outcome: 'already_confirming', message: '正在确认该账号状态' };
        }
        const freshAcc = this.accountRepo.getById(channelId, accountId);
        if (!freshAcc) {
            this.clearAccountQuarantine(accountId, 'deleted');
            return { confirmed: false, quarantined: false, outcome: 'not_found', message: '账号不存在' };
        }
        if (!freshAcc.enabled) {
            return { confirmed: false, quarantined: false, outcome: 'already_disabled', message: '账号已停用' };
        }
        if (this._hasMissingBoundProxy(freshAcc)) {
            this.clearAccountQuarantine(accountId, 'missing_proxy');
            return { confirmed: false, quarantined: false, outcome: 'skipped_missing_proxy', message: '绑定代理缺失（Fail-Closed）' };
        }
        const freshHash = this._credHash(freshAcc);
        if (expectedCredHash && freshHash !== expectedCredHash) {
            this.clearAccountQuarantine(accountId, 'credentials_changed');
            return { confirmed: false, quarantined: false, outcome: 'credentials_changed', message: '凭据已更新，取消旧的 401 隔断确认' };
        }
        if (category === 'auth_401' && this._hasHealthyCustomApiSibling(channelId, freshAcc)) {
            this.clearAccountQuarantine(accountId, 'multi_key_healthy');
            return { confirmed: false, quarantined: false, outcome: 'multi_key_sibling_healthy', message: '多 Key 账号仍有健康 Key，不整号隔断' };
        }
        const pod = this.registry[channelId];
        if (!pod) {
            return { confirmed: false, quarantined: false, outcome: 'unknown_channel', message: `未知渠道: ${channelId}` };
        }

        this._confirmingAccountIds.add(accountId);
        try {
            let probeAcc = { ...freshAcc, credentials: { ...(freshAcc.credentials || {}) } };
            let refreshDefinitiveFail = false;
            let refreshFailDetail = '';

            // Step A: Always attempt credential refresh first (unless caller already failed refresh definitively)
            if (skipRefresh) {
                refreshDefinitiveFail = true;
                refreshFailDetail = sanitizeDiagnosticMessage(reason || '刷新令牌已失效', 160);
            } else if (typeof pod.refreshCredentials === 'function') {
                try {
                    const runRefresh = async () => {
                        if (this.accountRepo?.getById && this.accountRepo?.update) {
                            return refreshCurrentAccount(
                                { accountRepo: this.accountRepo, cooldownRepo: this.cooldownRepo },
                                channelId,
                                probeAcc,
                                (fresh) => withTimeout(pod.refreshCredentials(fresh), PROBE_TIMEOUT_MS, '确认续期超时'),
                                true,
                            );
                        }
                        return withTimeout(pod.refreshCredentials(probeAcc), PROBE_TIMEOUT_MS, '确认续期超时');
                    };
                    const r = this.refreshMutex
                        ? await this.refreshMutex.runExclusive(accountId, runRefresh)
                        : await runRefresh();
                    if (r?.skippedDisabled) {
                        return { confirmed: false, quarantined: false, outcome: 'already_disabled', message: '账号在确认期间已停用' };
                    }
                    if (r?.credentials && typeof r.credentials === 'object') {
                        const updated = this.accountRepo.getById(channelId, accountId);
                        if (!r?.account && updated?.enabled) {
                            const mergedCreds = { ...updated.credentials, ...r.credentials, refreshedAt: Number(r.credentials.refreshedAt || Date.now()) };
                            this.accountRepo.update(channelId, accountId, {
                                credentials: mergedCreds,
                                cooldownUntil: null,
                                lastError: null,
                            });
                        }
                        this.clearAccountQuarantine(accountId, 'refreshed_recovered');
                        return { confirmed: false, quarantined: false, outcome: 'refreshed_recovered', message: '确认期间自动续期成功，账号已恢复，取消隔断' };
                    }
                    if (r === true) {
                        this.clearAccountQuarantine(accountId, 'refreshed_recovered');
                        return { confirmed: false, quarantined: false, outcome: 'refreshed_recovered', message: '确认期间自动续期成功，账号已恢复，取消隔断' };
                    }
                    refreshDefinitiveFail = true;
                    refreshFailDetail = '自动续期返回空令牌';
                } catch (err) {
                    const msg = String(err?.message || err).slice(0, 180);
                    const status = Number(err?.statusCode || err?.status || 0);
                    if (!isDefinitiveAuthRejection({ statusCode: status, message: msg, allowGatewayHtml401: false }) && (TRANSIENT_PROBE_ERR_RE.test(msg) || isCloudflareOrWafError(msg))) {
                        this._setConfirmBackoff(accountId, freshHash, category, msg, now);
                        return { confirmed: false, quarantined: false, outcome: 'inconclusive_transient', message: `续期确认遇到临时网络/代理异常，暂不隔断: ${msg}` };
                    }
                    refreshFailDetail = msg;
                    if (TOKEN_REVOKED_PATTERN.test(msg) || AUTH_REVOKED_CODE_PATTERN.test(msg) || status === 401) {
                        refreshDefinitiveFail = true;
                    }
                }
            }

            const allowGatewayHtml401 = Boolean(refreshDefinitiveFail || areCredentialsPastExpiry(probeAcc, now));

            // Step B: Read-only quota/session check
            const quotaActId = pickReadOnlyProbeActivity(pod, channelId);
            let activityResult = null;
            let activityConfirmed401 = false;
            if (quotaActId) {
                try {
                    activityResult = await withTimeout(
                        invokePodActivitySafe(pod, channelId, quotaActId, probeAcc),
                        PROBE_TIMEOUT_MS,
                        `只读确认(${quotaActId})超时`,
                    );
                    if (activityResult?.success) {
                        this.clearAccountQuarantine(accountId, 'probe_alive');
                        if (refreshDefinitiveFail && source === 'proactive_refresh') {
                            try {
                                this.accountRepo.update(channelId, accountId, {
                                    lastError: `刷新令牌可能已失效（${refreshFailDetail.slice(0, 90)}），但当前访问令牌仍可用，请尽快重登以免过期中断`,
                                });
                            } catch {}
                        }
                        return { confirmed: false, quarantined: false, outcome: 'probe_alive', message: `只读探活(${quotaActId})成功，账号仍可用，取消隔断` };
                    }
                    if (!activityResult?.skipped) {
                        const actStatus = Number(activityResult?.raw?.statusCode ?? activityResult?.raw?.status ?? 0);
                        activityConfirmed401 = isDefinitiveAuthRejection({
                            statusCode: actStatus || (STRICT_AUTH_401_PATTERN.test(activityResult?.message || '') && !isAmbiguousGateway401(activityResult?.message || '') && !/\bHTTP\s*40[034]\b/i.test(activityResult?.message || '') ? 401 : 0),
                            message: activityResult?.message || '',
                            allowGatewayHtml401,
                        });
                    }
                } catch (err) {
                    const msg = String(err?.message || err).slice(0, 180);
                    activityResult = { success: false, message: msg };
                    activityConfirmed401 = isDefinitiveAuthRejection({
                        statusCode: Number(err?.statusCode || err?.status || 0),
                        message: msg,
                        allowGatewayHtml401,
                    });
                }
            }

            // Step C: Mandatory minimal live inference probe (whenever supported)
            const hasInferenceSupport = Boolean(this.probeInferenceFn || (typeof pod.prepareChatRequest === 'function' && this.transport));
            let inferenceResult = null;
            let inferenceConfirmed401 = false;
            if (hasInferenceSupport) {
                inferenceResult = await this._runMinimalInferenceProbe(channelId, probeAcc);
                if (inferenceResult?.supported) {
                    if (inferenceResult.ok) {
                        this.clearAccountQuarantine(accountId, 'inference_alive');
                        if (refreshDefinitiveFail && source === 'proactive_refresh') {
                            try {
                                this.accountRepo.update(channelId, accountId, {
                                    lastError: `刷新令牌可能已失效（${refreshFailDetail.slice(0, 90)}），但实时推理仍正常，请尽快重登以免过期中断`,
                                });
                            } catch {}
                        }
                        return { confirmed: false, quarantined: false, outcome: 'inference_alive', message: '实时推理确认通过，账号仍可用，取消隔断' };
                    }
                    inferenceConfirmed401 = isDefinitiveAuthRejection({
                        statusCode: Number(inferenceResult.status || 0),
                        errKind: inferenceResult.errKind || '',
                        message: inferenceResult.message || '',
                        isProxyErr: Boolean(inferenceResult.isProxyErr),
                        allowGatewayHtml401,
                    });
                }
            }

            // Step D: Quarantine ONLY when unambiguously confirmed dead!
            const inferenceSupported = Boolean(inferenceResult?.supported);
            const confirmedDead = inferenceSupported
                ? inferenceConfirmed401
                : (activityConfirmed401 && (!pod.refreshCredentials || refreshDefinitiveFail));

            if (!confirmedDead) {
                const detail = inferenceResult?.supported
                    ? (inferenceResult.message || '推理确认未返回明确 401/吊销')
                    : (activityResult?.message || refreshFailDetail || '缺乏明确 401/吊销确认证据');
                this._setConfirmBackoff(accountId, freshHash, category, detail, now);
                return {
                    confirmed: false,
                    quarantined: false,
                    outcome: 'inconclusive_non_auth',
                    message: `未确认属实 401 失效（${sanitizeDiagnosticMessage(detail, 120)}），保持启用不隔断`,
                };
            }

            // Re-read config & account once more right before disabling to prevent racing with manual disable toggle / re-login
            const liveCfg = this.getConfig();
            if (!liveCfg.enabled || (category === 'auth_401' && !liveCfg.auth401Enabled)) {
                return { confirmed: false, quarantined: false, outcome: 'disabled', message: '401 自动隔断已在确认期间关闭，跳过隔断' };
            }
            const finalAcc = this.accountRepo.getById(channelId, accountId);
            if (!finalAcc || !finalAcc.enabled || this._hasMissingBoundProxy(finalAcc)) {
                return { confirmed: false, quarantined: false, outcome: 'state_changed', message: '账号状态已变化，跳过隔断' };
            }
            if (this._credHash(finalAcc) !== freshHash) {
                this.clearAccountQuarantine(accountId, 'credentials_changed');
                return { confirmed: false, quarantined: false, outcome: 'credentials_changed', message: '凭据在确认期间已更新，取消隔断' };
            }

            const confirmationMethod = inferenceConfirmed401
                ? (refreshDefinitiveFail ? 'refresh+inference_401' : 'inference_401')
                : (refreshDefinitiveFail ? `refresh+activity:${quotaActId}` : `activity:${quotaActId}`);
            const confirmationDetail = sanitizeDiagnosticMessage(
                inferenceConfirmed401 ? inferenceResult.message : (activityResult?.message || refreshFailDetail),
                200,
            );
            const entry = this.quarantineAccount(channelId, finalAcc, {
                category: 'auth_401',
                reason: reason || confirmationDetail,
                source,
                now: Date.now(),
                confirmed: true,
                confirmationMethod,
                confirmationDetail,
            });
            return {
                confirmed: true,
                quarantined: Boolean(entry),
                outcome: 'confirmed_quarantined',
                confirmationMethod,
                confirmationDetail,
                entry,
                message: `已二次确认 401 失效（${confirmationMethod}），账号已进入隔断池`,
            };
        } finally {
            this._confirmingAccountIds.delete(accountId);
        }
    }

    /**
     * Record a live gateway failure.
     * - Strict risk-control / ban codes quarantine immediately to prevent account escalation.
     * - 401/auth candidates are burst-deduped, checked against fresh DB credentials, and NEVER disable
     *   the account directly — they always pass through confirmAndQuarantine() ("必须确定才可以").
     */
    recordLiveGatewayFailure(channelId, acc, {
        statusCode = 0,
        errKind = '',
        message = '',
        isProxyErr = false,
        leaseAcquiredAt = 0,
        now = Date.now(),
    } = {}) {
        if (!channelId || !acc?.id) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        const cfg = this.getConfig();
        if (!cfg.enabled) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        const category = classifyQuarantineReason({ statusCode, errKind, message, isProxyErr, source: 'gateway' });
        if (!category) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        if (category === 'auth_401' && !cfg.auth401Enabled) {
            return { quarantined: false, disabledByConfig: true, category, count: 0, threshold: 0, entry: null };
        }

        // Re-read fresh account state so stale in-flight lease snapshots never poison refreshed tokens
        const repoAcc = this.accountRepo?.getById ? this.accountRepo.getById(channelId, acc.id) : null;
        if (this.accountRepo?.getById && !repoAcc) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        const freshAcc = repoAcc || acc;
        if (freshAcc.enabled === false) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        if (this._hasMissingBoundProxy(freshAcc)) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        if (acc?.credentials && freshAcc?.credentials && this._credHash(acc) !== this._credHash(freshAcc)) {
            return { quarantined: false, staleCredentials: true, category, count: 0, threshold: 0, entry: null };
        }
        const lastSuccessAt = this._lastLiveSuccessAt.get(acc.id) || 0;
        const credsChangedAt = Number(freshAcc.checkinState?.credentialsChangedAt || 0);
        if (leaseAcquiredAt && ((credsChangedAt && leaseAcquiredAt < credsChangedAt) || (lastSuccessAt && leaseAcquiredAt < lastSuccessAt))) {
            return { quarantined: false, staleFailure: true, category, count: 0, threshold: 0, entry: null };
        }
        if (category === 'auth_401' && this._hasHealthyCustomApiSibling(channelId, freshAcc)) {
            return { quarantined: false, multiKeyProtected: true, category, count: 0, threshold: 0, entry: null };
        }

        const threshold = category === 'risk_blocked'
            ? cfg.riskFailureThreshold
            : (String(errKind || '').toLowerCase() === 'session_revoked' ? 1 : cfg.authFailureThreshold);

        const state = this._readState();
        const credHash = this._credHash(freshAcc);
        const prev = state.liveStrikes[acc.id];
        if (category === 'auth_401' && prev && prev.credHash === credHash && prev.category === category && Number(prev.confirmBackoffUntil || 0) > now) {
            return { quarantined: false, backedOff: true, category, count: Number(prev.count || 0), threshold, entry: null };
        }
        // Burst deduplication: multiple concurrent requests failing within minStrikeGapMs count as ONE failure event
        if (category === 'auth_401' && prev && prev.credHash === credHash && prev.category === category && cfg.minStrikeGapMs > 0 && (now - Number(prev.lastStrikeAt || prev.updatedAt || 0) < cfg.minStrikeGapMs)) {
            return { quarantined: false, dedupedBurst: true, category, count: Number(prev.count || 0), threshold, entry: null };
        }
        const sameWindow = Boolean(prev && prev.credHash === credHash && prev.category === category && (now - Number(prev.updatedAt || 0) <= 6 * 3600_000));
        const count = (sameWindow ? Number(prev.count || 0) : 0) + 1;

        if (count >= threshold) {
            if (category === 'risk_blocked') {
                const entry = this.quarantineAccount(channelId, freshAcc, {
                    category,
                    reason: message || `HTTP ${statusCode} ${errKind || category}`,
                    source: 'live_gateway',
                    now,
                    confirmed: true,
                    confirmationMethod: 'explicit_risk_signal',
                });
                return { quarantined: Boolean(entry), category, count, threshold, entry };
            }
            // Mandatory confirmation gate for ALL 401/auth quarantines!
            state.liveStrikes[acc.id] = {
                count,
                category,
                credHash,
                updatedAt: now,
                lastStrikeAt: now,
                lastReason: sanitizeDiagnosticMessage(message, 140),
                confirming: true,
            };
            this._writeState(state);
            const confirmPromise = this._scheduleConfirmation(channelId, acc.id, {
                category: 'auth_401',
                reason: message || `HTTP ${statusCode} ${errKind || category}`,
                source: 'live_gateway',
                expectedCredHash: credHash,
                now,
            });
            return {
                quarantined: false,
                pendingConfirmation: true,
                confirmPromise,
                category,
                count,
                threshold,
                entry: null,
            };
        }
        state.liveStrikes[acc.id] = {
            count,
            category,
            credHash,
            updatedAt: now,
            lastStrikeAt: now,
            lastReason: sanitizeDiagnosticMessage(message, 140),
        };
        this._writeState(state);
        return { quarantined: false, category, count, threshold, entry: null };
    }

    recordLiveGatewaySuccess(accountId, now = Date.now()) {
        if (!accountId) return;
        this._lastLiveSuccessAt.set(accountId, now);
        const state = this._readState();
        let dirty = false;
        if (state.liveStrikes[accountId]) {
            delete state.liveStrikes[accountId];
            dirty = true;
        }
        if (state.entries[accountId]) {
            delete state.entries[accountId];
            dirty = true;
        }
        if (dirty) this._writeState(state);
    }

    clearAccountQuarantine(accountId, _reason = 'manual') {
        if (!accountId) return false;
        const state = this._readState();
        let removed = false;
        if (state.entries[accountId]) {
            delete state.entries[accountId];
            removed = true;
        }
        if (state.liveStrikes[accountId]) {
            delete state.liveStrikes[accountId];
            removed = true;
        }
        if (removed) this._writeState(state);
        return removed;
    }

    /**
     * Record a scheduled/manual activity failure.
     * Secondary marketing/growth/promo activities are ignored so endpoint drift never kills live chat.
     * Core quota/session/checkin 401 failures NEVER disable directly — they always pass through
     * confirmAndQuarantine() ("必须确定才可以").
     */
    recordActivityFailure(channelId, acc, { statusCode = 0, message = '', activityId = '', now = Date.now() } = {}) {
        if (!channelId || !acc?.id) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        const cfg = this.getConfig();
        if (!cfg.enabled) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        if (activityId && !CORE_AUTH_ACTIVITY_IDS.has(activityId)) {
            return { quarantined: false, ignoredActivity: true, category: null, count: 0, threshold: 0, entry: null };
        }
        const cleanMsg = sanitizeDiagnosticMessage(message);
        if (!cleanMsg) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        const isRevoked = TOKEN_REVOKED_PATTERN.test(cleanMsg);
        const category = classifyQuarantineReason({
            statusCode,
            errKind: isRevoked ? 'session_revoked' : '',
            message: cleanMsg,
            isProxyErr: false,
            source: 'activity_failure',
        });
        if (!category) return { quarantined: false, category: null, count: 0, threshold: 0, entry: null };
        if (category === 'auth_401' && !cfg.auth401Enabled) {
            return { quarantined: false, disabledByConfig: true, category, count: 0, threshold: 0, entry: null };
        }
        const repoAcc = this.accountRepo?.getById ? this.accountRepo.getById(channelId, acc.id) : null;
        if (this.accountRepo?.getById && !repoAcc) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        const freshAcc = repoAcc || acc;
        if (freshAcc.enabled === false) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        if (this._hasMissingBoundProxy(freshAcc)) {
            return { quarantined: false, category, count: 0, threshold: 0, entry: null };
        }
        if (acc?.credentials && freshAcc?.credentials && this._credHash(acc) !== this._credHash(freshAcc)) {
            return { quarantined: false, staleCredentials: true, category, count: 0, threshold: 0, entry: null };
        }
        const threshold = category === 'risk_blocked'
            ? cfg.riskFailureThreshold
            : (isRevoked ? 2 : cfg.authFailureThreshold);

        const state = this._readState();
        const credHash = this._credHash(freshAcc);
        const prev = state.liveStrikes[acc.id];
        if (category === 'auth_401' && prev && prev.credHash === credHash && prev.category === category && Number(prev.confirmBackoffUntil || 0) > now) {
            return { quarantined: false, backedOff: true, category, count: Number(prev.count || 0), threshold, entry: null };
        }
        if (category === 'auth_401' && prev && prev.credHash === credHash && prev.category === category && cfg.minStrikeGapMs > 0 && (now - Number(prev.lastStrikeAt || prev.updatedAt || 0) < cfg.minStrikeGapMs)) {
            return { quarantined: false, dedupedBurst: true, category, count: Number(prev.count || 0), threshold, entry: null };
        }
        const sameWindow = Boolean(prev && prev.credHash === credHash && prev.category === category && (now - Number(prev.updatedAt || 0) <= 24 * 3600_000));
        const count = (sameWindow ? Number(prev.count || 0) : 0) + 1;

        if (count >= threshold) {
            if (category === 'risk_blocked') {
                const entry = this.quarantineAccount(channelId, freshAcc, {
                    category,
                    reason: `${activityId ? `[${activityId}] ` : ''}${cleanMsg}`,
                    source: 'activity_failure',
                    now,
                    confirmed: true,
                    confirmationMethod: 'explicit_risk_signal',
                });
                return { quarantined: Boolean(entry), category, count, threshold, entry };
            }
            state.liveStrikes[acc.id] = {
                count,
                category,
                credHash,
                updatedAt: now,
                lastStrikeAt: now,
                lastReason: cleanMsg.slice(0, 140),
                confirming: true,
            };
            this._writeState(state);
            const confirmPromise = this._scheduleConfirmation(channelId, acc.id, {
                category: 'auth_401',
                reason: `${activityId ? `[${activityId}] ` : ''}${cleanMsg}`,
                source: 'activity_failure',
                expectedCredHash: credHash,
                now,
            });
            return {
                quarantined: false,
                pendingConfirmation: true,
                confirmPromise,
                category,
                count,
                threshold,
                entry: null,
            };
        }
        state.liveStrikes[acc.id] = {
            count,
            category,
            credHash,
            updatedAt: now,
            lastStrikeAt: now,
            lastReason: cleanMsg.slice(0, 140),
        };
        this._writeState(state);
        return { quarantined: false, category, count, threshold, entry: null };
    }

    getLiveStrike(accountId) {
        if (!accountId) return null;
        const state = this._readState();
        return state.liveStrikes[accountId] || null;
    }

    _readActivityJournalForChannel(channelId) {
        if (!this.db?.prepare || !channelId) return [];
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(`activity_recovery_v1:${channelId}`);
            if (!row?.value) return [];
            const parsed = JSON.parse(row.value);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    /**
     * Adopt pre-existing disabled 401/risk accounts into the weekly unban-probe ledger
     * while strictly skipping proxy-deleted (Fail-Closed), manual-stop, or local-engine disabled accounts.
     * Inspects lastError, checkinState.lastMessage (e.g. HTML 401 Authorization Required), and activity_recovery_v1!
     */
    adoptExistingDisabledAccounts(now = Date.now()) {
        if (!this.accountRepo?.listByChannel) return { adopted: 0, pruned: 0 };
        const cfg = this.getConfig();
        const intervalMs = cfg.probeIntervalDays * 86400_000;
        const state = this._readState();
        let adopted = 0;
        let pruned = 0;
        const liveDisabledIds = new Set();

        for (const cid of CHANNEL_IDS) {
            const list = this.accountRepo.listByChannel(cid) || [];
            const journalEntries = this._readActivityJournalForChannel(cid);
            for (const acc of list) {
                if (acc.enabled) {
                    if (state.entries[acc.id]) {
                        delete state.entries[acc.id];
                        pruned++;
                    }
                    continue;
                }
                liveDisabledIds.add(acc.id);
                if (this._hasMissingBoundProxy(acc)) {
                    if (state.entries[acc.id]) {
                        delete state.entries[acc.id];
                        pruned++;
                    }
                    continue;
                }
                if (state.entries[acc.id]) {
                    // Refresh name in case user renamed account
                    if (acc.name && state.entries[acc.id].accountName !== acc.name) {
                        state.entries[acc.id].accountName = acc.name;
                    }
                    continue;
                }
                if (!cfg.enabled) continue;
                const ev = extractAccountFailureEvidence(acc, { journalEntries, now });
                const rawErrText = String(ev?.rawMessage || '').trim();
                if (!rawErrText || NON_QUARANTINE_DISABLED_RE.test(rawErrText)) continue;
                const cat = RISK_OR_BAN_RE.test(rawErrText)
                    ? 'risk_blocked'
                    : (ev?.category === 'auth_401' || AUTH_401_RE.test(rawErrText) ? 'auth_401' : null);
                if (!cat) continue;
                if (cat === 'auth_401' && !cfg.auth401Enabled) continue;
                const cleanReason = sanitizeDiagnosticMessage(rawErrText, 180);
                const quarantinedAt = Number(ev?.detectedAt || acc.updatedAt || now);
                // If already disabled > intervalMs ago, schedule shortly after boot instead of waiting another full week
                const nextProbeAt = Math.max(now + (isTestEnv() ? 0 : 60_000), quarantinedAt + intervalMs);
                state.entries[acc.id] = {
                    accountId: acc.id,
                    channelId: cid,
                    accountName: acc.name || acc.id,
                    category: cat,
                    reason: cleanReason,
                    credHash: this._credHash(acc),
                    quarantinedAt,
                    nextProbeAt,
                    lastProbedAt: null,
                    probeCount: 0,
                    lastProbeResult: 'adopted',
                    lastProbeMessage: cleanReason,
                    source: ev?.source === 'last_error' ? 'adopted_disabled' : `adopted_${ev?.source || 'disabled'}`,
                    confirmed: false,
                    confirmedAt: null,
                    confirmationMethod: null,
                    confirmationDetail: null,
                };
                // Backfill missing lastError on disabled 401/risk accounts so every view displays the reason clearly
                if (!String(acc.lastError || '').trim()) {
                    const catLabel = cat === 'risk_blocked' ? '风控隔断' : '401 隔断';
                    try {
                        this.accountRepo.update(cid, acc.id, {
                            lastError: `[${catLabel}·${cfg.probeIntervalDays}天自动试探] ${cleanReason}（凭据已保留，下次试探：${fmtBjShort(nextProbeAt)}）`,
                        });
                    } catch {}
                }
                adopted++;
            }
        }

        // Remove entries whose accounts were deleted
        for (const id of Object.keys(state.entries)) {
            if (!liveDisabledIds.has(id)) {
                delete state.entries[id];
                pruned++;
            }
        }
        if (adopted > 0 || pruned > 0) this._writeState(state);
        return { adopted, pruned };
    }

    getEntry(accountId) {
        if (!accountId) return null;
        const state = this._readState();
        return state.entries[accountId] || null;
    }

    getStatus(now = Date.now()) {
        this.adoptExistingDisabledAccounts(now);
        const cfg = this.getConfig();
        const state = this._readState();
        const items = Object.values(state.entries).sort((a, b) => Number(a.nextProbeAt || 0) - Number(b.nextProbeAt || 0));
        const dueNow = items.filter((it) => Number(it.nextProbeAt || 0) <= now).length;
        const riskBlocked = items.filter((it) => it.category === 'risk_blocked').length;
        const auth401 = items.filter((it) => it.category === 'auth_401').length;
        const confirmed = items.filter((it) => Boolean(it.confirmed)).length;
        const pendingVerification = items.length - confirmed;
        return {
            config: cfg,
            running: this._running,
            summary: {
                total: items.length,
                dueNow,
                riskBlocked,
                auth401,
                confirmed,
                pendingVerification,
                recoveredCount: state.recentRecoveries.length,
            },
            items,
            recentRecoveries: state.recentRecoveries,
        };
    }

    async _runMinimalInferenceProbe(channelId, probeAcc) {
        if (this.probeInferenceFn) {
            return this.probeInferenceFn(channelId, probeAcc);
        }
        const pod = this.registry[channelId];
        if (!pod || typeof pod.prepareChatRequest !== 'function' || !this.transport) {
            return { supported: false, ok: false, message: '渠道不支持轻量推理探活' };
        }
        const models = this.modelRepo?.listByChannel?.(channelId) || pod.meta?.defaultModels || [];
        let chatModel = null;
        if (channelId === 'custom-api') {
            const ownRaw = String(probeAcc?.credentials?.supportedModels || '').split(/[,\n]+/).map((s) => s.trim()).filter((s) => s && !s.includes('*'));
            const ownDisc = Array.isArray(probeAcc?.credentials?._discoveredModels) ? probeAcc.credentials._discoveredModels : [];
            const ownFirst = ownRaw[0] || ownDisc[0];
            if (ownFirst) chatModel = { modelId: ownFirst, upstreamId: ownFirst, capabilities: { chat: true } };
        }
        if (!chatModel) {
            chatModel = models.find((m) => m && m.enabled !== false && m.capabilities?.chat !== false)
                || (pod.meta?.defaultModels || []).find((m) => m?.capabilities?.chat !== false);
        }
        if (!chatModel) {
            return { supported: false, ok: false, message: '渠道无对话模型可供推理探活' };
        }
        const modelId = chatModel.upstreamId || chatModel.modelId;
        const probeBody = {
            model: modelId,
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 4,
            stream: false,
        };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('probe timeout')), PROBE_TIMEOUT_MS);
        timer.unref?.();
        try {
            let prepared = await pod.prepareChatRequest(probeAcc, {
                model: modelId,
                upstreamModel: modelId,
                body: probeBody,
                rawProtocol: 'openai',
                rawBody: probeBody,
                stream: false,
                protocol: 'openai',
                httpMethod: 'POST',
                stickyKey: `quarantine-probe:${probeAcc.id}`,
                modelCapabilities: chatModel.capabilities || {},
            });
            if (typeof pod.signPreparedRequest === 'function') {
                prepared = pod.signPreparedRequest(probeAcc, prepared);
            }
            if (channelId === 'muse-ai' && prepared.upstreamProtocol === 'muse-ai-chat') {
                const evStream = executeMuseAiChatCanonical({
                    transport: this.transport,
                    account: probeAcc,
                    creds: prepared.museAiCreds,
                    body: prepared.body,
                    signal: controller.signal,
                    timeoutMs: PROBE_TIMEOUT_MS,
                });
                await openGatedCanonicalStream(evStream);
                return { supported: true, ok: true, method: 'inference_probe', message: 'Muse.ai Noise 对话探活通过' };
            }
            if (prepared.forceUpstreamStream) {
                const proto = prepared.upstreamProtocol || 'openai-chat';
                const preserveBody = ['google-gemini', 'doubao-native'].includes(proto) || typeof prepared.body === 'string' || Buffer.isBuffer(prepared.body);
                const streamBody = preserveBody ? prepared.body : { ...(prepared.body || {}), stream: true };
                const streamRes = await this.transport.requestStream(probeAcc, {
                    method: prepared.method || 'POST',
                    url: prepared.url,
                    headers: prepared.headers || {},
                    body: streamBody,
                    headerTimeoutMs: PROBE_TIMEOUT_MS,
                    timeoutMs: PROBE_TIMEOUT_MS,
                    signal: controller.signal,
                });
                if (streamRes.status < 200 || streamRes.status >= 300) {
                    const errTxt = String(streamRes.rawErrorText || `HTTP ${streamRes.status}`).slice(0, 220);
                    let parsedErr = errTxt;
                    try { parsedErr = JSON.parse(errTxt); } catch { /* keep raw */ }
                    const errKind = pod.classifyChatError
                        ? pod.classifyChatError(streamRes.status, parsedErr)
                        : pod.classifyUpstreamError?.(streamRes.status, parsedErr);
                    return { supported: true, ok: false, status: streamRes.status, errKind: errKind || '', method: 'inference_probe', message: errTxt };
                }
                const canonical = parseUpstreamStreamToCanonical(prepared.upstreamProtocol || 'openai-chat', streamRes.stream);
                const gated = await openGatedCanonicalStream(canonical);
                // Stop reading immediately after first valid chunk to minimize quota usage
                if (typeof gated.stream?.return === 'function') {
                    await gated.stream.return().catch(() => {});
                }
                return { supported: true, ok: true, status: streamRes.status, method: 'inference_probe', message: `流式推理探活通过 (${modelId})` };
            }
            const jsonRes = await this.transport.requestJson(probeAcc, {
                method: prepared.method || 'POST',
                url: prepared.url,
                headers: prepared.headers || {},
                body: prepared.body,
                timeoutMs: PROBE_TIMEOUT_MS,
                signal: controller.signal,
            });
            if (jsonRes.status < 200 || jsonRes.status >= 300) {
                const errKind = pod.classifyChatError
                    ? pod.classifyChatError(jsonRes.status, jsonRes.data ?? jsonRes.rawText)
                    : pod.classifyUpstreamError?.(jsonRes.status, jsonRes.data ?? jsonRes.rawText);
                return { supported: true, ok: false, status: jsonRes.status, errKind: errKind || '', method: 'inference_probe', message: String(jsonRes.rawText || `HTTP ${jsonRes.status}`).slice(0, 220) };
            }
            const errCls = pod.classifyChatError
                ? pod.classifyChatError(jsonRes.status, jsonRes.data ?? jsonRes.rawText)
                : pod.classifyUpstreamError?.(jsonRes.status, jsonRes.data ?? jsonRes.rawText);
            const rawSnippet = String(jsonRes.rawText || '').slice(0, 220);
            if (jsonRes.data?.error || (errCls && ['token_expired', 'risk_blocked', 'session_revoked'].includes(errCls)) || RISK_OR_BAN_RE.test(rawSnippet)) {
                return { supported: true, ok: false, status: jsonRes.status, errKind: errCls || '', method: 'inference_probe', message: rawSnippet || `上游返回 ${errCls}` };
            }
            return { supported: true, ok: true, status: jsonRes.status, method: 'inference_probe', message: `推理探活通过 (${modelId})` };
        } catch (err) {
            const isProxyErr = err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError';
            return {
                supported: true,
                ok: false,
                status: Number(err?.statusCode || err?.status || 0),
                errKind: '',
                isProxyErr,
                method: 'inference_probe',
                message: String(err?.message || err).slice(0, 220),
            };
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Probe a single quarantined/disabled account to test whether it has been unbanned/recovered.
     * Never writes to channel_request_logs or channel_activity_logs (zero false alerts).
     * Automatically re-enables and returns account to the pool if verified healthy.
     */
    async probeAccount(channelId, accountId, { force = false, now = Date.now() } = {}) {
        if (!channelId || !accountId || !this.accountRepo) {
            return { ok: false, outcome: 'invalid_args', message: '缺少渠道或账号 ID' };
        }
        if (this._probingAccountIds.has(accountId)) {
            return { ok: false, outcome: 'busy', message: '该账号正在试探中，请稍候' };
        }
        const acc = this.accountRepo.getById(channelId, accountId);
        if (!acc) {
            this.clearAccountQuarantine(accountId, 'deleted');
            return { ok: false, outcome: 'not_found', message: '账号不存在' };
        }
        if (acc.enabled) {
            this.clearAccountQuarantine(accountId, 'already_enabled');
            return { ok: true, outcome: 'already_enabled', message: '账号当前已处于启用状态，无需解封试探' };
        }
        if (this._hasMissingBoundProxy(acc)) {
            this.clearAccountQuarantine(accountId, 'missing_proxy');
            return { ok: false, outcome: 'skipped_missing_proxy', message: '账号绑定代理已缺失（Fail-Closed），请先重新绑定代理后再试探' };
        }

        const cfg = this.getConfig();
        const state = this._readState();
        const existing = state.entries[accountId];
        if (!force && existing && Number(existing.nextProbeAt || 0) > now) {
            return { ok: false, outcome: 'not_due', nextProbeAt: existing.nextProbeAt, message: `尚未到达下次试探时间 (${fmtBjShort(existing.nextProbeAt)})` };
        }

        const pod = this.registry[channelId];
        if (!pod) {
            return { ok: false, outcome: 'unknown_channel', message: `未知渠道: ${channelId}` };
        }

        this._probingAccountIds.add(accountId);
        try {
            const ev = extractAccountFailureEvidence(acc, {
                quarantineEntry: existing,
                journalEntries: this._readActivityJournalForChannel(channelId),
                now,
            });
            const category = existing?.category
                || (RISK_OR_BAN_RE.test(String(ev?.rawMessage || acc.lastError || '')) ? 'risk_blocked' : 'auth_401');
            let probeAcc = { ...acc, credentials: { ...(acc.credentials || {}) } };
            let updatedCredentials = null;
            let quotaUpdate = null;
            let refreshOk = false;
            let refreshErrMsg = '';
            const probeNotes = [];

            // Stage 1: Try refreshing credentials if supported (important for 401/token_expired recovery)
            if (typeof pod.refreshCredentials === 'function') {
                try {
                    const runRefresh = () => withTimeout(pod.refreshCredentials(probeAcc), PROBE_TIMEOUT_MS, '刷新令牌超时');
                    const r = this.refreshMutex
                        ? await this.refreshMutex.runExclusive(accountId, runRefresh)
                        : await runRefresh();
                    if (r?.credentials && typeof r.credentials === 'object') {
                        updatedCredentials = { ...probeAcc.credentials, ...r.credentials };
                        probeAcc = { ...probeAcc, credentials: updatedCredentials };
                        refreshOk = true;
                        probeNotes.push('refreshCredentials=ok');
                    } else if (r === true) {
                        refreshOk = true;
                        probeNotes.push('refreshCredentials=ok');
                    } else {
                        refreshErrMsg = '自动续期返回空令牌';
                        probeNotes.push('refreshCredentials=empty');
                    }
                } catch (err) {
                    refreshErrMsg = String(err?.message || err).slice(0, 180);
                    probeNotes.push(`refreshCredentials=err(${refreshErrMsg.slice(0, 60)})`);
                }
            }

            // Stage 2: Read-only quota/session check activity (zero side-effects, never logged to activity history)
            const quotaActId = pickReadOnlyProbeActivity(pod, channelId);
            let activityResult = null;
            if (quotaActId) {
                try {
                    activityResult = await withTimeout(
                        invokePodActivitySafe(pod, channelId, quotaActId, probeAcc),
                        PROBE_TIMEOUT_MS,
                        `只读探活(${quotaActId})超时`,
                    );
                    if (activityResult?.updatedCredentials && typeof activityResult.updatedCredentials === 'object') {
                        updatedCredentials = { ...(updatedCredentials || probeAcc.credentials), ...activityResult.updatedCredentials };
                        probeAcc = { ...probeAcc, credentials: updatedCredentials };
                    }
                    if (activityResult?.quotaUpdate) quotaUpdate = activityResult.quotaUpdate;
                    probeNotes.push(`${quotaActId}=${activityResult?.success ? 'ok' : (activityResult?.skipped ? 'skip' : 'fail')}`);
                } catch (err) {
                    activityResult = { success: false, message: String(err?.message || err).slice(0, 180) };
                    probeNotes.push(`${quotaActId}=err`);
                }
            }

            // Stage 3: For risk_blocked (where quota API may return 200 while inference is blocked) OR when no quota activity succeeded/existed,
            // run a lightweight live inference probe so recovery is 100% genuinely verified (never trust static baked model lists!).
            let inferenceResult = null;
            const actStatus = Number(activityResult?.raw?.statusCode ?? activityResult?.raw?.status ?? 0);
            const actDefBlocked = Boolean(activityResult && !activityResult.skipped && !activityResult.success && isDefinitelyBlockedProbeMessage(activityResult.message, actStatus));
            const needInferenceCheck = category === 'risk_blocked'
                || !activityResult
                || activityResult.skipped
                || (!activityResult.success && (refreshOk || !actDefBlocked));

            if (needInferenceCheck) {
                inferenceResult = await this._runMinimalInferenceProbe(channelId, probeAcc);
                if (inferenceResult?.supported) {
                    probeNotes.push(`inference=${inferenceResult.ok ? 'ok' : 'fail'}`);
                }
            }

            // Evaluate verdict
            let recovered = false;
            let probeMethod = '';
            let failReason = '';
            let isTransient = false;

            if (category === 'risk_blocked') {
                // For risk-controlled accounts, require inference probe OK (or quota OK when channel has no chat model like jimeng)
                if (inferenceResult?.supported) {
                    if (inferenceResult.ok) {
                        recovered = true;
                        probeMethod = 'inference_probe';
                    } else {
                        failReason = inferenceResult.message || '风控推理试探未通过';
                    }
                } else if (activityResult?.success) {
                    recovered = true;
                    probeMethod = `activity:${quotaActId}`;
                } else {
                    failReason = activityResult?.message || refreshErrMsg || '风控试探未通过';
                }
            } else {
                // auth_401: recovered if (activity OK) OR (inference OK) OR (refresh succeeded when neither activity nor inference probe is supported)
                if (activityResult?.success) {
                    recovered = true;
                    probeMethod = refreshOk ? `refresh+activity:${quotaActId}` : `activity:${quotaActId}`;
                } else if (inferenceResult?.supported && inferenceResult.ok) {
                    recovered = true;
                    probeMethod = refreshOk ? 'refresh+inference_probe' : 'inference_probe';
                } else if (refreshOk && !quotaActId && !inferenceResult?.supported) {
                    recovered = true;
                    probeMethod = 'refreshCredentials';
                } else {
                    failReason = (inferenceResult?.supported && !inferenceResult.ok ? inferenceResult.message : '')
                        || (activityResult && !activityResult.skipped && !activityResult.success ? activityResult.message : '')
                        || refreshErrMsg
                        || '试探未通过（仍处于 401/失效状态）';
                }
            }

            if (!recovered) {
                const failStatus = inferenceResult?.supported && !inferenceResult.ok ? Number(inferenceResult.status || 0) : actStatus;
                const failKind = inferenceResult?.supported && !inferenceResult.ok ? String(inferenceResult.errKind || '') : '';
                isTransient = !isDefinitelyBlockedProbeMessage(failReason, failStatus, failKind) && TRANSIENT_PROBE_ERR_RE.test(failReason);
            }

            const freshState = this._readState();
            const prevEntry = freshState.entries[accountId] || {
                accountId,
                channelId,
                accountName: acc.name || accountId,
                category,
                reason: String(acc.lastError || failReason).slice(0, 180),
                credHash: this._credHash(acc),
                quarantinedAt: Number(acc.updatedAt || now),
                probeCount: 0,
                source: 'manual_probe',
            };

            if (recovered) {
                // Re-verify account wasn't deleted or manually modified while probing
                const current = this.accountRepo.getById(channelId, accountId);
                if (!current) {
                    delete freshState.entries[accountId];
                    this._writeState(freshState);
                    return { ok: false, outcome: 'not_found', message: '账号在试探期间已被删除' };
                }
                const nextRemain = quotaUpdate?.remainCredits !== undefined ? quotaUpdate.remainCredits : undefined;
                const nextExpiry = quotaUpdate?.nearestExpiryAt !== undefined ? quotaUpdate.nearestExpiryAt : undefined;
                this.accountRepo.update(channelId, accountId, {
                    enabled: true,
                    cooldownUntil: null,
                    lastError: null,
                    ...(updatedCredentials ? { credentials: updatedCredentials } : {}),
                    ...(nextRemain !== undefined ? { remainCredits: nextRemain } : {}),
                    ...(nextExpiry !== undefined ? { nearestExpiryAt: nextExpiry } : {}),
                });
                try { this.cooldownRepo?.clearAccountCooldowns?.(accountId); } catch {}
                try { this.transport?.agentFactory?.evictAccount?.(accountId); } catch {}
                try { this.responseCache?.clear?.(); } catch {}

                delete freshState.entries[accountId];
                delete freshState.liveStrikes[accountId];
                freshState.recentRecoveries.unshift({
                    accountId,
                    channelId,
                    accountName: current.name || accountId,
                    category,
                    quarantinedAt: prevEntry.quarantinedAt,
                    recoveredAt: now,
                    probeCount: Number(prevEntry.probeCount || 0) + 1,
                    probeMethod,
                    detail: probeNotes.join(', '),
                });
                freshState.recentRecoveries = freshState.recentRecoveries.slice(0, MAX_RECENT_RECOVERIES);
                this._writeState(freshState);

                void this.notifier?.notify({
                    event: 'account_unban_recovered',
                    level: 'info',
                    targetId: accountId,
                    title: `[${channelId}] 隔断账号已解封并自动重新投入号池`,
                    message: `账号 ${current.name || accountId} (${accountId}) 经试探验证已恢复可用（方式：${probeMethod}），已自动重新启用并放回号池。`,
                    details: { channelId, accountId, accountName: current.name || accountId, category, probeMethod },
                });

                return {
                    ok: true,
                    outcome: 'recovered',
                    channelId,
                    accountId,
                    accountName: current.name || accountId,
                    category,
                    probeMethod,
                    message: `账号 ${current.name || accountId} 试探通过（${probeMethod}），已解除隔断并重新投入号池！`,
                };
            }

            // Still blocked or transient network error — keep disabled and schedule next probe quietly (zero alarms!)
            const probeCount = Number(prevEntry.probeCount || 0) + 1;
            const nextDelayMs = isTransient
                ? cfg.transientRetryHours * 3600_000
                : cfg.probeIntervalDays * 86400_000;
            const nextProbeAt = now + nextDelayMs;
            const cleanFail = sanitizeDiagnosticMessage(failReason || '上游仍拒绝请求', 160);
            const catLabel = category === 'risk_blocked' ? '风控隔断' : '401 隔断';
            const probeFailStatus = inferenceResult?.supported && !inferenceResult.ok ? Number(inferenceResult.status || 0) : actStatus;
            const probeFailKind = inferenceResult?.supported && !inferenceResult.ok ? String(inferenceResult.errKind || '') : '';
            const probeConfirmedBlocked = !isTransient && isDefinitelyBlockedProbeMessage(failReason, probeFailStatus, probeFailKind);
            const isConfirmed = Boolean(prevEntry.confirmed || probeConfirmedBlocked);

            freshState.entries[accountId] = {
                ...prevEntry,
                accountName: acc.name || accountId,
                category,
                probeCount,
                lastProbedAt: now,
                nextProbeAt,
                lastProbeResult: isTransient ? 'transient_error' : 'still_blocked',
                lastProbeMessage: cleanFail,
                credHash: this._credHash(acc),
                confirmed: isConfirmed,
                confirmedAt: isConfirmed ? (prevEntry.confirmedAt || now) : null,
                confirmationMethod: probeConfirmedBlocked
                    ? (inferenceResult?.supported && !inferenceResult.ok ? 'probe_inference' : `probe_activity:${quotaActId}`)
                    : (prevEntry.confirmationMethod || null),
            };
            this._writeState(freshState);

            try {
                this.accountRepo.update(channelId, accountId, {
                    enabled: false,
                    cooldownUntil: null,
                    lastError: `[${catLabel}·已试探 ${probeCount} 次${isTransient ? '网络异常' : '未解封'}] ${cleanFail}（下次试探：${fmtBjShort(nextProbeAt)}）`,
                });
            } catch {}

            return {
                ok: false,
                outcome: isTransient ? 'transient_error' : 'still_blocked',
                channelId,
                accountId,
                accountName: acc.name || accountId,
                category,
                probeCount,
                nextProbeAt,
                message: isTransient
                    ? `试探遇到临时网络/代理异常（${cleanFail}），将于 ${fmtBjShort(nextProbeAt)} 重试`
                    : `试探未解封（${cleanFail}），保持隔断，下次自动试探：${fmtBjShort(nextProbeAt)}`,
            };
        } finally {
            this._probingAccountIds.delete(accountId);
        }
    }

    /**
     * Scheduled or manual sweep of quarantined accounts.
     */
    async runDueProbes({ dueOnly = true, maxBatch = 20, now = Date.now() } = {}) {
        if (this._running) {
            return { skipped: true, reason: 'already_running', scanned: 0, probed: 0, recovered: 0, stillBlocked: 0, transientErrors: 0, results: [] };
        }
        const cfg = this.getConfig();
        if (dueOnly && !cfg.enabled) {
            return { skipped: true, reason: 'disabled', scanned: 0, probed: 0, recovered: 0, stillBlocked: 0, transientErrors: 0, results: [] };
        }
        this._running = true;
        try {
            this.adoptExistingDisabledAccounts(now);
            const state = this._readState();
            const all = Object.values(state.entries).sort((a, b) => Number(a.nextProbeAt || 0) - Number(b.nextProbeAt || 0));
            const targets = (dueOnly ? all.filter((it) => Number(it.nextProbeAt || 0) <= now) : all).slice(0, Math.max(1, Number(maxBatch) || 20));
            const results = [];
            let recovered = 0;
            let stillBlocked = 0;
            let transientErrors = 0;

            for (let i = 0; i < targets.length; i++) {
                const it = targets[i];
                if (i > 0 && !isTestEnv()) {
                    await sleep(1500 + crypto.randomInt(0, 2500));
                }
                const res = await this.probeAccount(it.channelId, it.accountId, { force: !dueOnly, now: Date.now() });
                results.push(res);
                if (res.outcome === 'recovered') recovered++;
                else if (res.outcome === 'transient_error') transientErrors++;
                else if (res.outcome === 'still_blocked') stillBlocked++;
            }

            return {
                skipped: false,
                scanned: all.length,
                probed: results.length,
                recovered,
                stillBlocked,
                transientErrors,
                results,
            };
        } finally {
            this._running = false;
        }
    }
}
