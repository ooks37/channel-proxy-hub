const TOKEN_TTL_MS = 120_000;
const POOL_MAX = 500;
const PENDING_CLAIM_TTL_MS = 6 * 3600_000;
const PENDING_CLAIMS_META_KEY = 'zcode_pending_claims_v1';
function normalizeBucket(region) {
    const r = String(region || '').trim().toLowerCase();
    if (r === 'intl' || r === 'ga' || r === 'sgp' || r === 'global')
        return 'intl';
    return 'cn';
}
function createBucket() {
    return {
        queue: [],
        requiredFlag: false,
        lastSyncAt: null,
        lastChallengeAt: null,
        lastClaimChallengeAt: null,
        lastMintAt: null,
        minted: 0,
        consumed: 0,
        rejected: 0,
        claimChallenges: 0,
        stale: 0,
        cachedConfig: null,
        pendingClaims: new Map(),
    };
}
class ZCodeCaptchaPool {
    db = null;
    buckets = {
        cn: createBucket(),
        intl: createBucket(),
    };
    attachDb(db) {
        this.db = db || null;
        if (!this.db?.prepare) return;
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(PENDING_CLAIMS_META_KEY);
            if (!row?.value) return;
            const arr = JSON.parse(row.value);
            if (!Array.isArray(arr)) return;
            const now = Date.now();
            for (const item of arr) {
                if (!item?.planId || !item?.channelId) continue;
                if (now - Number(item.lastSeenAt || 0) > PENDING_CLAIM_TTL_MS) continue;
                const bucket = item.region === 'intl' || item.channelId === 'zcode-intl' ? 'intl' : 'cn';
                const accs = Array.isArray(item.accountIds) ? item.accountIds.map(String).filter(Boolean) : [];
                if (accs.length === 0) continue;
                const key = `${item.channelId}:${item.planId}`;
                this.buckets[bucket].pendingClaims.set(key, {
                    channelId: String(item.channelId),
                    region: bucket,
                    planId: String(item.planId),
                    planName: String(item.planName || item.planId),
                    activityId: item.activityId === 'weekly_claim' ? 'weekly_claim' : 'daily_claim',
                    campaignId: String(item.campaignId || ''),
                    accountIds: new Set(accs),
                    discoveredAt: Number(item.discoveredAt || now),
                    lastSeenAt: Number(item.lastSeenAt || now),
                });
            }
        } catch {
            // best-effort hydration
        }
    }
    _persistPendingClaims() {
        if (!this.db?.prepare) return;
        try {
            const list = [];
            for (const b of [this.buckets.cn, this.buckets.intl]) {
                for (const entry of b.pendingClaims.values()) {
                    if (entry.accountIds.size === 0) continue;
                    list.push({
                        channelId: entry.channelId,
                        region: entry.region,
                        planId: entry.planId,
                        planName: entry.planName,
                        activityId: entry.activityId || 'daily_claim',
                        campaignId: entry.campaignId || '',
                        accountIds: Array.from(entry.accountIds),
                        discoveredAt: entry.discoveredAt,
                        lastSeenAt: entry.lastSeenAt,
                    });
                }
            }
            this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(
                PENDING_CLAIMS_META_KEY,
                JSON.stringify(list),
            );
        } catch {
            // best-effort persistence
        }
    }
    pruneExpired(b, now = Date.now()) {
        while (b.queue.length > 0 && now - b.queue[0].mintedAt > TOKEN_TTL_MS) {
            b.queue.shift();
            b.stale++;
        }
        let prunedPending = false;
        for (const [k, entry] of b.pendingClaims.entries()) {
            if (now - entry.lastSeenAt > PENDING_CLAIM_TTL_MS || entry.accountIds.size === 0) {
                b.pendingClaims.delete(k);
                prunedPending = true;
            }
        }
        if (prunedPending) this._persistPendingClaims();
    }
    isRequired(region = 'cn') {
        if (['1', 'true', 'yes', 'on'].includes(String(process.env.ZCODE_REQUIRE_CAPTCHA || '').toLowerCase())) {
            return true;
        }
        return this.buckets[region].requiredFlag;
    }
    setRequired(required, region = 'cn') {
        const b = this.buckets[region];
        b.requiredFlag = required;
        b.lastSyncAt = Date.now();
    }
    setConfig(cfg, region) {
        const bucket = region ?? normalizeBucket(cfg.region);
        const b = this.buckets[bucket];
        b.cachedConfig = cfg;
        b.requiredFlag = cfg.enabled && !cfg.skipModelRequest;
        b.lastSyncAt = Date.now();
    }
    getConfig(region = 'cn') {
        return this.buckets[region].cachedConfig;
    }
    noteChallenge(region = 'cn', opts = {}) {
        const b = this.buckets[region];
        const now = Date.now();
        b.rejected++;
        b.lastChallengeAt = now;
        if (opts && opts.forClaim) {
            b.claimChallenges++;
            b.lastClaimChallengeAt = now;
            // Do NOT force model inference to consume slider tokens when upstream config says skipModelRequest=true
            if (!b.cachedConfig?.skipModelRequest) {
                b.requiredFlag = true;
            }
            return;
        }
        b.requiredFlag = true;
    }
    recordPendingClaim(info) {
        if (!info || !info.planId)
            return;
        const bucket = info.region === 'intl' || info.channelId === 'zcode-intl' ? 'intl' : 'cn';
        const channelId = info.channelId || (bucket === 'intl' ? 'zcode-intl' : 'zcode-cn');
        const planId = String(info.planId).trim();
        if (!planId)
            return;
        const b = this.buckets[bucket];
        const now = Date.now();
        this.pruneExpired(b, now);
        const key = `${channelId}:${planId}`;
        let entry = b.pendingClaims.get(key);
        if (!entry) {
            entry = {
                channelId,
                region: bucket,
                planId,
                planName: String(info.planName || planId),
                activityId: info.activityId === 'weekly_claim' ? 'weekly_claim' : 'daily_claim',
                campaignId: info.campaignId ? String(info.campaignId).trim() : '',
                accountIds: new Set(),
                discoveredAt: now,
                lastSeenAt: now,
            };
            b.pendingClaims.set(key, entry);
        }
        if (info.planName && String(info.planName).trim()) {
            entry.planName = String(info.planName).trim();
        }
        if (info.activityId === 'weekly_claim' || info.activityId === 'daily_claim') {
            entry.activityId = info.activityId;
        }
        if (info.campaignId && String(info.campaignId).trim()) {
            entry.campaignId = String(info.campaignId).trim();
        }
        if (info.accountId) {
            entry.accountIds.add(String(info.accountId));
        }
        entry.lastSeenAt = now;
        this._persistPendingClaims();
    }
    clearPendingClaims(region) {
        const targets = region ? [this.buckets[region]] : [this.buckets.cn, this.buckets.intl];
        let cleared = 0;
        for (const b of targets) {
            if (!b) continue;
            cleared += b.pendingClaims.size;
            b.pendingClaims.clear();
        }
        if (cleared > 0) this._persistPendingClaims();
        return cleared;
    }
    resolvePendingClaim(channelId, planId, accountId) {
        const bucket = channelId === 'zcode-intl' ? 'intl' : 'cn';
        const b = this.buckets[bucket];
        const key = `${channelId}:${String(planId || '').trim()}`;
        const entry = b.pendingClaims.get(key);
        if (!entry)
            return;
        if (accountId) {
            entry.accountIds.delete(String(accountId));
        }
        else {
            entry.accountIds.clear();
        }
        if (entry.accountIds.size === 0) {
            b.pendingClaims.delete(key);
        }
        this._persistPendingClaims();
    }
    getPendingClaims(region) {
        const now = Date.now();
        const buckets = region ? [this.buckets[region]] : [this.buckets.cn, this.buckets.intl];
        const list = [];
        for (const b of buckets) {
            this.pruneExpired(b, now);
            for (const entry of b.pendingClaims.values()) {
                list.push({
                    channelId: entry.channelId,
                    region: entry.region,
                    planId: entry.planId,
                    planName: entry.planName,
                    activityId: entry.activityId || 'daily_claim',
                    campaignId: entry.campaignId || '',
                    accountIds: Array.from(entry.accountIds),
                    accountCount: entry.accountIds.size,
                    discoveredAt: entry.discoveredAt,
                    lastSeenAt: entry.lastSeenAt,
                });
            }
        }
        return list.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    }
    push(tokens) {
        const now = Date.now();
        let accepted = 0;
        for (const item of tokens) {
            const param = String(item.param || '').trim();
            if (!param)
                continue;
            const bucket = item.bucket === 'cn' || item.bucket === 'intl' ? item.bucket : normalizeBucket(item.region);
            const b = this.buckets[bucket];
            this.pruneExpired(b, now);
            const defaultRegionCode = b.cachedConfig?.region || (bucket === 'intl' ? 'sgp' : 'sgp');
            const region = String(item.region || b.cachedConfig?.region || defaultRegionCode).trim() || defaultRegionCode;
            if (b.queue.length >= POOL_MAX) {
                b.queue.shift();
            }
            b.queue.push({ param, region, mintedAt: now });
            b.minted++;
            b.lastMintAt = now;
            accepted++;
        }
        return accepted;
    }
    take(region = 'cn') {
        const now = Date.now();
        const b = this.buckets[region];
        this.pruneExpired(b, now);
        const token = b.queue.shift() ?? null;
        if (token)
            b.consumed++;
        return token;
    }
    getStats(region) {
        const now = Date.now();
        this.pruneExpired(this.buckets.cn, now);
        this.pruneExpired(this.buckets.intl, now);
        if (region) {
            const b = this.buckets[region];
            const oldestAgeMs = b.queue.length > 0 ? Math.max(0, now - b.queue[0].mintedAt) : null;
            return {
                region,
                ready: b.queue.length,
                required: this.isRequired(region),
                ttlMs: TOKEN_TTL_MS,
                oldestAgeMs,
                minted: b.minted,
                consumed: b.consumed,
                rejected: b.rejected,
                claimChallenges: b.claimChallenges,
                stale: b.stale,
                lastSyncAt: b.lastSyncAt,
                lastChallengeAt: b.lastChallengeAt,
                lastClaimChallengeAt: b.lastClaimChallengeAt,
                lastMintAt: b.lastMintAt,
                config: b.cachedConfig,
                pendingClaims: this.getPendingClaims(region),
            };
        }
        const cn = this.buckets.cn;
        const intl = this.buckets.intl;
        const oldestList = [cn.queue[0]?.mintedAt, intl.queue[0]?.mintedAt].filter((x) => typeof x === 'number');
        return {
            ready: cn.queue.length + intl.queue.length,
            required: this.isRequired('cn') || this.isRequired('intl'),
            ttlMs: TOKEN_TTL_MS,
            oldestAgeMs: oldestList.length ? Math.max(0, now - Math.min(...oldestList)) : null,
            minted: cn.minted + intl.minted,
            consumed: cn.consumed + intl.consumed,
            rejected: cn.rejected + intl.rejected,
            claimChallenges: cn.claimChallenges + intl.claimChallenges,
            stale: cn.stale + intl.stale,
            lastSyncAt: Math.max(cn.lastSyncAt ?? 0, intl.lastSyncAt ?? 0) || null,
            lastChallengeAt: Math.max(cn.lastChallengeAt ?? 0, intl.lastChallengeAt ?? 0) || null,
            lastClaimChallengeAt: Math.max(cn.lastClaimChallengeAt ?? 0, intl.lastClaimChallengeAt ?? 0) || null,
            lastMintAt: Math.max(cn.lastMintAt ?? 0, intl.lastMintAt ?? 0) || null,
            config: cn.cachedConfig ?? intl.cachedConfig,
            pendingClaims: this.getPendingClaims(),
            byRegion: {
                cn: this.getStats('cn'),
                intl: this.getStats('intl'),
            },
        };
    }
}
export const zcodeCaptchaPool = new ZCodeCaptchaPool();
