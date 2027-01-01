// Built-in optional Client Disguise Watch manager for channel-proxy-hub.
// Integrates the dd-disguise-watch workflow as an opt-in module:
//   probe official client versions -> detect updates -> download new installers ->
//   run full request-disguise audit -> webhook alert -> persist state in app_meta.
// Config/state live in SQLite app_meta so they follow backups/restores and never touch disk paths.

import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_VERSION_DEFAULTS, getClientVersionSnapshot, refreshAllClientVersions, compareSemver, setDynamicClientVersion, getDynamicClientVersion } from './version-sync.js';
import { runDisguiseAudit, downloadArtifact, resolveArtifactUrl, CONSTANT_SPECS, pruneArtifactDownloads, VERSION_ONLY_CLIENT_KEYS } from './disguise-audit.js';
import { classifyProtocolUpgrade } from './disguise-ai-analyzer.js';
import { UpgradeExperienceStore } from './upgrade-experience.js';
import { listCodePatchBackups, rollbackCodePatch } from './ai-code-patcher.js';

const WATCH_FLAGS = ['enabled', 'downloadEnabled', 'auditEnabled', 'notifyWebhook', 'autoDeploy', 'autoPush', 'aiAnalyzeEnabled', 'allowAiCodePatch'];
const MAX_AUTONOMOUS_ATTEMPTS = 4;
const RETRY_BACKOFF_MS = (process.env.NODE_ENV === 'test' || process.env.VITEST)
    ? [20, 40, 80, 160]
    : [5 * 60_000, 15 * 60_000, 45 * 60_000, 120 * 60_000];
const RECOVERY_SWEEP_MS = (process.env.NODE_ENV === 'test' || process.env.VITEST) ? 60_000 : 10 * 60_000;
const VERSION_ONLY_SET = new Set(VERSION_ONLY_CLIENT_KEYS);

function sameMajorSemver(a, b) {
    const ma = Number(String(a || '').trim().replace(/^v/i, '').split('.')[0]);
    const mb = Number(String(b || '').trim().replace(/^v/i, '').split('.')[0]);
    return Number.isFinite(ma) && Number.isFinite(mb) && ma === mb;
}

function nextRetryDelayMs(attempt) {
    const idx = Math.max(0, Math.min(RETRY_BACKOFF_MS.length - 1, (Number(attempt) || 1) - 1));
    return RETRY_BACKOFF_MS[idx];
}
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

// Read-only reconciliation: neither a successful probe nor a deploy log proves runtime convergence.
export function summarizeRollout(state, clients, intervalMin, now = Date.now()) {
    const waiting = new Map();
    const thresholdMs = Math.max(2 * intervalMin, 60) * 60_000;
    let unknown = 0;
    for (const p of state.pendingUpdates || []) {
        const active = clients[p.key]?.activeVersion;
        if (!active || !p.to) { unknown++; continue; }
        if (compareSemver(p.to, active) <= 0) continue;
        const prior = waiting.get(p.key);
        const detected = Date.parse(p.detectedAt);
        const first = Math.min(prior?.first ?? Infinity, Number.isFinite(detected) ? detected : Infinity);
        const latest = prior && compareSemver(prior.target, p.to) >= 0 ? prior : {
            key: p.key, active, target: p.to, status: p.deploy?.status || 'pending',
        };
        waiting.set(p.key, { ...latest, first });
    }
    const pending = Array.from(waiting.values(), ({ first, ...item }) => ({
        ...item, since: Number.isFinite(first) ? new Date(first).toISOString() : null,
        stalled: now - first >= thresholdMs,
    }));
    const last = (state.history || []).find(h => h.type === 'update-deployed' && h.auto === true);
    return { pending, unknown, stalledCount: pending.filter(p => p.stalled).length,
        thresholdMin: thresholdMs / 60_000, lastAutoDeployAt: last?.at || null };
}

export class DisguiseWatchManager {
    constructor(deps) {
        this.db = deps.db || null;
        this.rootDir = path.resolve(deps.rootDir || process.cwd());
        this.downloadsRoot = deps.downloadsRoot || path.join(this.rootDir, 'data', 'disguise-downloads');
        this.patchBackupsDir = deps.patchBackupsDir || path.join(this.rootDir, 'data', 'ai-patch-backups');
        this.notifier = deps.notifier || null;
        this.experienceStore = deps.experienceStore || new UpgradeExperienceStore({ db: this.db });
        this.onDeployUpdate = typeof deps.onDeployUpdate === 'function' ? deps.onDeployUpdate : null;
        this.isAcceptedRelease = deps.isAcceptedRelease || null;
        this.onVerifyDeploy = typeof deps.onVerifyDeploy === 'function' ? deps.onVerifyDeploy : null;
        this.onRollbackDeploy = typeof deps.onRollbackDeploy === 'function' ? deps.onRollbackDeploy : null;
        this.onRecordCanary = typeof deps.onRecordCanary === 'function' ? deps.onRecordCanary : null;
        this.onPushUpdate = typeof deps.onPushUpdate === 'function' ? deps.onPushUpdate : null;
        this.aiAnalyzer = typeof deps.aiAnalyzer === 'function' ? deps.aiAnalyzer : null;
        this.aiCodePatcher = typeof deps.aiCodePatcher === 'function' ? deps.aiCodePatcher : null;
        this.listAvailableModels = typeof deps.listAvailableModels === 'function' ? deps.listAvailableModels : null;
        this.reviewFor = deps.reviewFor || (() => null);
        this.isAlertOnly = typeof deps.isAlertOnly === 'function' ? deps.isAlertOnly : null;
        this.onBreakingChangeDetected = typeof deps.onBreakingChangeDetected === 'function' ? deps.onBreakingChangeDetected : null;
        // Whether a push step is still meaningful (publisher on + enabled subscribers). Defaults to "push wired".
        this.canPush = typeof deps.canPush === 'function' ? deps.canPush : null;
        this._timer = null;
        this._retryTimer = null;
        this._nextRunAt = null;
        this._running = false;
        this._bgDownloads = new Set();
        this._bgDownloadPromises = new Map();
        this._bgAutoDeploys = new Set();
        this._bgAutoDeployPromises = new Map();
        this._deployLock = Promise.resolve();
    }

    /** Serialize deploy -> canary -> rollback across concurrent background workers so snapshots never interleave. */
    _withDeployLock(fn) {
        const prev = this._deployLock;
        let release;
        this._deployLock = new Promise((resolve) => { release = resolve; });
        return prev.then(fn).finally(() => release());
    }

    _normalizeWatchedClients(raw) {
        if (!Array.isArray(raw)) return [];
        const valid = new Set(Object.keys(CLIENT_VERSION_DEFAULTS));
        const out = [];
        for (const item of raw) {
            const k = String(item || '').trim();
            if (k && valid.has(k) && !out.includes(k)) out.push(k);
        }
        return out;
    }

