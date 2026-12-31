function safeJson(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim())
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function mapRow(row) {
    const aliases = safeJson(row.aliases_json, []);
    const capabilities = safeJson(row.capabilities_json, {});
    return {
        channelId: row.channel_id,
        modelId: String(row.model_id),
        upstreamId: String(row.upstream_id),
        displayName: String(row.display_name),
        aliases: Array.isArray(aliases) ? aliases : [],
        enabled: Number(row.enabled) === 1,
        capabilities: capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities) ? capabilities : {},
    };
}
export function normalizeModelKey(raw) {
    let s = String(raw || '').trim().toLowerCase();
    if (!s)
        return '';
    s = s.replace(/^(pro\/|sn-|trae-|zaicoding_|zai_|anthropic\/|openai\/|google\/|deepseek-ai\/|qwen\/|meta-llama\/|z-ai\/|raccoon\/|workbuddy-cn\/|workbuddy-intl\/|zcode-cn\/|zcode-intl\/|autoclaw-cn\/|autoclaw-intl\/|modelscope-cn\/|modelscope-intl\/|qoder-cn\/|qoder-intl\/|codearts\/|huawei\/|loomy\/|imodel\/|imodel-anthropic\/|opencode\/|officeace\/|doubao\/|doubao-work\/|stepcode\/|kimi-work\/|kiro\/|aws-quick\/|phanthy-work\/|bohrium\/|bohr\/|codex\/|chatgpt\/|gemini\/|antigravity\/|agy\/|muse\/|muse-ai\/|github-copilot\/|copilot\/|minimax-code-cn\/|minimax-code-intl\/|minimax-code\/|mobook\/|meoo\/|bailucode\/|opendesign\/|cline\/|factory\/|nous\/|nous-portal\/|jimeng\/)/, '');
    for (let prev = ''; prev !== s;) {
        prev = s;
        s = s.replace(/-(p|sg|1017|solo|free)$/, '');
    }
    return s.replace(/(\d)-(\d)/g, '$1.$2').replace(/_/g, '-');
}
export class ModelRepo {
    db;
    channelCache = new Map();
    static CACHE_TTL_MS = 3_000;
    constructor(db, onConfigChange) {
        this.onConfigChange = onConfigChange;
        this.db = db;
    }
    invalidate(channelId) {
        this.onConfigChange?.();
        if (channelId)
            this.channelCache.delete(channelId);
        else
            this.channelCache.clear();
    }
    listByChannel(channelId) {
        const now = Date.now();
        const cached = this.channelCache.get(channelId);
        if (cached && now - cached.ts < ModelRepo.CACHE_TTL_MS) {
            return cached.items;
        }
        const rows = this.db
            .prepare('SELECT * FROM channel_models WHERE channel_id = ? ORDER BY model_id ASC')
            .all(channelId);
        const items = rows.map(mapRow);
        this.channelCache.set(channelId, { ts: now, items });
        return items;
    }
    getById(channelId, modelId) {
        const row = this.db
            .prepare('SELECT * FROM channel_models WHERE channel_id = ? AND model_id = ?')
            .get(channelId, modelId);
        return row ? mapRow(row) : null;
    }
    upsert(channelId, model, originalModelId, options = {}) {
        const txRes = this.db.transaction(() => {
            const prevId = (originalModelId || '').trim();
            const prevRow = prevId ? this.getById(channelId, prevId) : this.getById(channelId, model.modelId);
            if (prevId && prevId !== model.modelId) {
                const targetConflict = this.db
                    .prepare('SELECT model_id FROM channel_models WHERE channel_id = ? AND LOWER(model_id) = LOWER(?) AND model_id != ? LIMIT 1')
                    .get(channelId, model.modelId, prevId);
                if (targetConflict) {
                    const err = new Error(`模型 ID "${model.modelId}" 已存在（与 "${targetConflict.model_id}" 冲突），请使用其他名称`);
                    err.statusCode = 409;
                    throw err;
                }
                this.delete(channelId, prevId);
            }
            const hasIncomingCaps = Boolean(model.capabilities && typeof model.capabilities === 'object');
            const incomingKeys = hasIncomingCaps ? Object.keys(model.capabilities) : [];
            const mergedCaps = options?.replaceCapabilities && hasIncomingCaps
                ? (incomingKeys.length > 0 ? { ...model.capabilities } : { chat: true })
                : incomingKeys.length > 0
                    ? { ...(prevRow?.capabilities || {}), ...model.capabilities }
                    : prevRow?.capabilities && Object.keys(prevRow.capabilities).length > 0
                        ? prevRow.capabilities
                        : { chat: true };
            this.db
                .prepare(`INSERT INTO channel_models
           (channel_id, model_id, upstream_id, display_name, aliases_json, enabled, capabilities_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_id, model_id) DO UPDATE SET
             upstream_id = excluded.upstream_id,
             display_name = excluded.display_name,
             aliases_json = excluded.aliases_json,
             enabled = excluded.enabled,
             capabilities_json = excluded.capabilities_json`)
                .run(channelId, model.modelId, model.upstreamId, model.displayName, JSON.stringify(model.aliases ?? []), model.enabled ? 1 : 0, JSON.stringify(mergedCaps));
            this.invalidate(channelId);
            const row = this.db
                .prepare('SELECT * FROM channel_models WHERE channel_id = ? AND model_id = ?')
                .get(channelId, model.modelId);
            return mapRow(row);
        });
        return typeof txRes === 'function' ? txRes() : txRes;
    }
    findAnyByModelOrAlias(channelId, requestedModel) {
        const target = requestedModel.trim().toLowerCase();
        const models = this.listByChannel(channelId);
        for (const m of models) {
            if (m.modelId.toLowerCase() === target) {
                return m;
            }
        }
        for (const m of models) {
            if (m.aliases.some((a) => a.toLowerCase() === target)) {
                return m;
            }
        }
        for (const m of models) {
            if (m.upstreamId.toLowerCase() === target) {
                return m;
            }
        }
        return null;
    }
    findNormalizedMatch(channelId, requestedModel, options = {}) {
        const key = normalizeModelKey(requestedModel);
        if (!key)
            return null;
        const includeDisabled = Boolean(options?.includeDisabled);
        const models = this.listByChannel(channelId);
        const pool = includeDisabled ? models : models.filter((m) => m.enabled);
        for (const m of pool) {
            if (normalizeModelKey(m.upstreamId) === key || normalizeModelKey(m.modelId) === key) {
                return m;
            }
        }
        for (const m of pool) {
            if (m.aliases.some((a) => normalizeModelKey(a) === key)) {
                return m;
            }
        }
        return null;
    }
    resolveUpstreamModel(channelId, requestedModel) {
        const found = this.findAnyByModelOrAlias(channelId, requestedModel);
        return found && found.enabled ? found : null;
    }
    delete(channelId, modelId) {
        const res = this.db
            .prepare('DELETE FROM channel_models WHERE channel_id = ? AND model_id = ?')
            .run(channelId, modelId);
        if (Number(res.changes) > 0)
            this.invalidate(channelId);
        return Number(res.changes) > 0;
    }
}
