// Built-in optional Client Disguise Watch manager for channel-proxy-hub.
// Integrates the dd-disguise-watch workflow as an opt-in module:
//   probe official client versions -> detect updates -> download new installers ->
//   run full request-disguise audit -> webhook alert -> persist state in app_meta.
// Config/state live in SQLite app_meta so they follow backups/restores and never touch disk paths.

import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_VERSION_DEFAULTS, getClientVersionSnapshot, refreshAllClientVersions, compareSemver, setDynamicClientVersion, getDynamicClientVersion } from './version-sync.js';
import { runDisguiseAudit, downloadArtifact, resolveArtifactUrl, CONSTANT_SPECS, pruneArtifactDownloads } from './disguise-audit.js';

const WATCH_FLAGS = ['enabled', 'downloadEnabled', 'auditEnabled', 'notifyWebhook', 'autoDeploy', 'autoPush', 'aiAnalyzeEnabled'];
function validateWatchFlags(config) {
    for (const key of WATCH_FLAGS) {
        if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error(`${key} 必须为布尔值`);
    }
}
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
        this.aiAnalyzer = typeof deps.aiAnalyzer === 'function' ? deps.aiAnalyzer : null;
        this.reviewFor = deps.reviewFor || (() => null);
        this.isAlertOnly = typeof deps.isAlertOnly === 'function' ? deps.isAlertOnly : null;
        this.onBreakingChangeDetected = typeof deps.onBreakingChangeDetected === 'function' ? deps.onBreakingChangeDetected : null;
        // Whether a push step is still meaningful (publisher on + enabled subscribers). Defaults to "push wired".
        this.canPush = typeof deps.canPush === 'function' ? deps.canPush : null;
        this._timer = null;
        this._nextRunAt = null;
        this._running = false;
        this._bgDownloads = new Set();
        this._bgDownloadPromises = new Map();
        this._bgAutoDeploys = new Set();
        this._bgAutoDeployPromises = new Map();
    }

    _readConfig() {
        const defaults = {
            enabled: true,
            intervalMin: 60,
            downloadEnabled: true,
            auditEnabled: true,
            notifyWebhook: true,
            autoDeploy: true,
            autoPush: true,
            aiAnalyzeEnabled: true,
            aiModelKey: '',
        };
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(CONFIG_META_KEY);
            if (!row) return defaults;
            const parsed = JSON.parse(row.value);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('监测配置格式异常');
            validateWatchFlags(parsed);
            const config = { ...defaults };
            for (const key of WATCH_FLAGS) config[key] = parsed[key] ?? defaults[key];
            if (VALID_INTERVALS.has(Number(parsed.intervalMin))) config.intervalMin = Number(parsed.intervalMin);
            if (typeof parsed.aiModelKey === 'string') config.aiModelKey = parsed.aiModelKey.trim().slice(0, 120);
            return config;
        }
        catch {
            // Only a successful lookup with no row is a fresh installation.
            const paused = { ...defaults };
            for (const key of WATCH_FLAGS) paused[key] = false;
            return paused;
        }
    }

    _readState() {
        const fallback = {
            lastCheckAt: null,
            lastCheckSummary: null,
            lastSuccessAt: null,
            consecutiveFailures: 0,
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
            this._lastSaveError = null;
            return true;
        }
        catch (err) {
            this._lastSaveError = err?.message || String(err);
            console.error(`[disguise-watch] state persist failed: ${this._lastSaveError}`);
            return false;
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
        for (const item of state.pendingUpdates) {
            item.activeVersion = getDynamicClientVersion(item.key);
            item.superseded = compareSemver(item.to, item.activeVersion) < 0;
            item.review = this.reviewFor(item.key);
        }
        return {
            ok: true,
            config,
            running: this._running,
            stateSaveFailed: Boolean(this._lastSaveError),
            alertOnly: Boolean(this.isAlertOnly?.()),
            autoDeployInFlight: this._bgAutoDeploys.size,
            nextRunAt: this._nextRunAt,
            bakedDefaults: Object.fromEntries(Object.entries(CLIENT_VERSION_DEFAULTS).map(([k, v]) => [k, v.version])),
            snapshot,
            state,
            dismissedCount: Array.isArray(state.dismissed) ? state.dismissed.length : 0,
            downloadsDir: this.downloadsRoot,
        };
    }

    saveConfig(patch = {}) {
        validateWatchFlags(patch);
        const next = this._readConfig();
        for (const key of WATCH_FLAGS) {
            if (patch[key] !== undefined) next[key] = patch[key];
        }
        if (patch.intervalMin !== undefined) {
            const n = Number(patch.intervalMin);
            if (!VALID_INTERVALS.has(n)) {
                throw new Error(`巡检周期仅支持 ${[...VALID_INTERVALS].join(' / ')} 分钟`);
            }
            next.intervalMin = n;
        }
        if (patch.aiModelKey !== undefined) next.aiModelKey = String(patch.aiModelKey || '').trim().slice(0, 120);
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
        // Generation guard: saveConfig() during an in-flight runCheck() starts a new chain; the old
        // callback must exit instead of scheduling a second parallel timer chain.
        const gen = (this._scheduleGen = (this._scheduleGen || 0) + 1);
        const scheduleNext = (delayMs) => {
            this._nextRunAt = Date.now() + delayMs;
            this._timer = setTimeout(async () => {
                try {
                    await this.runCheck({ trigger: 'scheduled' });
                }
                catch {
                    // ignore transient failures; state records last error
                }
                if (gen !== this._scheduleGen) return;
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

    /** A pending item is finished once it is deployed and its installer step is no longer outstanding. */
    _pushPossible() {
        try {
            return this.canPush ? Boolean(this.canPush()) : Boolean(this.onPushUpdate);
        }
        catch {
            return false;
        }
    }

    /**
     * A pending item is finished once it is deployed, its installer step is no longer outstanding and
     * there is nothing left to push (already pushed/skipped, or no downstream push target exists).
     * Items that can still be pushed stay listed so the admin keeps the push action.
     */
    _isPendingDone(p) {
        if (p?.deploy?.status !== 'deployed') return false;
        const dl = p.download?.status;
        const dlDone = !dl ? !this._readConfig().downloadEnabled : (dl === 'downloaded' || dl === 'exists' || dl === 'skipped' || dl === 'error');
        if (!dlDone) return false;
        const ps = p.push?.status;
        if (ps === 'pushed' || ps === 'skipped') return true;
        return !this._pushPossible();
    }

    _findPending(state, key, to) {
        const list = state.pendingUpdates || [];
        return list.find((p) => p.key === key && (!to || p.to === to)) || null;
    }

    async _downloadOne(p) {
        if (p.download?.file && fs.existsSync(p.download.file) && ['downloaded', 'exists'].includes(p.download.status)) return p.download;
        const id = `${p.key}@${p.to}`;
        const inFlight = this._bgDownloadPromises?.get(id);
        if (inFlight) {
            await inFlight;
            const fresh = this._findPending(this._readState(), p.key, p.to);
            if (fresh?.download && (fresh.download.status === 'downloaded' || fresh.download.status === 'exists')) {
                p.download = fresh.download;
                return p.download;
            }
        }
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
        const task = (async () => {
            try {
                // Re-read state right before writing so a concurrent runCheck/action is never clobbered.
                const state = this._readState();
                const p = this._findPending(state, key, to);
                if (!p) return;
                if (p.download && (p.download.status === 'downloaded' || p.download.status === 'exists')) return;
                let dl;
                try {
                    const rawDl = await downloadArtifact(p.key, p.to, this.downloadsRoot);
                    dl = { ...rawDl, at: new Date().toISOString() };
                }
                catch (err) {
                    dl = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                }
                // Merge only the download field into the freshest state.
                const fresh = this._readState();
                const target = this._findPending(fresh, key, to);
                if (target) {
                    target.download = dl;
                    if (this._isPendingDone(target)) {
                        fresh.pendingUpdates = fresh.pendingUpdates.filter((x) => x !== target);
                        this._pushHistory(fresh, { type: 'update-resolved', key: target.key, from: target.from, to: target.to, note: 'deployed' });
                    }
                    this._saveState(fresh);
                }
            }
            catch {
                // best-effort background download; error is recorded on the pending item
            }
            finally {
                this._bgDownloads.delete(id);
                this._bgDownloadPromises.delete(id);
            }
        })();
        this._bgDownloadPromises.set(id, task);
        void task;
    }

    _deploymentRecord(p) {
        return { key: p.key, from: p.deploy?.previousVersion || p.from, to: p.to,
            aiAttempted: Boolean(p.analysis?.aiAttempted), aiUsed: p.analysis?.aiUsed === true,
            model: p.analysis?.modelUsed || null, durationMs: p.analysis?.durationMs ?? null,
            appliedOverrides: Boolean(p.deploy?.appliedAiOverrides),
            headerKeys: p.deploy?.overrideSummary?.headerKeys || [],
            changedUserAgent: Boolean(p.deploy?.overrideSummary?.userAgent),
            pushed: p.push?.status === 'pushed', verification: 'pending' };
    }

    _autoBlock(p, requireAnalysis) {
        const review = this.reviewFor(p.key);
        if (review && review.version !== p.to) return { inherited: true, reason: `v${review.version} 的兼容性审核尚未关闭`, endpointChanges: [], breakingRisk: 'unknown' };
        if (requireAnalysis && (!p.analysis?.aiUsed || p.analysis.status !== 'analyzed' || !p.analysis.diff)) {
            return { unverified: true, reason: 'AI 分析未通过，未自动部署。请重新分析或人工核对官方版本。', endpointChanges: [], breakingRisk: 'unknown' };
        }
        return this._evaluateAutoDeployBlock(p) || (review ? { inherited: true, reason: '该版本仍需人工审核', endpointChanges: [], breakingRisk: 'unknown' } : null);
    }

    _evaluateAutoDeployBlock(p) {
        const diff = p?.analysis?.diff;
        if (!diff) return null;
        const risk = String(diff.breakingRisk || '').toLowerCase();
        const endpointChanges = Array.isArray(diff.changes)
            ? diff.changes.filter((c) => /^endpoint$/i.test(String(c?.field || '')))
            : [];
        if (!diff.requiresManualReview && risk !== 'high' && !diff.hasEndpointChanges && endpointChanges.length === 0) return null;
        const parts = [];
        if (risk === 'high') parts.push('高破坏风险 (breakingRisk=high)');
        if (endpointChanges.length > 0 || diff.hasEndpointChanges) {
            parts.push(`检测到 ${Math.max(1, endpointChanges.length)} 处上游接口 (Endpoint) 变更`);
        }
        if (!parts.length) parts.push('接口契约需要审核');
        return {
            reason: `已自动拦截热部署：${parts.join('，')}，需人工审核接口兼容性后再手动部署`,
            breakingRisk: risk || 'high',
            endpointChanges,
            summary: diff.summary || '',
        };
    }

    _scheduleBackgroundAutoDeploy(key, to, opts = {}) {
        const id = `${key}@${to}`;
        if (this._bgAutoDeploys.has(id)) return;
        this._bgAutoDeploys.add(id);
        const task = (async () => {
            try {
                if (this.isAlertOnly?.()) return;
                const state = this._readState();
                const p = this._findPending(state, key, to);
                if (!p) return;
                if (opts.downloadEnabled) {
                    await this._downloadOne(p);
                }
                if (opts.aiAnalyzeEnabled && this.aiAnalyzer) {
                    await this._analyzeOne(p);
                }
                const block = this._autoBlock(p, opts.aiAnalyzeEnabled);
                if (block) {
                    p.deploy = { status: block.unverified ? 'unverified' : 'blocked_manual_review', reason: block.reason, at: new Date().toISOString() };
                    try { pruneArtifactDownloads(this.downloadsRoot, p.key, []); } catch { /* best-effort */ }
                    const fresh = this._readState();
                    const target = this._findPending(fresh, key, to);
                    if (target) {
                        if (p.download) target.download = p.download;
                        if (p.analysis) target.analysis = p.analysis;
                        target.deploy = p.deploy;
                    }
                    this._pushHistory(fresh, {
                        type: block.unverified ? 'analysis-unverified' : 'update-blocked-manual',
                        trigger: opts.trigger || 'scheduled',
                        key: p.key,
                        from: p.from,
                        to: p.to,
                        breakingRisk: block.breakingRisk,
                        endpointChangesCount: block.endpointChanges.length,
                        reason: block.reason,
                    });
                    this._saveState(fresh);
                    if (block.unverified) void this.notifier?.notify({ event: 'client_version_update', targetId: key, level: 'warn',
                        title: `[${key}] v${to} 等待复核`, message: block.reason });
                    return;
                }
                const current = this._readConfig();
                if (!current.enabled || !current.autoDeploy || this.isAlertOnly?.() ||
                    current.aiAnalyzeEnabled !== opts.aiAnalyzeEnabled || !this._findPending(this._readState(), key, to)) return;
                await this._deployOne(p, { push: current.autoPush && opts.autoPush, applyAiOverrides: current.aiAnalyzeEnabled });
                try {
                    // Delete installer immediately after deploy (analysis & deploy metadata are persisted in SQLite).
                    pruneArtifactDownloads(this.downloadsRoot, p.key, []);
                }
                catch {
                    // best-effort
                }
                const fresh = this._readState();
                const idx = (fresh.pendingUpdates || []).findIndex((x) => x.key === key && x.to === to);
                if (idx >= 0) {
                    const target = fresh.pendingUpdates[idx];
                    if (p.download) target.download = p.download;
                    if (p.analysis) target.analysis = p.analysis;
                    if (p.deploy) target.deploy = p.deploy;
                    if (p.push) target.push = p.push;
                    if (this._isPendingDone(target)) {
                        fresh.pendingUpdates.splice(idx, 1);
                        this._pushHistory(fresh, { type: 'update-resolved', key: target.key, from: target.from, to: target.to, note: 'auto-deployed' });
                    }
                }
                this._pushHistory(fresh, {
                    type: 'update-deployed',
                    trigger: opts.trigger || 'scheduled',
                    auto: true,
                    updates: [this._deploymentRecord(p)],
                    pushed: p.push?.status === 'pushed',
                });
                this._saveState(fresh);
            }
            catch (err) {
                try {
                    const fresh = this._readState();
                    const target = this._findPending(fresh, key, to);
                    if (target) {
                        target.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                        this._pushHistory(fresh, { type: 'update-action-failed', key, to, action: 'auto-deploy' });
                        this._saveState(fresh);
                        void this.notifier?.notify({ event: 'client_version_update', targetId: key, level: 'warn',
                            title: `[${key}] 自动部署未完成`, message: `v${to} 未通过部署，请检查配置和快照记录` });
                    }
                }
                catch {
                    // ignore
                }
            }
            finally {
                this._bgAutoDeploys.delete(id);
                this._bgAutoDeployPromises.delete(id);
            }
        })();
        this._bgAutoDeployPromises.set(id, task);
        void task;
    }

    async _analyzeOne(p, { modelKey = '' } = {}) {
        if (!this.aiAnalyzer) {
            p.analysis = { status: 'error', error: 'AI 分析引擎未挂载', at: new Date().toISOString() };
            return p.analysis;
        }
        // Ensure the official package is downloaded first so we can extract its real request signatures
        if (p.download?.status !== 'skipped' && (!p.download?.file || !fs.existsSync(p.download.file))) {
            await this._downloadOne(p);
        }
        try {
            const cfg = this._readConfig();
            const report = await this.aiAnalyzer(p, { modelKey: modelKey || cfg.aiModelKey || '' });
            if (!report || typeof report !== 'object') throw new Error('分析未返回有效报告');
            p.analysis = report;
            const block = report?.aiUsed && this._evaluateAutoDeployBlock(p);
            if (block && this.reviewFor(p.key)?.version !== p.to) this.onBreakingChangeDetected?.({ ...block, key: p.key, from: p.from, to: p.to, channelId: report.existing?.channelId || p.key });
        }
        catch (err) {
            p.analysis = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
        }
        return p.analysis;
    }

    async _deployOne(p, { push = false, applyAiOverrides = true } = {}) {
        const label = p.label || CLIENT_VERSION_DEFAULTS[p.key]?.label || p.key;
        const previousVersion = getDynamicClientVersion(p.key);
        if (!/^[0-9]+(?:\.[0-9]+){1,3}(?:[-_][0-9A-Za-z.]{1,16})?$/.test(p.to)) throw new Error('无效目标版本');
        if (compareSemver(p.to, previousVersion) < 0) throw new Error(`旧版本已被 v${previousVersion} 取代，拒绝降级`);
        const review = this.reviewFor(p.key);
        if (review) throw new Error(`v${review.version} 待审核，请先在协议监控中确认兼容性`);
        if (this.isAlertOnly?.()) throw new Error('仅告警模式不允许部署');
        const aiRec = applyAiOverrides && p.analysis?.aiUsed === true ? p.analysis?.diff?.recommendedOverride : null;
        const overridePayload = aiRec && (aiRec.userAgent || Object.keys(aiRec.headers || {}).length) ? {
            userAgent: aiRec.userAgent || undefined,
            headers: aiRec.headers && Object.keys(aiRec.headers).length > 0 ? aiRec.headers : undefined,
            notes: p.analysis?.diff?.notes || p.analysis?.diff?.summary?.slice(0, 200) || undefined,
        } : null;
        if (this.onDeployUpdate) {
            await this.onDeployUpdate(p.key, p.to, overridePayload);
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
        p.deploy = {
            status: 'deployed',
            previousVersion,
            version: p.to,
            at: new Date().toISOString(),
            appliedAiOverrides: Boolean(overridePayload && (overridePayload.userAgent || overridePayload.headers)),
            overrideSummary: overridePayload ? {
                userAgent: overridePayload.userAgent || '',
                headerKeys: overridePayload.headers ? Object.keys(overridePayload.headers) : [],
            } : null,
        };
        if (push) {
            try { await this._pushOne(p); }
            catch (err) { p.push = { status: 'error', error: err.message, at: new Date().toISOString() }; }
        }
        p.deploy.pushed = p.push?.status === 'pushed';
        void this.notifier?.notify({
            event: 'client_version_deployed',
            level: 'info',
            targetId: p.key,
            title: `[伪装监控] ${label} ${p.from} → ${p.to} 已热部署生效`,
            message: `${label} (${p.key}) 已按管理员选择热部署至 v${p.to}，运行时伪装头已生效${p.deploy.appliedAiOverrides ? '（含 AI 对比覆写请求头）' : ''}（源码基线仍需随下次发版同步）。`,
            details: { key: p.key, from: p.from, to: p.to, pushed: p.deploy.pushed, appliedAiOverrides: p.deploy.appliedAiOverrides },
        }, { dedupeKey: `disguise-watch-deploy:${p.key}:${p.to}`, dedupeMs: 5 * 60_000 });
        return p.deploy;
    }

    async _pushOne(p) {
        if (this.reviewFor(p.key) || this.isAlertOnly?.() || getDynamicClientVersion(p.key) !== p.to) {
            throw new Error('仅允许推送已生效且没有待审事项的当前版本，告警模式不推送');
        }
        const label = p.label || CLIENT_VERSION_DEFAULTS[p.key]?.label || p.key;
        if (!this.onPushUpdate) {
            p.push = { status: 'skipped', reason: 'protocol_sync_unavailable', at: new Date().toISOString() };
            return p.push;
        }
        const res = await this.onPushUpdate(p.key, p.to, p);
        p.push = {
            status: res?.skipped || res?.totalTargets === 0 ? 'skipped' :
                res?.ok === false || res?.pushedCount < res?.totalTargets ? 'error' : 'pushed',
            reason: res?.skipped || (res?.totalTargets === 0 ? '无匹配下游' : res?.pushedCount < res?.totalTargets ? '部分或全部下游未收到' : null),
            pushedCount: res?.pushedCount ?? null,
            totalTargets: res?.totalTargets ?? null,
            at: new Date().toISOString(),
        };
        void this.notifier?.notify({
            event: 'client_version_pushed',
            level: 'info',
            targetId: p.key,
            title: `[伪装监控] ${label} v${p.to} 下游推送结果：${p.push.status}`,
            message: res?.skipped
                ? `${label} (${p.key}) 推送已跳过：${res.skipped}`
                : `${label} (${p.key}) v${p.to} 已推送给 ${res?.pushedCount ?? 0}/${res?.totalTargets ?? 0} 台下游节点。`,
            details: { key: p.key, version: p.to, result: res || null },
        }, { dedupeKey: `disguise-watch-push:${p.key}:${p.to}`, dedupeMs: 5 * 60_000 });
        return p.push;
    }

    /**
     * Perform a selective action on one or more pending updates.
     * action: 'download' | 'analyze' | 'deploy' | 'ai-upgrade' | 'push' | 'dismiss'
     * target: { key, to? } or keys: [{key, to}] / string[]
     */
    async performUpdateAction({ action, key, to, keys, pushAfterDeploy = false, modelKey = '', applyOverrides = true } = {}) {
        const act = String(action || '').trim().toLowerCase();
        if (!['download', 'analyze', 'deploy', 'ai-upgrade', 'push', 'dismiss'].includes(act)) {
            throw new Error('仅支持 download / analyze / deploy / ai-upgrade / push / dismiss 操作');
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
                else if (act === 'analyze') {
                    const r = await this._analyzeOne(p, { modelKey });
                    results.push({ key: p.key, to: p.to, action: act, ok: r.status === 'analyzed' && r.aiUsed === true, error: r.aiError || r.error, result: r, download: p.download || null });
                }
                else if (act === 'deploy') {
                    const r = await this._deployOne(p, { push: Boolean(pushAfterDeploy), applyAiOverrides: false });
                    results.push({ key: p.key, to: p.to, action: act, ok: true, result: r });
                }
                else if (act === 'ai-upgrade') {
                    const analysis = await this._analyzeOne(p, { modelKey });
                    const block = this._autoBlock(p, true);
                    if (block) {
                        p.deploy = { status: block.unverified ? 'unverified' : 'blocked_manual_review', reason: block.reason, at: new Date().toISOString() };
                        results.push({ key: p.key, to: p.to, action: act, ok: false, error: block.reason });
                        continue;
                    }
                    const deploy = await this._deployOne(p, { push: Boolean(pushAfterDeploy), applyAiOverrides: applyOverrides !== false });
                    results.push({
                        key: p.key,
                        to: p.to,
                        action: act,
                        ok: deploy.status === 'deployed',
                        result: { download: p.download || null, analysis, deploy, push: p.push || null },
                    });
                }
                else if (act === 'push') {
                    const r = await this._pushOne(p);
                    results.push({ key: p.key, to: p.to, action: act, ok: r.status !== 'error', error: r.status === 'error' ? r.reason : undefined, result: r });
                }
                else if (act === 'dismiss') {
                    results.push({ key: p.key, to: p.to, action: act, ok: true });
                }
            }
            catch (err) {
                if (act === 'deploy' || act === 'ai-upgrade') p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                else if (act === 'analyze') p.analysis = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                else if (act === 'download') p.download = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                else if (act === 'push') p.push = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                results.push({ key: p.key, to: p.to, action: act, ok: false, error: err?.message || String(err) });
            }
        }
        // Downloads/pushes/AI analyses above may take minutes. Merge only the per-item fields this action produced into the
        // freshest persisted state, so a concurrent runCheck / background download / other action is never clobbered.
        const fresh = this._readState();
        for (const p of targets) {
            const idx = (fresh.pendingUpdates || []).findIndex((x) => x.key === p.key && x.to === p.to);
            if (act === 'dismiss') {
                if (idx >= 0) fresh.pendingUpdates.splice(idx, 1);
                fresh.dismissed = mergeDismissed(fresh.dismissed, p.key, p.to);
                this._pushHistory(fresh, { type: 'update-dismissed', key: p.key, from: p.from, to: p.to });
                continue;
            }
            if (idx < 0) continue;
            const target = fresh.pendingUpdates[idx];
            if ((act === 'download' || act === 'analyze' || act === 'ai-upgrade') && p.download) target.download = p.download;
            if ((act === 'analyze' || act === 'ai-upgrade') && p.analysis) target.analysis = p.analysis;
            if (act === 'deploy' || act === 'ai-upgrade') {
                if (p.deploy) target.deploy = p.deploy;
                if (p.push) target.push = p.push;
            }
            if (act === 'push' && p.push) target.push = p.push;
            if (this._isPendingDone(target)) {
                // Deployed and installer handled: resolved now, not at the next scheduled check.
                fresh.pendingUpdates.splice(idx, 1);
                this._pushHistory(fresh, { type: 'update-resolved', key: target.key, from: target.from, to: target.to, note: act === 'ai-upgrade' ? 'ai-upgraded' : 'deployed' });
            }
        }
        if ((act === 'deploy' || act === 'ai-upgrade') && results.some((r) => r.ok)) {
            this._pushHistory(fresh, {
                type: act === 'ai-upgrade' ? 'update-ai-upgraded' : 'update-deployed',
                updates: results.filter(r => r.ok).map(r => this._deploymentRecord(targets.find(p => p.key === r.key && p.to === r.to))),
                pushed: targets.every(p => p.push?.status === 'pushed'),
            });
            // Delete deployed installer immediately after deploy (analysis/deploy reports remain in SQLite).
            for (const r of results.filter((x) => x.ok)) {
                try {
                    pruneArtifactDownloads(this.downloadsRoot, r.key, []);
                }
                catch {
                    // best-effort
                }
            }
        }
        for (const failure of results.filter(r => !r.ok)) {
            this._pushHistory(fresh, { type: 'update-action-failed', action: act, key: failure.key, to: failure.to });
        }
        if (act === 'analyze' && results.some((r) => r.ok)) {
            this._pushHistory(fresh, {
                type: 'update-analyzed',
                updates: results.filter((r) => r.ok).map((r) => ({
                    key: r.key,
                    to: r.to,
                    aiUsed: Boolean(r.result?.aiUsed),
                    breakingRisk: r.result?.diff?.breakingRisk || 'low',
                })),
            });
        }
        if (act === 'push' && results.some((r) => r.ok)) {
            this._pushHistory(fresh, {
                type: 'update-pushed',
                updates: results.filter((r) => r.ok).map((r) => ({ key: r.key, to: r.to })),
            });
        }
        if (!this._saveState(fresh)) throw new Error('操作状态未保存，请先核对当前配置再重试');
        return { ok: results.every(r => r.ok), action: act, results, pendingUpdates: fresh.pendingUpdates };
    }

    /**
     * Merge writes that landed in app_meta while `state` was held in memory across awaits
     * (background downloads, manual download/deploy/push/dismiss actions).
     * Per pending item: newest download/deploy/push by `at` wins. Dismissals made meanwhile are kept
     * (and drop the matching pending item) unless this run explicitly resolved them.
     */
    _mergeConcurrentWrites(state, prunedDismissed = []) {
        const fresh = this._readState();
        const pruned = new Set(prunedDismissed);
        const newer = (a, b) => {
            if (!a) return b || null;
            if (!b) return a;
            return String(b.at || '') > String(a.at || '') ? b : a;
        };
        const freshById = new Map((fresh.pendingUpdates || []).map((p) => [`${p.key}@${p.to}`, p]));
        let dismissed = Array.isArray(state.dismissed) ? state.dismissed.slice() : [];
        for (const d of Array.isArray(fresh.dismissed) ? fresh.dismissed : []) {
            if (!d || pruned.has(`${d.key}@${d.version}`)) continue;
            dismissed = mergeDismissed(dismissed, d.key, d.version);
        }
        state.dismissed = dismissed;
        const dismissedMap = normalizeDismissed(dismissed);
        state.pendingUpdates = (state.pendingUpdates || [])
            .filter((p) => !isDismissed(dismissedMap, p.key, p.to))
            .map((p) => {
                const f = freshById.get(`${p.key}@${p.to}`);
                if (!f) return p;
                return {
                    ...p,
                    download: newer(p.download, f.download),
                    analysis: newer(p.analysis, f.analysis) || undefined,
                    deploy: newer(p.deploy, f.deploy) || undefined,
                    push: newer(p.push, f.push) || undefined,
                };
            });
        const seen = new Set((state.history || []).map((h) => JSON.stringify(h)));
        const extra = (fresh.history || []).filter((h) => !seen.has(JSON.stringify(h)));
        if (extra.length > 0) {
            state.history = [...(state.history || []), ...extra]
                .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
                .slice(0, HISTORY_LIMIT);
        }
        return state;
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
            const trigger = opts.trigger || 'manual';
            if (trigger === 'scheduled' && !cfg.enabled) return { ok: false, skipped: 'disabled' };
            const t0 = Date.now();

            let syncRes;
            try {
                // Detect-only: never mutate the runtime registry here. Versions become active only via
                // an explicit per-update "deploy" action (or the separate explicit refresh API).
                syncRes = await refreshAllClientVersions({ force: true, fetcher: opts.fetcher, apply: false });
            }
            catch (err) {
                const errState = this._readState();
                this._pushHistory(errState, { type: 'check-error', trigger, error: err?.message || String(err) });
                errState.lastCheckAt = new Date().toISOString();
                errState.lastCheckSummary = { trigger, failed: true, durationMs: Date.now() - t0 };
                errState.consecutiveFailures = (Number(errState.consecutiveFailures) || 0) + 1;
                this._saveState(errState);
                throw err;
            }
            if (syncRes?.skipped === 'test_env') {
                // In test env without a mock fetcher, probeVersion would be skipped.
                return { ok: false, skipped: 'test_env', state: this._readState() };
            }
            // Read state only AFTER the network probes so actions/downloads that finished meanwhile are included.
            const state = this._readState();
            const prunedDismissed = [];

            const results = syncRes?.results || {};
            const nowIso = new Date().toISOString();
            const latest = {};
            const newUpdates = [];
            const dismissedMap = normalizeDismissed(state.dismissed);
            for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
                const r = results[key] || {};
                const previous = state.latest[key];
                // No sample (e.g. a concurrent partial refresh) is not a failed probe.
                if (!results[key]) {
                    if (previous) latest[key] = previous;
                    continue;
                }
                const discovered = r.discovered || null;
                const skipped = Boolean(r.skipped);
                const ok = skipped ? true : Boolean(r.ok);
                const runtimeVer = getDynamicClientVersion(key, def.version);
                // "Update" = newer than the baked baseline AND not already active at runtime.
                const updated = Boolean(discovered && compareSemver(discovered, def.version) > 0 && compareSemver(discovered, runtimeVer) > 0);
                latest[key] = {
                    version: discovered || previous?.version || null,
                    lastSuccessAt: !skipped && ok && discovered ? nowIso : previous?.lastSuccessAt ??
                        (previous?.ok && !previous.skipped && previous.version ? previous.checkedAt : null),
                    consecutiveFailures: skipped || ok ? 0 : (Number(previous?.consecutiveFailures) || 0) + 1,
                    ok,
                    ...(skipped ? { skipped: r.skipped } : {}),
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
                if (compareSemver(p.to, baked) <= 0 || (this._isPendingDone(p) && compareSemver(p.to, runtime) <= 0)) {
                    pendingMap.delete(id);
                    state.dismissed = pruneDismissed(state.dismissed, p.key, p.to);
                    prunedDismissed.push(`${p.key}@${p.to}`);
                    this._pushHistory(state, { type: 'update-resolved', key: p.key, from: p.from, to: p.to, note: 'baseline or runtime synced' });
                }
            }

            // Optional automatic pipeline for freshly detected updates:
            //   auto-download (downloadEnabled) -> optional AI analyze (aiAnalyzeEnabled) ->
            //   optional auto-deploy (autoDeploy) -> optional auto-push/对接 (autoPush).
            // IMPORTANT: background downloads are scheduled AFTER _saveState(state) below so
            // _scheduleBackgroundDownload can always find the freshly persisted pending items.
            const useMock = Boolean(opts.fetcher && !opts.downloadWithMock);
            const bgDownloadQueue = [];
            const bgAutoDeployQueue = [];
            if (cfg.downloadEnabled && !opts.skipDownload) {
                for (const p of freshlyAdded) {
                    if (useMock) await this._downloadOne(p);
                    else if (!cfg.autoDeploy) bgDownloadQueue.push({ key: p.key, to: p.to });
                }
            }
            const alertOnlyActive = Boolean(this.isAlertOnly?.());
            if (cfg.enabled && cfg.autoDeploy && !useMock && !alertOnlyActive) {
                if (opts.syncAutoDeploy === true) {
                    const autoDeployed = [];
                    for (const p of freshlyAdded) {
                        try {
                            if (cfg.downloadEnabled && !opts.skipDownload) {
                                await this._downloadOne(p);
                            }
                            if (cfg.aiAnalyzeEnabled && this.aiAnalyzer) {
                                await this._analyzeOne(p);
                            }
                            const block = this._autoBlock(p, cfg.aiAnalyzeEnabled);
                            if (block) {
                                p.deploy = { status: block.unverified ? 'unverified' : 'blocked_manual_review', reason: block.reason, at: new Date().toISOString() };
                                this._pushHistory(state, {
                                    type: block.unverified ? 'analysis-unverified' : 'update-blocked-manual',
                                    trigger,
                                    key: p.key,
                                    from: p.from,
                                    to: p.to,
                                    breakingRisk: block.breakingRisk,
                                    endpointChangesCount: block.endpointChanges.length,
                                    reason: block.reason,
                                });
                                continue;
                            }
                            const current = this._readConfig();
                            if (!current.enabled || !current.autoDeploy || this.isAlertOnly?.() || current.aiAnalyzeEnabled !== cfg.aiAnalyzeEnabled) continue;
                            await this._deployOne(p, { push: current.autoPush && cfg.autoPush, applyAiOverrides: Boolean(cfg.aiAnalyzeEnabled) });
                            autoDeployed.push(this._deploymentRecord(p));
                        }
                        catch (err) {
                            p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                        }
                    }
                    if (autoDeployed.length > 0) {
                        this._pushHistory(state, { type: 'update-deployed', trigger, auto: true, updates: autoDeployed, pushed: autoDeployed.every(d => d.pushed) });
                        for (const d of autoDeployed) {
                            try {
                                pruneArtifactDownloads(this.downloadsRoot, d.key, []);
                            }
                            catch {
                                // best-effort
                            }
                        }
                    }
                }
                else {
                    for (const p of freshlyAdded) {
                        bgAutoDeployQueue.push({ key: p.key, to: p.to });
                    }
                }
            }
            // Never publish an uninstalled candidate, even in push-only configurations.

            state.pendingUpdates = Array.from(pendingMap.values());
            state.latest = latest;
            state.lastCheckAt = nowIso;
            state.lastCheckSummary = {
                trigger,
                durationMs: Date.now() - t0,
                checkedCount: syncRes?.checkedCount ?? Object.keys(CLIENT_VERSION_DEFAULTS).length,
                okCount: syncRes?.okCount ?? 0,
                failCount: syncRes?.failCount ?? 0,
                skippedCount: syncRes?.skippedCount ?? 0,
                updatedCount: newUpdates.length,
                newlyDetected: freshlyAdded.map((e) => ({ key: e.key, from: e.from, to: e.to })),
            };

            const fullCheck = Object.keys(results).length === Object.keys(CLIENT_VERSION_DEFAULTS).length;
            state.lastCheckSummary.partial = !fullCheck;
            if (fullCheck && state.lastCheckSummary.okCount > 0 && !state.lastCheckSummary.failCount) {
                state.lastSuccessAt = nowIso;
                state.consecutiveFailures = 0;
            } else if (fullCheck && state.lastCheckSummary.failCount) {
                state.consecutiveFailures = (Number(state.consecutiveFailures) || 0) + 1;
            }
            if (freshlyAdded.length > 0) {
                this._pushHistory(state, {
                    type: 'update-detected',
                    trigger,
                    updates: freshlyAdded.map((e) => ({ key: e.key, from: e.from, to: e.to })),
                });
                for (const e of freshlyAdded) {
                    const dl = pendingMap.get(`${e.key}@${e.to}`)?.download;
                    const dlNote = dl ? (dl.status === 'downloaded' ? `已下载安装包 (${dl.size} bytes)` : dl.status === 'exists' ? '安装包已存在' : `下载：${dl.reason || dl.error || dl.status}`) : (bgDownloadQueue.some((q) => q.key === e.key && q.to === e.to) ? '已排队后台下载' : '未下载');
                    void this.notifier?.notify({
                        event: 'client_version_update',
                        level: 'warn',
                        targetId: e.key,
                        title: `[伪装监控] ${e.label} 官方发布新版本 ${e.from} → ${e.to}`,
                        message: `${e.label} (${e.key}) 检测到官方新版本 ${e.from} → ${e.to}，${dlNote}。可执行「AI分析并升级覆盖」对比新客户端请求特征并热部署生效。`,
                        details: { key: e.key, from: e.from, to: e.to, download: dl || null },
                    }, { dedupeKey: `disguise-watch:${e.key}:${e.to}`, dedupeMs: 12 * 3600_000 });
                }
            }

            // Auto deploy/push above may await the network; fold in anything persisted meanwhile.
            this._mergeConcurrentWrites(state, prunedDismissed);
            this._saveState(state);
            // Schedule background auto-deploy / downloads AFTER state is persisted so _findPending() always finds them.
            const autoDeploySet = new Set(bgAutoDeployQueue.map((q) => `${q.key}@${q.to}`));
            if (bgAutoDeployQueue.length > 0) {
                for (const item of bgAutoDeployQueue) {
                    this._scheduleBackgroundAutoDeploy(item.key, item.to, {
                        trigger,
                        downloadEnabled: Boolean(cfg.downloadEnabled && !opts.skipDownload),
                        aiAnalyzeEnabled: Boolean(cfg.aiAnalyzeEnabled),
                        autoPush: Boolean(cfg.autoPush),
                    });
                }
            }
            if (cfg.downloadEnabled && !opts.skipDownload && !useMock) {
                const queuedSet = new Set(bgDownloadQueue.map((q) => `${q.key}@${q.to}`));
                for (const p of state.pendingUpdates) {
                    const pid = `${p.key}@${p.to}`;
                    if (!p.download && !queuedSet.has(pid) && !autoDeploySet.has(pid)) {
                        bgDownloadQueue.push({ key: p.key, to: p.to });
                        queuedSet.add(pid);
                    }
                }
                for (const item of bgDownloadQueue) {
                    this._scheduleBackgroundDownload(item.key, item.to);
                }
            }
            if (!useMock && freshlyAdded.length) this.onNewVersions?.(state.lastCheckSummary.newlyDetected);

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
                    skippedCount: state.lastCheckSummary.skippedCount,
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
