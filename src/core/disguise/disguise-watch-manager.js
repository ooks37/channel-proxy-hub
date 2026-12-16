// Built-in optional Client Disguise Watch manager for channel-proxy-hub.
// Integrates the dd-disguise-watch workflow as an opt-in module:
//   probe official client versions -> detect updates -> download new installers ->
//   run full request-disguise audit -> webhook alert -> persist state in app_meta.
// Config/state live in SQLite app_meta so they follow backups/restores and never touch disk paths.

import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_VERSION_DEFAULTS, getClientVersionSnapshot, refreshAllClientVersions, compareSemver } from './version-sync.js';
import { runDisguiseAudit, downloadArtifact, resolveArtifactUrl, CONSTANT_SPECS } from './disguise-audit.js';

const CONFIG_META_KEY = 'disguise_watch_config_v1';
const STATE_META_KEY = 'disguise_watch_state_v1';
const VALID_INTERVALS = new Set([5, 15, 30, 60, 120, 360, 720, 1440]);
const HISTORY_LIMIT = 40;

function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}

export class DisguiseWatchManager {
    constructor(deps) {
        this.db = deps.db || null;
        this.rootDir = path.resolve(deps.rootDir || process.cwd());
        this.downloadsRoot = deps.downloadsRoot || path.join(this.rootDir, 'data', 'disguise-downloads');
        this.notifier = deps.notifier || null;
        this.onVersionsUpdated = typeof deps.onVersionsUpdated === 'function' ? deps.onVersionsUpdated : null;
        this._timer = null;
        this._nextRunAt = null;
        this._running = false;
    }

