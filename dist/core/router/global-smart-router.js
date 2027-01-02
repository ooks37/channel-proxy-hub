import crypto from 'node:crypto';
import { buildSmoothWeightedOrder, getEffectiveNearestExpiryAt, getShortTermExpiringInfo, isAccountEligible, sortEligibleAccounts } from './account-selector.js';
import { customApiKeyReadyAt, hasCustomApiModelRules, resolveCustomApiMappedModel, matchCustomApiAccountModel, getCustomApiMatchTier, getCustomApiWeight, getCustomApiLatencyMs } from '../../channels/custom-api/index.js';
import { computeSafeInputBudget, ContextLimitLearner } from './context-window.js';
const MAX_WAITERS = 256;
const ADAPTIVE_CAP_IDLE_RESET_MS = 5 * 60_000;
const ADAPTIVE_CAP_RECOVERY_SUCCESSES = 8;
const ZCODE_PACING_NORMAL_MS = 650;
const ZCODE_PACING_ABORT_MS = 1500;
const ZCODE_REAL_STREAM_MIN_MS = 500;
const HEALTH_IDLE_DECAY_MS = 15 * 60_000;
const HEALTH_EWMA_ALPHA = 0.25;
const RATIO_CACHE_TTL_MS = 30_000;

function normalizeBucketModelKey(raw) {
    return String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
}

/**
 * Returns true ONLY when an account exposes explicit per-model quota buckets (e.g. ZCode Start Plan
 * separating "GLM-5.4" and "GLM-5.3-Flash"), has at least one bucket explicitly matching this model,
 * and has NO remaining positive balance across all non-expired buckets for this model.
 * Prevents routing GLM-5.4 to accounts that only have GLM-5.3-Flash left.
 */
export function hasDepletedModelBucket(account, upstreamModel, canonModel, now = Date.now()) {
    const pkgs = Array.isArray(account?.quotaDetail?.packages) ? account.quotaDetail.packages : [];
    if (pkgs.length === 0 || account?.quotaDetail?.unlimited)
        return false;
    const targets = new Set([normalizeBucketModelKey(upstreamModel), normalizeBucketModelKey(canonModel)].filter(Boolean));
    if (targets.size === 0)
        return false;
    let matchedBuckets = 0;
    let matchedPositive = false;
    for (const p of pkgs) {
        if (!p || typeof p !== 'object')
            continue;
        const nameKey = normalizeBucketModelKey(p.name);
        if (!nameKey || !targets.has(nameKey))
            continue;
        matchedBuckets++;
        const exp = typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt) ? p.expiresAt : null;
        if (exp !== null && exp <= now)
            continue;
        const rem = p.remain == null ? null : Number(p.remain);
        if (rem === null || (Number.isFinite(rem) && rem > 0)) {
            matchedPositive = true;
            break;
        }
    }
    return matchedBuckets > 0 && !matchedPositive;
}

