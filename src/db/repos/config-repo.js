import crypto from 'node:crypto';

function parseExtraSchedules(raw) {
    if (typeof raw !== 'string' || !raw.trim())
        return [];
    try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
    }
    catch {
        return [];
    }
}

function mapRow(row) {
    const rawRetries = row.max_retries;
    const rawMaxPerProxy = row.max_accounts_per_proxy;
    return {
        channelId: row.channel_id,
        apiKey: String(row.api_key),
        autoCheckinEnabled: Number(row.auto_checkin_enabled) === 1,
        checkinCron: String(row.checkin_cron),
        autoClaimEnabled: Number(row.auto_claim_enabled) === 1,
        claimCron: String(row.claim_cron),
        defaultMaxConcurrency: Number(row.default_max_concurrency ?? 2),
        loadBalanceStrategy: row.load_balance_strategy,
        sessionAffinityTtlSec: Number(row.session_affinity_ttl_sec ?? 1800),
        maxRetries: rawRetries != null && Number.isFinite(Number(rawRetries)) ? Number(rawRetries) : null,
        maxAccountsPerProxy: rawMaxPerProxy != null && Number.isFinite(Number(rawMaxPerProxy)) ? Number(rawMaxPerProxy) : null,
        extraSchedules: parseExtraSchedules(row.extra_schedules_json),
        updatedAt: Number(row.updated_at),
    };
}

export class ConfigRepo {
    db;
    cache = new Map();
    static CACHE_TTL_MS = 3_000;
    constructor(db) {
        this.db = db;
    }
    getOrCreate(channelId, defaults) {
        const now = Date.now();
        const hit = this.cache.get(channelId);
        if (hit && now - hit.ts < ConfigRepo.CACHE_TTL_MS) {
            return hit.value;
        }
        const existing = this.db
            .prepare('SELECT * FROM channel_configs WHERE channel_id = ?')
            .get(channelId);
        if (existing) {
            const mapped = mapRow(existing);
            this.cache.set(channelId, { ts: now, value: mapped });
            return mapped;
        }
        const apiKey = `sk-${channelId}-${crypto.randomBytes(16).toString('hex')}`;
        const defaultStrategy = defaults?.loadBalanceStrategy ?? (channelId === 'custom-api' ? 'round-robin' : 'expiry-first');
        const defaultSticky = defaults?.sessionAffinityTtlSec ?? (channelId === 'custom-api' ? 0 : 1800);
        this.db
            .prepare(`INSERT INTO channel_configs
         (channel_id, api_key, auto_checkin_enabled, checkin_cron, auto_claim_enabled, claim_cron,
          default_max_concurrency, load_balance_strategy, session_affinity_ttl_sec, max_retries, max_accounts_per_proxy, extra_schedules_json, updated_at)
         VALUES (?, ?, 0, ?, 0, ?, ?, ?, ?, NULL, NULL, '[]', ?)`)
            .run(channelId, apiKey, defaults?.checkinCron ?? '0 9 * * *', defaults?.claimCron ?? '5 9 * * *', defaults?.defaultMaxConcurrency ?? 2, defaultStrategy, defaultSticky, now);
        const created = mapRow(this.db.prepare('SELECT * FROM channel_configs WHERE channel_id = ?').get(channelId));
        this.cache.set(channelId, { ts: now, value: created });
        return created;
    }
    update(channelId, patch) {
        const cur = this.getOrCreate(channelId);
        const nextExtra = patch.extraSchedules !== undefined ? patch.extraSchedules : cur.extraSchedules ?? [];
        const safeConc = patch.defaultMaxConcurrency != null && Number.isFinite(Number(patch.defaultMaxConcurrency))
            ? Math.min(50, Math.max(1, Math.round(Number(patch.defaultMaxConcurrency))))
            : cur.defaultMaxConcurrency;
        const safeSticky = patch.sessionAffinityTtlSec != null && Number.isFinite(Number(patch.sessionAffinityTtlSec))
            ? Math.min(86400, Math.max(0, Math.round(Number(patch.sessionAffinityTtlSec))))
            : cur.sessionAffinityTtlSec;
        let nextMaxRetries = cur.maxRetries ?? null;
        if (patch.maxRetries !== undefined) {
            if (patch.maxRetries === null || patch.maxRetries === '') {
                nextMaxRetries = null;
            }
            else if (Number.isFinite(Number(patch.maxRetries))) {
                nextMaxRetries = Math.min(15, Math.max(0, Math.round(Number(patch.maxRetries))));
            }
        }
        let nextMaxPerProxy = cur.maxAccountsPerProxy ?? null;
        if (patch.maxAccountsPerProxy !== undefined) {
            if (patch.maxAccountsPerProxy === null || patch.maxAccountsPerProxy === '') {
                nextMaxPerProxy = null;
            }
            else if (Number.isFinite(Number(patch.maxAccountsPerProxy))) {
                nextMaxPerProxy = Math.min(1000, Math.max(0, Math.round(Number(patch.maxAccountsPerProxy))));
            }
        }
        this.db
            .prepare(`UPDATE channel_configs SET
          api_key = ?, auto_checkin_enabled = ?, checkin_cron = ?,
          auto_claim_enabled = ?, claim_cron = ?, default_max_concurrency = ?,
          load_balance_strategy = ?, session_affinity_ttl_sec = ?, max_retries = ?, max_accounts_per_proxy = ?, extra_schedules_json = ?, updated_at = ?
         WHERE channel_id = ?`)
            .run(patch.apiKey ?? cur.apiKey, (patch.autoCheckinEnabled ?? cur.autoCheckinEnabled) ? 1 : 0, patch.checkinCron ?? cur.checkinCron, (patch.autoClaimEnabled ?? cur.autoClaimEnabled) ? 1 : 0, patch.claimCron ?? cur.claimCron, safeConc, patch.loadBalanceStrategy ?? cur.loadBalanceStrategy, safeSticky, nextMaxRetries, nextMaxPerProxy, JSON.stringify(nextExtra), Date.now(), channelId);
        this.cache.delete(channelId);
        return this.getOrCreate(channelId);
    }
}
