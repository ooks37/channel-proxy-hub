export function getEffectiveNearestExpiryAt(account, now = Date.now()) {
    const pkgs = Array.isArray(account?.quotaDetail?.packages) ? account.quotaDetail.packages : [];
    let earliest = null;
    let hasFutureDatedPkg = false;
    for (const p of pkgs) {
        if (!p || typeof p.expiresAt !== 'number' || !Number.isFinite(p.expiresAt) || p.expiresAt <= now)
            continue;
        hasFutureDatedPkg = true;
        if (typeof p.remain === 'number' && p.remain <= 0)
            continue;
        if (earliest === null || p.expiresAt < earliest) {
            earliest = p.expiresAt;
        }
    }
    if (hasFutureDatedPkg) {
        return earliest;
    }
    if (account?.nearestExpiryAt && Number.isFinite(account.nearestExpiryAt) && account.nearestExpiryAt > now) {
        return account.nearestExpiryAt;
    }
    return null;
}

export const SHORT_EXPIRY_WINDOW_MS = 72 * 3600_000;
const DAILY_PACK_RE = /(daily_points|daily_checkin|每日积分|每日免费额度|今日|限时|Bonus Pack|裂变包)/i;

/**
 * Detects whether an account currently holds short-term / daily check-in credits
 * (packages expiring within `windowMs` or explicit daily/check-in packages or upstream expiringRemain > 0).
 */
export function getShortTermExpiringInfo(account, now = Date.now(), windowMs = SHORT_EXPIRY_WINDOW_MS) {
    const pkgs = Array.isArray(account?.quotaDetail?.packages) ? account.quotaDetail.packages : [];
    let matchedCount = 0;
    let earliestExp = null;
    let remainSum = 0;
    let hasItemizedExpiryPkg = false;
    for (const p of pkgs) {
        if (!p)
            continue;
        const pRemain = p.remain == null ? null : Number(p.remain);
        const hasNumericExp = typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt);
        const label = `${String(p.id || '')} ${String(p.name || '')}`;
        if ((hasNumericExp && p.expiresAt > now) || DAILY_PACK_RE.test(label)) {
            hasItemizedExpiryPkg = true;
        }
        if (pRemain !== null && (!Number.isFinite(pRemain) || pRemain <= 0))
            continue;
        if (hasNumericExp) {
            if (p.expiresAt <= now)
                continue;
            if (p.expiresAt - now <= windowMs) {
                matchedCount++;
                if (earliestExp === null || p.expiresAt < earliestExp)
                    earliestExp = p.expiresAt;
                if (pRemain !== null)
                    remainSum += pRemain;
            }
            continue;
        }
        if (DAILY_PACK_RE.test(label) && (pRemain === null || pRemain > 0)) {
            matchedCount++;
            if (pRemain !== null)
                remainSum += pRemain;
        }
    }
    if (matchedCount > 0) {
        const effRemain = remainSum > 0
            ? remainSum
            : Number(account?.quotaDetail?.expiringRemain ?? account?.remainCredits ?? 0) || 0;
        if (effRemain > 0 || account?.remainCredits == null) {
            return {
                hasExpiring: true,
                expiresAt: earliestExp ?? (now + windowMs),
                remain: Math.round(effRemain * 100) / 100,
            };
        }
    }
    const effExp = getEffectiveNearestExpiryAt(account, now);
    const explicitExpRem = account?.quotaDetail?.expiringRemain;
    if (effExp !== null && effExp > now && (effExp - now) <= windowMs) {
        if (explicitExpRem == null || Number(explicitExpRem) > 0) {
            const rem = Number(explicitExpRem ?? account?.remainCredits ?? 0) || 0;
            return {
                hasExpiring: true,
                expiresAt: effExp,
                remain: Math.round(rem * 100) / 100,
            };
        }
    }
    if (!hasItemizedExpiryPkg && effExp === null && explicitExpRem != null && Number(explicitExpRem) > 0) {
        const rem = Number(explicitExpRem);
        if (account?.remainCredits == null || Number(account.remainCredits) > 0) {
            return {
                hasExpiring: true,
                expiresAt: now + windowMs,
                remain: Math.round(rem * 100) / 100,
            };
        }
    }
    return { hasExpiring: false, expiresAt: null, remain: 0 };
}
export function isAccountEligible(account, inFlightCount, now, excludedIds) {
    if (!account.enabled)
        return false;
    if (excludedIds?.has(account.id))
        return false;
    if (account.cooldownUntil && account.cooldownUntil > now)
        return false;
    if (account.remainCredits !== null && account.remainCredits <= 0 && !account.quotaDetail?.unlimited)
        return false;
    const maxConc = Math.max(1, account.maxConcurrency || 2);
    if (inFlightCount >= maxConc)
        return false;
    return true;
}
/**
 * Sorts eligible accounts according to strategy:
 * - expiry-first (FEFO): accounts with nearestExpiryAt > now come first (earliest expiry first);
 *   ties broken by higher remaining balance, then lower inFlight ratio, then priority.
 */
