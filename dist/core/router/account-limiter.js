import crypto from 'node:crypto';
import { beijingTodayStartMs } from './quota-cooldown.js';
const META_KEY = 'account_limiter_rules';
function stripKnownModelPrefix(m) {
    let s = String(m || '').trim().toLowerCase();
    if (!s)
        return '';
    const slashIdx = s.lastIndexOf('/');
    if (slashIdx > 0 && slashIdx < s.length - 1) {
        const prefix = s.slice(0, slashIdx);
        if ([
            'autoclaw-cn', 'autoclaw-intl', 'zcode-cn', 'zcode-intl', 'raccoon', 'modelscope-cn', 'modelscope-intl',
            'qoder-cn', 'qoder-intl', 'codearts', 'huawei', 'loomy', 'imodel', 'imodel-anthropic', 'opencode', 'trae', 'workbuddy-cn', 'workbuddy-intl', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'bohr', 'codex', 'gemini', 'antigravity', 'agy',
            'muse', 'muse-ai', 'github-copilot', 'copilot', 'minimax-code-cn', 'minimax-code-intl', 'minimax-code', 'mobook', 'meoo', 'bailucode', 'opendesign', 'cline', 'factory', 'nous', 'nous-portal', 'jimeng',
            'deepseek-ai', 'qwen', 'zhipuai', 'anthropic', 'openai', 'google', 'moonshotai', 'minimax',
        ].includes(prefix)) {
            s = s.slice(slashIdx + 1);
        }
    }
    for (const p of ['zaicoding_', 'zai_', 'sn-']) {
        if (s.startsWith(p) && s.length > p.length) {
            s = s.slice(p.length);
            break;
        }
    }
    if (s.endsWith('-solo') && s.length > 5) {
        s = s.slice(0, -5);
    }
    return s;
}
function globMatchSingle(pattern, candidate) {
    const p = pattern.trim().toLowerCase();
    const c = candidate.trim().toLowerCase();
    if (!p || !c)
        return false;
    if (p === '*' || p === c)
        return true;
    const pBare = stripKnownModelPrefix(p);
    const cBare = stripKnownModelPrefix(c);
    if (!p.includes('*')) {
        if (pBare && cBare && (pBare === cBare || pBare.replace(/\./g, '-') === cBare.replace(/\./g, '-'))) {
            return true;
        }
        return false;
    }
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`, 'i');
    return re.test(c) || (cBare ? re.test(cBare) : false);
}
export function matchesLimiterModelScope(ruleModel, requestedModel) {
    const rawRule = typeof ruleModel === 'string' ? ruleModel.trim() : '';
    if (!rawRule || rawRule === '*')
        return true;
    const target = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    if (!target)
        return false;
    const patterns = rawRule
        .split(/[,，;\r\n]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    if (patterns.length === 0)
        return true;
    return patterns.some((pat) => globMatchSingle(pat, target));
}
export class AccountLimiter {
    db;
    onAutoDisable;
    resolveCanonicalModel;
    getInFlightCount;
    rules = [];
    usageCache = new Map();
    constructor(db, onAutoDisable, hooks = {}) {
        this.db = db;
        this.onAutoDisable = onAutoDisable;
        this.resolveCanonicalModel = hooks.resolveCanonicalModel;
        this.getInFlightCount = hooks.getInFlightCount;
        this.reload();
    }
    setRuntimeHooks(hooks = {}) {
        if (hooks.resolveCanonicalModel)
            this.resolveCanonicalModel = hooks.resolveCanonicalModel;
        if (hooks.getInFlightCount)
            this.getInFlightCount = hooks.getInFlightCount;
    }
    matchesChannelModel(channelId, ruleModel, candidateModel) {
        if (matchesLimiterModelScope(ruleModel, candidateModel))
            return true;
        if (this.resolveCanonicalModel && candidateModel) {
            const canonCand = this.resolveCanonicalModel(channelId, candidateModel);
            if (canonCand && canonCand !== candidateModel && matchesLimiterModelScope(ruleModel, canonCand))
                return true;
            const rawRule = String(ruleModel || '').trim();
            if (rawRule && !rawRule.includes('*')) {
                for (const pat of rawRule.split(/[,，;\r\n]+/).map((x) => x.trim()).filter(Boolean)) {
                    const canonPat = this.resolveCanonicalModel(channelId, pat);
                    if (canonPat && canonPat !== pat && (matchesLimiterModelScope(canonPat, candidateModel) || (canonCand && matchesLimiterModelScope(canonPat, canonCand)))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }
    reload() {
        const row = this.db
            .prepare('SELECT value FROM app_meta WHERE key = ?')
            .get(META_KEY);
        if (!row?.value) {
            this.rules = [];
            return this.rules;
        }
        try {
            const parsed = JSON.parse(row.value);
            this.rules = Array.isArray(parsed) ? parsed : [];
        }
        catch {
            this.rules = [];
        }
        return this.rules;
    }
    listRules() {
        return this.rules.map((r) => ({ ...r, model: r.model ?? null }));
    }
    saveRules(input) {
        const out = [];
        for (const r of input) {
            if (!r.channelId)
                continue;
            const toOptNonNeg = (v) => {
                if (v === null || v === undefined || v === '')
                    return null;
                const n = Number(v);
                return Number.isFinite(n) && n >= 0 ? n : null;
            };
            const toOptPositive = (v) => {
                if (v === null || v === undefined || v === '')
                    return null;
                const n = Number(v);
                return Number.isFinite(n) && n > 0 ? n : null;
            };
            const rawModel = typeof r.model === 'string' ? r.model.trim() : '';
            const model = rawModel && rawModel !== '*' ? rawModel : null;
            out.push({
                id: String(r.id || `lim-${crypto.randomBytes(4).toString('hex')}`),
                name: String(r.name || (model ? `${model} 按模型日限额` : '额度限额规则')).trim(),
                enabled: r.enabled !== false,
                scope: r.scope === 'account' && String(r.accountId || '').trim() ? 'account' : 'channel',
                channelId: r.channelId,
                accountId: r.scope === 'account' && String(r.accountId || '').trim() ? String(r.accountId).trim() : null,
                model,
                minRemainCredits: toOptNonNeg(r.minRemainCredits),
                maxDailyTokens: toOptPositive(r.maxDailyTokens),
                maxDailyRequests: toOptPositive(r.maxDailyRequests),
                action: model ? 'auto-skip' : (r.action === 'auto-disable' ? 'auto-disable' : 'auto-skip'),
            });
        }
        this.db
            .prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
            .run(META_KEY, JSON.stringify(out));
        this.rules = out;
        this.invalidateUsage();
        return this.listRules();
    }
    invalidateUsage(accountId) {
        if (accountId) {
            const prefix = `${accountId}::`;
            for (const k of Array.from(this.usageCache.keys())) {
                if (k === accountId || k.startsWith(prefix)) {
                    this.usageCache.delete(k);
                }
            }
        }
        else {
            this.usageCache.clear();
        }
    }
    getTodayUsage(accountId, now = Date.now(), modelScope = null, channelId = null) {
        const startMs = beijingTodayStartMs(now);
        const normScope = typeof modelScope === 'string' && modelScope.trim() && modelScope.trim() !== '*'
            ? modelScope.trim().toLowerCase()
            : '*';
        const cacheKey = `${accountId}::${normScope}`;
        const cached = this.usageCache.get(cacheKey);
        if (cached && cached.dayStartMs === startMs && now - cached.ts < 5_000) {
            return { tokens: cached.tokens, requests: cached.requests };
        }
        let res;
        if (normScope === '*') {
            const row = this.db
                .prepare(`SELECT COUNT(*) as reqs, COALESCE(SUM(input_tokens + output_tokens), 0) as toks
             FROM channel_request_logs
             WHERE account_id = ? AND is_test = 0 AND status_code >= 200 AND status_code < 300 AND created_at >= ?`)
                .get(accountId, startMs);
            res = {
                tokens: Number(row?.toks ?? 0),
                requests: Number(row?.reqs ?? 0),
            };
        }
        else {
            const rows = this.db
                .prepare(`SELECT model, upstream_model, COUNT(*) as reqs, COALESCE(SUM(input_tokens + output_tokens), 0) as toks
             FROM channel_request_logs
             WHERE account_id = ? AND is_test = 0 AND status_code >= 200 AND status_code < 300 AND created_at >= ?
             GROUP BY model, upstream_model`)
                .all(accountId, startMs);
            let tokens = 0;
            let requests = 0;
            for (const r of rows) {
                const hit = channelId
                    ? (this.matchesChannelModel(channelId, normScope, r.model) || this.matchesChannelModel(channelId, normScope, r.upstream_model))
                    : (matchesLimiterModelScope(normScope, r.model) || matchesLimiterModelScope(normScope, r.upstream_model));
                if (hit) {
                    tokens += Number(r.toks ?? 0);
                    requests += Number(r.reqs ?? 0);
                }
            }
            res = { tokens, requests };
        }
        if (this.usageCache.size > 2048) {
            this.usageCache.clear();
        }
        this.usageCache.set(cacheKey, { ...res, ts: now, dayStartMs: startMs });
        return res;
    }
    evaluate(account, enforceAutoDisable = false, now = Date.now(), requestedModel = null) {
        const matching = this.rules.filter((r) => {
            if (!r.enabled || r.channelId !== account.channelId)
                return false;
            if (r.scope !== 'channel' && r.accountId !== account.id)
                return false;
            if (r.model && r.model !== '*') {
                return Boolean(requestedModel) && this.matchesChannelModel(account.channelId, r.model, requestedModel);
            }
            return true;
        });
        if (matching.length === 0) {
            return { limited: false, todayTokens: 0, todayRequests: 0 };
        }
        const totalUsage = this.getTodayUsage(account.id, now, null, account.channelId);
        for (const rule of matching) {
            const isModelRule = Boolean(rule.model && rule.model !== '*');
            const usage = isModelRule ? this.getTodayUsage(account.id, now, rule.model, account.channelId) : totalUsage;
            const inFlightReqs = this.getInFlightCount
                ? Number(this.getInFlightCount(account.id, isModelRule ? rule.model : null, account.channelId) || 0)
                : 0;
            const effectiveReqs = usage.requests + inFlightReqs;
            const scopeTag = isModelRule ? `[模型 ${rule.model}] ` : '';
            let reason = null;
            let temporary = false;
            if (rule.minRemainCredits !== null &&
                account.remainCredits !== null &&
                !account.quotaDetail?.unlimited &&
                account.remainCredits <= rule.minRemainCredits) {
                reason = `${scopeTag}剩余积分 ${account.remainCredits} ≤ 下限 ${rule.minRemainCredits} (${rule.name})`;
            }
            else if (rule.maxDailyTokens !== null && usage.tokens >= rule.maxDailyTokens) {
                reason = `${scopeTag}今日 Tokens ${usage.tokens} ≥ 上限 ${rule.maxDailyTokens} (${rule.name})`;
            }
            else if (rule.maxDailyRequests !== null && effectiveReqs >= rule.maxDailyRequests) {
                temporary = usage.requests < rule.maxDailyRequests;
                reason = `${scopeTag}今日请求 ${effectiveReqs} 次 ≥ 上限 ${rule.maxDailyRequests} (${rule.name})`;
            }
            if (reason) {
                // In-flight reservations are not completed daily usage. A cancelled request may release them.
                // Model-scoped rules ONLY rate-limit that model until midnight; NEVER disable the whole account!
                if (!temporary && !isModelRule && enforceAutoDisable && rule.action === 'auto-disable' && account.enabled) {
                    this.onAutoDisable?.(account.channelId, account.id, reason);
                }
                return {
                    limited: true,
                    temporary,
                    modelScoped: isModelRule,
                    model: rule.model ?? null,
                    action: isModelRule ? 'auto-skip' : rule.action,
                    reason,
                    ruleId: rule.id,
                    todayTokens: usage.tokens,
                    todayRequests: effectiveReqs,
                };
            }
        }
        return { limited: false, todayTokens: totalUsage.tokens, todayRequests: totalUsage.requests };
    }
    listModelLimits(account, now = Date.now()) {
        const modelRules = this.rules.filter((r) => r.enabled &&
            r.channelId === account.channelId &&
            (r.scope === 'channel' || r.accountId === account.id) &&
            r.model &&
            r.model !== '*');
        if (modelRules.length === 0)
            return [];
        const items = [];
        for (const rule of modelRules) {
            const usage = this.getTodayUsage(account.id, now, rule.model, account.channelId);
            let reason = null;
            if (rule.minRemainCredits !== null &&
                account.remainCredits !== null &&
                !account.quotaDetail?.unlimited &&
                account.remainCredits <= rule.minRemainCredits) {
                reason = `[模型 ${rule.model}] 剩余积分 ${account.remainCredits} ≤ 下限 ${rule.minRemainCredits} (${rule.name})`;
            }
            else if (rule.maxDailyTokens !== null && usage.tokens >= rule.maxDailyTokens) {
                reason = `[模型 ${rule.model}] 今日 Tokens ${usage.tokens} ≥ 上限 ${rule.maxDailyTokens} (${rule.name})`;
            }
            else if (rule.maxDailyRequests !== null && usage.requests >= rule.maxDailyRequests) {
                reason = `[模型 ${rule.model}] 今日请求 ${usage.requests} 次 ≥ 上限 ${rule.maxDailyRequests} (${rule.name})`;
            }
            items.push({
                ruleId: rule.id,
                ruleName: rule.name,
                model: rule.model,
                limited: Boolean(reason),
                reason,
                todayTokens: usage.tokens,
                todayRequests: usage.requests,
                maxDailyTokens: rule.maxDailyTokens,
                maxDailyRequests: rule.maxDailyRequests,
            });
        }
        return items;
    }
}