    _readConfig() {
        const defaults = {
            enabled: false,
            intervalMin: 60,
            downloadEnabled: true,
            auditEnabled: true,
            notifyWebhook: true,
        };
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(CONFIG_META_KEY);
            if (!row?.value) return defaults;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object') return defaults;
            return {
                enabled: Boolean(parsed.enabled),
                intervalMin: VALID_INTERVALS.has(Number(parsed.intervalMin)) ? Number(parsed.intervalMin) : defaults.intervalMin,
                downloadEnabled: parsed.downloadEnabled !== false,
                auditEnabled: parsed.auditEnabled !== false,
                notifyWebhook: parsed.notifyWebhook !== false,
            };
        }
        catch {
            return defaults;
        }
    }

    _readState() {
        const fallback = {
            lastCheckAt: null,
            lastCheckSummary: null,
            lastAuditAt: null,
            lastAuditSummary: null,
            latest: {},
            pendingUpdates: [],
            previousVersions: {},
            history: [],
        };
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(STATE_META_KEY);
            if (!row?.value) return fallback;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object') return fallback;
            return {
                ...fallback,
                ...parsed,
                latest: parsed.latest && typeof parsed.latest === 'object' ? parsed.latest : {},
                pendingUpdates: Array.isArray(parsed.pendingUpdates) ? parsed.pendingUpdates : [],
                previousVersions: parsed.previousVersions && typeof parsed.previousVersions === 'object' ? parsed.previousVersions : {},
                history: Array.isArray(parsed.history) ? parsed.history.slice(0, HISTORY_LIMIT) : [],
            };
        }
        catch {
            return fallback;
        }
    }

    _saveState(state) {
        try {
            state.history = (state.history || []).slice(0, HISTORY_LIMIT);
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(
                STATE_META_KEY,
                JSON.stringify(state),
            );
        }
        catch {
            // ignore state persistence failure
        }
    }

    _pushHistory(state, entry) {
        state.history.unshift({ at: new Date().toISOString(), ...entry });
        state.history = state.history.slice(0, HISTORY_LIMIT);
    }

    getConfig() {
        return this._readConfig();
    }

    getStatus() {
        const config = this._readConfig();
        const state = this._readState();
        const snapshot = getClientVersionSnapshot();
        return {
            ok: true,
            config,
            running: this._running,
            nextRunAt: this._nextRunAt,
            bakedDefaults: Object.fromEntries(Object.entries(CLIENT_VERSION_DEFAULTS).map(([k, v]) => [k, v.version])),
            snapshot,
            state,
            downloadsDir: this.downloadsRoot,
        };
    }

    saveConfig(patch = {}) {
        const cur = this._readConfig();
        const next = { ...cur };
        if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
        if (patch.intervalMin !== undefined) {
            const n = Number(patch.intervalMin);
            if (!VALID_INTERVALS.has(n)) {
                throw new Error(`巡检周期仅支持 ${[...VALID_INTERVALS].join(' / ')} 分钟`);
            }
            next.intervalMin = n;
        }
        if (patch.downloadEnabled !== undefined) next.downloadEnabled = Boolean(patch.downloadEnabled);
        if (patch.auditEnabled !== undefined) next.auditEnabled = Boolean(patch.auditEnabled);
        if (patch.notifyWebhook !== undefined) next.notifyWebhook = Boolean(patch.notifyWebhook);
        this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_META_KEY, JSON.stringify(next));
        // Restart timer to apply new enabled/interval immediately
        this.startSchedule();
        return { config: next };
    }

    startSchedule() {
        this.stopSchedule();
        const cfg = this._readConfig();
        if (!cfg.enabled) return;
        const intervalMs = cfg.intervalMin * 60_000;
        const scheduleNext = (delayMs) => {
            this._nextRunAt = Date.now() + delayMs;
            this._timer = setTimeout(async () => {
                try {
                    await this.runCheck({ trigger: 'scheduled' });
                }
                catch {
                    // ignore transient failures; state records last error
                }
                const latestCfg = this._readConfig();
                if (latestCfg.enabled && this._timer) {
                    scheduleNext(latestCfg.intervalMin * 60_000);
                }
                else {
                    this._nextRunAt = null;
                }
            }, delayMs);
            this._timer.unref?.();
        };
        // First check 45s after boot so startup stays fast
        scheduleNext(Math.min(intervalMs, 45_000));
    }

    stopSchedule() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        this._nextRunAt = null;
    }

    runAudit() {
        const state = this._readState();
        const snapshot = getClientVersionSnapshot();
        const audit = runDisguiseAudit({
            hubDir: this.rootDir,
            snapshot,
            previousVersions: state.previousVersions || {},
        });
        state.lastAuditAt = audit.generatedAt;
        state.lastAuditSummary = audit.summary;
        state.latestAudit = audit;
        this._saveState(state);
        return audit;
    }

    async runCheck(opts = {}) {
        if (this._running) {
            return { ok: false, skipped: 'running' };
        }
        this._running = true;
        try {
            const cfg = this._readConfig();
            const state = this._readState();
            const trigger = opts.trigger || 'manual';
            const t0 = Date.now();

            let syncRes;
            try {
                syncRes = await refreshAllClientVersions({ force: true, fetcher: opts.fetcher });
            }
            catch (err) {
                this._pushHistory(state, { type: 'check-error', trigger, error: err?.message || String(err) });
                state.lastCheckAt = new Date().toISOString();
                this._saveState(state);
                throw err;
            }
            if (syncRes?.skipped === 'test_env') {
                // In test env without a mock fetcher, probeVersion would be skipped.
                return { ok: false, skipped: 'test_env', state };
            }

            const results = syncRes?.results || {};
            const nowIso = new Date().toISOString();
            const latest = {};
            const newUpdates = [];
            for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
                const r = results[key] || {};
                const discovered = r.discovered || null;
                const ok = Boolean(r.ok);
                latest[key] = {
                    version: discovered || state.latest?.[key]?.version || null,
                    ok,
                    error: ok ? null : (r.error || 'probe_failed'),
                    checkedAt: nowIso,
                    updated: Boolean(discovered && compareSemver(discovered, def.version) > 0),
                };
                if (latest[key].updated) {
                    newUpdates.push({ key, from: def.version, to: discovered });
                }
            }

            // Merge pending updates: dedupe by key+to, drop entries whose baked default caught up.
            const pendingMap = new Map((state.pendingUpdates || []).map((p) => [`${p.key}@${p.to}`, p]));
            const freshlyAdded = [];
            for (const u of newUpdates) {
                const id = `${u.key}@${u.to}`;
                if (!pendingMap.has(id)) {
                    const entry = {
                        key: u.key,
                        label: CLIENT_VERSION_DEFAULTS[u.key]?.label || u.key,
                        from: u.from,
                        to: u.to,
                        detectedAt: nowIso,
                        trigger,
                        download: null,
                    };
                    pendingMap.set(id, entry);
                    freshlyAdded.push(entry);
                    state.previousVersions = { ...(state.previousVersions || {}), [u.key]: u.from };
                }
            }
            // Resolve pending entries when baked default has caught up or downgraded past.
            for (const [id, p] of Array.from(pendingMap.entries())) {
                const baked = CLIENT_VERSION_DEFAULTS[p.key]?.version || '0.0.0';
                if (compareSemver(p.to, baked) <= 0) {
                    pendingMap.delete(id);
                    this._pushHistory(state, { type: 'update-resolved', key: p.key, from: p.from, to: p.to, note: 'baked default synced' });
                }
            }

            // Download new artifacts for pending updates when enabled (best effort, deduped by existing file).
            if (cfg.downloadEnabled && !opts.skipDownload) {
                for (const p of pendingMap.values()) {
                    if (p.download && (p.download.status === 'downloaded' || p.download.status === 'exists')) continue;
                    if (opts.fetcher && !opts.downloadWithMock) {
                        p.download = { status: 'skipped', reason: 'mock_fetcher' };
                        continue;
                    }
                    try {
                        const dl = await downloadArtifact(p.key, p.to, this.downloadsRoot);
                        p.download = { ...dl, at: new Date().toISOString() };
                    }
                    catch (err) {
                        p.download = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                    }
                }
            }

            state.pendingUpdates = Array.from(pendingMap.values());
            state.latest = latest;
            state.lastCheckAt = nowIso;
            state.lastCheckSummary = {
                trigger,
                durationMs: Date.now() - t0,
                checkedCount: syncRes?.checkedCount ?? Object.keys(CLIENT_VERSION_DEFAULTS).length,
                okCount: syncRes?.okCount ?? 0,
                failCount: syncRes?.failCount ?? 0,
                updatedCount: newUpdates.length,
                newlyDetected: freshlyAdded.map((e) => ({ key: e.key, from: e.from, to: e.to })),
            };

            if (freshlyAdded.length > 0) {
                this._pushHistory(state, {
                    type: 'update-detected',
                    trigger,
                    updates: freshlyAdded.map((e) => ({ key: e.key, from: e.from, to: e.to })),
                });
                if (this.onVersionsUpdated) {
                    void Promise.resolve(this.onVersionsUpdated(freshlyAdded)).catch(() => {});
                }
                for (const e of freshlyAdded) {
                    const dl = pendingMap.get(`${e.key}@${e.to}`)?.download;
                    const dlNote = dl ? (dl.status === 'downloaded' ? `已下载安装包 (${dl.size} bytes)` : dl.status === 'exists' ? '安装包已存在' : `下载：${dl.reason || dl.error || dl.status}`) : '未下载';
                    void this.notifier?.notify({
                        event: 'client_version_update',
                        level: 'warn',
                        targetId: e.key,
                        title: `[伪装监控] ${e.label} 官方发布新版本 ${e.from} → ${e.to}`,
                        message: `${e.label} (${e.key}) 检测到官方新版本 ${e.from} → ${e.to}，${dlNote}。请同步源码伪装常量后重新部署（或等待在线更新）。`,
                        details: { key: e.key, from: e.from, to: e.to, download: dl || null },
                    }, { dedupeKey: `disguise-watch:${e.key}:${e.to}`, dedupeMs: 12 * 3600_000 });
                }
            }

            this._saveState(state);

            let audit = null;
            if (cfg.auditEnabled && !opts.skipAudit) {
                audit = this.runAudit();
            }
            return {
                ok: true,
                state,
                sync: {
                    checkedCount: state.lastCheckSummary.checkedCount,
                    okCount: state.lastCheckSummary.okCount,
                    failCount: state.lastCheckSummary.failCount,
                    updatedCount: newUpdates.length,
                },
                newlyDetected: state.lastCheckSummary.newlyDetected,
                pendingUpdates: state.pendingUpdates,
                audit: audit ? { summary: audit.summary, findings: audit.findings } : null,
            };
        }
        finally {
            this._running = false;
        }
    }
}

export { resolveArtifactUrl, runDisguiseAudit, CONSTANT_SPECS };