function shortWindowMs(deps, fallbackDays = 15) {
    const d = Number(deps?.getGlobalSettings?.()?.shortExpiryDays);
    return (Number.isFinite(d) && d > 0 ? d : fallbackDays) * 86_400_000;
}
export class NoAvailableAccountError extends Error {
    statusCode;
    retryAfterSec;
    primaryChannelId;
    primaryUpstreamModel;
    constructor(message, statusCode = 503, meta = {}) {
        super(message);
        this.name = 'NoAvailableAccountError';
        this.statusCode = statusCode;
        this.retryAfterSec = meta.retryAfterSec;
        this.limitSource = meta.limitSource || 'router';
        this.primaryChannelId = meta.primaryChannelId;
        this.primaryUpstreamModel = meta.primaryUpstreamModel;
    }
}
export class GlobalSmartRouter {
    deps;
    inFlight = new Map();
    inFlightRequests = new Map();
    stickyMap = new Map();
    waiters = [];
    queueSeq = 0;
    queueStats = { admitted: 0, timedOut: 0, full: 0, cancelled: 0, peak: 0, waitedMs: 0 };
    activeLeases = new Set();
    _rrCounter = 0;
    routeCursors = new Map();
    channelCursors = new Map();
    accountHealth = new Map();
    _ratioCache = null;
    contextLimits = new ContextLimitLearner();
    adaptiveCaps = new Map();
    pacingUntil = new Map();
    pacingTimers = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    get rrCounter() {
        return this._rrCounter;
    }
    set rrCounter(v) {
        const n = Math.max(0, Math.floor(Number(v) || 0));
        this._rrCounter = n;
        if (n === 0) {
            this.routeCursors.clear();
            this.channelCursors.clear();
        }
    }
    nextRouteCursor(routeId) {
        const k = String(routeId || 'default');
        const cur = this.routeCursors.get(k) ?? 0;
        this.routeCursors.set(k, cur + 1);
        this._rrCounter++;
        return cur;
    }
    nextChannelCursor(channelId) {
        const k = String(channelId || 'default');
        const cur = this.channelCursors.get(k) ?? 0;
        this.channelCursors.set(k, cur + 1);
        this._rrCounter++;
        return cur;
    }
    getAccountWeight(account) {
        if (!account)
            return 10;
        if (account.channelId === 'custom-api')
            return getCustomApiWeight(account);
        const w = Number(account.weight ?? 10);
        return Number.isFinite(w) ? Math.min(100, Math.max(1, Math.round(w))) : 10;
    }
    recordAccountHealth(accountId, { success, latencyMs, ttftMs, rateLimited, now = Date.now() }) {
        if (!accountId)
            return;
        let st = this.accountHealth.get(accountId);
        if (!st || now - st.updatedAt >= HEALTH_IDLE_DECAY_MS) {
            st = {
                ewmaLatencyMs: null,
                ewmaTtftMs: null,
                okCount: 0,
                errCount: 0,
                rateLimitCount: 0,
                consecutiveErrors: 0,
                lastSuccessAt: null,
                lastErrorAt: null,
                updatedAt: now,
            };
        }
        st.updatedAt = now;
        if (success) {
            st.okCount++;
            st.consecutiveErrors = 0;
            st.lastSuccessAt = now;
            if (Number.isFinite(latencyMs) && latencyMs > 0) {
                st.ewmaLatencyMs = st.ewmaLatencyMs == null
                    ? Math.round(latencyMs)
                    : Math.round(st.ewmaLatencyMs * (1 - HEALTH_EWMA_ALPHA) + latencyMs * HEALTH_EWMA_ALPHA);
            }
            if (Number.isFinite(ttftMs) && ttftMs > 0) {
                st.ewmaTtftMs = st.ewmaTtftMs == null
                    ? Math.round(ttftMs)
                    : Math.round(st.ewmaTtftMs * (1 - HEALTH_EWMA_ALPHA) + ttftMs * HEALTH_EWMA_ALPHA);
            }
        }
        else {
            st.errCount++;
            st.consecutiveErrors++;
            st.lastErrorAt = now;
            if (rateLimited)
                st.rateLimitCount++;
        }
        if (st.okCount + st.errCount > 200) {
            st.okCount = Math.round(st.okCount * 0.5);
            st.errCount = Math.round(st.errCount * 0.5);
            st.rateLimitCount = Math.round(st.rateLimitCount * 0.5);
        }
        this.accountHealth.set(accountId, st);
    }
    getAccountHealth(accountId, now = Date.now()) {
        const st = this.accountHealth.get(accountId);
        if (!st || now - st.updatedAt >= HEALTH_IDLE_DECAY_MS) {
            return {
                ewmaLatencyMs: null,
                ewmaTtftMs: null,
                okCount: 0,
                errCount: 0,
                rateLimitCount: 0,
                consecutiveErrors: 0,
                recentSuccessRate: 1,
                lastSuccessAt: null,
                lastErrorAt: null,
            };
        }
        // Bayesian prior (3 virtual successes) prevents a single cold failure from crashing health to 0%
        const recentSuccessRate = (st.okCount + 3) / (st.okCount + st.errCount + 3);
        return {
            ewmaLatencyMs: st.ewmaLatencyMs,
            ewmaTtftMs: st.ewmaTtftMs,
            okCount: st.okCount,
            errCount: st.errCount,
            rateLimitCount: st.rateLimitCount,
            consecutiveErrors: st.consecutiveErrors,
            recentSuccessRate: Math.round(recentSuccessRate * 1000) / 1000,
            lastSuccessAt: st.lastSuccessAt,
            lastErrorAt: st.lastErrorAt,
        };
    }
    getAccountLatencyMs(account, now = Date.now()) {
        if (!account)
            return null;
        if (account.channelId === 'custom-api') {
            const cLat = getCustomApiLatencyMs(account.id);
            if (cLat != null && Number.isFinite(cLat))
                return cLat;
        }
        const h = this.getAccountHealth(account.id, now);
        return h.ewmaTtftMs ?? h.ewmaLatencyMs ?? null;
    }
    getCachedRatioSnapshot(now = Date.now()) {
        if (this._ratioCache && now - this._ratioCache.ts < RATIO_CACHE_TTL_MS) {
            return this._ratioCache.data;
        }
        try {
            const data = this.deps.getCreditTokenRatios?.() ?? null;
            this._ratioCache = { ts: now, data };
            return data;
        }
        catch {
            return null;
        }
    }
    estimateTargetCost(target, now = Date.now()) {
        const snap = this.getCachedRatioSnapshot(now);
        const chRatio = snap?.perChannel?.[target.channelId];
        const ov = snap?.overrides?.[target.channelId] || chRatio?.override || null;
        const mult = this.deps.resolveModelMultiplier?.(target.channelId, target.upstreamModel) ?? null;
        if (chRatio?.isFree || mult === 0) {
            return { tier: 0, cost: 0, label: '免费 (0)' };
        }
        const baseTpc = ov?.tokensPerCredit != null && Number(ov.tokensPerCredit) > 0
            ? Number(ov.tokensPerCredit)
            : (chRatio?.tokensPerCredit != null && Number(chRatio.tokensPerCredit) > 0 ? Number(chRatio.tokensPerCredit) : null);
        if (baseTpc != null) {
            const baseMult = chRatio?.dominantModelMultiplier != null && chRatio.dominantModelMultiplier > 0 ? Number(chRatio.dominantModelMultiplier) : 1;
            const scale = mult != null && mult > 0 ? mult / baseMult : 1;
            const cp1m = (1_000_000 / baseTpc) * scale;
            const price1K = ov?.pricePer1KCredits != null && Number.isFinite(Number(ov.pricePer1KCredits)) ? Number(ov.pricePer1KCredits) : null;
            if (price1K != null) {
                const rmb1M = (cp1m / 1000) * price1K;
                return { tier: 1, cost: rmb1M, label: `¥${rmb1M.toFixed(3)}/1M` };
            }
            if (chRatio?.billingKind === 'token_1to1') {
                return { tier: 2, cost: cp1m, label: '1:1 Token' };
            }
            return { tier: 2, cost: cp1m, label: `${cp1m.toFixed(1)}分/1M` };
        }
        return { tier: 3, cost: Number(target.priority || 100), label: '未标定' };
    }
    scoreSmartHealthCandidate(cand, now = Date.now()) {
        const h = this.getAccountHealth(cand.account.id, now);
        const effCap = this.getEffectiveMaxConcurrency(cand.account, now);
        const inFl = this.getInFlightCount(cand.account.id);
        const loadRatio = inFl / Math.max(1, effCap);
        const latMs = this.getAccountLatencyMs(cand.account, now);
        const weight = this.getAccountWeight(cand.account);
        let score = 100;
        score += h.recentSuccessRate * 45;
        if (cand.sunk) {
            const canon = this.canonicalModel(cand.target.channelId, cand.target.upstreamModel);
            const last429At = this.deps.cooldownRepo?.getLast429At
                ? Math.max(
                    this.deps.cooldownRepo.getLast429At(cand.account.id, canon, now),
                    canon !== cand.target.upstreamModel ? this.deps.cooldownRepo.getLast429At(cand.account.id, cand.target.upstreamModel, now) : 0
                )
                : 0;
            // Time-decayed 429 penalty: -50 right after 429, smoothly decaying to -20 near 30m window end
            const freshness = last429At > 0 ? Math.max(0, Math.min(1, 1 - (now - last429At) / (30 * 60_000))) : 0.7;
            score -= 20 + freshness * 30;
        }
        score -= Math.min(18, (h.rateLimitCount || 0) * 4);
        score -= Math.min(30, h.consecutiveErrors * 10);
        if (latMs != null && Number.isFinite(latMs)) {
            score -= Math.min(25, (latMs / 1000) * 1.4);
        }
        score -= loadRatio * 22;
        score -= Math.min(15, Math.max(0, (Number(cand.target.priority || 1) - 1) * 3));
        score += Math.min(10, Math.log2(Math.max(1, weight)) * 2.2);
        if (!cand.sunk && h.consecutiveErrors === 0 && cand.expInfo?.hasExpiring) {
            score += 8;
        }
        // Deprioritize accounts bound to a known-unhealthy proxy so healthy-proxy accounts always win first
        if (cand.account.proxyMode === 'bound' && cand.account.proxyId && this.deps.proxyRepo?.getById) {
            try {
                const boundPx = this.deps.proxyRepo.getById(cand.account.proxyId);
                if (boundPx && boundPx.probeOk === false) {
                    score -= 120;
                }
            }
            catch {
                // ignore proxy lookup failure
            }
        }
        return Math.round(score * 10) / 10;
    }
    registerInFlightRequest(entry) {
        const id = entry.id || `req-${entry.leaseId}`;
        this.inFlightRequests.set(id, {
            id,
            leaseId: entry.leaseId,
            channelId: entry.channelId,
            accountId: entry.accountId,
            accountName: entry.accountName,
            proxyLabel: entry.proxyLabel,
            model: entry.model,
            upstreamModel: entry.upstreamModel,
            routeSource: entry.routeSource,
            protocol: entry.protocol,
            startedAt: entry.startedAt ?? Date.now(),
            abort: entry.abort,
        });
        return id;
    }
    unregisterInFlightRequest(id) {
        this.inFlightRequests.delete(id);
    }
    listInFlightRequests() {
        const now = Date.now();
        const list = [];
        for (const r of this.inFlightRequests.values()) {
            list.push({
                id: r.id,
                leaseId: r.leaseId,
                channelId: r.channelId,
                accountId: r.accountId,
                accountName: r.accountName,
                proxyLabel: r.proxyLabel,
                model: r.model,
                upstreamModel: r.upstreamModel,
                routeSource: r.routeSource,
                protocol: r.protocol,
                startedAt: r.startedAt,
                elapsedMs: Math.max(0, now - r.startedAt),
            });
        }
        return list.sort((a, b) => a.startedAt - b.startedAt);
    }
    abortInFlightRequest(id) {
        const entry = this.inFlightRequests.get(id);
        if (!entry)
            return false;
        this.inFlightRequests.delete(id);
        try {
            entry.abort();
        }
        catch {
            // ignore
        }
        return true;
    }
    computeImplicitSessionKey(model, messages, topSystem, apiKeyId = null) {
        const gs = this.deps.getGlobalSettings?.() ?? {};
        let sysText = typeof topSystem === 'string'
            ? topSystem.slice(0, 2048)
            : topSystem
                ? JSON.stringify(topSystem).slice(0, 2048)
                : '';
        let firstUser = '';
        if (Array.isArray(messages)) {
            for (const m of messages) {
                if (!m || typeof m !== 'object')
                    continue;
                const obj = m;
                const role = String(obj.role || '');
                const text = typeof obj.content === 'string' ? obj.content : JSON.stringify(obj.content ?? '');
                if ((role === 'system' || role === 'developer') && !sysText) {
                    sysText = text.slice(0, 2048);
                }
                else if (role === 'user' && !firstUser) {
                    firstUser = text.slice(0, 1024);
                    break;
                }
            }
        }
        if (!sysText && !firstUser)
            return undefined;
        const scopePart = gs.stickyScopeByApiKey !== false && apiKeyId ? String(apiKeyId) : '';
        return crypto
            .createHash('sha256')
            .update(`${model.toLowerCase()}|${scopePart}|${sysText}|${firstUser}`)
            .digest('hex')
            .slice(0, 24);
    }
    getInFlightCount(accountId) {
        return this.inFlight.get(accountId) ?? 0;
    }
    getEffectiveMaxConcurrency(account, now = Date.now()) {
        const configured = Math.max(1, account?.maxConcurrency || 2);
        if (configured <= 1)
            return 1;
        const entry = this.adaptiveCaps.get(account.id);
        if (!entry)
            return configured;
        if (now - entry.updatedAt >= ADAPTIVE_CAP_IDLE_RESET_MS) {
            this.adaptiveCaps.delete(account.id);
            return configured;
        }
        return Math.max(1, Math.min(configured, entry.cap));
    }
    recordAdaptiveConcurrencyHit(account, prevInFlight, now = Date.now()) {
        const configured = Math.max(1, account?.maxConcurrency || 2);
        if (configured <= 1)
            return;
        const curCap = this.getEffectiveMaxConcurrency(account, now);
        const nextCap = Math.max(1, Math.min(curCap - 1, Math.max(1, prevInFlight - 1)));
        if (nextCap < configured) {
            this.adaptiveCaps.set(account.id, { cap: nextCap, successes: 0, updatedAt: now });
        }
    }
    recordAdaptiveConcurrencySuccess(account, now = Date.now()) {
        const entry = this.adaptiveCaps.get(account.id);
        if (!entry)
            return;
        const configured = Math.max(1, account?.maxConcurrency || 2);
        entry.successes = (entry.successes || 0) + 1;
        entry.updatedAt = now;
        if (entry.successes >= ADAPTIVE_CAP_RECOVERY_SUCCESSES) {
            entry.cap += 1;
            entry.successes = 0;
            if (entry.cap >= configured) {
                this.adaptiveCaps.delete(account.id);
            }
        }
    }
    getPacingUnlockAt(accountId, now = Date.now()) {
        const until = this.pacingUntil.get(accountId) ?? 0;
        if (until <= now) {
            if (until > 0)
                this.pacingUntil.delete(accountId);
            return 0;
        }
        return until;
    }
    schedulePostReleasePacing(accountId, channelId, delayMs) {
        const ms = Math.max(0, Math.round(delayMs));
        if (ms <= 0)
            return;
        const until = Date.now() + ms;
        const prevUntil = this.pacingUntil.get(accountId) ?? 0;
        if (until <= prevUntil)
            return;
        this.pacingUntil.set(accountId, until);
        const prevTimer = this.pacingTimers.get(accountId);
        if (prevTimer)
            clearTimeout(prevTimer);
        const t = setTimeout(() => {
            this.pacingTimers.delete(accountId);
            if ((this.pacingUntil.get(accountId) ?? 0) <= Date.now()) {
                this.pacingUntil.delete(accountId);
            }
            this.wakeOneWaiter(channelId, accountId);
        }, ms + 15);
        t.unref?.();
        this.pacingTimers.set(accountId, t);
    }
    wakeOneWaiter(channelId, accountId) {
        if (this.waiters.length === 0)
            return;
        const matchIdx = this.waiters.findIndex(w => (!w.channelIds?.size || w.channelIds.has(channelId)) &&
            (!accountId || !w.accepts || w.accepts(channelId, accountId)));
        if (matchIdx >= 0) {
            const [w] = this.waiters.splice(matchIdx, 1);
            if (w) {
                clearTimeout(w.timer);
                w.cleanup?.();
                w.resolve();
            }
        }
    }
    listStickySessions() {
        const now = Date.now();
        const out = [];
        for (const [stickyKey, v] of this.stickyMap.entries()) {
            if (v.expiresAt <= now) {
                this.stickyMap.delete(stickyKey);
            }
            else {
                out.push({ stickyKey, ...v });
            }
        }
        return out.sort((a, b) => a.expiresAt - b.expiresAt);
    }
    deleteStickySession(stickyKey) {
        return this.stickyMap.delete(String(stickyKey || ''));
    }
    clearStickySessions() {
        const count = this.stickyMap.size;
        this.stickyMap.clear();
        return count;
    }
    clearStickyForRoute(routeOrModels) {
        const names = [];
        if (typeof routeOrModels === 'string') {
            names.push(routeOrModels);
        }
        else if (routeOrModels && typeof routeOrModels === 'object') {
            if (routeOrModels.unifiedModel)
                names.push(routeOrModels.unifiedModel);
            if (Array.isArray(routeOrModels.aliases))
                names.push(...routeOrModels.aliases);
        }
        const prefixes = Array.from(new Set(names.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean)))
            .flatMap((n) => [`global:${n}::`, `global:${n}:key=`, `global:${n}:ctx=`]);
        if (prefixes.length === 0)
            return 0;
        let removed = 0;
        for (const stickyKey of Array.from(this.stickyMap.keys())) {
            const lowerKey = String(stickyKey || '').toLowerCase();
            if (prefixes.some((p) => lowerKey.startsWith(p))) {
                this.stickyMap.delete(stickyKey);
                removed++;
            }
        }
        return removed;
    }
    getRuntimeSnapshot() {
        const now = Date.now();
        for (const [k, v] of this.stickyMap.entries()) {
            if (v.expiresAt <= now)
                this.stickyMap.delete(k);
        }
        const mapObj = {};
        for (const [accId, cnt] of this.inFlight.entries()) {
            if (cnt > 0)
                mapObj[accId] = cnt;
        }
        return {
            inFlightByAccount: mapObj,
            activeStickySessions: this.stickyMap.size,
            queuedRequests: this.waiters.length,
            maxWaiters: MAX_WAITERS,
            queueStats: { ...this.queueStats, oldestMs: this.waiters.length ? Math.max(0, now - this.waiters[0].ticket.startedAt) : 0 },
        };
    }
    canonicalModel(channelId, upstreamModel) {
        const raw = String(upstreamModel || '').trim();
        if (!raw)
            return '*';
        const resolved = this.deps.resolveCanonicalModel?.(channelId, raw);
        return resolved ? String(resolved).trim() : raw;
    }
    isModelBlockedByCooldown(acc, upstreamModel, now) {
        if (!this.deps.cooldownRepo)
            return false;
        const canon = this.canonicalModel(acc.channelId, upstreamModel);
        if (this.deps.cooldownRepo.isBlocked(acc.id, canon, now))
            return true;
        if (canon !== upstreamModel && this.deps.cooldownRepo.isBlocked(acc.id, upstreamModel, now))
            return true;
        return false;
    }
    accountsForTarget(target) {
        const accounts = this.deps.listChannelAccounts(target.channelId);
        const pin = String(target.accountId || '').trim();
        if (pin) return accounts.filter(a => a.id === pin);
        if (target.channelId !== 'custom-api' || !target.upstreamModel || accounts.length < 2) return accounts;
        return accounts.filter(hasCustomApiModelRules);
    }
    isTargetModelEnabled(channelId, upstreamModel) {
        if (!upstreamModel || !this.deps.isModelEnabled)
            return true;
        return this.deps.isModelEnabled(channelId, upstreamModel) !== false;
    }
    // Discovery and failover include queued candidates, but must never auto-disable an account.
    isAvailableForModel(acc, upstreamModel, now, excludeAccountIds, dispatch = false) {
        if (!acc || !this.isTargetModelEnabled(acc.channelId, upstreamModel)) return false;
        if (this.deps.isChannelPaused?.(acc.channelId)) return false;
        const busy = dispatch ? this.getInFlightCount(acc.id) : 0;
        if (!isAccountEligible(acc, busy, now, excludeAccountIds)) return false;
        if (dispatch && (busy >= this.getEffectiveMaxConcurrency(acc, now) || this.getPacingUnlockAt(acc.id, now) > now))
            return false;
        if (acc.channelId === 'custom-api' && (!matchCustomApiAccountModel(acc, upstreamModel) || customApiKeyReadyAt(acc, upstreamModel, now) > now)) return false;
        const canon = this.canonicalModel(acc.channelId, upstreamModel);
        if (hasDepletedModelBucket(acc, upstreamModel, canon, now) || this.isModelBlockedByCooldown(acc, upstreamModel, now))
            return false;
        return !this.deps.accountLimiter?.evaluate(acc, dispatch, now, canon)?.limited;
    }
    isEligibleForModel(acc, upstreamModel, now, excludeAccountIds) {
        return this.isAvailableForModel(acc, upstreamModel, now, excludeAccountIds, true);
    }
    /** Returns true ONLY when the sticky account is healthy/enabled/unblocked and merely saturated at maxConcurrency */
    isStickyBusyOnly(acc, upstreamModel, now, excludeAccountIds) {
        if (!acc || !acc.enabled)
            return false;
        if (this.deps.isChannelPaused?.(acc.channelId))
            return false;
        if (!this.isTargetModelEnabled(acc.channelId, upstreamModel))
            return false;
        if (excludeAccountIds?.has(acc.id))
            return false;
        if (acc.channelId === 'custom-api' && (!matchCustomApiAccountModel(acc, upstreamModel) || customApiKeyReadyAt(acc, upstreamModel, now) > now))
            return false;
        if (acc.cooldownUntil && acc.cooldownUntil > now)
            return false;
        if (this.isModelBlockedByCooldown(acc, upstreamModel, now))
            return false;
        if (acc.remainCredits !== null && acc.remainCredits <= 0 && !acc.quotaDetail?.unlimited)
            return false;
        const canon = this.canonicalModel(acc.channelId, upstreamModel);
        if (hasDepletedModelBucket(acc, upstreamModel, canon, now))
            return false;
        if (this.deps.accountLimiter?.evaluate(acc, false, now, canon)?.limited)
            return false;
        return this.getInFlightCount(acc.id) >= this.getEffectiveMaxConcurrency(acc, now) || this.getPacingUnlockAt(acc.id, now) > now;
    }
    /** Deprioritizes accounts that hit 429 within the past 30 minutes (30m 429-Sink) below clean accounts, ordering sunk accounts oldest-429 first */
    apply429SinkSort(accounts, upstreamModel, now) {
        if (!this.deps.cooldownRepo || accounts.length <= 1)
            return accounts;
        const clean = [];
        const sunk = [];
        for (const acc of accounts) {
            const canon = this.canonicalModel(acc.channelId, upstreamModel);
            const last429At = this.deps.cooldownRepo.getLast429At
                ? Math.max(
                    this.deps.cooldownRepo.getLast429At(acc.id, canon, now),
                    canon !== upstreamModel ? this.deps.cooldownRepo.getLast429At(acc.id, upstreamModel, now) : 0
                )
                : (this.deps.cooldownRepo.isIn429Sink(acc.id, canon, now) ||
                    (canon !== upstreamModel && this.deps.cooldownRepo.isIn429Sink(acc.id, upstreamModel, now)) ? now : 0);
            if (last429At > 0) {
                sunk.push({ acc, last429At });
            }
            else {
                clean.push(acc);
            }
        }
        if (sunk.length > 1) {
            sunk.sort((a, b) => a.last429At - b.last429At);
        }
        return sunk.length > 0 ? [...clean, ...sunk.map((x) => x.acc)] : accounts;
    }
    async acquireChannelLease(channelId, upstreamModel, options = {}) {
        const directStrat = options.strategy || 'expiry-first';
        const syntheticRoute = {
            id: `direct-${channelId}`,
            unifiedModel: upstreamModel,
            displayName: upstreamModel,
            aliases: [],
            strategy: directStrat === 'balance-first'
                ? 'balance-first'
                : (directStrat === 'round-robin' || directStrat === 'weighted-rr')
                    ? 'weighted-rr'
                    : 'channel-then-expiry',
            stickyTtlSec: options.stickyTtlSec ?? 1800,
            queueTimeoutMs: options.queueTimeoutMs ?? 3000,
            enabled: true,
            targets: [{ channelId, upstreamModel, priority: 1, enabled: true }],
            createdAt: 0,
            updatedAt: 0,
        };
        return this.acquireForRoute(syntheticRoute, {
            sessionKey: options.sessionKey,
            messages: options.messages,
            system: options.system,
            apiKeyId: options.apiKeyId,
            excludeAccountIds: options.excludeAccountIds,
            queueTimeoutMsOverride: options.queueTimeoutMsOverride,
            signal: options.signal,
        }, `channel:${channelId}:${upstreamModel}`, directStrat);
    }
    getTargetMaxContextTokens(target) {
        if (!target) return null;
        const explicit = Number(target.maxContextTokens || 0);
        if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
        const learned = this.contextLimits.getLearnedLimit(target.channelId, target.channelId === 'custom-api' ? target.upstreamModel : this.canonicalModel(target.channelId, target.upstreamModel), target.accountId || '');
        const catalog = this.deps.resolveModelContextLimit?.(target.channelId, target.upstreamModel) ?? null;
        if (learned && catalog) return Math.min(learned, catalog);
        return learned || catalog || null;
    }
    recordContextOverflow(channelId, upstreamModel, estInputTokens, errText = '', accountId = '') {
        return this.contextLimits.recordOverflow(channelId, channelId === 'custom-api' || !upstreamModel ? upstreamModel : this.canonicalModel(channelId, upstreamModel), estInputTokens, errText, accountId);
    }
    listLearnedContextLimits() {
        return this.contextLimits.listAll();
    }
    clearLearnedContextLimits() {
        const count = this.contextLimits.listAll().length;
        this.contextLimits.clear();
        return count;
    }
    /**
     * Context-window tiering & Best-Fit Low-Context-First ordering:
     * 1. Exclude targets whose safeCap < estTokens (overflowed).
     * 2. Among fitting targets, if context windows are visibly tiered (max >= min * 1.4),
     *    prioritize smaller-context targets first so short/low-context turns consume low-context
     *    channels first and preserve large-context (e.g. 1M) channels for long turns!
     *    Targets within 1.25x of each other (e.g. 1000K vs 1048K) stay in the same tier and
     *    keep their configured priority order.
     */
    _applyContextTiering(enabledTargets, estTokens, reqMaxOut, unifiedModel) {
        let activeTargets = enabledTargets;
        let stickyScope = `global:${unifiedModel}`;
        let mode = 'normal';
        const overflowed = [];
        let promotedLowContext = false;

        if (enabledTargets.length > 0) {
            const fitting = [];
            for (const t of enabledTargets) {
                const maxCtx = this.getTargetMaxContextTokens(t);
                const safeCap = maxCtx ? computeSafeInputBudget(maxCtx, reqMaxOut) : null;
                if (estTokens > 0 && safeCap !== null && estTokens > safeCap) {
                    overflowed.push({ target: t, maxContextTokens: maxCtx, safeCap });
                } else {
                    fitting.push({ target: t, maxContextTokens: maxCtx || 0, safeCap });
                }
            }
            if (fitting.length > 0) {
                const knownCaps = fitting.map((f) => f.maxContextTokens).filter((v) => v > 0);
                const minCap = knownCaps.length > 0 ? Math.min(...knownCaps) : 0;
                const maxCap = knownCaps.length > 0 ? Math.max(...knownCaps) : 0;
                const hasTiers = knownCaps.length >= 2 && minCap > 0 && maxCap >= 400_000 && maxCap >= minCap * 1.8;

                if (hasTiers) {
                    // Bucket into ascending context tiers (ratio > 1.25 starts a new tier)
                    const sortedCaps = [...new Set(knownCaps)].sort((a, b) => a - b);
                    const tierAnchors = [sortedCaps[0]];
                    for (const c of sortedCaps.slice(1)) {
                        if (c >= tierAnchors[tierAnchors.length - 1] * 1.25) tierAnchors.push(c);
                    }
                    const tierOf = (cap) => {
                        if (!cap || cap <= 0) return tierAnchors.length; // unknown cap treated as largest/fallback
                        let idx = 0;
                        for (let i = 0; i < tierAnchors.length; i++) {
                            if (cap >= tierAnchors[i] * 0.85) idx = i;
                        }
                        return idx;
                    };
                    const ranked = [...fitting].sort((a, b) => {
                        const ta = tierOf(a.maxContextTokens);
                        const tb = tierOf(b.maxContextTokens);
                        if (ta !== tb) return ta - tb;
                        return Number(a.target.priority ?? 999) - Number(b.target.priority ?? 999);
                    });
                    activeTargets = ranked.map((x, idx) => ({ ...x.target, priority: idx + 1 }));
                    promotedLowContext = true;
                } else {
                    activeTargets = fitting.map((f) => f.target);
                }

                if (overflowed.length > 0) {
                    stickyScope = `global:${unifiedModel}:ctx=long`;
                    mode = 'overflow-long';
                } else if (promotedLowContext) {
                    stickyScope = `global:${unifiedModel}:ctx=short`;
                    mode = 'best-fit-short';
                }
            } else if (overflowed.length > 0) {
                // Estimates are advisory; if nothing fits, let the largest provider decide.
                activeTargets = [...overflowed]
                    .sort((a, b) => (b.maxContextTokens || 0) - (a.maxContextTokens || 0))
                    .map((o, idx) => ({ ...o.target, priority: idx + 1 }));
                stickyScope = `global:${unifiedModel}:ctx=long`;
                mode = 'largest-fallback';
            }
        }
        return { activeTargets, stickyScope, mode, overflowed, promotedLowContext };
    }
    async acquireRouteLease(requestedModel, context = {}) {
        let route = this.deps.findRoute(requestedModel);
        if (!route) {
            const anyRoute = this.deps.findAnyRoute?.(requestedModel);
            if (anyRoute && anyRoute.enabled === false) {
                throw new NoAvailableAccountError(`全局路由 "${anyRoute.unifiedModel}" 当前已停用，请在「全局路由」启用后再调用`, 404);
            }
        }
        if (!route && context.fallbackTargets && context.fallbackTargets.length > 0) {
            route = {
                id: `auto-${requestedModel}`,
                unifiedModel: requestedModel,
                displayName: requestedModel,
                aliases: [],
                strategy: context.fallbackDefaults?.strategy ?? 'channel-then-expiry',
                stickyTtlSec: context.fallbackDefaults?.stickyTtlSec ?? 1800,
                queueTimeoutMs: context.fallbackDefaults?.queueTimeoutMs ?? 15000,
                enabled: true,
                targets: context.fallbackTargets,
                createdAt: 0,
                updatedAt: 0,
            };
        }
        if (!route) {
            throw new NoAvailableAccountError(`全局路由未找到模型 "${requestedModel}"，请在「全局路由」配置规则或在对应反代专区启用该模型`, 404);
        }
        const originalRoute = route;
        if (context.allowedChannels && context.allowedChannels.size > 0) {
            const scopedTargets = route.targets.filter((t) => context.allowedChannels.has(t.channelId));
            if (scopedTargets.length === 0) {
                throw new NoAvailableAccountError(`当前 API Key 未授权访问模型 "${requestedModel}" 所属的反代专区`, 403);
            }
            route = { ...route, targets: scopedTargets };
        }
        const estTokens = Number(context.estimatedInputTokens || 0);
        const reqMaxOut = Number(context.requestedMaxOutputTokens || 4096);
        const enabledNow = route.targets.filter((t) => t.enabled && this.isTargetModelEnabled(t.channelId, t.upstreamModel));
        const tiered = this._applyContextTiering(enabledNow, estTokens, reqMaxOut, route.unifiedModel);
        let stickyScope = tiered.stickyScope;
        let contextRouting = null;
        if (tiered.mode !== 'normal') {
            route = { ...route, targets: tiered.activeTargets };
            contextRouting = {
                estimatedInputTokens: estTokens,
                skippedCount: tiered.mode === 'largest-fallback' ? 0 : tiered.overflowed.length,
                skippedTargets: tiered.mode === 'largest-fallback' ? [] : tiered.overflowed.map((o) => ({
                    channelId: o.target.channelId,
                    upstreamModel: o.target.upstreamModel,
                    maxContextTokens: o.maxContextTokens,
                })),
                mode: tiered.mode,
                promotedLowContext: tiered.promotedLowContext,
            };
        }
        try {
            const lease = await this.acquireForRoute(route, context, stickyScope);
            if (contextRouting && lease) {
                lease.contextRouting = contextRouting;
            }
            return lease;
        }
        catch (err) {
            if (err instanceof NoAvailableAccountError &&
                err.statusCode !== 499 &&
                Array.isArray(context.emergencyFallbackTargets) &&
                context.emergencyFallbackTargets.length > 0) {
                let fbTargets = context.emergencyFallbackTargets.filter((t) => t.enabled &&
                    (!context.allowedChannels || context.allowedChannels.size === 0 || context.allowedChannels.has(t.channelId)) &&
                    this.isTargetModelEnabled(t.channelId, t.upstreamModel));
                if (fbTargets.length > 0) {
                    const fbTiered = this._applyContextTiering(fbTargets, estTokens, reqMaxOut, `${originalRoute.unifiedModel}:autofb`);
                    const fbRoute = {
                        id: `autofb-${originalRoute.id || requestedModel}`,
                        unifiedModel: originalRoute.unifiedModel,
                        displayName: originalRoute.displayName || requestedModel,
                        aliases: originalRoute.aliases || [],
                        strategy: originalRoute.strategy === 'smart-health' || originalRoute.strategy === 'cost-first'
                            ? originalRoute.strategy
                            : 'smart-health',
                        stickyTtlSec: Math.min(300, Number(originalRoute.stickyTtlSec ?? 300)),
                        queueTimeoutMs: Math.min(2500, Number(originalRoute.queueTimeoutMs ?? 2500)),
                        enabled: true,
                        targets: fbTiered.mode !== 'normal' ? fbTiered.activeTargets : fbTargets,
                        createdAt: 0,
                        updatedAt: 0,
                    };
                    try {
                        const fbLease = await this.acquireForRoute(fbRoute, {
                            ...context,
                            queueTimeoutMsOverride: Math.min(2500, context.queueTimeoutMsOverride ?? 2500),
                        }, fbTiered.stickyScope);
                        if (fbLease) {
                            fbLease.autoCrossChannelFallback = true;
                            if (fbTiered.mode !== 'normal') {
                                fbLease.contextRouting = {
                                    estimatedInputTokens: estTokens,
                                    skippedCount: fbTiered.mode === 'largest-fallback' ? 0 : fbTiered.overflowed.length,
                                    skippedTargets: fbTiered.mode === 'largest-fallback' ? [] : fbTiered.overflowed.map((o) => ({
                                        channelId: o.target.channelId,
                                        upstreamModel: o.target.upstreamModel,
                                        maxContextTokens: o.maxContextTokens,
                                    })),
                                    mode: fbTiered.mode,
                                    promotedLowContext: fbTiered.promotedLowContext,
                                };
                            }
                            return fbLease;
                        }
                    }
                    catch {
                        // Fall through and throw the primary route's diagnostic error
                    }
                }
            }
            throw err;
        }
    }
    acquirePinnedLease(channelId, upstreamModel, accountId) {
        const acc = this.deps.listChannelAccounts(channelId).find((a) => a.id === accountId);
        if (!acc) {
            throw new NoAvailableAccountError(`指定的测试账号 (${accountId}) 不存在于专区 ${channelId}`, 404);
        }
        const syntheticRoute = {
            id: `test-${channelId}`,
            unifiedModel: upstreamModel,
            displayName: upstreamModel,
            aliases: [],
            strategy: 'channel-then-expiry',
            stickyTtlSec: 0,
            queueTimeoutMs: 0,
            enabled: true,
            targets: [{ channelId, upstreamModel, priority: 1, enabled: true }],
            createdAt: 0,
            updatedAt: 0,
        };
        return this.reserveSlot(syntheticRoute, `test:${channelId}:${upstreamModel}`, syntheticRoute.targets[0], acc, false, undefined, false, true);
    }
    matchedCooldown(accountId, model, canon, now) {
        const repo = this.deps.cooldownRepo;
        if (repo?.activeForModel) return repo.activeForModel(accountId, model, canon, now);
        const names = ['*', model.toLowerCase(), canon.toLowerCase()];
        return repo?.listActiveForAccount?.(accountId, now)?.reduce((best, rec) =>
            names.includes(String(rec.model).toLowerCase()) && rec.cooldownUntil > (best?.cooldownUntil ?? now) ? rec : best, null);
    }
    hasPotentiallyRecoverableAccount(route, excludeAccountIds, deadline, now = Date.now()) {
        const enabledTargets = route.targets.filter((t) => t.enabled);
        for (const t of enabledTargets) {
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel))
                continue;
            if (this.deps.isChannelPaused?.(t.channelId))
                continue;
            for (const acc of this.accountsForTarget(t)) {
                if (!acc.enabled || excludeAccountIds?.has(acc.id))
                    continue;
                if (t.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, t.upstreamModel))
                    continue;
                if (acc.remainCredits !== null && acc.remainCredits <= 0 && !acc.quotaDetail?.unlimited)
                    continue;
                const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                if (hasDepletedModelBucket(acc, t.upstreamModel, canon, now))
                    continue;
                const limit = this.deps.accountLimiter?.evaluate(acc, false, now, canon);
                if (limit?.temporary) return true;
                if (limit?.limited) continue;
                const matchedCooldown = this.matchedCooldown(acc.id, t.upstreamModel, canon, now);
                const pacingUnlock = this.getPacingUnlockAt(acc.id, now);
                const keyReady = t.channelId === 'custom-api' ? customApiKeyReadyAt(acc, t.upstreamModel, now) : 0;
                const blockUntil = Math.max(acc.cooldownUntil || 0, matchedCooldown?.cooldownUntil || 0, pacingUnlock, keyReady);
                if (blockUntil > now) {
                    if (blockUntil <= deadline)
                        return true;
                    continue;
                }
                // Account is currently busy (in-flight saturated) or sticky-waiting -> can become free!
                if (this.getInFlightCount(acc.id) >= this.getEffectiveMaxConcurrency(acc, now)) {
                    return true;
                }
                // Or half-open probe is currently in flight and may complete before deadline
                if (this.isModelBlockedByCooldown(acc, t.upstreamModel, now)) {
                    return true;
                }
            }
        }
        return false;
    }
    getEarliestShortCooldownUnlock(route, excludeAccountIds, maxCooldownWindowMs, now = Date.now()) {
        let earliest = null;
        const enabledTargets = route.targets.filter((t) => t.enabled);
        for (const t of enabledTargets) {
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel))
                continue;
            if (this.deps.isChannelPaused?.(t.channelId))
                continue;
            for (const acc of this.accountsForTarget(t)) {
                if (!acc.enabled || excludeAccountIds?.has(acc.id))
                    continue;
                if (t.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, t.upstreamModel))
                    continue;
                if (acc.remainCredits !== null && acc.remainCredits <= 0 && !acc.quotaDetail?.unlimited)
                    continue;
                const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                if (hasDepletedModelBucket(acc, t.upstreamModel, canon, now))
                    continue;
                if (this.deps.accountLimiter?.evaluate(acc, false, now, canon)?.limited)
                    continue;
                const matchedCooldown = this.matchedCooldown(acc.id, t.upstreamModel, canon, now);
                const pacingUnlock = this.getPacingUnlockAt(acc.id, now);
                const keyReady = t.channelId === 'custom-api' ? customApiKeyReadyAt(acc, t.upstreamModel, now) : 0;
                const blockUntil = Math.max(acc.cooldownUntil || 0, matchedCooldown?.cooldownUntil || 0, pacingUnlock, keyReady);
                if (blockUntil > now && blockUntil - now <= maxCooldownWindowMs) {
                    if (earliest === null || blockUntil < earliest) {
                        earliest = blockUntil;
                    }
                }
            }
        }
        return earliest;
    }
    async acquireForRoute(route, context, stickyScope, directInnerStrategy) {
        const gs = this.deps.getGlobalSettings?.() ?? {};
        const stickyEnabled = gs.stickyEnabled !== false;
        const effectiveRoute = stickyEnabled ? route : { ...route, stickyTtlSec: 0 };
        const effectiveStickyScope = gs.stickyScopeByApiKey !== false && context.apiKeyId
            ? `${stickyScope}:key=${context.apiKeyId}`
            : stickyScope;
        const explicitKey = context.sessionKey?.trim();
        const sessionKey = !stickyEnabled || effectiveRoute.stickyTtlSec <= 0
            ? undefined
            : explicitKey ||
                (gs.stickyMode === 'header-only'
                    ? undefined
                    : this.computeImplicitSessionKey(effectiveRoute.unifiedModel, context.messages, context.system, context.apiKeyId));
        const waitMs = context.queueTimeoutMsOverride !== undefined
            ? context.queueTimeoutMsOverride
            : effectiveRoute.queueTimeoutMs;
        const startedAt = Date.now();
        let deadline = startedAt + Math.max(0, waitMs);
        const shortCooldownCapMs = waitMs > 0 ? Math.max(waitMs, 15_000) : 0;
        const stickyWaitMs = context.queueTimeoutMsOverride === 0
            ? 0
            : Math.min(Math.max(0, waitMs), Math.max(0, Math.min(10_000, Number(gs.stickyBusyWaitMs ?? 1500))));
        const stickyWaitDeadline = startedAt + stickyWaitMs;
        const preserveStickyOnOverflow = gs.stickyPreserveOnOverflow !== false;
        let ticket;
        const accepts = (channelId, accountId) => !context.excludeAccountIds?.has(accountId) && effectiveRoute.targets.some(t =>
            t.enabled && t.channelId === channelId && (!t.accountId || t.accountId === accountId));
        while (true) {
            if (context.signal?.aborted) {
                if (ticket) this.queueStats.cancelled++;
                throw new NoAvailableAccountError('请求在排队等待槽位期间已取消', 499);
            }
            const nowLoop = Date.now();
            const allowStickyOverflow = nowLoop >= stickyWaitDeadline;
            const lease = this.tryAcquireSync(effectiveRoute, effectiveStickyScope, sessionKey, context.excludeAccountIds, directInnerStrategy, {
                allowStickyOverflow,
                preserveStickyOnOverflow,
            });
            if (lease) {
                if (ticket) {
                    this.queueStats.admitted++;
                    this.queueStats.waitedMs += Date.now() - startedAt;
                }
                return lease;
            }
            let recoverable = this.hasPotentiallyRecoverableAccount(effectiveRoute, context.excludeAccountIds, deadline, nowLoop);
            if (shortCooldownCapMs > 0 && !recoverable) {
                const maxShortDeadline = startedAt + shortCooldownCapMs;
                const budgetLeft = maxShortDeadline - nowLoop;
                if (budgetLeft > 200) {
                    const earliestShort = this.getEarliestShortCooldownUnlock(effectiveRoute, context.excludeAccountIds, Math.min(10_500, budgetLeft), nowLoop);
                    if (earliestShort !== null) {
                        const nextDeadline = Math.max(deadline, Math.min(maxShortDeadline, earliestShort + 300));
                        if (nextDeadline > deadline) {
                            deadline = nextDeadline;
                            recoverable = this.hasPotentiallyRecoverableAccount(effectiveRoute, context.excludeAccountIds, deadline, nowLoop);
                        }
                    }
                }
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0 || !recoverable) {
                if (ticket && remaining <= 0) this.queueStats.timedOut++;
                const diag = this.diagnoseUnavailableRoute(effectiveRoute, context.excludeAccountIds);
                throw new NoAvailableAccountError(diag.message, 429, {
                    limitSource: ticket && remaining <= 0 ? 'queue-timeout' : diag.limitSource,
                    retryAfterSec: diag.retryAfterSec,
                    primaryChannelId: diag.primaryChannelId,
                    primaryUpstreamModel: diag.primaryUpstreamModel,
                });
            }
            ticket ??= { order: ++this.queueSeq, startedAt, channels: new Set(effectiveRoute.targets.filter(t => t.enabled).map(t => t.channelId)) };
            // releaseLease immediately wakes a waiter via wakeOneWaiter(); use jittered 600ms fallback poll to avoid lockstep thundering herd
            const fallbackPollMs = 600 + Math.floor(Math.random() * 120);
            const waitStep = !allowStickyOverflow && stickyWaitDeadline > nowLoop
                ? Math.min(remaining, Math.max(50, stickyWaitDeadline - nowLoop), 350)
                : Math.min(remaining, fallbackPollMs);
            await this.waitForSlot(waitStep, ticket.channels, context.signal, ticket, accepts);
        }
    }
    diagnoseUnavailableRoute(route, excludeAccountIds) {
        const now = Date.now();
        const enabledTargets = route.targets
            .filter((t) => t.enabled)
            .sort((a, b) => a.priority - b.priority);
        const primaryTarget = enabledTargets[0] ?? null;
        if (enabledTargets.length === 0) {
            return {
                message: `模型 "${route.unifiedModel}" 未启用任何上游渠道目标`,
                retryAfterSec: undefined,
                primaryChannelId: undefined,
                primaryUpstreamModel: undefined,
            };
        }
        let enabledAccounts = 0;
        let disabledAccounts = 0;
        let disabledModelTargets = 0;
        let unsupported = 0;
        let busyCount = 0;
        let zeroCredits = 0;
        let limiterBlocked = 0;
        let keyBlocked = 0;
        let cooldownBlocked = 0;
        let pausedChannels = 0;
        let earliestUnlockAt = null;

        for (const t of enabledTargets) {
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel)) {
                disabledModelTargets++;
                continue;
            }
            if (this.deps.isChannelPaused?.(t.channelId)) {
                pausedChannels++;
                continue;
            }
            for (const acc of this.accountsForTarget(t)) {
                if (!acc.enabled) {
                    disabledAccounts++;
                    continue;
                }
                if (t.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, t.upstreamModel)) {
                    unsupported++;
                    continue;
                }
                enabledAccounts++;
                if (excludeAccountIds?.has(acc.id))
                    continue;
                const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                const matchedCooldown = this.matchedCooldown(acc.id, t.upstreamModel, canon, now);
                const accCooldown = acc.cooldownUntil && acc.cooldownUntil > now ? acc.cooldownUntil : 0;
                const keyReady = t.channelId === 'custom-api' ? customApiKeyReadyAt(acc, t.upstreamModel, now) : 0;
                if (keyReady === Infinity) {
                    keyBlocked++;
                    continue;
                }
                if (this.isModelBlockedByCooldown(acc, t.upstreamModel, now) || accCooldown > 0 || keyReady > now) {
                    cooldownBlocked++;
                    const until = Math.max(matchedCooldown?.cooldownUntil || 0, accCooldown, keyReady);
                    if (until > now && (earliestUnlockAt === null || until < earliestUnlockAt)) {
                        earliestUnlockAt = until;
                    }

                    continue;
                }
                if (acc.remainCredits !== null && acc.remainCredits <= 0 && !acc.quotaDetail?.unlimited) {
                    zeroCredits++;
                    continue;
                }
                if (hasDepletedModelBucket(acc, t.upstreamModel, canon, now)) {
                    zeroCredits++;
                    continue;
                }
                const limit = this.deps.accountLimiter?.evaluate(acc, false, now, canon);
                if (limit?.limited) {
                    if (limit.temporary) busyCount++;
                    else limiterBlocked++;
                    continue;
                }
                if (this.getInFlightCount(acc.id) >= this.getEffectiveMaxConcurrency(acc, now) || this.getPacingUnlockAt(acc.id, now) > now) {
                    busyCount++;
                }
            }
        }
        const parts = [];
        let retryAfterSec;
        if (enabledAccounts === 0) {
            if (pausedChannels > 0) parts.push(`${pausedChannels} 个目标渠道触发风控暂停中`);
            else if (unsupported) parts.push(`${unsupported} 个端点不支持目标模型，请检查同步目录或模型映射`);
            else if (disabledModelTargets > 0 && disabledAccounts === 0) {
                parts.push(`${disabledModelTargets} 个目标模型已在对应专区停用`);
            }
            else {
                parts.push(disabledAccounts > 0 ? `${disabledAccounts} 个账号已停用` : '目标渠道暂无启用账号');
            }
        }
        else {
            if (pausedChannels > 0) {
                parts.push(`${pausedChannels} 个渠道风控暂停中`);
            }
            if (cooldownBlocked > 0) {
                if (earliestUnlockAt && earliestUnlockAt > now) {
                    retryAfterSec = Math.max(1, Math.ceil((earliestUnlockAt - now) / 1000));
                    parts.push(`${cooldownBlocked} 个账号冷却中（最快约 ${retryAfterSec}s 后探测恢复）`);
                }
                else {
                    parts.push(`${cooldownBlocked} 个账号冷却中`);
                }
            }
            if (busyCount > 0) {
                parts.push(`${busyCount} 个账号并发占满`);
                retryAfterSec = Math.min(retryAfterSec ?? 3, 3);
            }
            if (keyBlocked > 0)
                parts.push(`${keyBlocked} 个端点没有可用 Key，请检查密钥、停用和日限状态`);
            if (limiterBlocked > 0)
                parts.push(`${limiterBlocked} 个账号触发本地限流配额`);
            if (zeroCredits > 0)
                parts.push(`${zeroCredits} 个账号积分余额为 0`);
        }

        const suffix = parts.length > 0 ? `（${parts.join('；')}）` : '';
        return {
            limitSource: busyCount ? 'concurrency' : cooldownBlocked ? 'cooldown' : limiterBlocked ? 'account-quota' : zeroCredits ? 'balance' : 'unavailable',
            message: `模型 "${route.unifiedModel}" 暂无可用账号${suffix}`,
            retryAfterSec,
            primaryChannelId: primaryTarget?.channelId,
            primaryUpstreamModel: primaryTarget?.upstreamModel,
        };
    }
    tryAcquireSync(route, stickyScope, sessionKey, excludeAccountIds, directInnerStrategy, stickyOpts = {}) {
        const now = Date.now();
        const enabledTargets = route.targets
            .filter((t) => t.enabled)
            .sort((a, b) => a.priority - b.priority);
        if (enabledTargets.length === 0)
            return null;
        let preserveExistingSticky = false;
        const collectCandidates = () => {
            const list = [];
            for (const target of enabledTargets) {
                const accs = this.accountsForTarget(target);
                for (const acc of accs) {
                    if (this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds)) {
                        const canon = this.canonicalModel(target.channelId, target.upstreamModel);
                        list.push({
                            target,
                            account: acc,
                            expInfo: getShortTermExpiringInfo(acc, now, shortWindowMs(this.deps)),
                            sunk: Boolean(this.deps.cooldownRepo?.isIn429Sink(acc.id, canon, now) ||
                                (canon !== target.upstreamModel && this.deps.cooldownRepo?.isIn429Sink(acc.id, target.upstreamModel, now))),
                        });
                    }
                }
            }
            return list;
        };
        let cachedCandidates = null;
        const getCandidates = () => {
            if (!cachedCandidates)
                cachedCandidates = collectCandidates();
            return cachedCandidates;
        };
        const allowStickyForExpiringStrategy = (target, acc) => {
            if (route.strategy !== 'expiring-then-channel')
                return true;
            const cands = getCandidates();
            const expCands = cands.filter((c) => c.expInfo.hasExpiring);
            if (expCands.length > 0) {
                return getShortTermExpiringInfo(acc, now, shortWindowMs(this.deps)).hasExpiring;
            }
            if (cands.length === 0)
                return true;
            const bestPrio = Math.min(...cands.map((c) => c.target.priority));
            return target.priority <= bestPrio;
        };
        // 1. Sticky Session Affinity
        if (sessionKey && route.stickyTtlSec > 0) {
            const stickyKey = `${stickyScope}::${sessionKey}`;
            const sticky = this.stickyMap.get(stickyKey);
            if (sticky && sticky.expiresAt > now) {
                const customStickyOff = sticky.channelId === 'custom-api' &&
                    Number(this.deps.getChannelConfig?.('custom-api')?.sessionAffinityTtlSec ?? 0) === 0;
                const target = customStickyOff
                    ? null
                    : enabledTargets.find((t) => t.channelId === sticky.channelId && t.upstreamModel === sticky.upstreamModel && (!t.accountId || t.accountId === sticky.accountId));
                if (target) {
                    const accounts = this.accountsForTarget(target);
                    const acc = accounts.find((a) => a.id === sticky.accountId);
                    if (acc && this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds) && allowStickyForExpiringStrategy(target, acc)) {
                        const canon = this.canonicalModel(target.channelId, target.upstreamModel);
                        const stickySunk = Boolean(this.deps.cooldownRepo?.isIn429Sink(acc.id, canon, now) ||
                            (canon !== target.upstreamModel && this.deps.cooldownRepo?.isIn429Sink(acc.id, target.upstreamModel, now)));
                        const stickyHealth = this.getAccountHealth(acc.id, now);
                        const stickyLatMs = this.getAccountLatencyMs(acc, now);
                        const stickyDegraded = stickySunk || stickyHealth.consecutiveErrors >= 2 || (stickyHealth.errCount >= 3 && stickyHealth.recentSuccessRate < 0.55);
                        const stickySlowDegraded = route.strategy === 'smart-health' &&
                            stickyLatMs != null && stickyLatMs >= 15_000 &&
                            getCandidates().some((c) => {
                                if (c.account.id === acc.id || c.sunk) return false;
                                const ch = this.getAccountHealth(c.account.id, now);
                                if (ch.consecutiveErrors > 0) return false;
                                const cLat = this.getAccountLatencyMs(c.account, now);
                                return cLat != null && cLat > 0 && cLat * 2.5 <= stickyLatMs;
                            });
                        const stickyDowngradedFailback = route.strategy === 'channel-then-expiry' &&
                            (stickySunk || stickyHealth.consecutiveErrors >= 1) &&
                            getCandidates().some((c) => c.target.priority < target.priority && !c.sunk && this.getAccountHealth(c.account.id, now).consecutiveErrors === 0);
                        const hasCleanAlternative = stickySlowDegraded || stickyDowngradedFailback || (stickyDegraded && getCandidates().some((c) => {
                            if (c.account.id === acc.id) return false;
                            if (c.sunk) return false;
                            const ch = this.getAccountHealth(c.account.id, now);
                            return ch.consecutiveErrors === 0;
                        }));
                        if (!hasCleanAlternative) {
                            sticky.expiresAt = now + route.stickyTtlSec * 1000;
                            return this.reserveSlot(route, stickyScope, target, acc, true, sessionKey, false);
                        }
                    }
                    if (acc && this.isStickyBusyOnly(acc, target.upstreamModel, now, excludeAccountIds)) {
                        if (!stickyOpts.allowStickyOverflow) {
                            return null;
                        }
                        if (stickyOpts.preserveStickyOnOverflow) {
                            preserveExistingSticky = true;
                        }
                    }
                }
            }
            else if (sticky) {
                this.stickyMap.delete(stickyKey);
            }
        }
        // 2a. Global short-term/daily expiring credits first across all clients -> then fall back to client priority
        if (route.strategy === 'expiring-then-channel') {
            const expiringCandidates = getCandidates().filter((c) => c.expInfo.hasExpiring);
            if (expiringCandidates.length > 0) {
                const rrSeed = this.rrCounter++;
                expiringCandidates.sort((a, b) => {
                    if (a.sunk !== b.sunk)
                        return a.sunk ? 1 : -1;
                    const aExp = a.expInfo.expiresAt ?? Number.MAX_SAFE_INTEGER;
                    const bExp = b.expInfo.expiresAt ?? Number.MAX_SAFE_INTEGER;
                    if (aExp !== bExp)
                        return aExp - bExp;
                    if (a.target.priority !== b.target.priority)
                        return a.target.priority - b.target.priority;
                    const expRemDiff = (b.expInfo.remain || 0) - (a.expInfo.remain || 0);
                    if (expRemDiff !== 0)
                        return expRemDiff;
                    const loadDiff = this.getInFlightCount(a.account.id) - this.getInFlightCount(b.account.id);
                    if (loadDiff !== 0)
                        return loadDiff;
                    return ((a.account.id.charCodeAt(a.account.id.length - 1) + rrSeed) % 17) -
                        ((b.account.id.charCodeAt(b.account.id.length - 1) + rrSeed) % 17);
                });
                const chosen = expiringCandidates[0];
                return this.reserveSlot(route, stickyScope, chosen.target, chosen.account, false, sessionKey, preserveExistingSticky);
            }
        }
        // 2b. Global FEFO across all targets
        if (route.strategy === 'global-expiry-first') {
            const candidates = [];
            for (const target of enabledTargets) {
                const accs = this.accountsForTarget(target);
                for (const acc of accs) {
                    if (this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds)) {
                        const canon = this.canonicalModel(target.channelId, target.upstreamModel);
                        candidates.push({
                            target,
                            account: acc,
                            sunk: Boolean(this.deps.cooldownRepo?.isIn429Sink(acc.id, canon, now) ||
                                (canon !== target.upstreamModel && this.deps.cooldownRepo?.isIn429Sink(acc.id, target.upstreamModel, now))),
                        });
                    }
                }
            }
            if (candidates.length === 0)
                return null;
            const rrSeed = this.rrCounter++;
            candidates.sort((a, b) => {
                if (a.sunk !== b.sunk)
                    return a.sunk ? 1 : -1;
                if (a.target.channelId === 'custom-api' && b.target.channelId === 'custom-api') {
                    const aTier = getCustomApiMatchTier(a.account, a.target.upstreamModel);
                    const bTier = getCustomApiMatchTier(b.account, b.target.upstreamModel);
                    if (aTier !== bTier)
                        return aTier - bTier;
                }
                const aExp = getEffectiveNearestExpiryAt(a.account, now) ?? Number.MAX_SAFE_INTEGER;
                const bExp = getEffectiveNearestExpiryAt(b.account, now) ?? Number.MAX_SAFE_INTEGER;
                if (aExp !== bExp)
                    return aExp - bExp;
                if (a.target.priority !== b.target.priority)
                    return a.target.priority - b.target.priority;
                const remDiff = (b.account.remainCredits ?? Number.MAX_SAFE_INTEGER) - (a.account.remainCredits ?? Number.MAX_SAFE_INTEGER);
                if (remDiff !== 0)
                    return remDiff;
                const loadDiff = this.getInFlightCount(a.account.id) - this.getInFlightCount(b.account.id);
                if (loadDiff !== 0)
                    return loadDiff;
                return ((a.account.id.charCodeAt(a.account.id.length - 1) + rrSeed) % 17) -
                    ((b.account.id.charCodeAt(b.account.id.length - 1) + rrSeed) % 17);
            });
            const chosen = candidates[0];
            return this.reserveSlot(route, stickyScope, chosen.target, chosen.account, false, sessionKey, preserveExistingSticky);
        }
        // 2c. Smart Health & Latency-Aware Selection across all targets
        if (route.strategy === 'smart-health') {
            const cands = getCandidates();
            if (cands.length === 0)
                return null;
            const rrSeed = this.nextRouteCursor(route.id);
            const scored = cands.map((c) => ({ ...c, _score: this.scoreSmartHealthCandidate(c, now) }));
            scored.sort((a, b) => {
                if (b._score !== a._score)
                    return b._score - a._score;
                return ((a.account.id.charCodeAt(a.account.id.length - 1) + rrSeed) % 17) -
                    ((b.account.id.charCodeAt(b.account.id.length - 1) + rrSeed) % 17);
            });
            const chosen = scored[0];
            return this.reserveSlot(route, stickyScope, chosen.target, chosen.account, false, sessionKey, preserveExistingSticky);
        }
        // 2d. Cost-First (Free -> lowest ¥/1M -> lowest credits/1M -> priority)
        if (route.strategy === 'cost-first') {
            const costOrdered = [...enabledTargets]
                .map((t) => ({ target: t, est: this.estimateTargetCost(t, now) }))
                .sort((a, b) => {
                    if (a.est.tier !== b.est.tier)
                        return a.est.tier - b.est.tier;
                    if (a.est.cost !== b.est.cost)
                        return a.est.cost - b.est.cost;
                    return a.target.priority - b.target.priority;
                })
                .map((x) => x.target);
            let sunkFallback = null;
            for (const target of costOrdered) {
                const accs = this.accountsForTarget(target)
                    .filter((a) => this.isEligibleForModel(a, target.upstreamModel, now, excludeAccountIds));
                if (accs.length === 0)
                    continue;
                const cCfg = this.deps.getChannelConfig?.(target.channelId);
                const effInner = directInnerStrategy || cCfg?.loadBalanceStrategy || 'expiry-first';
                const selectorExtra = {
                    getWeight: (a) => this.getAccountWeight(a),
                    getLatencyMs: (a) => this.getAccountLatencyMs(a, now),
                };
                const sorted = this.apply429SinkSort(sortEligibleAccounts(accs, effInner, this.inFlight, this.nextChannelCursor(target.channelId), now, selectorExtra), target.upstreamModel, now);
                const first = sorted[0];
                const isSunk = Boolean(this.deps.cooldownRepo?.isIn429Sink?.(first.id, target.upstreamModel, now));
                if (!isSunk) {
                    return this.reserveSlot(route, stickyScope, target, first, false, sessionKey, preserveExistingSticky);
                }
                const last429At = this.deps.cooldownRepo?.getLast429At?.(first.id, target.upstreamModel, now) ?? Number.MAX_SAFE_INTEGER;
                if (!sunkFallback || last429At < sunkFallback.last429At) {
                    sunkFallback = { target, account: first, last429At };
                }
            }
            if (sunkFallback) {
                return this.reserveSlot(route, stickyScope, sunkFallback.target, sunkFallback.account, false, sessionKey, preserveExistingSticky);
            }
            return null;
        }
        // 3. Priority-cascaded per-channel selection (or weighted round-robin across targets)
        const orderedTargets = route.strategy === 'weighted-rr' && enabledTargets.length > 1
            ? buildSmoothWeightedOrder(
                enabledTargets,
                (t) => Math.max(1, Math.min(20, Math.round(t.weight ?? 1))),
                this.nextRouteCursor(route.id),
                (t) => `${t.channelId}::${t.accountId || '*'}::${t.upstreamModel}`
            )
            : enabledTargets;
        let sunkFallback = null;
        for (const target of orderedTargets) {
            const pinnedAcc = target.accountId ? String(target.accountId).trim() : '';
            let accs = this.accountsForTarget(target)
                .filter((a) => this.isEligibleForModel(a, target.upstreamModel, now, excludeAccountIds));
            if (accs.length === 0)
                continue;
            const cCfg = this.deps.getChannelConfig?.(target.channelId);
            let effectiveInnerStrategy = directInnerStrategy;
            if (!effectiveInnerStrategy) {
                if (route.strategy === 'balance-first') {
                    effectiveInnerStrategy = 'balance-first';
                }
                else if (route.strategy === 'weighted-rr') {
                    effectiveInnerStrategy = cCfg?.loadBalanceStrategy && cCfg.loadBalanceStrategy !== 'expiry-first'
                        ? cCfg.loadBalanceStrategy
                        : 'round-robin';
                }
                else {
                    // channel-then-expiry (and fallback from expiring-then-channel when no short-term credits exist):
                    // Honor the channel client's configured loadBalanceStrategy (defaulting to expiry-first)!
                    effectiveInnerStrategy = cCfg?.loadBalanceStrategy || 'expiry-first';
                }
            }
            const selectorExtra = {
                getWeight: (a) => this.getAccountWeight(a),
                getLatencyMs: (a) => this.getAccountLatencyMs(a, now),
            };
            if (target.channelId === 'custom-api' && accs.length > 1 && !pinnedAcc) {
                const hasExplicitPrioDiff = accs.some((a) => a.priority !== accs[0].priority);
                if (!hasExplicitPrioDiff) {
                    const bestTier = Math.min(...accs.map((a) => getCustomApiMatchTier(a, target.upstreamModel)));
                    if (bestTier < 3) {
                        const preferred = accs.filter((a) => getCustomApiMatchTier(a, target.upstreamModel) <= Math.min(2, bestTier + (bestTier === 0 ? 0 : 1)));
                        if (preferred.length > 0)
                            accs = preferred;
                    }
                }
            }
            const sorted = this.apply429SinkSort(sortEligibleAccounts(accs, effectiveInnerStrategy, this.inFlight, this.nextChannelCursor(target.channelId), now, selectorExtra), target.upstreamModel, now);
            const first = sorted[0];
            const isSunk = Boolean(this.deps.cooldownRepo?.isIn429Sink?.(first.id, target.upstreamModel, now));
            if (!isSunk) {
                return this.reserveSlot(route, stickyScope, target, first, false, sessionKey, preserveExistingSticky);
            }
            const last429At = this.deps.cooldownRepo?.getLast429At?.(first.id, target.upstreamModel, now) ?? Number.MAX_SAFE_INTEGER;
            if (!sunkFallback || last429At < sunkFallback.last429At) {
                sunkFallback = { target, account: first, last429At };
            }
        }
        if (sunkFallback) {
            return this.reserveSlot(route, stickyScope, sunkFallback.target, sunkFallback.account, false, sessionKey, preserveExistingSticky);
        }
        return null;
    }
    /** Side-effect-free dry-run route simulator for Global Router diagnostics & preview */
    simulateRoute(route, params = {}) {
        const now = Date.now();
        const estTokens = Number(params.estimatedInputTokens || 0);
        const reqMaxOut = Number(params.requestedMaxOutputTokens || 4096);
        const sessionKey = params.sessionKey ? String(params.sessionKey).trim() : '';
        const allowedChannels = Array.isArray(params.allowedChannels) && params.allowedChannels.length > 0
            ? new Set(params.allowedChannels.map(String))
            : null;
        const allTargets = Array.isArray(route?.targets) ? [...route.targets].sort((a, b) => a.priority - b.priority) : [];
        const skippedTargets = [];
        let activeTargets = [];
        for (const t of allTargets) {
            if (route.enabled === false) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: '全局路由已停用' });
                continue;
            }
            if (!t.enabled) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: '目标顺位已停用' });
                continue;
            }
            if (allowedChannels && !allowedChannels.has(t.channelId)) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: '不在授权渠道范围内' });
                continue;
            }
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel)) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: '模型已在所属分舱禁用' });
                continue;
            }
            if (this.deps.isChannelPaused?.(t.channelId)) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: '渠道触发风控暂停中' });
                continue;
            }
            activeTargets.push(t);
        }
        // Context-window tiering & Best-Fit Low-Context-First check (mirrors acquireRouteLease)
        const tiered = this._applyContextTiering(activeTargets, estTokens, reqMaxOut, route.unifiedModel);
        let stickyScope = tiered.stickyScope;
        let contextDecision = {
            mode: tiered.mode,
            estimatedInputTokens: estTokens,
            promotedLowContext: tiered.promotedLowContext,
            skippedForContext: tiered.mode === 'largest-fallback' ? [] : tiered.overflowed.map((o) => ({
                channelId: o.target.channelId,
                upstreamModel: o.target.upstreamModel,
                maxContextTokens: o.maxContextTokens,
                safeCap: o.safeCap,
            })),
        };
        if (tiered.mode !== 'normal') {
            activeTargets = tiered.activeTargets;
            for (const o of tiered.mode === 'largest-fallback' ? [] : tiered.overflowed) {
                skippedTargets.push({
                    channelId: o.target.channelId,
                    upstreamModel: o.target.upstreamModel,
                    priority: o.target.priority,
                    reason: `上下文溢出 (预估 ${Math.round(estTokens / 1000)}K > 安全阈值 ${Math.round(o.safeCap / 1000)}K / 上限 ${Math.round(o.maxContextTokens / 1000)}K)`,
                });
            }
        }
        // Check sticky hit (read-only)
        let stickyMatch = null;
        if (sessionKey && route.stickyTtlSec > 0) {
            const gs = this.deps.getGlobalSettings?.() ?? {};
            const effScope = gs.stickyScopeByApiKey !== false && params.apiKeyId ? `${stickyScope}:key=${params.apiKeyId}` : stickyScope;
            const sticky = this.stickyMap.get(`${effScope}::${sessionKey}`) || this.stickyMap.get(`${stickyScope}::${sessionKey}`);
            if (sticky && sticky.expiresAt > now) {
                const target = activeTargets.find((t) => t.channelId === sticky.channelId && t.upstreamModel === sticky.upstreamModel && (!t.accountId || t.accountId === sticky.accountId));
                const acc = target ? this.accountsForTarget(target).find((a) => a.id === sticky.accountId) : null;
                const eligible = Boolean(acc && target && this.isEligibleForModel(acc, target.upstreamModel, now));
                stickyMatch = {
                    found: true,
                    eligible,
                    channelId: sticky.channelId,
                    upstreamModel: sticky.upstreamModel,
                    accountId: sticky.accountId,
                    accountName: acc?.name || sticky.accountId,
                    remainingSec: Math.max(0, Math.round((sticky.expiresAt - now) / 1000)),
                };
            }
        }
        // Gather eligible candidates & per-target diagnostics
        const rankedCandidates = [];
        for (const t of activeTargets) {
            const pinnedAcc = t.accountId ? String(t.accountId).trim() : '';
            const allAccs = this.accountsForTarget(t);
            const enabledAccs = allAccs.filter((a) => a.enabled);
            if (enabledAccs.length === 0) {
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: pinnedAcc ? (allAccs.length ? '指定端点已停用' : '指定端点不存在') : (allAccs.length > 0 ? '该渠道账号已全部停用' : '该渠道暂无账号') });
                continue;
            }
            const eligibleAccs = enabledAccs.filter((a) => this.isEligibleForModel(a, t.upstreamModel, now));
            if (eligibleAccs.length === 0) {
                let unsupportedCnt = 0;
                let unavailableKeys = 0;
                let cdCnt = 0;
                let zeroCnt = 0;
                let busyCnt = 0;
                for (const a of enabledAccs) {
                    if (t.channelId === 'custom-api' && !matchCustomApiAccountModel(a, t.upstreamModel)) { unsupportedCnt++; continue; }
                    const keyReady = t.channelId === 'custom-api' ? customApiKeyReadyAt(a, t.upstreamModel, now) : 0;
                    if (keyReady === Infinity) { unavailableKeys++; continue; }
                    const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                    if (keyReady > now || (a.cooldownUntil && a.cooldownUntil > now) || this.isModelBlockedByCooldown(a, t.upstreamModel, now))
                        cdCnt++;
                    else if ((a.remainCredits !== null && a.remainCredits <= 0 && !a.quotaDetail?.unlimited) || hasDepletedModelBucket(a, t.upstreamModel, canon, now))
                        zeroCnt++;
                    else if (this.getInFlightCount(a.id) >= this.getEffectiveMaxConcurrency(a, now) || this.getPacingUnlockAt(a.id, now) > now)
                        busyCnt++;
                }
                const parts = [];
                if (unsupportedCnt) parts.push(`${unsupportedCnt} 个端点不支持此模型`);
                if (unavailableKeys) parts.push(`${unavailableKeys} 个端点没有可用 Key`);
                if (cdCnt > 0) parts.push(`${cdCnt}号冷却`);
                if (zeroCnt > 0) parts.push(`${zeroCnt}号无余量/模型桶耗尽`);
                if (busyCnt > 0) parts.push(`${busyCnt}号并发满载`);
                skippedTargets.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, priority: t.priority, reason: parts.join('，') || '无可用账号' });
                continue;
            }
            const cCfg = this.deps.getChannelConfig?.(t.channelId);
            const innerStrategy = route.strategy === 'balance-first'
                ? 'balance-first'
                : route.strategy === 'weighted-rr'
                    ? (cCfg?.loadBalanceStrategy && cCfg.loadBalanceStrategy !== 'expiry-first' ? cCfg.loadBalanceStrategy : 'round-robin')
                    : (cCfg?.loadBalanceStrategy || 'expiry-first');
            const totalW = eligibleAccs.reduce((s, a) => s + this.getAccountWeight(a), 0) || 1;
            const selectorExtra = {
                getWeight: (a) => this.getAccountWeight(a),
                getLatencyMs: (a) => this.getAccountLatencyMs(a, now),
            };
            const curCursor = this.channelCursors.get(t.channelId) ?? 0;
            const sortedAccs = this.apply429SinkSort(sortEligibleAccounts(eligibleAccs, innerStrategy, this.inFlight, curCursor, now, selectorExtra), t.upstreamModel, now);
            const costEst = this.estimateTargetCost(t, now);
            const maxContextTokens = this.getTargetMaxContextTokens(t);
            for (const acc of sortedAccs) {
                const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                const sunk = Boolean(this.deps.cooldownRepo?.isIn429Sink(acc.id, canon, now) || (canon !== t.upstreamModel && this.deps.cooldownRepo?.isIn429Sink(acc.id, t.upstreamModel, now)));
                const expInfo = getShortTermExpiringInfo(acc, now, shortWindowMs(this.deps));
                const health = this.getAccountHealth(acc.id, now);
                const w = this.getAccountWeight(acc);
                const cand = {
                    target: t,
                    account: acc,
                    sunk,
                    expInfo,
                };
                rankedCandidates.push({
                    channelId: t.channelId,
                    maxContextTokens,
                    safeInputBudget: computeSafeInputBudget(maxContextTokens, reqMaxOut),
                    targetAccountId: t.accountId || '',
                    ...(t.channelId === 'custom-api' ? { mappedModel: resolveCustomApiMappedModel(acc, t.upstreamModel) } : {}),
                    upstreamModel: t.upstreamModel,
                    targetPriority: t.priority,
                    targetWeight: Math.max(1, Number(t.weight ?? 1)),
                    channelStrategy: innerStrategy,
                    accountId: acc.id,
                    accountName: acc.name,
                    accountWeight: w,
                    accountWeightSharePct: Math.round((w / totalW) * 1000) / 10,
                    remainCredits: acc.remainCredits,
                    nearestExpiryAt: getEffectiveNearestExpiryAt(acc, now),
                    hasShortExpiring: expInfo.hasExpiring,
                    shortExpiringRemain: expInfo.remain,
                    sunk429: sunk,
                    inFlight: this.getInFlightCount(acc.id),
                    effectiveMaxConcurrency: this.getEffectiveMaxConcurrency(acc, now),
                    ewmaLatencyMs: this.getAccountLatencyMs(acc, now),
                    recentSuccessRate: health.recentSuccessRate,
                    healthScore: this.scoreSmartHealthCandidate(cand, now),
                    costTier: costEst.tier,
                    costValue: costEst.cost,
                    costLabel: costEst.label,
                });
            }
        }
        // Order rankedCandidates according to route.strategy (read-only)
        if (route.strategy === 'smart-health') {
            rankedCandidates.sort((a, b) => b.healthScore - a.healthScore);
        }
        else if (route.strategy === 'cost-first') {
            rankedCandidates.sort((a, b) => {
                if (a.sunk429 !== b.sunk429) return a.sunk429 ? 1 : -1;
                if (a.costTier !== b.costTier) return a.costTier - b.costTier;
                if (a.costValue !== b.costValue) return a.costValue - b.costValue;
                return a.targetPriority - b.targetPriority;
            });
        }
        else if (route.strategy === 'expiring-then-channel') {
            rankedCandidates.sort((a, b) => {
                if (a.hasShortExpiring !== b.hasShortExpiring) return a.hasShortExpiring ? -1 : 1;
                if (a.sunk429 !== b.sunk429) return a.sunk429 ? 1 : -1;
                if (a.hasShortExpiring && b.hasShortExpiring) {
                    const ae = a.nearestExpiryAt ?? Number.MAX_SAFE_INTEGER;
                    const be = b.nearestExpiryAt ?? Number.MAX_SAFE_INTEGER;
                    if (ae !== be) return ae - be;
                }
                return a.targetPriority - b.targetPriority;
            });
        }
        else if (route.strategy === 'global-expiry-first') {
            rankedCandidates.sort((a, b) => {
                if (a.sunk429 !== b.sunk429) return a.sunk429 ? 1 : -1;
                const ae = a.nearestExpiryAt ?? Number.MAX_SAFE_INTEGER;
                const be = b.nearestExpiryAt ?? Number.MAX_SAFE_INTEGER;
                if (ae !== be) return ae - be;
                return a.targetPriority - b.targetPriority;
            });
        }
        else if (route.strategy === 'weighted-rr' && activeTargets.length > 1) {
            const curRt = this.routeCursors.get(route.id) ?? 0;
            const targetKey = (t) => `${t.channelId}::${t.accountId || '*'}::${t.upstreamModel}`;
            const order = buildSmoothWeightedOrder(activeTargets, (t) => Math.max(1, Math.min(20, Math.round(t.weight ?? 1))), curRt, targetKey);
            const rankMap = new Map(order.map((t, idx) => [targetKey(t), idx]));
            rankedCandidates.sort((a, b) => {
                if (a.sunk429 !== b.sunk429) return a.sunk429 ? 1 : -1;
                return (rankMap.get(`${a.channelId}::${a.targetAccountId || '*'}::${a.upstreamModel}`) ?? 999) - (rankMap.get(`${b.channelId}::${b.targetAccountId || '*'}::${b.upstreamModel}`) ?? 999);
            });
        }
        else {
            rankedCandidates.sort((a, b) => {
                if (a.sunk429 !== b.sunk429) return a.sunk429 ? 1 : -1;
                return a.targetPriority - b.targetPriority;
            });
        }
        const selected = stickyMatch?.eligible
            ? rankedCandidates.find((c) => c.accountId === stickyMatch.accountId && c.channelId === stickyMatch.channelId && c.upstreamModel === stickyMatch.upstreamModel) || rankedCandidates[0] || null
            : (rankedCandidates[0] || null);
        return {
            routeId: route.id,
            unifiedModel: route.unifiedModel,
            strategy: route.strategy,
            stickyScope,
            contextDecision,
            stickyMatch,
            selected,
            selectedBy: stickyMatch?.eligible ? 'sticky-affinity' : (selected ? route.strategy : 'none'),
            rankedCandidates: rankedCandidates.slice(0, 16),
            skippedTargets,
        };
    }
    getInFlightCountForModel(accountId, modelScope = null, channelId = null) {
        if (!modelScope || modelScope === '*') {
            return this.getInFlightCount(accountId);
        }
        let cnt = 0;
        for (const req of this.inFlightRequests.values()) {
            if (req.accountId !== accountId)
                continue;
            const m1 = req.model || '';
            const m2 = req.upstreamModel || '';
            if (this.deps.accountLimiter?.matchesChannelModel) {
                if (this.deps.accountLimiter.matchesChannelModel(channelId || req.channelId, modelScope, m1) ||
                    this.deps.accountLimiter.matchesChannelModel(channelId || req.channelId, modelScope, m2)) {
                    cnt++;
                }
            }
            else if (m1.toLowerCase() === modelScope.toLowerCase() || m2.toLowerCase() === modelScope.toLowerCase()) {
                cnt++;
            }
        }
        return cnt;
    }
    reserveSlot(route, stickyScope, target, account, stickyHit, sessionKey, preserveExistingSticky = false, skipCooldownTracking = false) {
        const cur = this.inFlight.get(account.id) ?? 0;
        this.inFlight.set(account.id, cur + 1);
        const leaseId = crypto.randomBytes(8).toString('hex');
        this.activeLeases.add(leaseId);
        const canonModel = this.canonicalModel(target.channelId, target.upstreamModel);
        if (!skipCooldownTracking) {
            this.deps.cooldownRepo?.beginAttempt(account.id, canonModel);
        }
        const skipCustomSticky = target.channelId === 'custom-api' &&
            Number(this.deps.getChannelConfig?.('custom-api')?.sessionAffinityTtlSec ?? 0) === 0;
        if (sessionKey && route.stickyTtlSec > 0 && !skipCustomSticky && !preserveExistingSticky) {
            const now = Date.now();
            if (this.stickyMap.size >= 4096) {
                for (const [k, v] of this.stickyMap.entries()) {
                    if (v.expiresAt <= now)
                        this.stickyMap.delete(k);
                }
                if (this.stickyMap.size >= 4096) {
                    const oldest = this.stickyMap.keys().next().value;
                    if (oldest)
                        this.stickyMap.delete(oldest);
                }
            }
            const stickyKey = `${stickyScope}::${sessionKey}`;
            this.stickyMap.set(stickyKey, {
                channelId: target.channelId,
                accountId: account.id,
                upstreamModel: target.upstreamModel,
                expiresAt: now + route.stickyTtlSec * 1000,
            });
        }
        const resolvedUpstreamModel = target.channelId === 'custom-api'
            ? target.upstreamModel
            : (canonModel && canonModel !== '*' ? canonModel : target.upstreamModel);
        return {
            leaseId,
            channelId: target.channelId,
            upstreamModel: resolvedUpstreamModel,
            routeTargetModel: target.upstreamModel,
            unifiedModel: route.unifiedModel,
            stickyScope,
            account,
            stickyHit,
            sessionKey,
            skipCooldownTracking,
            acquiredAt: Date.now(),
        };
    }
    releaseLease(lease, outcome) {
        this.inFlightRequests.delete(`req-${lease.leaseId}`);
        if (!this.activeLeases.delete(lease.leaseId)) {
            return;
        }
        const cur = this.inFlight.get(lease.account.id) ?? 0;
        if (cur <= 1) {
            this.inFlight.delete(lease.account.id);
        }
        else {
            this.inFlight.set(lease.account.id, cur - 1);
        }
        const nowRel = Date.now();
        const elapsedMs = Math.max(0, nowRel - (lease.acquiredAt || nowRel));
        const canonModel = this.canonicalModel(lease.channelId, lease.upstreamModel);
        if (!lease.skipCooldownTracking) {
            if (outcome?.cancelled) {
                this.deps.cooldownRepo?.cancelAttempt(lease.account.id, canonModel);
            }
            else if (outcome?.rateLimited || outcome?.failed) {
                this.recordAccountHealth(lease.account.id, {
                    success: false,
                    rateLimited: Boolean(outcome?.is429 ?? outcome?.rateLimited),
                    now: nowRel,
                });
                if (outcome?.transientConcurrency) {
                    this.recordAdaptiveConcurrencyHit(lease.account, cur, nowRel);
                }
                const targetModelKey = outcome.accountWide ? '*' : canonModel;
                if (this.deps.cooldownRepo) {
                    const cdRec = this.deps.cooldownRepo.recordFailure(lease.account.id, targetModelKey, {
                        is429: outcome.is429 ?? outcome.rateLimited,
                        cooldownMs: outcome.cooldownMs,
                        reason: outcome.reason,
                        transientConcurrency: Boolean(outcome.transientConcurrency),
                        retryAfterMs: outcome.retryAfterMs,
                    });
                    const qRes = this.deps.onAccountQuarantineCandidate?.({
                        channelId: lease.channelId,
                        account: lease.account,
                        statusCode: Number(outcome.statusCode || 0),
                        errKind: outcome.errKind || (outcome.authFailure ? 'token_expired' : ''),
                        message: outcome.reason || '',
                        isProxyErr: Boolean(outcome.isProxyErr),
                        leaseAcquiredAt: lease.acquiredAt || 0,
                    });
                    // Legacy fallback when no quarantine manager is wired: auto-isolate dead accounts for 12h after >= 3 consecutive confirmed 401 failures
                    if (!qRes?.quarantined && !this.deps.onAccountQuarantineCandidate && outcome.authFailure && (Number(outcome.statusCode || 0) === 401 || outcome.errKind === 'session_revoked') && cdRec && cdRec.consecutiveFailures >= 3) {
                        const isoReason = `[自动隔离·连续${cdRec.consecutiveFailures}次鉴权失效] ${String(outcome.reason || '401/403').slice(0, 90)}`;
                        this.deps.cooldownRepo.recordFailure(lease.account.id, '*', {
                            is429: false,
                            cooldownMs: 12 * 3600_000,
                            reason: isoReason,
                        });
                        void this.deps.notifier?.notify({
                            event: 'account_auth_isolated',
                            level: 'critical',
                            targetId: lease.account.id,
                            title: `[${lease.channelId}] 账号连续鉴权失效已自动隔离 12 小时`,
                            message: `账号 ${lease.account.name} (${lease.account.id}) 连续 ${cdRec.consecutiveFailures} 次触发 401/403 令牌失效，已自动进入 12 小时全模型隔离冷却。请前往面板重新登录或停用该账号。`,
                            details: {
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                accountName: lease.account.name,
                                consecutiveFailures: cdRec.consecutiveFailures,
                            },
                        });
                    }
                }
                else {
                    const cooldownUntil = nowRel + (outcome.cooldownMs ?? 60_000);
                    lease.account.cooldownUntil = cooldownUntil;
                    this.deps.onCooldownAccount?.(lease.channelId, lease.account.id, cooldownUntil);
                }
            }
            else if (!outcome || outcome.success !== false) {
                this.recordAccountHealth(lease.account.id, {
                    success: true,
                    latencyMs: Number.isFinite(outcome?.latencyMs) ? outcome.latencyMs : elapsedMs,
                    ttftMs: Number.isFinite(outcome?.ttftMs) ? outcome.ttftMs : null,
                    now: nowRel,
                });
                this.recordAdaptiveConcurrencySuccess(lease.account, nowRel);
                this.deps.cooldownRepo?.recordSuccess(lease.account.id, canonModel, lease.acquiredAt);
                this.deps.onAccountLiveSuccess?.(lease.account.id);
            }
        }
        // Post-release server-side lock spacing for strict single-flight channels (ZCode 3008 guard):
        // Only activates on real multi-hundred-ms requests (>=500ms) so fast unit tests incur 0ms overhead.
        if (!lease.skipCooldownTracking &&
            (lease.channelId === 'zcode-cn' || lease.channelId === 'zcode-intl') &&
            elapsedMs >= ZCODE_REAL_STREAM_MIN_MS &&
            !(outcome?.rateLimited || outcome?.failed)) {
            const paceMs = outcome?.clientAborted || outcome?.cancelled ? ZCODE_PACING_ABORT_MS : ZCODE_PACING_NORMAL_MS;
            this.schedulePostReleasePacing(lease.account.id, lease.channelId, paceMs);
        }
        if ((outcome?.breakSticky || outcome?.rateLimited || outcome?.failed) && lease.sessionKey) {
            const stickyKey = `${lease.stickyScope}::${lease.sessionKey}`;
            const existing = this.stickyMap.get(stickyKey);
            if (existing && existing.accountId === lease.account.id) {
                this.stickyMap.delete(stickyKey);
            }
        }
        // Wake 1 waiter targeting this freed channel only (never spurious-wake unrelated channel waiters)
        this.wakeOneWaiter(lease.channelId, lease.account.id);
    }
    waitForSlot(ms, channelIds, signal, ticket = { order: ++this.queueSeq, startedAt: Date.now() }, accepts) {
        if (signal?.aborted)
            return Promise.resolve();
        if (this.waiters.length >= MAX_WAITERS) {
            this.queueStats.full++;
            return Promise.reject(new NoAvailableAccountError('网关请求并发排队已达上限，请稍后重试', 429, { retryAfterSec: 3, limitSource: 'queue-full' }));
        }
        return new Promise((resolve) => {
            const onAbort = () => {
                const idx = this.waiters.indexOf(waiter);
                if (idx >= 0)
                    this.waiters.splice(idx, 1);
                clearTimeout(waiter.timer);
                resolve();
            };
            const cleanup = () => {
                signal?.removeEventListener?.('abort', onAbort);
            };
            const waiter = {
                channelIds, ticket, accepts,
                resolve,
                cleanup,
                timer: setTimeout(() => {
                    const idx = this.waiters.indexOf(waiter);
                    if (idx >= 0)
                        this.waiters.splice(idx, 1);
                    cleanup();
                    resolve();
                }, ms),
            };
            signal?.addEventListener?.('abort', onAbort, { once: true });
            // Polling is a safety net, not a reason to lose the original queue position.
            let pos = this.waiters.length;
            while (pos > 0 && this.waiters[pos - 1].ticket.order > ticket.order) pos--;
            this.waiters.splice(pos, 0, waiter);
            this.queueStats.peak = Math.max(this.queueStats.peak, this.waiters.length);
        });
    }
}