    _readConfig() {
        const defaults = {
            enabled: true,
            intervalMin: 60,
            downloadEnabled: false,
            auditEnabled: true,
            notifyWebhook: true,
            autoDeploy: true,
            autoPush: true,
            aiAnalyzeEnabled: true,
            allowAiCodePatch: true,
            aiModelKey: '',
            watchedClients: [],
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
            if (Array.isArray(parsed.watchedClients)) config.watchedClients = this._normalizeWatchedClients(parsed.watchedClients);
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
            if (!row) return fallback;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('升级任务状态损坏');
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
        catch (err) {
            throw new Error('升级任务状态不可读，已停止写入', { cause: err });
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
            item.quarantined = this.experienceStore?.isQuarantined?.(item.key, item.to) || null;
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
            rollout: summarizeRollout(state, snapshot.clients, config.intervalMin),
            experience: this.experienceStore?.getSummary?.() || null,
            state,
            dismissedCount: Array.isArray(state.dismissed) ? state.dismissed.length : 0,
            downloadsDir: this.downloadsRoot,
            availableModels: (() => { try { return this.listAvailableModels?.() || []; } catch { return []; } })(),
            codePatches: listCodePatchBackups(this.patchBackupsDir),
            aiCodePatchReady: typeof this.aiCodePatcher === 'function',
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
        if (patch.watchedClients !== undefined) {
            if (!Array.isArray(patch.watchedClients)) throw new Error('watchedClients 必须为客户端标识数组');
            next.watchedClients = this._normalizeWatchedClients(patch.watchedClients);
        }
        this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_META_KEY, JSON.stringify(next));
        // Restart timer to apply new enabled/interval immediately
        this.startSchedule();
        return { config: next };
    }

    _warnStalled() {
        const cfg = this._readConfig();
        if (!this.notifier || !cfg.enabled || !cfg.notifyWebhook || !cfg.autoDeploy || this.isAlertOnly?.()) return;
        const report = summarizeRollout(this._readState(), getClientVersionSnapshot().clients, cfg.intervalMin);
        const keys = report.pending.filter(p => p.stalled).map(p => p.key).sort();
        if (!keys.length) return;
        void Promise.resolve(this.notifier.notify({
            event: 'client_version_update', level: 'warn', targetId: 'rollout',
            title: `自动升级停滞：${keys.length} 个客户端运行版本落后`,
            message: `${keys.join('、')} 已等待至少 ${report.thresholdMin} 分钟。巡检结果不代表部署成功。`,
        }, { dedupeKey: `rollout-stalled:${keys.join(',')}`, dedupeMs: 12 * 3600_000 })).catch(() => {});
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
                    try { await this.runCheck({ trigger: 'scheduled' }); }
                    finally { this._warnStalled(); }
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
        // Persistent autonomous recovery loop: resumes retryable pending upgrades across restarts
        // without waiting a full patrol interval.
        const scheduleRecovery = (delayMs) => {
            this._retryTimer = setTimeout(() => {
                if (gen !== this._scheduleGen) return;
                try { this.recoverPendingRetries({ trigger: 'recovery' }); }
                catch { /* best-effort */ }
                if (gen !== this._scheduleGen) return;
                const latestCfg = this._readConfig();
                if (latestCfg.enabled && this._retryTimer) {
                    scheduleRecovery(RECOVERY_SWEEP_MS);
                }
            }, delayMs);
            this._retryTimer.unref?.();
        };
        scheduleRecovery(Math.min(RECOVERY_SWEEP_MS, 75_000));
    }

    stopSchedule() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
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
        if (p?.deploy?.status !== 'deployed' || p.push?.status === 'error') return false;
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

    _isVersionOnlyCanaryEligible(p, opts = {}) {
        if (!p || typeof this.onVerifyDeploy !== 'function') return false;
        const builtinLightweight = opts.downloadEnabled === false;
        if (!builtinLightweight && !VERSION_ONLY_SET.has(p.key)) return false;
        if (p.analysis && p.analysis.skippedReason !== 'no_artifact') return false;
        if (!builtinLightweight && p.download?.status !== 'skipped') return false;
        const active = getDynamicClientVersion(p.key, CLIENT_VERSION_DEFAULTS[p.key]?.version || p.from);
        return opts.allowAiCodePatch ? true : sameMajorSemver(active, p.to);
    }

    _autoBlock(p, requireAnalysis, opts = {}) {
        const review = this.reviewFor(p.key);
        if (review && review.version !== p.to) return { inherited: true, reason: `v${review.version} 的兼容性审核尚未关闭`, endpointChanges: [], breakingRisk: 'unknown' };
        const quarantined = this.experienceStore?.isQuarantined?.(p.key, p.to);
        if (quarantined) return { quarantined: true, reason: `v${p.to} 已隔离：${quarantined.reason}`, endpointChanges: [], breakingRisk: 'high' };
        if (requireAnalysis && (!p.analysis?.aiUsed || p.analysis.status !== 'analyzed' || !p.analysis.diff)) {
            if (this._isVersionOnlyCanaryEligible(p, opts)) {
                return null;
            }
            return { unverified: true, reason: 'AI 分析未通过，未自动部署。请重新分析或人工核对官方版本。', endpointChanges: [], breakingRisk: 'unknown' };
        }
        return this._evaluateAutoDeployBlock(p, opts) || (review ? { inherited: true, reason: '该版本仍需人工审核', endpointChanges: [], breakingRisk: 'unknown' } : null);
    }

    _evaluateAutoDeployBlock(p, opts = {}) {
        const diff = p?.analysis?.diff;
        if (!diff) return null;
        if (p.analysis.aiReview && !(opts.allowAiCodePatch && typeof this.aiCodePatcher === 'function')) {
            const { verdict, summary } = p.analysis.aiReview;
            const label = { incompatible: '确认不兼容', disputed: '初复审意见不一致', insufficient: '证据不足', unavailable: '暂不可用' }[verdict];
            return { tier: 3, aiHeld: true, breakingRisk: diff.breakingRisk, endpointChanges: [],
                reason: `Tier 3 AI 复审${label || '未通过'}，保留当前版本，等待新版。${summary}` };
        }
        const risk = String(diff.breakingRisk || '').toLowerCase();
        const { tier, tierLabel, endpointChanges, schemaChanges } = classifyProtocolUpgrade(diff, { allowAiCodePatch: Boolean(opts.allowAiCodePatch) });
        const canCanary = tier === 2 && p.analysis.aiUsed && p.analysis.status === 'analyzed' &&
            typeof this.onVerifyDeploy === 'function' && typeof this.onRollbackDeploy === 'function';
        // Legacy v2 marked every endpoint change manual, even exact path-only migrations.
        const explicitManual = diff.requiresManualReview && (!canCanary || diff.tier != null) && (p.analysis.analyzerVersion >= 2 || !diff.changes?.length);
        if (tier !== 3 && !explicitManual && (tier === 1 || canCanary)) return null;
        const parts = [];
        if (risk === 'high') parts.push('高破坏风险 (breakingRisk=high)');
        if (endpointChanges.length || diff.hasEndpointChanges) {
            parts.push(`检测到 ${Math.max(1, endpointChanges.length)} 处上游接口 (Endpoint) 变更`);
        }
        if (schemaChanges.length || diff.hasSchemaChanges) {
            parts.push(`检测到 ${Math.max(1, schemaChanges.length)} 处协议契约 (Schema) 变更`);
        }
        if (!parts.length) parts.push('接口契约需要审核');
        return {
            tier, tierLabel,
            reason: `已自动拦截热部署：Tier ${tier} ${tierLabel}，${parts.join('，')}，需人工审核接口兼容性后再手动部署`,
            breakingRisk: risk || 'high',
            endpointChanges,
            schemaChanges,
            summary: diff.summary || '',
        };
    }

    _ensureIteration(p) {
        const expCtx = this.experienceStore?.getClientContext?.(p.key);
        const defaultStrategy = expCtx?.recommendedInitialStrategy || 'full-ai-override';
        if (!p.iteration || typeof p.iteration !== 'object') {
            p.iteration = {
                phase: 'detected',
                attempts: 0,
                maxAttempts: MAX_AUTONOMOUS_ATTEMPTS,
                strategy: defaultStrategy,
                nextRetryAt: null,
                lastFailureCategory: null,
                lastError: null,
                history: [],
            };
        }
        if (!Array.isArray(p.iteration.history)) p.iteration.history = [];
        if (!p.iteration.maxAttempts) p.iteration.maxAttempts = MAX_AUTONOMOUS_ATTEMPTS;
        if (!p.iteration.strategy) p.iteration.strategy = defaultStrategy;
        return p.iteration;
    }

    _recordIterationAttempt(p, entry) {
        const it = this._ensureIteration(p);
        it.history.unshift({ attempt: it.attempts, at: new Date().toISOString(), ...entry });
        it.history = it.history.slice(0, 10);
    }

    /** Deduplicate/supersede older undeployed pending entries for the same client key, preserving earliest detectedAt. */
    _supersedeStalePending(state) {
        const list = Array.isArray(state.pendingUpdates) ? state.pendingUpdates : [];
        const bestByKey = new Map();
        const firstDetectedByKey = new Map();
        for (const p of list) {
            if (!p?.key || !p?.to || p.deploy?.status === 'deployed') continue;
            const prevBest = bestByKey.get(p.key);
            if (!prevBest || compareSemver(p.to, prevBest.to) > 0) {
                bestByKey.set(p.key, p);
            }
            const t = Date.parse(p.detectedAt);
            const prevFirst = firstDetectedByKey.get(p.key);
            if (Number.isFinite(t) && (!Number.isFinite(prevFirst) || t < prevFirst)) {
                firstDetectedByKey.set(p.key, t);
            }
        }
        let changed = false;
        const kept = [];
        for (const p of list) {
            const best = bestByKey.get(p.key);
            if (!['rollback_failed', 'deployed'].includes(p.deploy?.status) && best && best !== p && compareSemver(p.to, best.to) < 0) {
                changed = true;
                this._pushHistory(state, { type: 'update-superseded', key: p.key, from: p.from, to: p.to, supersededBy: best.to });
                continue;
            }
            if (best === p) {
                const earliest = firstDetectedByKey.get(p.key);
                if (Number.isFinite(earliest) && Date.parse(p.detectedAt) > earliest) {
                    p.detectedAt = new Date(earliest).toISOString();
                    changed = true;
                }
            }
            kept.push(p);
        }
        if (changed) state.pendingUpdates = kept;
        return changed;
    }

    _isRetryablePending(p, now = Date.now(), { force = false } = {}) {
        if (!p?.key || !p?.to) return false;
        if (['deployed', 'rollback_failed', 'verification_pending'].includes(p.deploy?.status)) return false;
        const active = getDynamicClientVersion(p.key);
        if (active && compareSemver(p.to, active) <= 0) return false;
        if (this._bgAutoDeploys.has(`${p.key}@${p.to}`)) return false;
        if (this.reviewFor(p.key)) return false;
        if (this.experienceStore?.isQuarantined?.(p.key, p.to)) return false;
        const it = p.iteration;
        const attempts = Number(it?.attempts) || 0;
        const maxAttempts = Number(it?.maxAttempts) || MAX_AUTONOMOUS_ATTEMPTS;
        if (attempts >= maxAttempts) return false;
        if (!force && it?.nextRetryAt && Date.parse(it.nextRetryAt) > now) return false;
        // Skip permanent no-artifact items that are NOT eligible for version-only canary verification
        if (p.analysis?.skippedReason === 'no_artifact' && p.download?.status === 'skipped' && !this._isVersionOnlyCanaryEligible(p)) {
            return false;
        }
        const ds = p.deploy?.status;
        if (!ds) return true;
        if (ds === 'error' || ds === 'rolled_back_retrying' || ds === 'unverified') return true;
        if (ds === 'ai_review_hold') return p.analysis?.aiReview?.verdict === 'unavailable' && this._readConfig().aiAnalyzeEnabled;
        if (ds === 'blocked_manual_review') {
            // Re-evaluate if a legacy v1 false-positive block or now-resolved review previously stopped this item
            return !this._evaluateAutoDeployBlock(p);
        }
        return false;
    }

    /** Resume any retryable pending upgrades (called on boot recovery, periodic sweep, and after patrol). */
    recoverPendingRetries({ trigger = 'recovery', force = false } = {}) {
        const cfg = this._readConfig();
        if (!cfg.enabled || !cfg.autoDeploy || this.isAlertOnly?.()) return [];
        const state = this._readState();
        let changed = this._supersedeStalePending(state);
        for (const p of state.pendingUpdates || []) {
            if (p.deploy?.status === 'verification_pending' && getDynamicClientVersion(p.key) === p.to &&
                this.isAcceptedRelease?.(p.key, p.to)) {
                // Retire the observation only; this is not permission to publish downstream.
                p.deploy.status = 'traffic_verified';
                p.iteration.phase = 'traffic_verified';
                this._pushHistory(state, { type: 'traffic-verified', key: p.key, to: p.to });
                changed = true;
            }
            if (p.iteration?.phase !== 'running' || this._bgAutoDeploys.has(`${p.key}@${p.to}`)) continue;
            const it = p.iteration;
            if (getDynamicClientVersion(p.key) === p.to) {
                p.deploy = { status: 'verification_pending', reason: '进程中断，配置已写入但验收未确认', at: new Date().toISOString() };
                Object.assign(it, { phase: 'verification_pending', nextRetryAt: null });
            } else if (it.attempts >= it.maxAttempts) {
                Object.assign(it, { phase: 'exhausted', nextRetryAt: null });
            } else it.phase = 'retrying';
            changed = true;
        }
        if (changed) {
            state.pendingUpdates = state.pendingUpdates.filter(p => p.deploy?.status !== 'traffic_verified');
            if (!this._saveState(state)) return [];
        }
        const now = Date.now();
        const queued = [];
        for (const p of state.pendingUpdates || []) {
            if (!this._isRetryablePending(p, now, { force })) continue;
            queued.push({ key: p.key, to: p.to });
            this._scheduleBackgroundAutoDeploy(p.key, p.to, {
                trigger,
                downloadEnabled: Boolean(cfg.downloadEnabled),
                aiAnalyzeEnabled: Boolean(cfg.aiAnalyzeEnabled),
                autoPush: Boolean(cfg.autoPush),
                forceReanalyze: force || p.analysis?.analyzerVersion !== 2 || p.analysis?.status !== 'analyzed',
            });
        }
        return queued;
    }

    /** Called by ProtocolWatchManager when live-traffic regression triggers an automatic rollback. */
    handleLiveRollback({ key, from, to, reason = 'channel-regression', overrideSummary = null } = {}) {
        if (!key || !to) return null;
        this.experienceStore?.recordRollback?.({ key, from, to, reason, overrideSummary, source: 'live-traffic' });
        const hadOverrides = Boolean(overrideSummary && (
            overrideSummary.userAgent
            || (overrideSummary.headerKeys || []).length > 0
            || (overrideSummary.removeHeaders || []).length > 0
            || (overrideSummary.runtimeKeys || []).length > 0
            || Number(overrideSummary.pathRewritesCount || 0) > 0
            || (overrideSummary.queryParamKeys || []).length > 0
            || (overrideSummary.bodyDefaultKeys || []).length > 0
        ));
        const state = this._readState();
        const existing = this._findPending(state, key, to);
        if (hadOverrides) {
            // Self-healing: if speculative AI header/UA overrides caused live regression, queue a safe
            // version-only fallback iteration once the review is cleared or on retry.
            const entry = existing || {
                key,
                label: CLIENT_VERSION_DEFAULTS[key]?.label || key,
                from: from || CLIENT_VERSION_DEFAULTS[key]?.version || '',
                to,
                detectedAt: new Date().toISOString(),
                trigger: 'live-rollback-recovery',
                download: null,
            };
            const it = this._ensureIteration(entry);
            it.strategy = 'version-only-safe';
            it.phase = 'needs_review';
            it.lastFailureCategory = 'live_regression';
            it.lastError = reason;
            it.nextRetryAt = null;
            entry.deploy = { status: 'rolled_back_retrying', reason: `正式流量回归已回滚，兼容性审核关闭前暂停恢复`, at: new Date().toISOString() };
            if (!existing) state.pendingUpdates.unshift(entry);
            this._pushHistory(state, { type: 'rollback-recovery-queued', key, from: entry.from, to, strategy: 'version-only-safe', reason });
            this._saveState(state);
            return { action: 'queued-safe-fallback', key, to };
        }
        // Pure version bump regressed live traffic: quarantine this specific version so we never loop on it
        this.experienceStore?.quarantineVersion?.(key, to, `纯版本升级触发实时流量回归回滚 (${reason})`);
        this._pushHistory(state, { type: 'version-quarantined', key, to, reason });
        this._saveState(state);
        return { action: 'quarantined', key, to };
    }

    async _executeAutonomousItem(p, opts = {}) {
        const started = Date.now();
        const it = this._ensureIteration(p);
        if (!opts.attemptReserved) it.attempts = (Number(it.attempts) || 0) + 1;
        it.nextRetryAt = null;
        const attemptNo = it.attempts;
        const prevError = it.lastError || null;

        // 1. Download / re-download on prior error or missing file
        if (opts.downloadEnabled) {
            it.phase = 'downloading';
            const needDownload = !p.download
                || p.download.status === 'error'
                || ((p.download.status === 'downloaded' || p.download.status === 'exists') && (!p.download.file || !fs.existsSync(p.download.file)));
            if (needDownload) {
                await this._downloadOne(p);
            }
            if (p.download?.status === 'error') {
                it.phase = 'retrying';
                it.lastFailureCategory = 'download_error';
                it.lastError = p.download.error || 'download_failed';
                it.nextRetryAt = attemptNo < it.maxAttempts ? new Date(Date.now() + nextRetryDelayMs(attemptNo)).toISOString() : null;
                this._recordIterationAttempt(p, { phase: 'downloading', strategy: it.strategy, outcome: 'failed', error: it.lastError });
                this.experienceStore?.recordFailure?.({ key: p.key, from: p.from, to: p.to, phase: 'downloading', category: 'download_error', reason: it.lastError, strategy: it.strategy, attempt: attemptNo });
            }
        }

        const liveCfg = this._readConfig();
        const allowAiCodePatch = Boolean(opts.allowAiCodePatch ?? liveCfg.allowAiCodePatch);

        // 2. AI analysis (skip re-analyzing only if already v2-analyzed with valid AI report and not forced)
        if (opts.aiAnalyzeEnabled && this.aiAnalyzer) {
            const needAnalyze = opts.forceReanalyze
                || p.analysis?.aiReview?.verdict === 'unavailable'
                || !p.analysis
                || p.analysis.status !== 'analyzed'
                || !p.analysis.aiUsed
                || (p.analysis.analyzerVersion !== 2 && p.deploy?.status === 'blocked_manual_review');
            if (needAnalyze) {
                it.phase = 'analyzing';
                await this._analyzeOne(p, { downloadEnabled: Boolean(opts.downloadEnabled), previousAttemptError: prevError });
            }
        }

        // 3. Gate evaluation (with unrestricted Tier 3 AI source-code patching when allowAiCodePatch is on)
        let block = this._autoBlock(p, opts.aiAnalyzeEnabled, { downloadEnabled: Boolean(opts.downloadEnabled), allowAiCodePatch });
        if (block && !block.quarantined && !block.inherited && !block.unverified && allowAiCodePatch && typeof this.aiCodePatcher === 'function') {
            it.phase = 'ai_code_patching';
            try {
                const patchRes = await this.aiCodePatcher({
                    key: p.key,
                    from: p.from,
                    to: p.to,
                    diff: p.analysis?.diff || null,
                    evidence: p.analysis?.extracted || null,
                    modelKey: liveCfg.aiModelKey || '',
                });
                p.codePatch = patchRes;
                if (patchRes?.ok) {
                    this._recordIterationAttempt(p, { phase: 'ai_code_patching', outcome: patchRes.status, patchId: patchRes.patchId || null, files: patchRes.files || [] });
                    block = null;
                }
                else {
                    block = { ...block, reason: `AI 源码改写未通过（${patchRes?.error || '校验失败'}）：${block.reason}` };
                }
            }
            catch (err) {
                p.codePatch = { ok: false, status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                block = { ...block, reason: `AI 源码改写异常（${err?.message || err}）：${block.reason}` };
            }
        }
        if (block) {
            const isVersionOnly = this._isVersionOnlyCanaryEligible(p, { downloadEnabled: Boolean(opts.downloadEnabled), allowAiCodePatch });
            const retryableUnverified = Boolean(block.unverified && !(isVersionOnly && typeof this.onVerifyDeploy !== 'function'));
            it.phase = block.aiHeld ? 'ai_review_hold' : block.quarantined ? 'quarantined' : retryableUnverified ? (attemptNo < it.maxAttempts ? 'retrying' : 'exhausted') : 'needs_review';
            it.lastFailureCategory = block.quarantined ? 'quarantined'
                : block.inherited ? 'review_blocked'
                : block.unverified ? (p.download?.status === 'error' ? 'download_error' : p.analysis?.skippedReason || 'ai_error')
                : 'breaking_change';
            it.lastError = block.reason;
            const retryReview = block.aiHeld && p.analysis.aiReview.verdict === 'unavailable';
            it.nextRetryAt = (retryReview || retryableUnverified) && attemptNo < it.maxAttempts
                ? new Date(Date.now() + nextRetryDelayMs(attemptNo)).toISOString()
                : null;
            this._recordIterationAttempt(p, { phase: 'gate', strategy: it.strategy, outcome: block.unverified ? 'unverified' : 'blocked', error: block.reason });
            this.experienceStore?.recordFailure?.({ key: p.key, from: p.from, to: p.to, phase: 'gate', category: it.lastFailureCategory, reason: block.reason, strategy: it.strategy, attempt: attemptNo });
            p.deploy = { status: block.aiHeld ? 'ai_review_hold' : block.unverified ? 'unverified' : 'blocked_manual_review', reason: block.reason, at: new Date().toISOString() };
            if (!retryReview || !it.nextRetryAt) {
                try { pruneArtifactDownloads(this.downloadsRoot, p.key, []); } catch { /* best-effort */ }
            }
            return { outcome: block.unverified ? 'unverified' : 'blocked', block };
        }

        // 4. Re-check live config right before mutating runtime state
        const current = this._readConfig();
        if (this.isAlertOnly?.()) return { outcome: 'aborted' };
        if (!opts.manualOverride && (!current.enabled || !current.autoDeploy ||
            (opts.checkConfigMatch !== false && current.aiAnalyzeEnabled !== opts.aiAnalyzeEnabled))) {
            return { outcome: 'aborted' };
        }

        // 5-6. Serialize deploy -> canary -> rollback-if-failed so concurrent background tasks
        // never interleave ProtocolWatch pre-deploy/post-deploy rollback snapshots.
        const migration = classifyProtocolUpgrade(p.analysis?.diff || {}, { allowAiCodePatch }).tier === 2;
        if (migration && !current.aiAnalyzeEnabled && !opts.manualOverride) return { outcome: 'aborted' };
        const effectiveStrategy = migration ? 'full-ai-override' : this._isVersionOnlyCanaryEligible(p, { downloadEnabled: Boolean(opts.downloadEnabled), allowAiCodePatch })
            ? (opts.downloadEnabled === false ? 'builtin-lightweight-canary' : 'version-only-canary')
            : it.strategy === 'version-only-safe'
                ? 'version-only-safe'
                : 'full-ai-override';
        const applyAiOverrides = (migration || Boolean(current.aiAnalyzeEnabled)) && effectiveStrategy === 'full-ai-override';
        it.strategy = effectiveStrategy;

        const criticalResult = await this._withDeployLock(async () => {
            // Settings may have changed while waiting behind another release.
            const live = this._readConfig();
            if (this.isAlertOnly?.() || (!opts.manualOverride && (!live.enabled || !live.autoDeploy ||
                live.aiAnalyzeEnabled !== current.aiAnalyzeEnabled))) return { aborted: true };
            it.phase = 'deploying';
            await this._deployOne(p, { push: false, applyAiOverrides });
            try { pruneArtifactDownloads(this.downloadsRoot, p.key, []); } catch { /* best-effort */ }

            let canary = null;
            if (typeof this.onVerifyDeploy === 'function') {
                it.phase = 'verifying_live';
                try {
                    canary = await this.onVerifyDeploy(p.key, p.to, {
                        strategy: effectiveStrategy,
                        appliedAiOverrides: Boolean(p.deploy?.appliedAiOverrides),
                        overrideSummary: p.deploy?.overrideSummary || null,
                    });
                }
                catch (err) {
                    canary = { status: 'inconclusive', summary: `金丝雀执行异常：${err?.message || err}`, channels: [], at: new Date().toISOString() };
                }
                p.deploy.canary = canary;
                let recorded = true;
                try { recorded = this.onRecordCanary?.(p.key, p.to, canary) !== false; }
                catch { recorded = false; }
                if (!recorded && canary?.status !== 'failed') {
                    canary = p.deploy.canary = { status: 'inconclusive', summary: '验证结果无法持久化' };
                }

                if (migration && canary?.status !== 'passed' && !canary?.summary) canary = p.deploy.canary = { status: 'inconclusive', summary: '端点迁移未获在线验证确认' };
                if (canary?.status === 'failed' || (migration && canary?.status !== 'passed')) {
                    const hadOverrides = Boolean(p.deploy?.appliedAiOverrides);
                    const rbOverrideSummary = p.deploy?.overrideSummary || null;
                    let rbOk = false;
                    if (typeof this.onRollbackDeploy === 'function') {
                        try {
                            const rbRes = await this.onRollbackDeploy(p.key, p.to, `canary-failed: ${canary.summary}`);
                            rbOk = rbRes?.rolledBack === true && getDynamicClientVersion(p.key) === p.deploy.previousVersion;
                        }
                        catch {
                            rbOk = false;
                        }
                    }
                    return { failed: true, canary, hadOverrides, rbOverrideSummary, rbOk };
                }
            }
            return { failed: false, canary };
        });

        if (criticalResult.aborted) return { outcome: 'aborted' };
        const canary = criticalResult.canary;
        if (criticalResult.failed) {
            const { hadOverrides, rbOverrideSummary, rbOk } = criticalResult;
            if (!rbOk) {
                const reason = '验证失败且回滚未确认，已暂停重试，请核对当前运行配置';
                Object.assign(it, { phase: 'rollback_failed', lastFailureCategory: 'rollback_failed', lastError: reason, nextRetryAt: null });
                Object.assign(p.deploy, { status: 'rollback_failed', rolledBack: false, reason });
                this._recordIterationAttempt(p, { phase: 'rollback', outcome: 'rollback_failed', error: reason });
                this.experienceStore?.recordFailure?.({ key: p.key, from: p.from, to: p.to, phase: 'rollback', category: 'rollback_failed', reason, attempt: attemptNo });
                this.experienceStore?.quarantineVersion?.(p.key, p.to, reason);
                try { this.onBreakingChangeDetected?.({ key: p.key, from: p.from, to: p.to, channelId: p.key, reason, breakingRisk: 'high' }); }
                catch { /* keep the rollback failure even if the incident store is unavailable */ }
                return { outcome: 'rollback_failed', canary };
            }
            this.experienceStore?.recordRollback?.({
                key: p.key,
                from: p.deploy?.previousVersion || p.from,
                to: p.to,
                reason: canary.summary || '金丝雀探活失败',
                overrideSummary: rbOverrideSummary,
                source: 'canary',
            });
            this._recordIterationAttempt(p, {
                phase: 'verifying_live',
                strategy: effectiveStrategy,
                outcome: 'canary_failed_rolled_back',
                error: canary.summary,
                overrideApplied: hadOverrides,
            });
            // Failure is the start of Iteration N+1: if AI overrides were applied, immediately adapt to
            // `version-only-safe` and schedule retry; if built-in lightweight canary failed and AI code-patching
            // is enabled, escalate to unrestricted AI crypto/auth/protocol code patching before quarantining.
            if (!migration && hadOverrides && attemptNo < it.maxAttempts) {
                it.strategy = 'version-only-safe';
                it.phase = 'rolled_back_retrying';
                it.lastFailureCategory = 'canary_failed';
                it.lastError = canary.summary || '金丝雀验证失败';
                it.nextRetryAt = new Date(Date.now() + nextRetryDelayMs(attemptNo)).toISOString();
                p.deploy = {
                    status: 'rolled_back_retrying',
                    rolledBack: rbOk,
                    canary,
                    reason: `AI 覆写金丝雀验证失败并已自动回滚，下轮将切换为纯版本号安全模式重试`,
                    at: new Date().toISOString(),
                };
                return { outcome: 'rolled_back_retrying', canary };
            }
            if (allowAiCodePatch && typeof this.aiCodePatcher === 'function' && !p.codePatch?.ok && attemptNo < it.maxAttempts) {
                it.phase = 'ai_code_patching';
                try {
                    const patchRes = await this.aiCodePatcher({
                        key: p.key,
                        from: p.deploy?.previousVersion || p.from,
                        to: p.to,
                        diff: p.analysis?.diff || null,
                        evidence: { canaryFailure: canary, extracted: p.analysis?.extracted || null },
                        modelKey: liveCfg.aiModelKey || '',
                    });
                    p.codePatch = patchRes;
                    if (patchRes?.ok) {
                        it.phase = 'rolled_back_retrying';
                        it.lastFailureCategory = 'canary_failed';
                        it.lastError = canary.summary || '金丝雀验证失败';
                        it.nextRetryAt = new Date(Date.now() + nextRetryDelayMs(attemptNo)).toISOString();
                        this._recordIterationAttempt(p, { phase: 'ai_code_patching', outcome: patchRes.status, patchId: patchRes.patchId || null, files: patchRes.files || [] });
                        p.deploy = {
                            status: 'rolled_back_retrying',
                            rolledBack: rbOk,
                            canary,
                            reason: `金丝雀探活失败，已触发 AI 源码自愈补丁（${(patchRes.files || []).length} 个文件），等待下轮验证`,
                            at: new Date().toISOString(),
                        };
                        return { outcome: 'rolled_back_retrying', canary };
                    }
                }
                catch (err) {
                    p.codePatch = { ok: false, status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                }
            }
            // Safe version-only also failed canary (or attempts exhausted): quarantine version & open review
            it.phase = 'quarantined';
            it.lastFailureCategory = 'canary_failed';
            it.lastError = canary.summary || '金丝雀验证失败';
            it.nextRetryAt = null;
            this.experienceStore?.quarantineVersion?.(p.key, p.to, canary.summary || '金丝雀验证失败');
            this.onBreakingChangeDetected?.({
                key: p.key,
                label: p.label,
                from: p.deploy?.previousVersion || p.from,
                to: p.to,
                channelId: p.analysis?.existing?.channelId || p.key,
                breakingRisk: 'high',
                endpointChanges: [],
                reason: `自动部署后金丝雀验证失败并已回滚：${canary.summary || '上游拒绝新版本'}`,
                summary: canary.summary || '',
            });
            p.deploy = {
                status: 'blocked_manual_review',
                rolledBack: rbOk,
                canary,
                reason: `金丝雀验证失败并已自动回滚，已隔离 v${p.to}：${canary.summary || ''}`,
                at: new Date().toISOString(),
            };
            return { outcome: 'quarantined', canary };
        }

        // A local write is not an acceptance receipt. Never publish an uncertain release.
        if (canary?.status !== 'passed' || getDynamicClientVersion(p.key) !== p.to) {
            const reason = canary?.status === 'offline_verified' ? '仅完成离线检查，未通过在线验收' : '缺少明确的在线验收结果';
            Object.assign(it, { phase: 'verification_pending', nextRetryAt: null, lastError: reason });
            Object.assign(p.deploy, { status: 'verification_pending', reason });
            this._recordIterationAttempt(p, { phase: it.phase, outcome: it.phase, canaryStatus: canary?.status || 'none' });
            return { outcome: it.phase, canary };
        }
        const publish = this._readConfig();
        if (publish.enabled && publish.autoDeploy && publish.autoPush && opts.autoPush && this._pushPossible() && !this.isAlertOnly?.()) {
            try { await this._pushOne(p); }
            catch (err) { p.push = { status: 'error', error: err.message, at: new Date().toISOString() }; }
            p.deploy.pushed = p.push?.status === 'pushed';
        }

        if (p.push?.status === 'error') {
            const reason = p.push.error || p.push.reason || '下游未确认接收';
            Object.assign(it, { phase: 'push_failed', lastFailureCategory: 'push_failed', lastError: reason, nextRetryAt: null });
            this._recordIterationAttempt(p, { phase: 'push', outcome: 'push_failed', error: reason });
            this.experienceStore?.recordFailure?.({ key: p.key, from: p.from, to: p.to, phase: 'push', category: 'push_failed', reason, attempt: attemptNo });
            return { outcome: it.phase, canary };
        }
        it.phase = 'converged';
        it.lastFailureCategory = null;
        it.lastError = null;
        it.nextRetryAt = null;
        this._recordIterationAttempt(p, {
            phase: 'converged',
            strategy: effectiveStrategy,
            outcome: 'succeeded',
            model: p.analysis?.modelUsed || null,
            overrideApplied: Boolean(p.deploy?.appliedAiOverrides),
            canaryStatus: canary?.status || 'none',
        });
        this.experienceStore?.recordSuccess?.({
            key: p.key,
            from: p.deploy?.previousVersion || p.from,
            to: p.to,
            strategy: effectiveStrategy,
            appliedOverrides: Boolean(p.deploy?.appliedAiOverrides),
            headerKeys: p.deploy?.overrideSummary?.headerKeys || [],
            canaryStatus: canary?.status || 'none',
            durationMs: Date.now() - started,
            attempt: attemptNo,
        });
        return { outcome: 'deployed', canary };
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
                const it = this._ensureIteration(p);
                if (it.attempts >= it.maxAttempts || ['rollback_failed', 'verification_pending', 'deployed'].includes(p.deploy?.status)) return;
                // Reserve the attempt before the first await. A crash or thrown callback consumes the budget too.
                it.attempts++;
                it.phase = 'running';
                it.nextRetryAt = new Date(Date.now() + nextRetryDelayMs(it.attempts)).toISOString();
                if (!this._saveState(state)) return;
                const res = await this._executeAutonomousItem(p, { ...opts, attemptReserved: true });
                if (res.outcome === 'aborted') {
                    const st = this._readState();
                    const live = this._findPending(st, key, to);
                    if (live?.iteration?.phase === 'running' && live.iteration.attempts === it.attempts) {
                        Object.assign(live.iteration, { phase: 'paused', attempts: it.attempts - 1, nextRetryAt: null });
                        this._saveState(st);
                    }
                    return;
                }

                const fresh = this._readState();
                const idx = (fresh.pendingUpdates || []).findIndex((x) => x.key === key && x.to === to);
                const target = idx >= 0 ? fresh.pendingUpdates[idx] : null;
                if (target) {
                    if (p.download) target.download = p.download;
                    if (p.analysis) target.analysis = p.analysis;
                    if (p.deploy) target.deploy = p.deploy;
                    if (p.push) target.push = p.push;
                    if (p.iteration) target.iteration = p.iteration;
                }

                if (res.outcome === 'unverified' || res.outcome === 'blocked') {
                    const block = res.block;
                    this._pushHistory(fresh, {
                        type: block.aiHeld ? 'ai-review-hold' : block.unverified ? 'analysis-unverified' : 'update-blocked-manual',
                        trigger: opts.trigger || 'scheduled',
                        key: p.key,
                        from: p.from,
                        to: p.to,
                        breakingRisk: block.breakingRisk,
                        endpointChangesCount: block.endpointChanges?.length || 0,
                        reason: block.reason,
                    });
                    this._saveState(fresh);
                    if (block.unverified) {
                        void this.notifier?.notify({ event: 'client_version_update', targetId: key, level: 'warn',
                            title: `[${key}] v${to} 等待复核`, message: block.reason });
                    }
                    return;
                }
                if (res.outcome !== 'deployed') {
                    this._pushHistory(fresh, {
                        type: res.outcome === 'quarantined' ? 'version-quarantined' : res.outcome === 'rolled_back_retrying' ? 'canary-rollback-retry' : res.outcome,
                        trigger: opts.trigger || 'scheduled',
                        key: p.key,
                        from: p.from,
                        to: p.to,
                        strategy: p.iteration?.strategy,
                        reason: p.deploy?.reason || res.canary?.summary || '',
                    });
                    this._saveState(fresh);
                    return;
                }

                if (target && this._isPendingDone(target)) {
                    fresh.pendingUpdates.splice(idx, 1);
                    this._pushHistory(fresh, { type: 'update-resolved', key: target.key, from: target.from, to: target.to, note: 'auto-deployed' });
                }
                const deployRec = this._deploymentRecord(p);
                if (res.canary?.status) deployRec.verification = res.canary.status;
                deployRec.strategy = p.iteration?.strategy || 'full-ai-override';
                deployRec.attempt = p.iteration?.attempts || 1;
                this._pushHistory(fresh, {
                    type: 'update-deployed',
                    trigger: opts.trigger || 'scheduled',
                    auto: true,
                    updates: [deployRec],
                    pushed: p.push?.status === 'pushed',
                });
                this._saveState(fresh);
            }
            catch (err) {
                try {
                    const fresh = this._readState();
                    const target = this._findPending(fresh, key, to);
                    if (target) {
                        const it = this._ensureIteration(target);
                        it.phase = it.attempts < it.maxAttempts ? 'retrying' : 'exhausted';
                        it.lastFailureCategory = 'deploy_error';
                        it.lastError = err?.message || String(err);
                        it.nextRetryAt = it.attempts < it.maxAttempts ? new Date(Date.now() + nextRetryDelayMs(it.attempts)).toISOString() : null;
                        this._recordIterationAttempt(target, { phase: 'deploying', strategy: it.strategy, outcome: 'error', error: it.lastError });
                        this.experienceStore?.recordFailure?.({ key, from: target.from, to, phase: 'deploying', category: 'deploy_error', reason: it.lastError, strategy: it.strategy, attempt: it.attempts });
                        target.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                        this._pushHistory(fresh, { type: 'update-action-failed', key, to, action: 'auto-deploy', error: it.lastError });
                        this._saveState(fresh);
                        void this.notifier?.notify({ event: 'client_version_update', targetId: key, level: 'warn',
                            title: `[${key}] 自动部署未完成`, message: `v${to} 未通过部署，将在退避后自动重试：${it.lastError}` });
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

    async _analyzeOne(p, { modelKey = '', downloadEnabled = true, previousAttemptError = null } = {}) {
        if (p.analysis?.aiReview && !this.aiAnalyzer) return p.analysis;
        if (!this.aiAnalyzer) {
            p.analysis = { status: 'error', error: 'AI 分析引擎未挂载', at: new Date().toISOString() };
            return p.analysis;
        }
        // Ensure the official package is downloaded first (when enabled) so we can extract its real request signatures
        if (downloadEnabled && p.download?.status !== 'skipped' && (!p.download?.file || !fs.existsSync(p.download.file))) {
            await this._downloadOne(p);
        }
        try {
            const cfg = this._readConfig();
            const experienceContext = this.experienceStore?.getClientContext?.(p.key) || null;
            const report = await this.aiAnalyzer(p, {
                modelKey: modelKey || cfg.aiModelKey || '',
                experienceContext,
                previousAttemptError,
            });
            if (!report || typeof report !== 'object') throw new Error('分析未返回有效报告');
            if (p.analysis?.aiReview && (!report.aiUsed || report.status !== 'analyzed' || !report.diff)) return p.analysis;
            if (p.deploy?.status === 'ai_review_hold' && report.aiUsed && !report.aiReview) p.deploy = null;
            p.analysis = report;
            const block = report?.aiUsed && this._evaluateAutoDeployBlock(p);
            if (block && !block.aiHeld && this.reviewFor(p.key)?.version !== p.to) this.onBreakingChangeDetected?.({ ...block, key: p.key, label: p.label, from: p.from, to: p.to, channelId: report.existing?.channelId || p.key });
        }
        catch (err) {
            if (p.analysis?.aiReview) return p.analysis;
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
        if (p.deploy?.status === 'rollback_failed') throw new Error('回滚结果尚未确认，暂停部署');
        const aiRec = applyAiOverrides && p.analysis?.aiUsed === true ? p.analysis?.diff?.recommendedOverride : null;
        const hasAiMutations = Boolean(aiRec && (
            aiRec.userAgent
            || Object.keys(aiRec.headers || {}).length > 0
            || (Array.isArray(aiRec.removeHeaders) && aiRec.removeHeaders.length > 0)
            || (aiRec.runtimeVersions && Object.keys(aiRec.runtimeVersions).length > 0)
            || (Array.isArray(aiRec.pathRewrites) && aiRec.pathRewrites.length > 0)
            || (aiRec.queryParams && Object.keys(aiRec.queryParams).length > 0)
            || (aiRec.bodyDefaults && Object.keys(aiRec.bodyDefaults).length > 0)
        ));
        const freshNotes = p.analysis?.aiUsed === true
            ? (p.analysis?.diff?.notes || p.analysis?.diff?.summary?.slice(0, 200) || undefined)
            : undefined;
        const overridePayload = hasAiMutations ? {
            userAgent: aiRec.userAgent || undefined,
            headers: aiRec.headers && Object.keys(aiRec.headers).length > 0 ? aiRec.headers : undefined,
            removeHeaders: Array.isArray(aiRec.removeHeaders) && aiRec.removeHeaders.length > 0 ? aiRec.removeHeaders : undefined,
            runtimeVersions: aiRec.runtimeVersions && Object.keys(aiRec.runtimeVersions).length > 0 ? aiRec.runtimeVersions : undefined,
            pathRewrites: Array.isArray(aiRec.pathRewrites) && aiRec.pathRewrites.length > 0 ? aiRec.pathRewrites : undefined,
            queryParams: aiRec.queryParams && Object.keys(aiRec.queryParams).length > 0 ? aiRec.queryParams : undefined,
            bodyDefaults: aiRec.bodyDefaults && Object.keys(aiRec.bodyDefaults).length > 0 ? aiRec.bodyDefaults : undefined,
            notes: freshNotes,
        } : (freshNotes ? { notes: freshNotes } : null);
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
            appliedAiOverrides: hasAiMutations,
            overrideSummary: hasAiMutations ? {
                userAgent: overridePayload.userAgent || '',
                headerKeys: overridePayload.headers ? Object.keys(overridePayload.headers) : [],
                removeHeaders: overridePayload.removeHeaders || [],
                runtimeKeys: overridePayload.runtimeVersions ? Object.keys(overridePayload.runtimeVersions) : [],
                pathRewritesCount: overridePayload.pathRewrites ? overridePayload.pathRewrites.length : 0,
                queryParamKeys: overridePayload.queryParams ? Object.keys(overridePayload.queryParams) : [],
                bodyDefaultKeys: overridePayload.bodyDefaults ? Object.keys(overridePayload.bodyDefaults) : [],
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
            title: `[伪装监控] ${label} ${p.from} → ${p.to} 已写入本地配置`,
            message: `${label} (${p.key}) 本地版本已切换至 v${p.to}，不代表业务验收通过${p.deploy.appliedAiOverrides ? '（含 AI 对比覆写请求头）' : ''}（源码基线仍需随下次发版同步）。`,
            details: { key: p.key, from: p.from, to: p.to, pushed: p.deploy.pushed, appliedAiOverrides: p.deploy.appliedAiOverrides },
        }, { dedupeKey: `disguise-watch-deploy:${p.key}:${p.to}`, dedupeMs: 5 * 60_000 });
        return p.deploy;
    }

    async _pushOne(p) {
        if (['verification_pending', 'rollback_failed'].includes(p.deploy?.status) || this.reviewFor(p.key) || this.isAlertOnly?.() || getDynamicClientVersion(p.key) !== p.to) {
            throw new Error('仅允许推送已生效且没有待审事项的当前版本，告警模式不推送');
        }
        const label = p.label || CLIENT_VERSION_DEFAULTS[p.key]?.label || p.key;
        if (!this.onPushUpdate) {
            p.push = { status: 'skipped', reason: 'protocol_sync_unavailable', at: new Date().toISOString() };
            return p.push;
        }
        const res = await this.onPushUpdate(p.key, p.to, p);
        const skipped = res?.ok === true && res.totalTargets === 0 && !res.pendingCount;
        const confirmed = res?.ok === true && Number.isInteger(res.totalTargets) && res.totalTargets > 0 &&
            res.pushedCount === res.totalTargets && (res.pendingCount ?? 0) === 0 && !res.skipped &&
            (res.results === undefined || (Array.isArray(res.results) &&
                res.results.filter(r => r && !r.skipped && r.ok === true && r.appliedCount === 1 && r.confirmed !== false).length === res.totalTargets));
        p.push = {
            status: skipped ? 'skipped' : confirmed ? 'pushed' : 'error',
            reason: skipped ? '无匹配下游' : confirmed ? null : res?.skipped || (res?.pendingCount ? '下游已收到，尚未应用' : '缺少完整下游应用回执'),
            pushedCount: res?.pushedCount ?? null,
            totalTargets: res?.totalTargets ?? null,
            at: new Date().toISOString(),
        };
        void this.notifier?.notify({
            event: 'client_version_pushed',
            level: p.push.status === 'error' ? 'warn' : 'info',
            targetId: p.key,
            title: `[伪装监控] ${label} v${p.to} 下游推送结果：${p.push.status}`,
            message: p.push.reason
                ? `${label} (${p.key})：${p.push.reason}`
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
    async performUpdateAction({ action, key, to, keys, pushAfterDeploy = false, modelKey = '', applyOverrides = true, instructions = '', patchId = '' } = {}) {
        const act = String(action || '').trim().toLowerCase();
        if (!['download', 'analyze', 'deploy', 'ai-upgrade', 'ai-code-patch', 'rollback-patch', 'push', 'dismiss', 'retry', 'clear-quarantine'].includes(act)) {
            throw new Error('仅支持 download / analyze / deploy / ai-upgrade / ai-code-patch / rollback-patch / push / dismiss / retry / clear-quarantine 操作');
        }
        if (act === 'clear-quarantine') {
            const cleanKey = String(key || '').trim();
            if (!cleanKey) throw new Error('缺少客户端 key');
            const removed = this.experienceStore?.clearQuarantine?.(cleanKey, to || null) || 0;
            return { ok: true, action: act, key: cleanKey, to: to || null, removed };
        }
        if (act === 'rollback-patch') {
            const rb = rollbackCodePatch({ rootDir: this.rootDir, patchId, backupsDir: this.patchBackupsDir });
            const st = this._readState();
            this._pushHistory(st, { type: 'ai-code-patch-rolled-back', key: rb.key, patchId: rb.patchId, files: rb.restored });
            this._saveState(st);
            return { ok: true, action: act, results: [{ key: rb.key, action: act, ok: true, result: rb }], result: rb };
        }
        if (act === 'ai-code-patch') {
            const cfg = this._readConfig();
            if (!cfg.allowAiCodePatch) {
                throw new Error('当前未开启「允许 AI 直接改写加密/鉴权/协议源码」开关，请先在巡检设置中启用');
            }
            if (typeof this.aiCodePatcher !== 'function') {
                throw new Error('AI 源码改写引擎未挂载');
            }
            const cleanKey = String(key || '').trim();
            if (!cleanKey) throw new Error('缺少客户端 key');
            const st = this._readState();
            const pending = this._findPending(st, cleanKey, to);
            const curVer = getDynamicClientVersion(cleanKey, CLIENT_VERSION_DEFAULTS[cleanKey]?.version || '');
            const targetVer = String(to || pending?.to || curVer || '').trim();
            const patchRes = await this.aiCodePatcher({
                key: cleanKey,
                from: pending?.from || curVer,
                to: targetVer,
                instructions: String(instructions || '').trim(),
                diff: pending?.analysis?.diff || null,
                evidence: pending?.analysis?.extracted || null,
                modelKey: modelKey || cfg.aiModelKey || '',
            });
            const fresh = this._readState();
            this._pushHistory(fresh, {
                type: patchRes?.ok ? 'ai-code-patched' : 'update-action-failed',
                action: act,
                key: cleanKey,
                from: pending?.from || curVer,
                to: targetVer,
                patchId: patchRes?.patchId || null,
                files: patchRes?.files || [],
                model: patchRes?.modelUsed || null,
                note: patchRes?.summary || patchRes?.error || '',
            });
            this._saveState(fresh);
            return {
                ok: Boolean(patchRes?.ok),
                action: act,
                results: [{ key: cleanKey, to: targetVer, action: act, ok: Boolean(patchRes?.ok), error: patchRes?.ok ? undefined : patchRes?.error, result: patchRes }],
                result: patchRes,
            };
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
            if (p.analysis?.aiReview && ['deploy', 'push'].includes(act)) {
                results.push({ key: p.key, to: p.to, action: act, ok: false, error: this._evaluateAutoDeployBlock(p).reason });
                continue;
            }
            if (p.deploy?.status === 'rollback_failed' && ['retry', 'deploy', 'ai-upgrade', 'push'].includes(act)) {
                results.push({ key: p.key, to: p.to, action: act, ok: false, error: '回滚结果待核对' });
                continue;
            }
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
                    if (classifyProtocolUpgrade(p.analysis?.diff || {}).tier === 2) throw new Error('端点迁移必须通过 AI 升级执行在线验证');
                    const r = await this._withDeployLock(() => this._deployOne(p, { push: Boolean(pushAfterDeploy), applyAiOverrides: false }));
                    results.push({ key: p.key, to: p.to, action: act, ok: !pushAfterDeploy || p.push?.status !== 'error', result: r });
                }
                else if (act === 'ai-upgrade') {
                    const analysis = await this._analyzeOne(p, { modelKey });
                    const block = this._autoBlock(p, true);
                    if (block) {
                        p.deploy = { status: block.aiHeld ? 'ai_review_hold' : block.unverified ? 'unverified' : 'blocked_manual_review', reason: block.reason, at: new Date().toISOString() };
                        results.push({ key: p.key, to: p.to, action: act, ok: false, error: block.reason });
                        continue;
                    }
                    if (classifyProtocolUpgrade(analysis.diff).tier === 2) {
                        if (applyOverrides === false) throw new Error('端点迁移不能只修改版本号');
                        const res = await this._executeAutonomousItem(p, { aiAnalyzeEnabled: true, manualOverride: true, autoPush: false });
                        if (res.outcome === 'deployed' && pushAfterDeploy) await this._pushOne(p);
                        const ok = res.outcome === 'deployed' && (!pushAfterDeploy || p.push?.status === 'pushed');
                        results.push({ key: p.key, to: p.to, action: act, ok, error: ok ? undefined : p.deploy?.reason || p.push?.error || res.outcome,
                            result: { download: p.download || null, analysis, deploy: p.deploy, push: p.push || null } });
                        continue;
                    }
                    const deploy = await this._withDeployLock(() => this._deployOne(p, { push: Boolean(pushAfterDeploy), applyAiOverrides: applyOverrides !== false }));
                    results.push({
                        key: p.key,
                        to: p.to,
                        action: act,
                        ok: deploy.status === 'deployed' && (!pushAfterDeploy || p.push?.status !== 'error'),
                        result: { download: p.download || null, analysis, deploy, push: p.push || null },
                    });
                }
                else if (act === 'push') {
                    const r = await this._pushOne(p);
                    results.push({ key: p.key, to: p.to, action: act, ok: r.status !== 'error', error: r.status === 'error' ? r.reason : undefined, result: r });
                }
                else if (act === 'retry') {
                    if (p.deploy?.status === 'rollback_failed' || this.reviewFor(p.key)) throw new Error('审核或回滚尚未确认，不能重试');
                    this.experienceStore?.clearQuarantine?.(p.key, p.to);
                    const it = this._ensureIteration(p);
                    if (it.attempts >= it.maxAttempts) it.attempts = 0;
                    it.nextRetryAt = null;
                    const cfg = this._readConfig();
                    const res = await this._executeAutonomousItem(p, {
                        trigger: 'manual-retry',
                        downloadEnabled: Boolean(cfg.downloadEnabled),
                        aiAnalyzeEnabled: Boolean(cfg.aiAnalyzeEnabled),
                        autoPush: Boolean(pushAfterDeploy || cfg.autoPush),
                        forceReanalyze: true,
                        manualOverride: true,
                        checkConfigMatch: false,
                    });
                    results.push({
                        key: p.key,
                        to: p.to,
                        action: act,
                        ok: res.outcome === 'deployed',
                        error: res.outcome === 'deployed' ? undefined : (p.deploy?.reason || p.analysis?.aiError || p.download?.error || res.outcome),
                        result: { outcome: res.outcome, download: p.download || null, analysis: p.analysis || null, deploy: p.deploy || null, canary: res.canary || null, iteration: p.iteration || null },
                    });
                }
                else if (act === 'dismiss') {
                    results.push({ key: p.key, to: p.to, action: act, ok: true });
                }
            }
            catch (err) {
                if ((act === 'deploy' || act === 'ai-upgrade') && p.deploy?.status !== 'rollback_failed') p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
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
            if ((act === 'download' || act === 'analyze' || act === 'ai-upgrade' || act === 'retry') && p.download) target.download = p.download;
            if ((act === 'analyze' || act === 'ai-upgrade' || act === 'retry') && p.analysis) target.analysis = p.analysis;
            if (act === 'analyze' && target.deploy?.status === 'ai_review_hold' && !p.analysis?.aiReview) target.deploy = null;
            if (act === 'deploy' || act === 'ai-upgrade' || act === 'retry') {
                if (p.deploy) target.deploy = p.deploy;
                if (p.push) target.push = p.push;
                if (p.iteration) target.iteration = p.iteration;
            }
            if (act === 'push' && p.push) target.push = p.push;
            if (this._isPendingDone(target)) {
                // Deployed and installer handled: resolved now, not at the next scheduled check.
                fresh.pendingUpdates.splice(idx, 1);
                this._pushHistory(fresh, { type: 'update-resolved', key: target.key, from: target.from, to: target.to, note: act === 'ai-upgrade' ? 'ai-upgraded' : act === 'retry' ? 'auto-retried' : 'deployed' });
            }
        }
        if ((act === 'deploy' || act === 'ai-upgrade' || act === 'retry') && results.some((r) => r.ok)) {
            this._pushHistory(fresh, {
                type: act === 'ai-upgrade' ? 'update-ai-upgraded' : 'update-deployed',
                auto: act === 'retry',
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
                    iteration: (f.iteration?.attempts || 0) > (p.iteration?.attempts || 0) ||
                        (f.deploy && (!p.deploy || f.deploy.at > p.deploy.at)) ? f.iteration : p.iteration || f.iteration || undefined,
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
            const watchedSet = Array.isArray(cfg.watchedClients) && cfg.watchedClients.length > 0 ? new Set(cfg.watchedClients) : null;
            for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
                const r = results[key] || {};
                const previous = state.latest[key];
                const runtimeVer = getDynamicClientVersion(key, def.version);
                if (watchedSet && !watchedSet.has(key)) {
                    latest[key] = {
                        version: previous?.version || runtimeVer,
                        lastSuccessAt: previous?.lastSuccessAt ?? null,
                        consecutiveFailures: 0,
                        ok: true,
                        skipped: 'unselected_builtin_client',
                        error: null,
                        checkedAt: nowIso,
                        updated: false,
                        runtimeVersion: runtimeVer,
                        dismissed: false,
                    };
                    continue;
                }
                // No sample (e.g. a concurrent partial refresh) is not a failed probe.
                if (!results[key]) {
                    if (previous) latest[key] = previous;
                    continue;
                }
                const discovered = r.discovered || null;
                const skipped = Boolean(r.skipped);
                const ok = skipped ? true : Boolean(r.ok);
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
                if (p.deploy?.status === 'rollback_failed') continue;
                if (compareSemver(p.to, baked) <= 0 || (this._isPendingDone(p) && compareSemver(p.to, runtime) <= 0)) {
                    pendingMap.delete(id);
                    state.dismissed = pruneDismissed(state.dismissed, p.key, p.to);
                    prunedDismissed.push(`${p.key}@${p.to}`);
                    this._pushHistory(state, { type: 'update-resolved', key: p.key, from: p.from, to: p.to, note: 'baseline or runtime synced' });
                }
            }
            // Supersede older undeployed versions of the same client so stale versions do not pile up
            state.pendingUpdates = Array.from(pendingMap.values());
            this._supersedeStalePending(state);
            const activePendingMap = new Map(state.pendingUpdates.map((p) => [`${p.key}@${p.to}`, p]));

            // Optional automatic pipeline for freshly detected AND retryable stuck updates:
            //   auto-download (downloadEnabled) -> optional AI analyze (aiAnalyzeEnabled) ->
            //   optional auto-deploy (autoDeploy) -> live canary verify -> optional auto-push (autoPush).
            // IMPORTANT: background jobs are scheduled AFTER _saveState(state) below so
            // _scheduleBackgroundAutoDeploy can always find the freshly persisted pending items.
            const useMock = Boolean(opts.fetcher && !opts.downloadWithMock);
            const bgDownloadQueue = [];
            const bgAutoDeployQueue = [];
            if (cfg.downloadEnabled && !opts.skipDownload) {
                for (const p of freshlyAdded) {
                    if (!activePendingMap.has(`${p.key}@${p.to}`)) continue;
                    if (useMock) await this._downloadOne(p);
                    else if (!cfg.autoDeploy) bgDownloadQueue.push({ key: p.key, to: p.to });
                }
            }
            const alertOnlyActive = Boolean(this.isAlertOnly?.());
            if (cfg.enabled && cfg.autoDeploy && !useMock && !alertOnlyActive) {
                if (opts.syncAutoDeploy === true) {
                    const autoDeployed = [];
                    const syncTargets = state.pendingUpdates.filter((p) =>
                        freshlyAdded.some((f) => f.key === p.key && f.to === p.to)
                        || this._isRetryablePending(p, Date.now()),
                    );
                    for (const p of syncTargets) {
                        try {
                            const res = await this._executeAutonomousItem(p, {
                                trigger,
                                downloadEnabled: Boolean(cfg.downloadEnabled && !opts.skipDownload),
                                aiAnalyzeEnabled: Boolean(cfg.aiAnalyzeEnabled),
                                autoPush: Boolean(cfg.autoPush),
                            });
                            if (res.outcome === 'unverified' || res.outcome === 'blocked') {
                                this._pushHistory(state, {
                                    type: res.block.aiHeld ? 'ai-review-hold' : res.block.unverified ? 'analysis-unverified' : 'update-blocked-manual',
                                    trigger,
                                    key: p.key,
                                    from: p.from,
                                    to: p.to,
                                    breakingRisk: res.block.breakingRisk,
                                    endpointChangesCount: res.block.endpointChanges?.length || 0,
                                    reason: res.block.reason,
                                });
                            }
                            else if (res.outcome === 'deployed') {
                                const rec = this._deploymentRecord(p);
                                if (res.canary?.status) rec.verification = res.canary.status;
                                autoDeployed.push(rec);
                            }
                        }
                        catch (err) {
                            p.deploy = { status: 'error', error: err?.message || String(err), at: new Date().toISOString() };
                        }
                    }
                    if (autoDeployed.length > 0) {
                        this._pushHistory(state, { type: 'update-deployed', trigger, auto: true, updates: autoDeployed, pushed: autoDeployed.every(d => d.pushed) });
                        for (const d of autoDeployed) {
                            try { pruneArtifactDownloads(this.downloadsRoot, d.key, []); } catch { /* best-effort */ }
                        }
                    }
                    // Prune converged items from syncAutoDeploy immediately
                    state.pendingUpdates = state.pendingUpdates.filter((p) => !this._isPendingDone(p));
                }
                else {
                    const queuedIds = new Set();
                    for (const p of freshlyAdded) {
                        const pid = `${p.key}@${p.to}`;
                        if (!activePendingMap.has(pid) || queuedIds.has(pid)) continue;
                        bgAutoDeployQueue.push({ key: p.key, to: p.to });
                        queuedIds.add(pid);
                    }
                    // Self-healing: also re-enqueue retryable stuck items whose backoff has elapsed!
                    const nowMs = Date.now();
                    for (const p of state.pendingUpdates) {
                        const pid = `${p.key}@${p.to}`;
                        if (queuedIds.has(pid)) continue;
                        if (this._isRetryablePending(p, nowMs)) {
                            bgAutoDeployQueue.push({ key: p.key, to: p.to, forceReanalyze: p.analysis?.analyzerVersion !== 2 || p.analysis?.status !== 'analyzed' });
                            queuedIds.add(pid);
                        }
                    }
                }
            }
            // Never publish an uninstalled candidate, even in push-only configurations.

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
            if (!this._saveState(state)) throw new Error('巡检结果未保存，暂停调度');
            // Schedule background auto-deploy / downloads AFTER state is persisted so _findPending() always finds them.
            const autoDeploySet = new Set(bgAutoDeployQueue.map((q) => `${q.key}@${q.to}`));
            if (bgAutoDeployQueue.length > 0) {
                for (const item of bgAutoDeployQueue) {
                    this._scheduleBackgroundAutoDeploy(item.key, item.to, {
                        trigger,
                        downloadEnabled: Boolean(cfg.downloadEnabled && !opts.skipDownload),
                        aiAnalyzeEnabled: Boolean(cfg.aiAnalyzeEnabled),
                        autoPush: Boolean(cfg.autoPush),
                        forceReanalyze: Boolean(item.forceReanalyze),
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
