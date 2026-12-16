// Built-in optional Client Disguise Watch manager for channel-proxy-hub.
// Integrates the dd-disguise-watch workflow as an opt-in module:
//   probe official client versions -> detect updates -> download new installers ->
//   run full request-disguise audit -> webhook alert -> persist state in app_meta.
// Config/state live in SQLite app_meta so they follow backups/restores and never touch disk paths.

import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_VERSION_DEFAULTS, getClientVersionSnapshot, refreshAllClientVersions, compareSemver, setDynamicClientVersion } from './version-sync.js';
import { runDisguiseAudit, downloadArtifact, resolveArtifactUrl, CONSTANT_SPECS } from './disguise-audit.js';
import { getDynamicClientVersion } from './version-sync.js';

const CONFIG_META_KEY = 'disguise_watch_config_v1';
const STATE_META_KEY = 'disguise_watch_state_v1';
const VALID_INTERVALS = new Set([5, 15, 30, 60, 120, 360, 720, 1440]);
const HISTORY_LIMIT = 40;

function normalizeDismissed(list) {
    const out = {};
    for (const item of Array.isArray(list) ? list : []) {
        if (item && typeof item.key === 'string' && typeof item.version === 'string') {
            (out[item.key] || (out[item.key] = [])).push(item.version);
        }
    }
    return out;
}

function isDismissed(map, key, version) {
    return Boolean(map[key]?.includes(version));
}

function mergeDismissed(list, key, version) {
    const map = normalizeDismissed(list);
    const versions = map[key] || [];
    if (!versions.includes(version)) versions.push(version);
    map[key] = versions.slice(-20);
    return Object.entries(map).flatMap(([k, vs]) => vs.map((v) => ({ key: k, version: v }))).slice(0, 200);
}

