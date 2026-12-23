const BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 3_600_000]; // 1m -> 5m -> 15m -> 60m
const CONCURRENCY_BACKOFF_STEPS_MS = [2_500, 4_000, 6_000, 10_000]; // 2.5s -> 4s -> 6s -> 10s cap
const SINK_429_WINDOW_MS = 30 * 60_000; // 30 minutes
function normalizeModelKey(model) {
    return model.trim().toLowerCase() || '*';
}
export class CooldownRepo {
    db;
    cache = new Map();
    halfOpenInFlight = new Set();
    constructor(db) {
        this.db = db;
        this.hydrateFromDb();
    }
    key(accountId, model) {
        return `${accountId}::${normalizeModelKey(model)}`;
    }
    hydrateFromDb() {
        const now = Date.now();
        const staleFailCutoff = now - 6 * 3600_000;
        const rows = this.db
            .prepare('SELECT * FROM account_model_cooldowns WHERE cooldown_until > ? OR (last_429_at IS NOT NULL AND last_429_at > ?) OR (consecutive_failures > 0 AND cooldown_until > ?)')
            .all(now, now - SINK_429_WINDOW_MS, staleFailCutoff);
        for (const r of rows) {
            const rec = {
                accountId: String(r.account_id),
                model: String(r.model),
                cooldownUntil: Number(r.cooldown_until ?? 0),
                consecutiveFailures: Number(r.consecutive_failures ?? 0),
                last429At: r.last_429_at != null ? Number(r.last_429_at) : null,
                reason: r.reason != null ? String(r.reason) : null,
            };
            this.cache.set(this.key(rec.accountId, rec.model), rec);
        }
    }
    persist(rec) {
        this.db
            .prepare(`INSERT INTO account_model_cooldowns
         (account_id, model, cooldown_until, consecutive_failures, last_429_at, reason)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, model) DO UPDATE SET
           cooldown_until = excluded.cooldown_until,
           consecutive_failures = excluded.consecutive_failures,
           last_429_at = excluded.last_429_at,
           reason = excluded.reason`)
            .run(rec.accountId, rec.model, rec.cooldownUntil, rec.consecutiveFailures, rec.last429At, rec.reason);
    }
    /**
     * Checks whether (accountId, model) is blocked by active cooldown or an already-running half-open probe.
     * When cooldown has just expired with consecutiveFailures > 0, allows ONE half-open probe at a time.
     */
    isBlocked(accountId, model, now = Date.now()) {
        const k = this.key(accountId, model);
        const wildcardKey = this.key(accountId, '*');
        const modelRec = this.cache.get(k);
        const wildRec = wildcardKey !== k ? this.cache.get(wildcardKey) : undefined;
        if (wildRec) {
            if (wildRec.cooldownUntil > now)
                return true;
            if (wildRec.consecutiveFailures > 0 && this.halfOpenInFlight.has(wildcardKey))
                return true;
        }
        if (modelRec) {
            if (modelRec.cooldownUntil > now)
                return true;
            if (modelRec.consecutiveFailures > 0 && this.halfOpenInFlight.has(k))
                return true;
        }
        return false;
    }
    /** Marks half-open probe started if this (accountId, model) or wildcard just emerged from cooldown */
    beginAttempt(accountId, model, now = Date.now()) {
        const k = this.key(accountId, model);
        const wildcardKey = this.key(accountId, '*');
        let marked = false;
        const rec = this.cache.get(k);
        if (rec && rec.consecutiveFailures > 0 && rec.cooldownUntil <= now) {
            this.halfOpenInFlight.add(k);
            marked = true;
        }
        const wildRec = wildcardKey !== k ? this.cache.get(wildcardKey) : undefined;
        if (wildRec && wildRec.consecutiveFailures > 0 && wildRec.cooldownUntil <= now) {
            this.halfOpenInFlight.add(wildcardKey);
            marked = true;
        }
        return marked;
    }
    /** Releases a half-open probe lock without recording either success or failure (e.g. client abort / 4xx / test) */
    cancelAttempt(accountId, model) {
        this.halfOpenInFlight.delete(this.key(accountId, model));
        this.halfOpenInFlight.delete(this.key(accountId, '*'));
    }
    /** Returns true if (accountId, model) or account wildcard suffered a 429 within the last 30 minutes */
    isIn429Sink(accountId, model, now = Date.now()) {
        return this.getLast429At(accountId, model, now) > 0;
    }
    /** Returns the most recent last429At timestamp within the 30m 429-sink window (0 if clean) */
    getLast429At(accountId, model, now = Date.now()) {
        const k = this.key(accountId, model);
        const wildcardKey = this.key(accountId, '*');
        const rec = this.cache.get(k);
        const mAt = rec?.last429At && now - rec.last429At < SINK_429_WINDOW_MS ? rec.last429At : 0;
        const wildRec = wildcardKey !== k ? this.cache.get(wildcardKey) : undefined;
        const wAt = wildRec?.last429At && now - wildRec.last429At < SINK_429_WINDOW_MS ? wildRec.last429At : 0;
        return Math.max(mAt, wAt);
    }
    /** Prunes expired cooldown records from memory and SQLite */
    pruneExpired(now = Date.now()) {
        const sinkCutoff = now - SINK_429_WINDOW_MS;
        const staleFailCutoff = now - 6 * 3600_000;
        for (const [k, rec] of this.cache.entries()) {
            const noRecent429 = !rec.last429At || rec.last429At < sinkCutoff;
            const staleFailed = rec.cooldownUntil > 0 && rec.cooldownUntil <= staleFailCutoff && noRecent429 && !this.halfOpenInFlight.has(k);
            if ((rec.cooldownUntil <= now && rec.consecutiveFailures === 0 && noRecent429) || staleFailed) {
                this.cache.delete(k);
                this.halfOpenInFlight.delete(k);
            }
        }
        const res = this.db
            .prepare('DELETE FROM account_model_cooldowns WHERE (cooldown_until <= ? AND consecutive_failures = 0 AND (last_429_at IS NULL OR last_429_at < ?)) OR (cooldown_until > 0 AND cooldown_until <= ? AND (last_429_at IS NULL OR last_429_at < ?))')
            .run(now, sinkCutoff, staleFailCutoff, sinkCutoff);
        return Number(res.changes);
    }
    /** Exponential backoff: 1m -> 5m -> 15m -> 60m (or custom floor cooldownMs) */
    recordFailure(accountId, model, opts = {}) {
        const now = Date.now();
        const normModel = normalizeModelKey(model);
        const k = this.key(accountId, normModel);
        const wk = this.key(accountId, '*');
        const wasWildHalfOpen = wk !== k && this.halfOpenInFlight.has(wk);
        this.halfOpenInFlight.delete(k);
        this.halfOpenInFlight.delete(wk);
        const isTransientConc = Boolean(opts.transientConcurrency);
        if (wasWildHalfOpen && !isTransientConc) {
            const wPrev = this.cache.get(wk);
            const reasonStr = String(opts.reason || '');
            const isModelQuotaLike = /免费额度|今日额度|当日额度|每日额度|额度已用完|额度用完|权益已用完|quota|daily|limit/i.test(reasonStr) ||
                (opts.cooldownMs != null && opts.cooldownMs > 5 * 60_000);
            // Never copy a long per-model quota cooldown (e.g. until midnight) onto the wildcard '*' account cooldown!
            if (!isModelQuotaLike && wPrev && wPrev.consecutiveFailures > 0) {
                const wFails = wPrev.consecutiveFailures + 1;
                const wStep = BACKOFF_STEPS_MS[Math.min(wFails - 1, BACKOFF_STEPS_MS.length - 1)];
                const wNext = {
                    ...wPrev,
                    cooldownUntil: now + wStep,
                    consecutiveFailures: wFails,
                    last429At: opts.is429 ? now : wPrev.last429At ?? null,
                    failedAt: now,
                    reason: opts.reason ?? wPrev.reason ?? null,
                };
                this.cache.set(wk, wNext);
                this.persist(wNext);
            }
        }
        const prev = this.cache.get(k);
        let failures;
        let durationMs;
        if (isTransientConc) {
            const stalePrev = !prev?.failedAt || (now - prev.failedAt > 60_000);
            failures = stalePrev ? 1 : (prev.consecutiveFailures ?? 0) + 1;
            const stepMs = CONCURRENCY_BACKOFF_STEPS_MS[Math.min(failures - 1, CONCURRENCY_BACKOFF_STEPS_MS.length - 1)];
            const baseMs = opts.cooldownMs != null ? opts.cooldownMs : stepMs;
            durationMs = Math.min(15_000, Math.max(1_500, failures > 1 ? Math.max(baseMs, stepMs) : baseMs));
        }
        else {
            failures = (prev?.consecutiveFailures ?? 0) + 1;
            const stepMs = BACKOFF_STEPS_MS[Math.min(failures - 1, BACKOFF_STEPS_MS.length - 1)];
            durationMs = opts.cooldownMs != null ? Math.max(opts.cooldownMs, failures > 1 ? stepMs : opts.cooldownMs) : stepMs;
        }
        // Add bounded jitter in production so concurrent 429 bursts don't unlock in lockstep (thundering herd)
        const applyJitter = process.env.NODE_ENV !== 'test' && !process.env.VITEST && !opts.noJitter;
        const jitterSpread = applyJitter ? Math.min(8_000, Math.round(durationMs * 0.12)) : 0;
        const jitteredDurationMs = jitterSpread > 0
            ? Math.max(1_000, durationMs + Math.round((Math.random() * 2 - 1) * jitterSpread))
            : durationMs;
        const retryAfterSpread = applyJitter && opts.retryAfterMs ? Math.floor(Math.random() * 1_200) : 0;
        const rec = {
            accountId,
            model: normModel,
            cooldownUntil: Math.max(now + jitteredDurationMs, prev?.cooldownUntil ?? 0, now + (opts.retryAfterMs || 0) + retryAfterSpread),
            consecutiveFailures: failures,
            last429At: isTransientConc ? (prev?.last429At ?? null) : (opts.is429 ? now : prev?.last429At ?? null),
            failedAt: now,
            reason: opts.reason ?? prev?.reason ?? null,
            transientConcurrency: isTransientConc,
        };
        this.cache.set(k, rec);
        this.persist(rec);
        return rec;
    }
    recordSuccess(accountId, model, acquiredAt) {
        const now = Date.now();
        const normModel = normalizeModelKey(model);
        const k = this.key(accountId, normModel);
        const wk = this.key(accountId, '*');
        this.halfOpenInFlight.delete(k);
        this.halfOpenInFlight.delete(wk);
        const resetOne = (cacheKey, dbModel) => {
            const prev = this.cache.get(cacheKey);
            if (!prev)
                return;
            // Do not let an earlier in-flight request wipe out a newer active cooldown (e.g. concurrent 429/daily quota hit)
            if (prev.cooldownUntil > now && acquiredAt && prev.failedAt && acquiredAt <= prev.failedAt) {
                return;
            }
            // Reset failure counter & active cooldown; keep last429At history intact for 30m sink only if still recent
            const next = {
                ...prev,
                cooldownUntil: 0,
                consecutiveFailures: 0,
                failedAt: 0,
                reason: null,
            };
            if (!next.last429At || now - next.last429At >= SINK_429_WINDOW_MS) {
                this.cache.delete(cacheKey);
                this.db
                    .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?')
                    .run(accountId, dbModel);
            }
            else {
                this.cache.set(cacheKey, next);
                this.persist(next);
            }
        };
        resetOne(k, normModel);
        if (wk !== k) {
            resetOne(wk, '*');
        }
    }
    /**
     * Clears ONLY wildcard ('*') and authentication-related cooldowns for an account,
     * preserving per-model quota/rate-limit cooldowns (e.g. daily model quota exhausted) across token refreshes!
     */
    clearAuthCooldowns(accountId) {
        let cleared = 0;
        const isQuotaReason = (reason) => /免费额度|今日额度|当日额度|每日额度|额度已用完|额度用完|权益已用完|超出频率|重置|quota|rate.?limit|too many requests|\b810000\b|\b6004\b|\b1005\b|\b1302\b/i.test(String(reason || ''));
        const isProxyReason = (reason) => /EGRESS_PROXY|代理不可达|代理连接|代理节点|proxy.*(unreachable|refused|timeout|missing|error)/i.test(String(reason || ''));
        const isAuthReason = (reason) => {
            const r = String(reason || '');
            if (!r)
                return false;
            if (isQuotaReason(r) || isProxyReason(r)) {
                return false;
            }
            return /\b401\b|token|jwt|auth|登录|过期|失效|unauthorized|invalid_grant/i.test(r);
        };
        const modelsToClear = new Set();
        for (const [k, rec] of this.cache.entries()) {
            if (rec.accountId !== accountId)
                continue;
            const clearWild = rec.model === '*' && !isProxyReason(rec.reason) && !isQuotaReason(rec.reason);
            if (clearWild || isAuthReason(rec.reason)) {
                modelsToClear.add(rec.model);
                this.cache.delete(k);
                this.halfOpenInFlight.delete(k);
            }
        }
        if (modelsToClear.size === 0) {
            return 0;
        }
        const stmt = this.db.prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?');
        for (const m of modelsToClear) {
            const res = stmt.run(accountId, m);
            cleared += Number(res.changes || 0);
        }
        return cleared;
    }
    clearProxyCooldowns(accountId) {
        let cleared = 0;
        const isProxyReason = (reason) => /EGRESS_PROXY|代理不可达|代理连接|代理节点|proxy.*(unreachable|refused|timeout|missing|error)/i.test(String(reason || ''));
        const modelsToClear = new Set();
        for (const [k, rec] of this.cache.entries()) {
            if (rec.accountId === accountId && isProxyReason(rec.reason)) {
                modelsToClear.add(rec.model);
                this.cache.delete(k);
                this.halfOpenInFlight.delete(k);
            }
        }
        if (modelsToClear.size === 0)
            return 0;
        const stmt = this.db.prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?');
        for (const m of modelsToClear) {
            const res = stmt.run(accountId, m);
            cleared += Number(res.changes || 0);
        }
        return cleared;
    }
    clearAccountCooldowns(accountId, model) {
        if (model && model.trim()) {
            const norm = normalizeModelKey(model);
            const k = this.key(accountId, norm);
            this.halfOpenInFlight.delete(k);
            this.cache.delete(k);
            const res = this.db
                .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?')
                .run(accountId, norm);
            return Number(res.changes);
        }
        for (const k of Array.from(this.cache.keys())) {
            if (k.startsWith(`${accountId}::`)) {
                this.cache.delete(k);
                this.halfOpenInFlight.delete(k);
            }
        }
        const res = this.db
            .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ?')
            .run(accountId);
        return Number(res.changes);
    }
    // A wildcard and a per-model lock must BOTH expire. Avoid scanning the entire pool per candidate.
    activeForModel(accountId, model, canonical, now = Date.now()) {
        let active = null;
        for (const name of ['*', model, canonical]) {
            if (!name) continue;
            const rec = this.cache.get(this.key(accountId, name));
            if (rec && rec.cooldownUntil > (active?.cooldownUntil ?? now)) active = rec;
        }
        return active;
    }
    listActiveForAccount(accountId, now = Date.now()) {
        const list = [];
        for (const rec of this.cache.values()) {
            if (rec.accountId === accountId && rec.cooldownUntil > now) {
                list.push(rec);
            }
        }
        return list.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    }
    listAllActive(now = Date.now()) {
        const map = {};
        for (const rec of this.cache.values()) {
            if (rec.cooldownUntil > now) {
                (map[rec.accountId] ??= []).push(rec);
            }
        }
        return map;
    }
}
