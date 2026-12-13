import crypto from 'node:crypto';
import { getEffectiveNearestExpiryAt, getShortTermExpiringInfo, isAccountEligible, sortEligibleAccounts } from './account-selector.js';
import { matchCustomApiAccountModel, getCustomApiMatchTier, getCustomApiWeight, getCustomApiLatencyMs } from '../../channels/custom-api/index.js';
import { computeSafeInputBudget, ContextLimitLearner } from './context-window.js';
const MAX_WAITERS = 256;
const ADAPTIVE_CAP_IDLE_RESET_MS = 5 * 60_000;
const ADAPTIVE_CAP_RECOVERY_SUCCESSES = 8;
const ZCODE_PACING_NORMAL_MS = 650;
const ZCODE_PACING_ABORT_MS = 1500;
const ZCODE_REAL_STREAM_MIN_MS = 500;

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
    activeLeases = new Set();
    rrCounter = 0;
    contextLimits = new ContextLimitLearner();
    adaptiveCaps = new Map();
    pacingUntil = new Map();
    pacingTimers = new Map();
    constructor(deps) {
        this.deps = deps;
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
            this.wakeOneWaiter(channelId);
        }, ms + 15);
        t.unref?.();
        this.pacingTimers.set(accountId, t);
    }
    wakeOneWaiter(channelId) {
        if (this.waiters.length === 0)
            return;
        const matchIdx = this.waiters.findIndex((w) => !w.channelIds || w.channelIds.size === 0 || w.channelIds.has(channelId));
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
    isTargetModelEnabled(channelId, upstreamModel) {
        if (channelId === 'custom-api')
            return true;
        if (!this.deps.isModelEnabled)
            return true;
        return this.deps.isModelEnabled(channelId, upstreamModel) !== false;
    }
    isEligibleForModel(acc, upstreamModel, now, excludeAccountIds) {
        if (!this.isTargetModelEnabled(acc.channelId, upstreamModel)) {
            return false;
        }
        if (!isAccountEligible(acc, this.getInFlightCount(acc.id), now, excludeAccountIds)) {
            return false;
        }
        if (this.getInFlightCount(acc.id) >= this.getEffectiveMaxConcurrency(acc, now)) {
            return false;
        }
        if (this.getPacingUnlockAt(acc.id, now) > now) {
            return false;
        }
        if (acc.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, upstreamModel)) {
            return false;
        }
        const canon = this.canonicalModel(acc.channelId, upstreamModel);
        if (hasDepletedModelBucket(acc, upstreamModel, canon, now)) {
            return false;
        }
        if (this.isModelBlockedByCooldown(acc, upstreamModel, now)) {
            return false;
        }
        if (this.deps.accountLimiter) {
            const lim = this.deps.accountLimiter.evaluate(acc, true, now, canon);
            if (lim.limited)
                return false;
        }
        return true;
    }
    /** Returns true ONLY when the sticky account is healthy/enabled/unblocked and merely saturated at maxConcurrency */
    isStickyBusyOnly(acc, upstreamModel, now, excludeAccountIds) {
        if (!acc || !acc.enabled)
            return false;
        if (!this.isTargetModelEnabled(acc.channelId, upstreamModel))
            return false;
        if (excludeAccountIds?.has(acc.id))
            return false;
        if (acc.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, upstreamModel))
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
    /** Deprioritizes accounts that hit 429 within the past 30 minutes (30m 429-Sink) below clean accounts */
    apply429SinkSort(accounts, upstreamModel, now) {
        if (!this.deps.cooldownRepo || accounts.length <= 1)
            return accounts;
        const clean = [];
        const sunk = [];
        for (const acc of accounts) {
            const canon = this.canonicalModel(acc.channelId, upstreamModel);
            if (this.deps.cooldownRepo.isIn429Sink(acc.id, canon, now) ||
                (canon !== upstreamModel && this.deps.cooldownRepo.isIn429Sink(acc.id, upstreamModel, now))) {
                sunk.push(acc);
            }
            else {
                clean.push(acc);
            }
        }
        return clean.length > 0 && sunk.length > 0 ? [...clean, ...sunk] : accounts;
    }
    async acquireChannelLease(channelId, upstreamModel, options = {}) {
        const syntheticRoute = {
            id: `direct-${channelId}`,
            unifiedModel: upstreamModel,
            displayName: upstreamModel,
            aliases: [],
            strategy: options.strategy === 'balance-first'
                ? 'balance-first'
                : options.strategy === 'round-robin'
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
        }, `channel:${channelId}:${upstreamModel}`, options.strategy);
    }
    getTargetMaxContextTokens(target) {
        if (!target) return null;
        const explicit = Number(target.maxContextTokens || 0);
        if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
        const learned = this.contextLimits.getLearnedLimit(target.channelId, target.upstreamModel, target.accountId || '');
        const catalog = this.deps.resolveModelContextLimit?.(target.channelId, target.upstreamModel) ?? null;
        if (learned && catalog) return Math.min(learned, catalog);
        return learned || catalog || null;
    }
    recordContextOverflow(channelId, upstreamModel, estInputTokens, errText = '', accountId = '') {
        return this.contextLimits.recordOverflow(channelId, upstreamModel, estInputTokens, errText, accountId);
    }
    listLearnedContextLimits() {
        return this.contextLimits.listAll();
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
                queueTimeoutMs: context.fallbackDefaults?.queueTimeoutMs ?? 3000,
                enabled: true,
                targets: context.fallbackTargets,
                createdAt: 0,
                updatedAt: 0,
            };
        }
        if (!route) {
            throw new NoAvailableAccountError(`全局路由未找到模型 "${requestedModel}"，请在「全局路由」配置规则或在对应反代专区启用该模型`, 404);
        }
        if (context.allowedChannels && context.allowedChannels.size > 0) {
            const scopedTargets = route.targets.filter((t) => context.allowedChannels.has(t.channelId));
            if (scopedTargets.length === 0) {
                throw new NoAvailableAccountError(`当前 API Key 未授权访问模型 "${requestedModel}" 所属的反代专区`, 403);
            }
            route = { ...route, targets: scopedTargets };
        }
        let stickyScope = `global:${route.unifiedModel}`;
        let contextRouting = null;
        const estTokens = Number(context.estimatedInputTokens || 0);
        const reqMaxOut = Number(context.requestedMaxOutputTokens || 4096);
        const enabledNow = route.targets.filter((t) => t.enabled);
        if (estTokens > 0 && enabledNow.length > 1) {
            const fitting = [];
            const overflowed = [];
            for (const t of enabledNow) {
                const maxCtx = this.getTargetMaxContextTokens(t);
                const safeCap = maxCtx ? computeSafeInputBudget(maxCtx, reqMaxOut) : null;
                if (safeCap !== null && estTokens > safeCap) {
                    overflowed.push({ target: t, maxContextTokens: maxCtx, safeCap });
                } else {
                    fitting.push(t);
                }
            }
            if (overflowed.length > 0 && fitting.length > 0) {
                route = { ...route, targets: fitting };
                // Separate sticky tier for long-context overflow so prompt cache stays hot on 1M channels
                // while shorter turns (e.g. post-/compact) instantly return to FREE P1 short-context channels!
                stickyScope = `global:${route.unifiedModel}:ctx=long`;
                contextRouting = {
                    estimatedInputTokens: estTokens,
                    skippedCount: overflowed.length,
                    skippedTargets: overflowed.map((o) => ({
                        channelId: o.target.channelId,
                        upstreamModel: o.target.upstreamModel,
                        maxContextTokens: o.maxContextTokens,
                    })),
                    mode: 'overflow-long',
                };
            } else if (fitting.length === 0 && overflowed.length > 0) {
                // Fail-safe: never artificially reject when estimation exceeds all known caps — try largest context first!
                const reordered = [...overflowed]
                    .sort((a, b) => (b.maxContextTokens || 0) - (a.maxContextTokens || 0))
                    .map((o, idx) => ({ ...o.target, priority: idx + 1 }));
                route = { ...route, targets: reordered };
                stickyScope = `global:${route.unifiedModel}:ctx=long`;
                contextRouting = {
                    estimatedInputTokens: estTokens,
                    skippedCount: 0,
                    skippedTargets: [],
                    mode: 'largest-fallback',
                };
            }
        }
        const lease = await this.acquireForRoute(route, context, stickyScope);
        if (contextRouting && lease) {
            lease.contextRouting = contextRouting;
        }
        return lease;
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
    hasPotentiallyRecoverableAccount(route, excludeAccountIds, deadline, now = Date.now()) {
        const enabledTargets = route.targets.filter((t) => t.enabled);
        for (const t of enabledTargets) {
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel))
                continue;
            const pinnedAcc = t.accountId ? String(t.accountId).trim() : '';
            for (const acc of this.deps.listChannelAccounts(t.channelId)) {
                if (pinnedAcc && acc.id !== pinnedAcc)
                    continue;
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
                const activeList = this.deps.cooldownRepo?.listActiveForAccount?.(acc.id, now) ?? [];
                const matchedCooldown = activeList.find((c) => {
                    const cm = String(c.model || '').toLowerCase();
                    return cm === '*' || cm === String(t.upstreamModel || '').toLowerCase() || cm === canon.toLowerCase();
                });
                const pacingUnlock = this.getPacingUnlockAt(acc.id, now);
                const blockUntil = Math.max(acc.cooldownUntil && acc.cooldownUntil > now ? acc.cooldownUntil : 0, matchedCooldown?.cooldownUntil || 0, pacingUnlock);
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
            const pinnedAcc = t.accountId ? String(t.accountId).trim() : '';
            for (const acc of this.deps.listChannelAccounts(t.channelId)) {
                if (pinnedAcc && acc.id !== pinnedAcc)
                    continue;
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
                const activeList = this.deps.cooldownRepo?.listActiveForAccount?.(acc.id, now) ?? [];
                const matchedCooldown = activeList.find((c) => {
                    const cm = String(c.model || '').toLowerCase();
                    return cm === '*' || cm === String(t.upstreamModel || '').toLowerCase() || cm === canon.toLowerCase();
                });
                const pacingUnlock = this.getPacingUnlockAt(acc.id, now);
                const blockUntil = Math.max(acc.cooldownUntil && acc.cooldownUntil > now ? acc.cooldownUntil : 0, matchedCooldown?.cooldownUntil || 0, pacingUnlock);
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
        while (true) {
            if (context.signal?.aborted) {
                throw new NoAvailableAccountError('请求在排队等待槽位期间已取消', 499);
            }
            const nowLoop = Date.now();
            const allowStickyOverflow = nowLoop >= stickyWaitDeadline;
            const lease = this.tryAcquireSync(effectiveRoute, effectiveStickyScope, sessionKey, context.excludeAccountIds, directInnerStrategy, {
                allowStickyOverflow,
                preserveStickyOnOverflow,
            });
            if (lease)
                return lease;
            if (shortCooldownCapMs > 0 && !this.hasPotentiallyRecoverableAccount(effectiveRoute, context.excludeAccountIds, deadline, nowLoop)) {
                const maxShortDeadline = startedAt + shortCooldownCapMs;
                const budgetLeft = maxShortDeadline - nowLoop;
                if (budgetLeft > 200) {
                    const earliestShort = this.getEarliestShortCooldownUnlock(effectiveRoute, context.excludeAccountIds, Math.min(10_500, budgetLeft), nowLoop);
                    if (earliestShort !== null) {
                        deadline = Math.max(deadline, Math.min(maxShortDeadline, earliestShort + 300));
                    }
                }
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0 || !this.hasPotentiallyRecoverableAccount(effectiveRoute, context.excludeAccountIds, deadline, nowLoop)) {
                const diag = this.diagnoseUnavailableRoute(effectiveRoute, context.excludeAccountIds);
                throw new NoAvailableAccountError(diag.message, 429, {
                    retryAfterSec: diag.retryAfterSec,
                    primaryChannelId: diag.primaryChannelId,
                    primaryUpstreamModel: diag.primaryUpstreamModel,
                });
            }
            const wantedChannels = new Set(effectiveRoute.targets.filter((t) => t.enabled).map((t) => t.channelId));
            const waitStep = !allowStickyOverflow && stickyWaitDeadline > nowLoop
                ? Math.min(remaining, Math.max(25, stickyWaitDeadline - nowLoop), 250)
                : Math.min(remaining, 250);
            await this.waitForSlot(waitStep, wantedChannels, context.signal);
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
        let busyCount = 0;
        let zeroCredits = 0;
        let limiterBlocked = 0;
        let cooldownBlocked = 0;
        let earliestUnlockAt = null;
        let latestReason = '';
        for (const t of enabledTargets) {
            if (!this.isTargetModelEnabled(t.channelId, t.upstreamModel)) {
                disabledModelTargets++;
                continue;
            }
            const pinnedTargetAcc = t.accountId ? String(t.accountId).trim() : '';
            for (const acc of this.deps.listChannelAccounts(t.channelId)) {
                if (pinnedTargetAcc && acc.id !== pinnedTargetAcc)
                    continue;
                if (!acc.enabled) {
                    disabledAccounts++;
                    continue;
                }
                if (t.channelId === 'custom-api' && !matchCustomApiAccountModel(acc, t.upstreamModel)) {
                    continue;
                }
                enabledAccounts++;
                if (excludeAccountIds?.has(acc.id))
                    continue;
                const canon = this.canonicalModel(t.channelId, t.upstreamModel);
                const activeList = this.deps.cooldownRepo?.listActiveForAccount?.(acc.id, now) ?? [];
                const matchedCooldown = activeList.find((c) => {
                    const cm = String(c.model || '').toLowerCase();
                    const um = String(t.upstreamModel || '').toLowerCase();
                    const uCanon = canon.toLowerCase();
                    return cm === '*' || cm === um || cm === uCanon;
                });
                const accCooldown = acc.cooldownUntil && acc.cooldownUntil > now ? acc.cooldownUntil : 0;
                if (this.isModelBlockedByCooldown(acc, t.upstreamModel, now) || accCooldown > 0) {
                    cooldownBlocked++;
                    const until = Math.max(matchedCooldown?.cooldownUntil || 0, accCooldown);
                    if (until > now && (earliestUnlockAt === null || until < earliestUnlockAt)) {
                        earliestUnlockAt = until;
                    }
                    if (!latestReason && matchedCooldown?.reason) {
                        latestReason = String(matchedCooldown.reason);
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
                if (this.deps.accountLimiter?.evaluate(acc, false, now, canon)?.limited) {
                    limiterBlocked++;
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
            if (disabledModelTargets > 0 && disabledAccounts === 0) {
                parts.push(`${disabledModelTargets} 个目标模型已在对应专区停用`);
            }
            else {
                parts.push(disabledAccounts > 0 ? `${disabledAccounts} 个账号已停用` : '目标渠道暂无启用账号');
            }
        }
        else {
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
                if (!retryAfterSec)
                    retryAfterSec = 3;
            }
            if (limiterBlocked > 0)
                parts.push(`${limiterBlocked} 个账号触发本地限流配额`);
            if (zeroCredits > 0)
                parts.push(`${zeroCredits} 个账号积分余额为 0`);
        }
        if (latestReason) {
            parts.push(`最近上游原因: ${latestReason.slice(0, 140)}`);
        }
        const suffix = parts.length > 0 ? `（${parts.join('；')}）` : '';
        return {
            message: `模型 "${route.unifiedModel}" 所有顺位渠道账号均不可用、冷却中或已达并发/限额上限${suffix}`,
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
                const pinnedAcc = target.accountId ? String(target.accountId).trim() : '';
                const accs = this.deps.listChannelAccounts(target.channelId);
                for (const acc of accs) {
                    if (pinnedAcc && acc.id !== pinnedAcc)
                        continue;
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
                    const accounts = this.deps.listChannelAccounts(sticky.channelId);
                    const acc = accounts.find((a) => a.id === sticky.accountId);
                    if (acc && this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds) && allowStickyForExpiringStrategy(target, acc)) {
                        sticky.expiresAt = now + route.stickyTtlSec * 1000;
                        return this.reserveSlot(route, stickyScope, target, acc, true, sessionKey, false);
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
                const pinnedAcc = target.accountId ? String(target.accountId).trim() : '';
                const accs = this.deps.listChannelAccounts(target.channelId);
                for (const acc of accs) {
                    if (pinnedAcc && acc.id !== pinnedAcc)
                        continue;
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
        // 3. Priority-cascaded per-channel selection (or weighted round-robin across targets)
        const innerStrategy = directInnerStrategy ??
            (route.strategy === 'balance-first'
                ? 'balance-first'
                : route.strategy === 'weighted-rr'
                    ? 'round-robin'
                    : 'expiry-first');
        const orderedTargets = route.strategy === 'weighted-rr' && enabledTargets.length > 1
            ? (() => {
                const weights = enabledTargets.map((t) => Math.max(1, Math.min(20, Math.round(t.weight ?? 1))));
                const totalWeight = weights.reduce((sum, w) => sum + w, 0);
                const currentWeights = new Array(enabledTargets.length).fill(0);
                const expanded = [];
                for (let step = 0; step < totalWeight; step++) {
                    let bestIdx = 0;
                    for (let idx = 0; idx < enabledTargets.length; idx++) {
                        currentWeights[idx] += weights[idx];
                        if (currentWeights[idx] > currentWeights[bestIdx]) {
                            bestIdx = idx;
                        }
                    }
                    currentWeights[bestIdx] -= totalWeight;
                    expanded.push(enabledTargets[bestIdx]);
                }
                const start = this.rrCounter % expanded.length;
                const rotated = [...expanded.slice(start), ...expanded.slice(0, start)];
                const dedup = [];
                const seen = new Set();
                for (const t of rotated) {
                    const targetKey = `${t.channelId}::${t.accountId || '*'}::${t.upstreamModel}`;
                    if (!seen.has(targetKey)) {
                        seen.add(targetKey);
                        dedup.push(t);
                    }
                }
                return dedup;
            })()
            : enabledTargets;
        for (const target of orderedTargets) {
            const pinnedAcc = target.accountId ? String(target.accountId).trim() : '';
            let accs = this.deps
                .listChannelAccounts(target.channelId)
                .filter((a) => (!pinnedAcc || a.id === pinnedAcc) && this.isEligibleForModel(a, target.upstreamModel, now, excludeAccountIds));
            if (accs.length === 0)
                continue;
            let effectiveInnerStrategy = innerStrategy;
            let selectorExtra = undefined;
            if (target.channelId === 'custom-api') {
                const cCfg = this.deps.getChannelConfig?.('custom-api');
                if (!directInnerStrategy && cCfg?.loadBalanceStrategy) {
                    effectiveInnerStrategy = cCfg.loadBalanceStrategy;
                }
                selectorExtra = {
                    getWeight: getCustomApiWeight,
                    getLatencyMs: (a) => getCustomApiLatencyMs(a.id),
                };
                if (accs.length > 1 && !pinnedAcc) {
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
            }
            const sorted = this.apply429SinkSort(sortEligibleAccounts(accs, effectiveInnerStrategy, this.inFlight, this.rrCounter++, now, selectorExtra), target.upstreamModel, now);
            return this.reserveSlot(route, stickyScope, target, sorted[0], false, sessionKey, preserveExistingSticky);
        }
        return null;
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
                if (outcome?.transientConcurrency) {
                    this.recordAdaptiveConcurrencyHit(lease.account, cur, nowRel);
                }
                const targetModelKey = outcome.accountWide ? '*' : canonModel;
                if (this.deps.cooldownRepo) {
                    this.deps.cooldownRepo.recordFailure(lease.account.id, targetModelKey, {
                        is429: outcome.is429 ?? outcome.rateLimited,
                        cooldownMs: outcome.cooldownMs,
                        reason: outcome.reason,
                        transientConcurrency: Boolean(outcome.transientConcurrency),
                    });
                }
                else {
                    const cooldownUntil = nowRel + (outcome.cooldownMs ?? 60_000);
                    lease.account.cooldownUntil = cooldownUntil;
                    this.deps.onCooldownAccount?.(lease.channelId, lease.account.id, cooldownUntil);
                }
            }
            else if (!outcome || outcome.success !== false) {
                this.recordAdaptiveConcurrencySuccess(lease.account, nowRel);
                this.deps.cooldownRepo?.recordSuccess(lease.account.id, canonModel, lease.acquiredAt);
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
        this.wakeOneWaiter(lease.channelId);
    }
    waitForSlot(ms, channelIds, signal) {
        if (signal?.aborted)
            return Promise.resolve();
        if (this.waiters.length >= MAX_WAITERS) {
            return Promise.reject(new NoAvailableAccountError('网关请求并发排队已达上限，请稍后重试', 429, { retryAfterSec: 3 }));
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
                channelIds,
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
            this.waiters.push(waiter);
        });
    }
}