function pruneDismissed(list, key, version) {
    return (Array.isArray(list) ? list : []).filter((x) => !(x.key === key && x.version === version));
}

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
        this.onDeployUpdate = typeof deps.onDeployUpdate === 'function' ? deps.onDeployUpdate : null;
        this.onPushUpdate = typeof deps.onPushUpdate === 'function' ? deps.onPushUpdate : null;
        this._timer = null;
        this._nextRunAt = null;
        this._running = false;
        this._bgDownloads = new Set();
    }

    _readConfig() {
        const defaults = {
            enabled: false,
            intervalMin: 60,
            downloadEnabled: true,
            auditEnabled: true,
            notifyWebhook: true,
            autoDeploy: false,
            autoPush: false,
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
                autoDeploy: Boolean(parsed.autoDeploy),
                autoPush: Boolean(parsed.autoPush),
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
            dismissed: [],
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
                pendingUpdates: Array.isArray(parsed.pendingUpdates) ? parsed.pendingUpdates.slice(0, 200) : [],
                dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed.slice(0, 200) : [],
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
            dismissedCount: Array.isArray(state.dismissed) ? state.dismissed.length : 0,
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
        if (patch.autoDeploy !== undefined) next.autoDeploy = Boolean(patch.autoDeploy);
        if (patch.autoPush !== undefined) next.autoPush = Boolean(patch.autoPush);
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

    _findPending(state, key, to) {
        const list = state.pendingUpdates || [];
        return list.find((p) => p.key === key && (!to || p.to === to)) || null;
    }

    async _downloadOne(p) {
        if (p.download && (p.download.status === 'downloaded' || p.download.status === 'exists')) return p.download;
        try {
            const dl = await downloadArtifact(p.key, p.to, this.downloadsRoot);
            p.download = { ...dl, at: new Date().toISOString() };
        }
        catch (err) {
            p.download = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
        }
        return p.download;
    }

    _scheduleBackgroundDownload(key, to) {
        const id = `${key}@${to}`;
        if (this._bgDownloads.has(id)) return;
        this._bgDownloads.add(id);
        void (async () => {
            try {
                // Re-read state right before writing so a concurrent runCheck/action is never clobbered.
                const state = this._readState();
                const p = this._findPending(state, key, to);
                if (!p) return;
                if (p.download && (p.download.status === 'downloaded' || p.download.status === 'exists')) return;
                const dl = await this._downloadOne(p);
                // Merge only the download field into the freshest state.
                const fresh = this._readState();
                const target = this._findPending(fresh, key, to);
                if (target) {
                    target.download = dl;
                    this._saveState(fresh);
                }
            }
            catch {
                // best-effort background download; error is recorded on the pending item
            }
            finally {
                this._bgDownloads.delete(id);
            }
        })();
    }

    async _deployOne(p, { push = false } = {}) {
        const label = p.label || CLIENT_VERSION_DEFAULTS[p.key]?.label || p.key;
        if (this.onDeployUpdate) {
            await this.onDeployUpdate(p.key, p.to);
        }
        // Always verify + apply in the runtime registry: registered keys (incl. extended catalog
        // clients such as trae/bohrium) accept dynamic versions; others keep their own source constants.
        const res = setDynamicClientVersion(p.key, p.to);
        if (!res?.accepted && res?.reason !== 'older_than_current') {
            throw new Error(`热部署被拒绝：${res?.reason || 'unknown'}`);
        }
        if (res?.reason === 'older_than_current') {
            throw new Error(`热部署被拒绝：目标版本 ${p.to} 低于运行时版本 ${res.current}`);
        }
        p.deploy = { status: 'deployed', version: p.to, at: new Date().toISOString() };
        if (push) await this._pushOne(p);
        void this.notifier?.notify({
            event: 'client_version_deployed',
            level: 'info',
            targetId: p.key,
            title: `[伪装监控] ${label} ${p.from} → ${p.to} 已热部署生效`,
            message: `${label} (${p.key}) 已按管理员选择热部署至 v${p.to}，运行时伪装头已生效（源码基线仍需随下次发版同步）。`,
            details: { key: p.key, from: p.from, to: p.to, pushed: Boolean(push) },
        }, { dedupeKey: `disguise-watch-deploy:${p.key}:${p.to}`, dedupeMs: 5 * 60_000 });
        return p.deploy;
    }

    async _pushOne(p) {
        const label = p.label || CLIENT_VERSION_DEFAULTS[p.key]?.label || p.key;
        if (!this.onPushUpdate) {
            p.push = { status: 'skipped', reason: 'protocol_sync_unavailable', at: new Date().toISOString() };
            return p.push;
        }
        const res = await this.onPushUpdate(p.key, p.to, p);
        p.push = {
            status: res?.skipped ? 'skipped' : 'pushed',
            reason: res?.skipped || null,
            pushedCount: res?.pushedCount ?? null,
            totalTargets: res?.totalTargets ?? null,
            at: new Date().toISOString(),
        };
        void this.notifier?.notify({
            event: 'client_version_pushed',
            level: 'info',
            targetId: p.key,
            title: `[伪装监控] ${label} v${p.to} 已对接推送下游`,
            message: res?.skipped
                ? `${label} (${p.key}) 推送已跳过：${res.skipped}`
                : `${label} (${p.key}) v${p.to} 已推送给 ${res?.pushedCount ?? 0}/${res?.totalTargets ?? 0} 台下游节点。`,
            details: { key: p.key, version: p.to, result: res || null },
        }, { dedupeKey: `disguise-watch-push:${p.key}:${p.to}`, dedupeMs: 5 * 60_000 });
        return p.push;
    }

    /**
     * Perform a selective action on one or more pending updates.
     * action: 'download' | 'deploy' | 'push' | 'dismiss'
     * target: { key, to? } or keys: [{key, to}] / string[]
     */
    async performUpdateAction({ action, key, to, keys, pushAfterDeploy = false } = {}) {
        const act = String(action || '').trim().toLowerCase();
        if (!['download', 'deploy', 'push', 'dismiss'].includes(act)) {
            throw new Error('仅支持 download / deploy / push / dismiss 操作');
        }
        const state = this._readState();
        const targets = [];
        if (Array.isArray(keys) && keys.length > 0) {
            for (const item of keys) {
                const k = typeof item === 'string' ? item : item?.key;
                const t = typeof item === 'object' && item ? item.to : undefined;
                const p = this._findPending(state, k, t);
                if (p) targets.push(p);
            }
        }
        else {
            const p = this._findPending(state, String(key || '').trim(), to);
            if (p) targets.push(p);
        }
        if (targets.length === 0) {
            const err = new Error('未找到对应的待同步更新项');
            err.statusCode = 404;
            throw err;
        }
        const results = [];
        for (const p of targets) {
            try {
                if (act === 'download') {
                    const r = await this._downloadOne(p);
                    results.push({ key: p.key, to: p.to, action: act, ok: r.status === 'downloaded' || r.status === 'exists', result: r });
                }
                else if (act === 'deploy') {
                    const r = await this._deployOne(p, { push: Boolean(pushAfterDeploy) });
                    results.push({ key: p.key, to: p.to, action: act, ok: true, result: r });
                }
                else if (act === 'push') {
                    const r = await this._pushOne(p);
                    results.push({ key: p.key, to: p.to, action: act, ok: r.status !== 'error', result: r });
                }
                else if (act === 'dismiss') {
                    state.pendingUpdates = (state.pendingUpdates || []).filter((x) => !(x.key === p.key && x.to === p.to));
                    state.dismissed = mergeDismissed(state.dismissed, p.key, p.to);
                    this._pushHistory(state, { type: 'update-dismissed', key: p.key, from: p.from, to: p.to });
                    results.push({ key: p.key, to: p.to, action: act, ok: true });
                }
            }
            catch (err) {
                if (act === 'deploy') p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                else if (act === 'download') p.download = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                else if (act === 'push') p.push = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                results.push({ key: p.key, to: p.to, action: act, ok: false, error: err?.message || String(err) });
            }
        }
        if (act === 'deploy' && results.some((r) => r.ok)) {
            this._pushHistory(state, {
                type: 'update-deployed',
                updates: results.filter((r) => r.ok).map((r) => ({ key: r.key, to: r.to })),
                pushed: Boolean(pushAfterDeploy),
            });
        }
        if (act === 'push' && results.some((r) => r.ok)) {
            this._pushHistory(state, {
                type: 'update-pushed',
                updates: results.filter((r) => r.ok).map((r) => ({ key: r.key, to: r.to })),
            });
        }
        this._saveState(state);
        return { ok: true, action: act, results, pendingUpdates: state.pendingUpdates };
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
                // Detect-only: never mutate the runtime registry here. Versions become active only via
                // an explicit per-update "deploy" action (or the separate explicit refresh API).
                syncRes = await refreshAllClientVersions({ force: true, fetcher: opts.fetcher, apply: false });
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
            const dismissedMap = normalizeDismissed(state.dismissed);
            for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
                const r = results[key] || {};
                const discovered = r.discovered || null;
                const ok = Boolean(r.ok);
                const runtimeVer = getDynamicClientVersion(key, def.version);
                // "Update" = newer than the baked baseline AND not already active at runtime.
                const updated = Boolean(discovered && compareSemver(discovered, def.version) > 0 && compareSemver(discovered, runtimeVer) > 0);
                latest[key] = {
                    version: discovered || state.latest?.[key]?.version || null,
                    ok,
                    error: ok ? null : (r.error || 'probe_failed'),
                    checkedAt: nowIso,
                    updated,
                    runtimeVersion: runtimeVer,
                    dismissed: Boolean(discovered && isDismissed(dismissedMap, key, discovered)),
                };
                if (updated && !latest[key].dismissed) {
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
            // Resolve pending entries when the baked default OR the runtime version has caught up.
            for (const [id, p] of Array.from(pendingMap.entries())) {
                const baked = CLIENT_VERSION_DEFAULTS[p.key]?.version || '0.0.0';
                const runtime = getDynamicClientVersion(p.key, baked);
                if (compareSemver(p.to, baked) <= 0 || (p.deploy?.status === 'deployed' && compareSemver(p.to, runtime) <= 0)) {
                    pendingMap.delete(id);
                    state.dismissed = pruneDismissed(state.dismissed, p.key, p.to);
                    this._pushHistory(state, { type: 'update-resolved', key: p.key, from: p.from, to: p.to, note: 'baseline or runtime synced' });
                }
            }

            // Optional automatic pipeline for freshly detected updates:
            //   auto-download (downloadEnabled) -> optional auto-deploy (autoDeploy) -> optional auto-push/对接 (autoPush).
            // Each step is independently configurable; by default only detection happens and the admin chooses per item.
            const useMock = Boolean(opts.fetcher && !opts.downloadWithMock);
            if (cfg.downloadEnabled && !opts.skipDownload) {
                for (const p of freshlyAdded) {
                    if (useMock) await this._downloadOne(p);
                    else this._scheduleBackgroundDownload(p.key, p.to);
                }
            }
            if (cfg.autoDeploy && !useMock) {
                for (const p of freshlyAdded) {
                    try {
                        await this._deployOne(p, { push: cfg.autoPush });
                    }
                    catch (err) {
                        p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                    }
                }
            }
            else if (cfg.autoPush && !useMock) {
                for (const p of freshlyAdded) {
                    try {
                        await this._pushOne(p);
                    }
                    catch (err) {
                        p.push = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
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