function gcd(a, b) {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y !== 0) {
        const t = y;
        y = x % y;
        x = t;
    }
    return x || 1;
}
export function buildSmoothWeightedOrder(list, getWeightFn, cursor = 0, getKeyFn = (item) => item.id) {
    if (list.length <= 1)
        return [...list];
    const rawWeights = list.map((item) => {
        const w = Number(getWeightFn ? getWeightFn(item) : (item?.weight ?? 10));
        return Number.isFinite(w) ? Math.min(100, Math.max(1, Math.round(w))) : 10;
    });
    const div = rawWeights.reduce((acc, w) => gcd(acc, w), rawWeights[0]);
    const reduced = rawWeights.map((w) => Math.max(1, Math.round(w / div)));
    const maxReduced = Math.max(...reduced, 1);
    const normWeights = maxReduced > 20
        ? reduced.map((w) => Math.max(1, Math.round((w / maxReduced) * 20)))
        : reduced;
    const slots = [];
    const totalSlots = normWeights.reduce((s, w) => s + w, 0);
    const cur = new Array(list.length).fill(0);
    for (let step = 0; step < totalSlots; step++) {
        let bestIdx = 0;
        for (let i = 0; i < list.length; i++) {
            cur[i] += normWeights[i];
            if (cur[i] > cur[bestIdx])
                bestIdx = i;
        }
        cur[bestIdx] -= totalSlots;
        slots.push(list[bestIdx]);
    }
    const safeCursor = Math.max(0, Math.floor(Number(cursor) || 0));
    const start = safeCursor % slots.length;
    const rotated = [...slots.slice(start), ...slots.slice(0, start)];
    const dedup = [];
    const seen = new Set();
    for (const item of rotated) {
        const key = getKeyFn(item);
        if (!seen.has(key)) {
            seen.add(key);
            dedup.push(item);
        }
    }
    return dedup;
}
export function sortEligibleAccounts(accounts, strategy, inFlightMap, rrCursor, now, extra = {}) {
    const list = [...accounts];
    if (list.length <= 1)
        return list;
    if (strategy === 'round-robin') {
        const offset = rrCursor % list.length;
        return [...list.slice(offset), ...list.slice(0, offset)];
    }
    if (strategy === 'weighted-rr') {
        const getW = extra.getWeight || ((acc) => Number(acc?.weight ?? 10));
        return buildSmoothWeightedOrder(list, getW, rrCursor, (acc) => acc.id);
    }
    if (strategy === 'random') {
        for (let i = list.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = list[i];
            list[i] = list[j];
            list[j] = tmp;
        }
        return list;
    }
    // Build rotated index map so equal-rank accounts distribute evenly instead of hammering account #0
    const rrOrder = new Map();
    const len = Math.max(1, list.length);
    const offset = rrCursor % len;
    for (let i = 0; i < list.length; i++) {
        rrOrder.set(list[i].id, (i - offset + len) % len);
    }
    list.sort((a, b) => {
        if (strategy === 'priority-failover' || strategy === 'priority') {
            if (a.priority !== b.priority)
                return a.priority - b.priority;
            const aLoad = (inFlightMap.get(a.id) ?? 0) / Math.max(1, a.maxConcurrency || 2);
            const bLoad = (inFlightMap.get(b.id) ?? 0) / Math.max(1, b.maxConcurrency || 2);
            if (aLoad !== bLoad)
                return aLoad - bLoad;
            return (rrOrder.get(a.id) ?? 0) - (rrOrder.get(b.id) ?? 0);
        }
        if (strategy === 'least-latency') {
            const aRaw = extra.getLatencyMs ? extra.getLatencyMs(a) : null;
            const bRaw = extra.getLatencyMs ? extra.getLatencyMs(b) : null;
            // Probe unmeasured endpoints first (-1) instead of starving them at MAX_SAFE_INTEGER forever
            const aLat = aRaw !== null && Number.isFinite(aRaw) ? aRaw : -1;
            const bLat = bRaw !== null && Number.isFinite(bRaw) ? bRaw : -1;
            if (aLat !== bLat)
                return aLat - bLat;
        }
        else if (strategy === 'least-load' || strategy === 'least-used') {
            const aLoad = (inFlightMap.get(a.id) ?? 0) / Math.max(1, a.maxConcurrency || 2);
            const bLoad = (inFlightMap.get(b.id) ?? 0) / Math.max(1, b.maxConcurrency || 2);
            if (aLoad !== bLoad)
                return aLoad - bLoad;
        }
        else if (strategy === 'expiry-first') {
            const aExpEff = getEffectiveNearestExpiryAt(a, now);
            const bExpEff = getEffectiveNearestExpiryAt(b, now);
            const aExp = aExpEff ?? Number.MAX_SAFE_INTEGER;
            const bExp = bExpEff ?? Number.MAX_SAFE_INTEGER;
            if (aExp !== bExp)
                return aExp - bExp;
            // Treat unknown/unlimited (null) as high capacity rather than 0
            const aBal = a.remainCredits ?? Number.MAX_SAFE_INTEGER;
            const bBal = b.remainCredits ?? Number.MAX_SAFE_INTEGER;
            if (aBal !== bBal)
                return bBal - aBal;
        }
        else if (strategy === 'balance-first') {
            const aBal = a.remainCredits ?? Number.MAX_SAFE_INTEGER;
            const bBal = b.remainCredits ?? Number.MAX_SAFE_INTEGER;
            if (aBal !== bBal)
                return bBal - aBal;
        }
        if (a.priority !== b.priority)
            return a.priority - b.priority;
        const aLoad = (inFlightMap.get(a.id) ?? 0) / Math.max(1, a.maxConcurrency || 2);
        const bLoad = (inFlightMap.get(b.id) ?? 0) / Math.max(1, b.maxConcurrency || 2);
        if (aLoad !== bLoad)
            return aLoad - bLoad;
        return (rrOrder.get(a.id) ?? 0) - (rrOrder.get(b.id) ?? 0);
    });
    return list;
}
