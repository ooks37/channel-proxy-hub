// Persistent Upgrade Experience Store for channel-proxy-hub.
// Stored in SQLite app_meta (`upgrade_experience_v1`) so learned history, rollback root causes,
// adaptive strategy hints, and version quarantines survive restarts and follow SQLite backups.

import { compareSemver } from './version-sync.js';

const EXPERIENCE_META_KEY = 'upgrade_experience_v1';
const PER_CLIENT_LIMIT = 15;
const GLOBAL_EVENTS_LIMIT = 80;
const QUARANTINE_LIMIT = 80;

function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}

function cleanText(val, max = 240) {
    return String(val ?? '')
        .replace(/(Bearer|token|api[_-]?key|password|secret|cookie|authorization)[=: ]+[^\s,;]+/gi, '$1=[redacted]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

export class UpgradeExperienceStore {
    constructor(deps = {}) {
        this.db = deps.db || null;
        this._memState = null;
    }

    _emptyState() {
        return {
            metrics: {
                totalConverged: 0,
                totalAutoHealed: 0,
                totalRollbacks: 0,
                totalFailures: 0,
            },
            clients: {},
            quarantined: {},
            recentEvents: [],
        };
    }

    _read() {
        const fallback = this._emptyState();
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(EXPERIENCE_META_KEY);
            if (!row?.value) return this._memState ? structuredClone(this._memState) : fallback;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
            return {
                metrics: { ...fallback.metrics, ...(parsed.metrics || {}) },
                clients: parsed.clients && typeof parsed.clients === 'object' ? parsed.clients : {},
                quarantined: parsed.quarantined && typeof parsed.quarantined === 'object' ? parsed.quarantined : {},
                recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, GLOBAL_EVENTS_LIMIT) : [],
            };
        }
        catch {
            return this._memState ? structuredClone(this._memState) : fallback;
        }
    }

    _save(state) {
        state.recentEvents = (state.recentEvents || []).slice(0, GLOBAL_EVENTS_LIMIT);
        const qEntries = Object.entries(state.quarantined || {});
        if (qEntries.length > QUARANTINE_LIMIT) {
            qEntries.sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')));
            state.quarantined = Object.fromEntries(qEntries.slice(0, QUARANTINE_LIMIT));
        }
        this._memState = structuredClone(state);
        try {
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(
                EXPERIENCE_META_KEY,
                JSON.stringify(state),
            );
            return true;
        }
        catch {
            return false;
        }
    }

    _ensureClient(state, key) {
        if (!state.clients[key] || typeof state.clients[key] !== 'object') {
            state.clients[key] = {
                successes: [],
                failures: [],
                rollbacks: [],
                lastRollbackHadOverrides: false,
                lastConvergedVersion: null,
                lastConvergedAt: null,
            };
        }
        const c = state.clients[key];
        if (!Array.isArray(c.successes)) c.successes = [];
        if (!Array.isArray(c.failures)) c.failures = [];
        if (!Array.isArray(c.rollbacks)) c.rollbacks = [];
        return c;
    }

    recordSuccess({ key, from = '', to = '', strategy = 'full-ai-override', appliedOverrides = false, headerKeys = [], canaryStatus = 'none', durationMs = null, attempt = 1 } = {}) {
        if (!key || !to) return null;
        const state = this._read();
        const c = this._ensureClient(state, key);
        const at = new Date().toISOString();
        const rec = {
            at,
            from: String(from || ''),
            to: String(to),
            strategy: String(strategy || 'full-ai-override'),
            appliedOverrides: Boolean(appliedOverrides),
            headerKeys: Array.isArray(headerKeys) ? headerKeys.slice(0, 12) : [],
            canaryStatus: String(canaryStatus || 'none'),
            durationMs: Number.isFinite(Number(durationMs)) ? Number(durationMs) : null,
            attempt: Math.max(1, Number(attempt) || 1),
        };
        c.successes.unshift(rec);
        c.successes = c.successes.slice(0, PER_CLIENT_LIMIT);
        c.lastConvergedVersion = String(to);
        c.lastConvergedAt = at;
        if (!appliedOverrides) c.lastRollbackHadOverrides = false;
        state.metrics.totalConverged = (Number(state.metrics.totalConverged) || 0) + 1;
        if (rec.attempt > 1) {
            state.metrics.totalAutoHealed = (Number(state.metrics.totalAutoHealed) || 0) + 1;
        }
        // Clear any quarantine for this key at or below the converged version
        for (const qId of Object.keys(state.quarantined || {})) {
            const q = state.quarantined[qId];
            if (q?.key === key && compareSemver(q.version, to) <= 0) {
                delete state.quarantined[qId];
            }
        }
        state.recentEvents.unshift({ type: 'converged', key, ...rec });
        this._save(state);
        return rec;
    }

    recordFailure({ key, from = '', to = '', phase = 'unknown', category = 'unknown', reason = '', strategy = 'full-ai-override', overrideSummary = null, attempt = 1 } = {}) {
        if (!key) return null;
        const state = this._read();
        const c = this._ensureClient(state, key);
        const at = new Date().toISOString();
        const rec = {
            at,
            from: String(from || ''),
            to: String(to || ''),
            phase: String(phase || 'unknown'),
            category: String(category || 'unknown'),
            reason: cleanText(reason, 240),
            strategy: String(strategy || 'full-ai-override'),
            hadOverrides: Boolean(overrideSummary && (
                overrideSummary.userAgent
                || (overrideSummary.headerKeys || []).length > 0
                || (overrideSummary.removeHeaders || []).length > 0
                || (overrideSummary.runtimeKeys || []).length > 0
                || Number(overrideSummary.pathRewritesCount || 0) > 0
                || (overrideSummary.queryParamKeys || []).length > 0
                || (overrideSummary.bodyDefaultKeys || []).length > 0
            )),
            attempt: Math.max(1, Number(attempt) || 1),
        };
        c.failures.unshift(rec);
        c.failures = c.failures.slice(0, PER_CLIENT_LIMIT);
        state.metrics.totalFailures = (Number(state.metrics.totalFailures) || 0) + 1;
        state.recentEvents.unshift({ type: 'failure', key, ...rec });
        this._save(state);
        return rec;
    }

    recordRollback({ key, from = '', to = '', reason = '', overrideSummary = null, source = 'canary' } = {}) {
        if (!key) return null;
        const state = this._read();
        const c = this._ensureClient(state, key);
        const at = new Date().toISOString();
        const hadOverrides = Boolean(overrideSummary && (
            overrideSummary.userAgent
            || (overrideSummary.headerKeys || []).length > 0
            || (overrideSummary.removeHeaders || []).length > 0
            || (overrideSummary.runtimeKeys || []).length > 0
            || Number(overrideSummary.pathRewritesCount || 0) > 0
            || (overrideSummary.queryParamKeys || []).length > 0
            || (overrideSummary.bodyDefaultKeys || []).length > 0
        ));
        const rec = {
            at,
            from: String(from || ''),
            to: String(to || ''),
            reason: cleanText(reason, 240),
            source: String(source || 'canary'),
            hadOverrides,
            headerKeys: Array.isArray(overrideSummary?.headerKeys) ? overrideSummary.headerKeys.slice(0, 12) : [],
        };
        c.rollbacks.unshift(rec);
        c.rollbacks = c.rollbacks.slice(0, PER_CLIENT_LIMIT);
        if (hadOverrides) c.lastRollbackHadOverrides = true;
        state.metrics.totalRollbacks = (Number(state.metrics.totalRollbacks) || 0) + 1;
        state.recentEvents.unshift({ type: 'rollback', key, ...rec });
        this._save(state);
        return rec;
    }

    quarantineVersion(key, version, reason = '') {
        if (!key || !version) return null;
        const state = this._read();
        const id = `${key}@${version}`;
        const entry = {
            key: String(key),
            version: String(version),
            reason: cleanText(reason || '多次自动验证失败，已隔离该版本等待上游更新', 240),
            at: new Date().toISOString(),
        };
        state.quarantined[id] = entry;
        state.recentEvents.unshift({ type: 'quarantined', ...entry });
        this._save(state);
        return entry;
    }

    isQuarantined(key, version) {
        if (!key || !version) return null;
        const state = this._read();
        return state.quarantined?.[`${key}@${version}`] || null;
    }

    clearQuarantine(key, version = null) {
        if (!key) return 0;
        const state = this._read();
        let removed = 0;
        for (const id of Object.keys(state.quarantined || {})) {
            const q = state.quarantined[id];
            if (q?.key === key && (!version || q.version === version)) {
                delete state.quarantined[id];
                removed++;
            }
        }
        if (removed > 0) this._save(state);
        return removed;
    }

    getClientContext(key) {
        if (!key) return null;
        const state = this._read();
        const c = state.clients?.[key];
        if (!c) {
            return {
                key,
                successCount: 0,
                failureCount: 0,
                rollbackCount: 0,
                recentSuccesses: [],
                recentFailures: [],
                recentRollbacks: [],
                recommendedInitialStrategy: 'full-ai-override',
                hints: [],
            };
        }
        const hints = [];
        if (c.lastRollbackHadOverrides) {
            const lastRb = c.rollbacks?.[0];
            hints.push(`历史回滚提示：v${lastRb?.to || '?'} 曾因附加请求头/UA 覆写导致验证失败并回滚（${lastRb?.reason || '异常'}），非必要勿输出额外 headers/userAgent 覆写。`);
        }
        const versionOnlyOk = (c.successes || []).filter((s) => !s.appliedOverrides).length;
        if (versionOnlyOk >= 2) {
            hints.push(`历史经验：该客户端已有 ${versionOnlyOk} 次纯版本号升级稳定收敛，适配器动态注入机制工作正常。`);
        }
        const recentFail = (c.failures || [])[0];
        if (recentFail) {
            hints.push(`最近失败记录（v${recentFail.to || '?'} · ${recentFail.phase}）：${recentFail.reason}`);
        }
        return {
            key,
            successCount: (c.successes || []).length,
            failureCount: (c.failures || []).length,
            rollbackCount: (c.rollbacks || []).length,
            lastConvergedVersion: c.lastConvergedVersion || null,
            lastConvergedAt: c.lastConvergedAt || null,
            recentSuccesses: (c.successes || []).slice(0, 3),
            recentFailures: (c.failures || []).slice(0, 3),
            recentRollbacks: (c.rollbacks || []).slice(0, 3),
            recommendedInitialStrategy: c.lastRollbackHadOverrides ? 'version-only-safe' : 'full-ai-override',
            hints,
        };
    }

    getSummary() {
        const state = this._read();
        const byClient = {};
        // Legacy counters mixed offline checks and inconclusive outcomes. Only count
        // explicitly confirmed receipts in the retained event window, never rewrite history.
        const recentEvents = (state.recentEvents || []).slice(0, 25);
        const recentPassed = recentEvents.filter(e => e.type === 'converged' && e.canaryStatus === 'passed').length;
        for (const [key, c] of Object.entries(state.clients || {})) {
            byClient[key] = {
                successCount: (c.successes || []).length,
                failureCount: (c.failures || []).length,
                rollbackCount: (c.rollbacks || []).length,
                lastConvergedVersion: c.lastConvergedVersion || null,
                lastConvergedAt: c.lastConvergedAt || null,
                lastRollbackHadOverrides: Boolean(c.lastRollbackHadOverrides),
            };
        }
        const quarantined = Object.values(state.quarantined || {});
        return {
            metrics: {
                ...state.metrics,
                recentPassed, quarantinedCount: quarantined.length,
            },
            quarantined,
            byClient,
            recentEvents,
        };
    }
}
