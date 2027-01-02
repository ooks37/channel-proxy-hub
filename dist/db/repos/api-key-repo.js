import crypto from 'node:crypto';
import { isChannelId } from '../../types/channel.js';
import { timingSafeEqualStr } from '../../core/auth/admin-auth.js';

function safeJsonArray(raw) {
    if (typeof raw !== 'string' || !raw)
        return [];
    try {
        const p = JSON.parse(raw);
        return Array.isArray(p) ? p : [];
    }
    catch {
        return [];
    }
}

function toOptPosInt(v) {
    if (v === undefined || v === null || v === '')
        return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0)
        return null;
    return Math.round(n);
}

export function matchModelPattern(pattern, target) {
    const p = String(pattern || '').trim().toLowerCase();
    const v = String(target || '').trim().toLowerCase();
    if (!p || !v)
        return false;
    if (p === '*' || p === v)
        return true;
    if (!p.includes('*'))
        return false;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(v);
}

export function matchesAllowedModelList(allowedModels, exactModel, baseModel) {
    if (!Array.isArray(allowedModels) || allowedModels.length === 0)
        return true;
    return allowedModels.some((pat) => matchModelPattern(pat, exactModel) || (baseModel ? matchModelPattern(pat, baseModel) : false));
}

function mapKeyRow(row) {
    return {
        id: String(row.id),
        name: String(row.name),
        keyValue: String(row.key_value),
        enabled: Boolean(row.enabled),
        allowedChannels: safeJsonArray(row.allowed_channels_json).filter(isChannelId),
        allowedModels: safeJsonArray(row.allowed_models_json).map(String),
        expiresAt: row.expires_at != null && Number.isFinite(Number(row.expires_at)) ? Number(row.expires_at) : null,
        rpmLimit: toOptPosInt(row.rpm_limit),
        tpmLimit: toOptPosInt(row.tpm_limit),
        maxTotalTokens: toOptPosInt(row.max_total_tokens),
        quotaPeriod: row.quota_period === 'daily' || row.quota_period === 'monthly' ? row.quota_period : 'never',
        quotaResetAt: row.quota_reset_at != null && Number.isFinite(Number(row.quota_reset_at)) ? Number(row.quota_reset_at) : null,
        requestCount: Number(row.request_count ?? 0),
        totalTokens: Number(row.total_tokens ?? 0),
        lastUsedAt: row.last_used_at != null ? Number(row.last_used_at) : null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

export class ApiKeyRepo {
    db;
    enabledKeysCache = null;
    rateBuckets = new Map();
    // Same process scope as the gateway's sliding windows. Never persist a dead worker's holds.
    reservations = new Map();
    static CACHE_TTL_MS = 3_000;
    constructor(db) {
        this.db = db;
    }
    invalidate() {
        this.enabledKeysCache = null;
    }
    ensureDefaultKey() {
        const all = this.listAll();
        if (all.length > 0)
            return all[0];
        return this.create({ name: '默认全局密钥' });
    }
    listAll() {
        const rows = this.db
            .prepare('SELECT * FROM gateway_api_keys ORDER BY created_at ASC')
            .all();
        const now = Date.now();
        return rows.map(row => this._maybeRolloverQuota(mapKeyRow(row), now));
    }
    getById(id) {
        const row = this.db
            .prepare('SELECT * FROM gateway_api_keys WHERE id = ?')
            .get(id);
        return row ? this._maybeRolloverQuota(mapKeyRow(row), Date.now()) : null;
    }
    /** Timing-safe verification across all enabled keys */
    findMatchingEnabledKey(candidate) {
        if (!candidate)
            return null;
        const now = Date.now();
        let all;
        if (this.enabledKeysCache && now - this.enabledKeysCache.ts < ApiKeyRepo.CACHE_TTL_MS) {
            all = this.enabledKeysCache.items;
        }
        else {
            all = this.listAll().filter((k) => k.enabled);
            this.enabledKeysCache = { ts: now, items: all };
        }
        let matched = null;
        for (const k of all) {
            if (timingSafeEqualStr(candidate, k.keyValue)) {
                matched = k;
            }
        }
        return matched;
    }
    _getBucket(keyId, now = Date.now()) {
        const cutoff = now - 60_000;
        let b = this.rateBuckets.get(keyId);
        if (!b) {
            // Expire idle entries only. A large key pool must never reset active windows.
            if (this.rateBuckets.size >= 4096 && (!this.lastSweep || now - this.lastSweep >= 60000)) {
                for (const [id, bucket] of this.rateBuckets) {
                    if (bucket.lastSeen <= cutoff) this.rateBuckets.delete(id);
                }
                this.lastSweep = now;
            }
            b = { reqTs: [], tokEvents: [], reqHead: 0, tokHead: 0, total: 0 };
            this.rateBuckets.set(keyId, b);
        }
        b.lastSeen = now;
        while (b.reqHead < b.reqTs.length && b.reqTs[b.reqHead] <= cutoff) b.reqHead++;
        while (b.tokHead < b.tokEvents.length && b.tokEvents[b.tokHead].ts <= cutoff)
            b.total -= b.tokEvents[b.tokHead++].tokens;
        if (b.reqHead && b.reqHead * 2 >= b.reqTs.length) {
            b.reqTs = b.reqTs.slice(b.reqHead);
            b.reqHead = 0;
        }
        if (b.tokHead && b.tokHead * 2 >= b.tokEvents.length) {
            b.tokEvents = b.tokEvents.slice(b.tokHead);
            b.tokHead = 0;
        }
        return b;
    }
    _nextQuotaResetAt(period, now = Date.now()) {
        if (period !== 'daily' && period !== 'monthly')
            return null;
        const bj = new Date(now + 8 * 3600_000);
        const y = bj.getUTCFullYear();
        const m = bj.getUTCMonth();
        const d = bj.getUTCDate();
        if (period === 'daily') {
            return Date.UTC(y, m, d + 1, 0, 0, 0) - 8 * 3600_000;
        }
        return Date.UTC(y, m + 1, 1, 0, 0, 0) - 8 * 3600_000;
    }
    resetUsage(id) {
        const existing = this.getById(id);
        if (!existing)
            return null;
        const nextReset = this._nextQuotaResetAt(existing.quotaPeriod, Date.now());
        this.db
            .prepare('UPDATE gateway_api_keys SET request_count = 0, total_tokens = 0, quota_reset_at = ?, updated_at = ? WHERE id = ?')
            .run(nextReset, Date.now(), id);
        this.invalidate();
        return this.getById(id);
    }
    _maybeRolloverQuota(apiKey, now) {
        if (!apiKey || apiKey.quotaPeriod === 'never')
            return apiKey;
        const resetAt = apiKey.quotaResetAt;
        if (!resetAt || now >= resetAt) {
            const nextReset = this._nextQuotaResetAt(apiKey.quotaPeriod, now);
            const resetCounts = Boolean(resetAt && now >= resetAt);
            if (resetCounts) {
                this.db
                    .prepare('UPDATE gateway_api_keys SET request_count = 0, total_tokens = 0, quota_reset_at = ?, updated_at = ? WHERE id = ?')
                    .run(nextReset, now, apiKey.id);
                apiKey.requestCount = 0;
                apiKey.totalTokens = 0;
            }
            else {
                this.db
                    .prepare('UPDATE gateway_api_keys SET quota_reset_at = ? WHERE id = ?')
                    .run(nextReset, apiKey.id);
            }
            apiKey.quotaResetAt = nextReset;
            this.invalidate();
        }
        return apiKey;
    }
    /** Enforces expiration, periodic quota rollover, total token budget cap, and sliding-60s RPM/TPM limits */
    checkAndConsumeRateLimit(apiKey, now = Date.now(), consumeRequest = true) {
        if (!apiKey)
            return { ok: true };
        apiKey = this._maybeRolloverQuota(apiKey, now);
        if (apiKey.expiresAt && now >= apiKey.expiresAt) {
            return { ok: false, status: 403, type: 'permission_error', message: `API Key (${apiKey.name}) 已于 ${new Date(apiKey.expiresAt).toLocaleString('zh-CN', { hour12: false })} 过期` };
        }
        if (apiKey.maxTotalTokens && apiKey.totalTokens >= apiKey.maxTotalTokens) {
            return { ok: false, status: 429, type: 'quota_exceeded', retryAfterSec: apiKey.quotaResetAt > now ? Math.ceil((apiKey.quotaResetAt - now) / 1000) : undefined, message: `API Key (${apiKey.name}) 累计 Token 已达额度上限 (${apiKey.totalTokens} / ${apiKey.maxTotalTokens})` };
        }
        const bucket = this._getBucket(apiKey.id, now);
        const rpm = bucket.reqTs.length - bucket.reqHead;
        const rpmBlocked = apiKey.rpmLimit && rpm >= apiKey.rpmLimit;
        const tpmBlocked = apiKey.tpmLimit && bucket.total >= apiKey.tpmLimit;
        if (rpmBlocked || tpmBlocked) {
            // A lowered RPM or one large completion can require multiple expirations.
            let unlock = rpmBlocked ? bucket.reqTs[bucket.reqTs.length - apiKey.rpmLimit] + 60000 : now;
            if (tpmBlocked) {
                let remaining = bucket.total;
                for (let i = bucket.tokHead; i < bucket.tokEvents.length; i++) {
                    const event = bucket.tokEvents[i];
                    remaining -= event.tokens;
                    if (remaining < apiKey.tpmLimit) {
                        unlock = Math.max(unlock, event.ts + 60000);
                        break;
                    }
                }
            }
            const limits = [rpmBlocked && `${rpm} / ${apiKey.rpmLimit} RPM`, tpmBlocked && `${bucket.total} / ${apiKey.tpmLimit} TPM`].filter(Boolean);
            return { ok: false, status: 429, type: 'rate_limit_error', source: rpmBlocked && tpmBlocked ? 'key-rpm-tpm' : rpmBlocked ? 'key-rpm' : 'key-tpm',
                retryAfterSec: Math.max(1, Math.ceil((unlock - now) / 1000)), message: `API Key (${apiKey.name}) 触发每分钟上限 (${limits.join('，')})` };
        }
        if (consumeRequest) {
            bucket.reqTs.push(now);
        }
        return { ok: true };
    }
    recordTokenRate(keyId, tokens, now = Date.now()) {
        const t = Math.max(0, Math.round(Number(tokens || 0)));
        if (!keyId || !Number.isFinite(t) || t <= 0)
            return;
        const bucket = this._getBucket(keyId, now);
        bucket.total += t;
        const last = bucket.tokEvents.at(-1);
        if (last?.ts === now) last.tokens += t;
        else bucket.tokEvents.push({ ts: now, tokens: t });
    }
    getLiveRates(keyId, now = Date.now()) {
        const b = this._getBucket(keyId, now);
        return {
            rpm: b.reqTs.length - b.reqHead,
            tpm: b.total,
        };
    }
    create(input, restoredUsage = null) {
        const id = `key-${crypto.randomBytes(6).toString('hex')}`;
        const keyValue = (input.keyValue || '').trim() || `sk-cph-${crypto.randomBytes(18).toString('hex')}`;
        const now = Date.now();
        const channels = (input.allowedChannels ?? []).filter(isChannelId);
        const models = (input.allowedModels ?? []).map((m) => String(m).trim()).filter(Boolean);
        const expiresAt = toOptPosInt(input.expiresAt);
        const rpmLimit = toOptPosInt(input.rpmLimit);
        const tpmLimit = toOptPosInt(input.tpmLimit);
        const maxTotalTokens = toOptPosInt(input.maxTotalTokens);
        const quotaPeriod = input.quotaPeriod === 'daily' || input.quotaPeriod === 'monthly' ? input.quotaPeriod : 'never';
        const quotaResetAt = this._nextQuotaResetAt(quotaPeriod, now);
        // Never import a prior period's usage or a foreign reset schedule.
        const currentPeriod = quotaPeriod === 'never' || restoredUsage?.quotaResetAt === quotaResetAt;
        const counter = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
        const requests = currentPeriod ? counter(restoredUsage?.requestCount) : 0;
        const tokens = currentPeriod ? counter(restoredUsage?.totalTokens) : 0;
        const lastUsed = counter(restoredUsage?.lastUsedAt) || null;
        this.db
            .prepare(`INSERT INTO gateway_api_keys
         (id, name, key_value, enabled, allowed_channels_json, allowed_models_json, expires_at, rpm_limit, tpm_limit, max_total_tokens, quota_period, quota_reset_at, created_at, updated_at, request_count, total_tokens, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, input.name.trim() || '未命名密钥', keyValue, input.enabled === false ? 0 : 1, JSON.stringify(channels), JSON.stringify(models), expiresAt, rpmLimit, tpmLimit, maxTotalTokens, quotaPeriod, quotaResetAt, now, now, requests, tokens, lastUsed);
        this.invalidate();
        return this.getById(id);
    }
    update(id, patch) {
        const existing = this.getById(id);
        if (!existing)
            return null;
        const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
        const nextKey = patch.keyValue !== undefined && patch.keyValue.trim() ? patch.keyValue.trim() : existing.keyValue;
        const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
        const nextChannels = patch.allowedChannels !== undefined
            ? patch.allowedChannels.filter(isChannelId)
            : existing.allowedChannels;
        const nextModels = patch.allowedModels !== undefined
            ? patch.allowedModels.map((m) => String(m).trim()).filter(Boolean)
            : existing.allowedModels;
        const nextExpiresAt = patch.expiresAt !== undefined ? toOptPosInt(patch.expiresAt) : existing.expiresAt;
        const nextRpm = patch.rpmLimit !== undefined ? toOptPosInt(patch.rpmLimit) : existing.rpmLimit;
        const nextTpm = patch.tpmLimit !== undefined ? toOptPosInt(patch.tpmLimit) : existing.tpmLimit;
        const nextMaxTok = patch.maxTotalTokens !== undefined ? toOptPosInt(patch.maxTotalTokens) : existing.maxTotalTokens;
        const nextPeriod = patch.quotaPeriod !== undefined
            ? (patch.quotaPeriod === 'daily' || patch.quotaPeriod === 'monthly' ? patch.quotaPeriod : 'never')
            : existing.quotaPeriod;
        const nextResetAt = patch.quotaPeriod !== undefined
            ? (nextPeriod === 'never' ? null : (existing.quotaResetAt && existing.quotaPeriod === nextPeriod ? existing.quotaResetAt : this._nextQuotaResetAt(nextPeriod)))
            : existing.quotaResetAt;
        this.db
            .prepare(`UPDATE gateway_api_keys
         SET name = ?, key_value = ?, enabled = ?, allowed_channels_json = ?, allowed_models_json = ?,
             expires_at = ?, rpm_limit = ?, tpm_limit = ?, max_total_tokens = ?, quota_period = ?, quota_reset_at = ?, updated_at = ?
         WHERE id = ?`)
            .run(nextName, nextKey, nextEnabled ? 1 : 0, JSON.stringify(nextChannels), JSON.stringify(nextModels), nextExpiresAt, nextRpm, nextTpm, nextMaxTok, nextPeriod, nextResetAt, Date.now(), id);
        this.invalidate();
        return this.getById(id);
    }
    // No await between reading the available budget and acquiring the hold.
    reserveBudget(key, input, requestedOutput, count = 1) {
        if (!key.maxTotalTokens && !key.tpmLimit) return null;
        const held = this.reservations.get(key.id) || 0;
        const remaining = Math.min(
            key.maxTotalTokens ? key.maxTotalTokens - key.totalTokens : Infinity,
            key.tpmLimit ? key.tpmLimit - this.getLiveRates(key.id).tpm : Infinity,
        ) - held;
        const maxOutput = Math.floor((remaining - input) / count);
        if (maxOutput < 1) return { blocked: true, held };
        // An image request has no text output cap; serialize it against the remaining budget.
        const output = Math.min(maxOutput, requestedOutput || maxOutput);
        const amount = input + output * count;
        this.reservations.set(key.id, held + amount);
        let active = true;
        return { output, release: () => {
            if (!active) return;
            active = false;
            const left = (this.reservations.get(key.id) || 0) - amount;
            if (left > 0) this.reservations.set(key.id, left);
            else this.reservations.delete(key.id);
        } };
    }
    recordUsage(id, totalTokens, writeStats) {
        const t = Math.max(0, Math.round(Number(totalTokens || 0)));
        // Completion determines the billing period, even if a stream crossed midnight.
        const now = Date.now();
        this.db.transaction(() => {
            const row = this.db.prepare('SELECT quota_period, quota_reset_at FROM gateway_api_keys WHERE id = ?').get(id);
            if (row && row.quota_period !== 'never') {
                this._maybeRolloverQuota({ id, quotaPeriod: row.quota_period, quotaResetAt: row.quota_reset_at }, now);
            }
            writeStats?.();
            this.db.prepare(`UPDATE gateway_api_keys
                SET request_count = request_count + 1, total_tokens = total_tokens + ?, last_used_at = ?
                WHERE id = ?`).run(t, now, id);
        });
        this.recordTokenRate(id, t, now);
        this.invalidate();
    }
    delete(id) {
        const res = this.db.prepare('DELETE FROM gateway_api_keys WHERE id = ?').run(id);
        if (Number(res.changes) > 0) {
            this.rateBuckets.delete(id);
            this.invalidate();
        }
        return Number(res.changes) > 0;
    }
}

export const DEFAULT_GLOBAL_SETTINGS = {
    requireApiKey: false,
    defaultMaxConcurrency: 2,
    defaultStickyTtlSec: 1800,
    defaultQueueTimeoutMs: 3000,
    defaultStrategy: 'channel-then-expiry',
    // Short-term window (days, supports decimals) for expiring-then-channel strategy & GR pool badges
    shortExpiryDays: 15,
    debugCaptureMode: 'all',
    logRetentionDays: 30,
    // Session sticky settings
    stickyEnabled: true,
    stickyMode: 'header-or-hash',
    stickyBusyWaitMs: 1500,
    stickyPreserveOnOverflow: true,
    stickyScopeByApiKey: true,
    // Retry, timeout & cooldown settings
    maxRetries: 3,
    retryOn429: true,
    retryOn5xx: true,
    retryDelayMs: 0,
    requestTimeoutMs: 300_000,
    streamHeaderTimeoutMs: 300_000,
    streamIdleStallMs: 300_000,
    streamKeepaliveSec: 15,
    rateLimitCooldownSec: 60,
    authErrorCooldownSec: 300,
    errorCooldownSec: 30,
    // Exact Response Cache (opt-in)
    responseCacheEnabled: false,
    responseCacheTtlSec: 300,
    responseCacheMaxEntries: 256,
    // Log Retention & Webhook Alerts
    debugOkRetentionHours: 24,
    alertWebhookEnabled: false,
    alertWebhookUrl: '',
    alertWebhookType: 'auto',
    alertTelegramChatId: '',
    alertCreditThreshold: 0,
    alertFailureBurstThreshold: 5,
    // Per-IP per-channel account limit (0 = unlimited)
    maxAccountsPerProxyPerChannel: 0,
    // Automatic cross-channel emergency fallback when configured route targets are exhausted
    autoCrossChannelFallback: true,
};

const VALID_STRATEGIES = new Set([
    'channel-then-expiry',
    'expiring-then-channel',
    'global-expiry-first',
    'balance-first',
    'weighted-rr',
    'smart-health',
    'cost-first',
]);
const VALID_DEBUG_MODES = new Set(['off', 'errors-only', 'all']);
const VALID_WEBHOOK_TYPES = new Set(['auto', 'feishu', 'dingtalk', 'telegram', 'slack', 'discord', 'generic']);
const VALID_STICKY_MODES = new Set(['header-or-hash', 'header-only']);

function clampInt(val, min, max, fallback) {
    if (val === undefined || val === null || val === '')
        return fallback;
    const n = Number(val);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(val, min, max, fallback) {
    if (val === undefined || val === null || val === '')
        return fallback;
    const n = Number(val);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
}

function normalizeSettings(parsed, base = DEFAULT_GLOBAL_SETTINGS) {
    return {
        requireApiKey: parsed.requireApiKey !== undefined ? Boolean(parsed.requireApiKey) : base.requireApiKey,
        defaultMaxConcurrency: clampInt(parsed.defaultMaxConcurrency, 1, 50, base.defaultMaxConcurrency),
        defaultStickyTtlSec: clampInt(parsed.defaultStickyTtlSec, 0, 86400, base.defaultStickyTtlSec),
        defaultQueueTimeoutMs: clampInt(parsed.defaultQueueTimeoutMs, 0, 60_000, base.defaultQueueTimeoutMs),
        defaultStrategy: parsed.defaultStrategy && VALID_STRATEGIES.has(parsed.defaultStrategy)
            ? parsed.defaultStrategy
            : base.defaultStrategy,
        shortExpiryDays: clampFloat(parsed.shortExpiryDays, 0.5, 365, base.shortExpiryDays ?? 15),
        debugCaptureMode: parsed.debugCaptureMode && VALID_DEBUG_MODES.has(parsed.debugCaptureMode)
            ? parsed.debugCaptureMode
            : base.debugCaptureMode,
        logRetentionDays: clampInt(parsed.logRetentionDays, 1, 365, base.logRetentionDays),
        stickyEnabled: parsed.stickyEnabled !== undefined ? Boolean(parsed.stickyEnabled) : base.stickyEnabled,
        stickyMode: parsed.stickyMode && VALID_STICKY_MODES.has(parsed.stickyMode)
            ? parsed.stickyMode
            : base.stickyMode,
        stickyBusyWaitMs: clampInt(parsed.stickyBusyWaitMs, 0, 15_000, base.stickyBusyWaitMs),
        stickyPreserveOnOverflow: parsed.stickyPreserveOnOverflow !== undefined
            ? Boolean(parsed.stickyPreserveOnOverflow)
            : base.stickyPreserveOnOverflow,
        stickyScopeByApiKey: parsed.stickyScopeByApiKey !== undefined
            ? Boolean(parsed.stickyScopeByApiKey)
            : base.stickyScopeByApiKey,
        maxRetries: clampInt(parsed.maxRetries, 0, 15, base.maxRetries),
        retryOn429: parsed.retryOn429 !== undefined ? Boolean(parsed.retryOn429) : base.retryOn429,
        retryOn5xx: parsed.retryOn5xx !== undefined ? Boolean(parsed.retryOn5xx) : base.retryOn5xx,
        retryDelayMs: clampInt(parsed.retryDelayMs, 0, 10_000, base.retryDelayMs),
        requestTimeoutMs: clampInt(parsed.requestTimeoutMs, 5_000, 1_800_000, base.requestTimeoutMs),
        streamHeaderTimeoutMs: clampInt(parsed.streamHeaderTimeoutMs, 5_000, 1_200_000, base.streamHeaderTimeoutMs),
        streamIdleStallMs: clampInt(parsed.streamIdleStallMs, 10_000, 1_800_000, base.streamIdleStallMs),
        streamKeepaliveSec: clampInt(parsed.streamKeepaliveSec, 0, 120, base.streamKeepaliveSec),
        rateLimitCooldownSec: clampInt(parsed.rateLimitCooldownSec, 5, 3600, base.rateLimitCooldownSec),
        authErrorCooldownSec: clampInt(parsed.authErrorCooldownSec, 10, 7200, base.authErrorCooldownSec),
        errorCooldownSec: clampInt(parsed.errorCooldownSec, 5, 3600, base.errorCooldownSec),
        responseCacheEnabled: parsed.responseCacheEnabled !== undefined ? Boolean(parsed.responseCacheEnabled) : base.responseCacheEnabled,
        responseCacheTtlSec: clampInt(parsed.responseCacheTtlSec, 10, 86400, base.responseCacheTtlSec),
        responseCacheMaxEntries: clampInt(parsed.responseCacheMaxEntries, 16, 2048, base.responseCacheMaxEntries),
        debugOkRetentionHours: clampInt(parsed.debugOkRetentionHours, 1, 720, base.debugOkRetentionHours ?? 24),
        alertWebhookEnabled: parsed.alertWebhookEnabled !== undefined ? Boolean(parsed.alertWebhookEnabled) : Boolean(base.alertWebhookEnabled),
        alertWebhookUrl: typeof parsed.alertWebhookUrl === 'string' ? parsed.alertWebhookUrl.trim().slice(0, 1024) : String(base.alertWebhookUrl || ''),
        alertWebhookType: parsed.alertWebhookType && VALID_WEBHOOK_TYPES.has(parsed.alertWebhookType) ? parsed.alertWebhookType : (base.alertWebhookType || 'auto'),
        alertTelegramChatId: typeof parsed.alertTelegramChatId === 'string' ? parsed.alertTelegramChatId.trim().slice(0, 128) : String(base.alertTelegramChatId || ''),
        alertCreditThreshold: parsed.alertCreditThreshold !== undefined && parsed.alertCreditThreshold !== '' && parsed.alertCreditThreshold !== null && Number.isFinite(Number(parsed.alertCreditThreshold))
            ? Math.max(0, Math.min(1_000_000, Math.round(Number(parsed.alertCreditThreshold) * 100) / 100))
            : Number(base.alertCreditThreshold ?? 0),
        alertFailureBurstThreshold: clampInt(parsed.alertFailureBurstThreshold, 1, 100, base.alertFailureBurstThreshold ?? 5),
        maxAccountsPerProxyPerChannel: clampInt(parsed.maxAccountsPerProxyPerChannel, 0, 1000, base.maxAccountsPerProxyPerChannel ?? 0),
        autoCrossChannelFallback: parsed.autoCrossChannelFallback !== undefined
            ? Boolean(parsed.autoCrossChannelFallback)
            : base.autoCrossChannelFallback !== false,
    };
}

export class GlobalSettingsRepo {
    db;
    cached = null;
    static CACHE_TTL_MS = 3_000;
    constructor(db) {
        this.db = db;
    }
    get() {
        const now = Date.now();
        if (this.cached && now - this.cached.ts < GlobalSettingsRepo.CACHE_TTL_MS) {
            return { ...this.cached.value };
        }
        const row = this.db
            .prepare("SELECT value FROM app_meta WHERE key = 'global_settings'")
            .get();
        let value;
        if (!row?.value) {
            value = { ...DEFAULT_GLOBAL_SETTINGS };
        }
        else {
            try {
                value = normalizeSettings(JSON.parse(row.value), DEFAULT_GLOBAL_SETTINGS);
            }
            catch {
                value = { ...DEFAULT_GLOBAL_SETTINGS };
            }
        }
        this.cached = { ts: now, value };
        return { ...value };
    }
    update(patch) {
        const cur = this.get();
        const next = normalizeSettings(patch || {}, cur);
        this.db
            .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('global_settings', ?)")
            .run(JSON.stringify(next));
        this.cached = { ts: Date.now(), value: { ...next } };
        return { ...next };
    }
}
