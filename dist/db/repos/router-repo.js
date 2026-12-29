import crypto from 'node:crypto';

function mapRow(row) {
    const targets = JSON.parse(String(row.targets_json || '[]'));
    targets.sort((a, b) => a.priority - b.priority);
    const rawRetries = row.max_retries;
    return {
        id: String(row.id),
        unifiedModel: String(row.unified_model),
        displayName: String(row.display_name),
        aliases: JSON.parse(String(row.aliases_json || '[]')),
        strategy: row.strategy,
        stickyTtlSec: Number(row.sticky_ttl_sec ?? 1800),
        queueTimeoutMs: Number(row.queue_timeout_ms ?? 3000),
        maxRetries: rawRetries != null && Number.isFinite(Number(rawRetries)) ? Number(rawRetries) : null,
        enabled: Number(row.enabled) === 1,
        targets,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

export class RouterRepo {
    db;
    allCache = null;
    static CACHE_TTL_MS = 3_000;
    constructor(db, onConfigChange) {
        this.onConfigChange = onConfigChange;
        this.db = db;
    }
    invalidate() {
        this.onConfigChange?.();
        this.allCache = null;
    }
    listAll() {
        const now = Date.now();
        if (this.allCache && now - this.allCache.ts < RouterRepo.CACHE_TTL_MS) {
            return this.allCache.items;
        }
        const rows = this.db
            .prepare('SELECT * FROM global_model_routes ORDER BY unified_model ASC')
            .all();
        const items = rows.map(mapRow);
        this.allCache = { ts: now, items };
        return items;
    }
    getById(id) {
        const row = this.db.prepare('SELECT * FROM global_model_routes WHERE id = ?').get(id);
        return row ? mapRow(row) : null;
    }
    findByModelOrAlias(requestedModel) {
        const target = requestedModel.trim().toLowerCase();
        const enabledRoutes = this.listAll().filter((route) => route.enabled);
        for (const route of enabledRoutes) {
            if (route.unifiedModel.toLowerCase() === target)
                return route;
        }
        for (const route of enabledRoutes) {
            if (route.aliases.some((a) => a.toLowerCase() === target))
                return route;
        }
        return null;
    }
    findAnyByModelOrAlias(requestedModel) {
        const target = requestedModel.trim().toLowerCase();
        const allRoutes = this.listAll();
        for (const route of allRoutes) {
            if (route.unifiedModel.toLowerCase() === target)
                return route;
        }
        for (const route of allRoutes) {
            if (route.aliases.some((a) => a.toLowerCase() === target))
                return route;
        }
        return null;
    }
    upsert(input) {
        const now = Date.now();
        const trimmedModel = input.unifiedModel.trim();
        const existingById = input.id
            ? this.db.prepare('SELECT id, created_at FROM global_model_routes WHERE id = ?').get(input.id)
            : null;
        const existingByModel = this.db
            .prepare('SELECT id, created_at FROM global_model_routes WHERE LOWER(unified_model) = LOWER(?) LIMIT 1')
            .get(trimmedModel);
        if (existingById && existingByModel && String(existingByModel.id) !== String(existingById.id)) {
            const err = new Error(`统一模型名 "${trimmedModel}" 已存在，请修改或直接编辑已有规则`);
            err.statusCode = 409;
            throw err;
        }
        const existing = existingById || existingByModel;
        const id = existing
            ? String(existing.id)
            : input.id || `gr-${crypto.randomBytes(6).toString('hex')}`;
        const createdAt = existing ? Number(existing.created_at) : now;
        const sortedTargets = [...input.targets].sort((a, b) => a.priority - b.priority);
        const seenAliases = new Set([trimmedModel.toLowerCase()]);
        const dedupedAliases = [];
        for (const rawAlias of Array.isArray(input.aliases) ? input.aliases : []) {
            const a = String(rawAlias || '').trim();
            const low = a.toLowerCase();
            if (!a || seenAliases.has(low))
                continue;
            seenAliases.add(low);
            dedupedAliases.push(a);
        }
        const safeSticky = Number.isFinite(Number(input.stickyTtlSec)) ? Math.max(0, Math.round(Number(input.stickyTtlSec))) : 1800;
        const safeQueue = Number.isFinite(Number(input.queueTimeoutMs)) ? Math.max(0, Math.round(Number(input.queueTimeoutMs))) : 3000;
        let safeRetries = null;
        if (input.maxRetries !== undefined && input.maxRetries !== null && input.maxRetries !== '') {
            if (Number.isFinite(Number(input.maxRetries))) {
                safeRetries = Math.min(15, Math.max(0, Math.round(Number(input.maxRetries))));
            }
        }
        if (existing) {
            this.db
                .prepare(`UPDATE global_model_routes SET
            unified_model = ?, display_name = ?, aliases_json = ?, strategy = ?,
            sticky_ttl_sec = ?, queue_timeout_ms = ?, max_retries = ?, enabled = ?, targets_json = ?, updated_at = MAX(updated_at + 1, ?)
           WHERE id = ?`)
                .run(trimmedModel, (input.displayName || trimmedModel).trim(), JSON.stringify(dedupedAliases), input.strategy ?? 'channel-then-expiry', safeSticky, safeQueue, safeRetries, input.enabled === false ? 0 : 1, JSON.stringify(sortedTargets), now, id);
            this.invalidate();
            return this.getById(id);
        }
        this.db
            .prepare(`INSERT INTO global_model_routes
         (id, unified_model, display_name, aliases_json, strategy, sticky_ttl_sec, queue_timeout_ms, max_retries, enabled, targets_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, trimmedModel, (input.displayName || trimmedModel).trim(), JSON.stringify(dedupedAliases), input.strategy ?? 'channel-then-expiry', safeSticky, safeQueue, safeRetries, input.enabled === false ? 0 : 1, JSON.stringify(sortedTargets), createdAt, now);
        this.invalidate();
        return this.getById(id);
    }
    delete(id) {
        const res = this.db.prepare('DELETE FROM global_model_routes WHERE id = ?').run(id);
        if (Number(res.changes) > 0)
            this.invalidate();
        return Number(res.changes) > 0;
    }
}
