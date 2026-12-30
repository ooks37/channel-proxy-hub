import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { assertBackupHeadroom, runOnlineSqliteBackup } from './sqlite-backup.js';

const execFileAsync = promisify(execFile);

function validateUpdateFlags(config) {
    for (const key of ['autoInstall', 'runSmokeTest', 'notifyWebhook']) {
        if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error(`${key} 必须为布尔值`);
    }
}
const CONFIG_META_KEY = 'system_update_config';
const HISTORY_META_KEY = 'system_update_history';
const DEFAULT_REPO = 'ooks37/channel-proxy-hub';
const DEFAULT_BRANCH = 'main';
const VALID_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const VALID_REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const VALID_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,79}$/;
const VALID_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const VALID_SHA_RE = /^[0-9a-f]{7,40}$/i;
const JS_SYNTAX_FILE_RE = /\.(?:m|c)?js$/i;
const PRE_UPDATE_BAK_RE = /^hub-pre-(?:update|rollback)-\d{8}-\d{6}\.db$/;
const VALID_AUTO_CHECK_MINS = new Set([0, 30, 120, 360, 720, 1440]);

const FRONTEND_ONLY_PREFIXES = ['dist/web/', 'web/', 'docs/', '.github/', 'tests/'];
const FRONTEND_ONLY_EXACT = new Set(['README.md', 'CHANGELOG.md', '.gitignore', 'tsconfig.json', 'vitest.config.ts']);

export function isValidGitHubRepo(repo) {
    const s = String(repo || '').trim();
    const parts = s.split('/');
    if (parts.length !== 2) return false;
    const [owner, name] = parts;
    if (!VALID_OWNER_RE.test(owner) || !VALID_REPO_NAME_RE.test(name)) return false;
    if (name === '.' || name === '..' || name.includes('..')) return false;
    return true;
}

export function isValidGitBranch(branch) {
    const b = String(branch || '').trim();
    if (!VALID_BRANCH_RE.test(b)) return false;
    if (b.includes('..') || b.includes('//') || b.includes('@{') || b.endsWith('/') || b.endsWith('.') || b.endsWith('.lock')) {
        return false;
    }
    return true;
}

export function redactSensitiveText(input) {
    return String(input || '')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@')
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, 'gh*_***')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, 'github_pat_***');
}

export function parseGitHubRepoFromUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return null;
    const m = s.match(/(?:github[^/:]*[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
    if (m && isValidGitHubRepo(m[1])) {
        return m[1];
    }
    return null;
}

// Secrets the hub reads from env that child processes (git, npm lifecycle scripts, smoke, watchdog) never need.
const SENSITIVE_CHILD_ENV = ['ADMIN_PASSWORD', 'GLOBAL_GATEWAY_KEY', 'REQUIRE_CHANNEL_API_KEY'];

export function stripSensitiveEnv(env = {}) {
    const out = { ...env };
    for (const k of SENSITIVE_CHILD_ENV) delete out[k];
    return out;
}

/**
 * True when package.json / package-lock.json differ in anything other than the release version fields.
 * A pure version bump must not trigger a full `npm ci` (slow, needs network, risky mid-update).
 */
export function manifestsDifferBeyondVersion({ pkg = [], lock = [] } = {}) {
    const norm = (text, isLock) => {
        if (text == null) return null;
        let j;
        try {
            j = JSON.parse(String(text));
        }
        catch {
            return `__invalid__${String(text)}`;
        }
        if (j && typeof j === 'object') {
            delete j.version;
            if (isLock && j.packages && typeof j.packages[''] === 'object' && j.packages['']) delete j.packages[''].version;
        }
        return JSON.stringify(j);
    };
    if (norm(pkg[0], false) !== norm(pkg[1], false)) return true;
    if (norm(lock[0], true) !== norm(lock[1], true)) return true;
    return false;
}

/** Refuse a hot backup that would leave the volume nearly full (half-written backups + WAL growth). */
function assertBackupHeadroomOrThrow(dbPath, backupDir) {
    try {
        assertBackupHeadroom(dbPath, backupDir);
    }
    catch (err) {
        throw new Error(`${err?.message || err}，已拒绝更新`);
    }
}

const RESTART_FINAL_STATUSES = new Set(['succeeded', 'failed', 'rolled_back']);

/**
 * How long a 'restarting' job may stay silent before it is declared failed. Measured from the watchdog's last
 * state write (not job start: verify/smoke can take minutes). Rollback with `npm ci` needs far longer.
 */
export function computeRestartBudget(job = {}) {
    const budgetMs = job.restoreDepsOnRollback ? 540_000 : 150_000;
    const stepAts = Array.isArray(job.steps) ? job.steps.map((s) => Number(s?.at) || 0) : [];
    const lastActivityAt = Math.max(Number(job.startedAt) || 0, Number(job.updatedAt) || 0, ...stepAts);
    return { budgetMs, lastActivityAt, deadlineAt: lastActivityAt + budgetMs };
}

export function classifyUpdateMode(changedFiles) {
    const files = Array.isArray(changedFiles) ? changedFiles.map((f) => String(f || '').trim()).filter(Boolean) : [];
    if (files.length === 0) return 'up-to-date';
    if (files.some((f) => f === 'package.json' || f === 'package-lock.json')) {
        return 'full-deps';
    }
    const allFrontendOrDocs = files.every((f) =>
        FRONTEND_ONLY_EXACT.has(f) || FRONTEND_ONLY_PREFIXES.some((p) => f.startsWith(p))
    );
    return allFrontendOrDocs ? 'frontend-only' : 'backend-hot-restart';
}

export function categorizeChangedFile(filePath) {
    const f = String(filePath || '').trim();
    if (f.startsWith('dist/web/') || f.startsWith('web/')) return 'frontend';
    if (f === 'package.json' || f === 'package-lock.json' || f.startsWith('scripts/') || f === 'ecosystem.config.cjs') return 'deps';
    if (f.startsWith('src/channels/') || f.startsWith('dist/channels/')) return 'channel';
    if (f.startsWith('src/') || f.startsWith('dist/')) return 'backend';
    return 'docs';
}

function formatExecError(err, fallback = '命令执行失败') {
    const stderr = String(err?.stderr || '').trim();
    const stdout = String(err?.stdout || '').trim();
    const raw = stderr || err?.message || stdout || fallback;
    return redactSensitiveText(raw).split(/\r?\n/).filter(Boolean).slice(0, 6).join(' | ').slice(0, 360);
}

export class SystemUpdateManager {
    constructor(deps) {
        this.db = deps.db;
        this.dbPath = deps.dbPath || '';
        this.rootDir = path.resolve(deps.rootDir || process.cwd());
        this.router = deps.router || null;
        this.getAutomation = deps.getAutomation;
        this.autoDecision = null;
        this.autoFailures = 0;
        this.lastAutoCheckAt = null;
        this.proxyRepo = deps.proxyRepo || null;
        this.transport = deps.transport || null;
        this.notifier = deps.notifier || null;
        this.statsRepo = deps.statsRepo || null;
        this.stateFile = path.join(this.rootDir, 'data', 'update-state.json');
        this.watchdogLogFile = path.join(this.rootDir, 'data', 'update-watchdog.log');
        this.activeJob = null;
        this.lastCheck = null;
        this.lastPreflight = null;
        this._autoCheckTimer = null;
        this._autoCheckNextAt = null;
        this._lastNotifiedSha = '';
        this._gitEnv = { ...stripSensitiveEnv(process.env), HOME: process.env.HOME || '/root', GIT_TERMINAL_PROMPT: '0' };
    }

    _execGitSync(args, timeoutMs = 8_000) {
        return execFileSync('git', args, {
            cwd: this.rootDir,
            // Status polling must not refresh the index while a checkout holds the write lock.
            env: args[0] === 'status' ? { ...this._gitEnv, GIT_OPTIONAL_LOCKS: '0' } : this._gitEnv,
            timeout: timeoutMs,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
    }

    async _execGit(args, opts = {}) {
        const env = { ...this._gitEnv, ...(opts.env || {}) };
        try {
            const { stdout, stderr } = await execFileAsync('git', args, {
                cwd: this.rootDir,
                env,
                timeout: opts.timeoutMs ?? 45_000,
                maxBuffer: 4 * 1024 * 1024,
            });
            return { stdout: args.some(arg => /^-[a-z]*z$/.test(arg)) ? String(stdout) : String(stdout || '').trim(), stderr: String(stderr || '').trim() };
        } catch (err) {
            if (err.killed && args[0] === 'fetch') throw new Error('git fetch timeout');
            throw new Error(formatExecError(err, `git ${args[0] || ''} 执行失败`));
        }
    }

    _detectGitDefaults() {
        let remote = 'origin';
        let repo = DEFAULT_REPO;
        try {
            const remotes = this._execGitSync(['remote']).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            if (remotes.includes('github')) remote = 'github';
            else if (remotes.includes('origin')) remote = 'origin';
            else if (remotes[0]) remote = remotes[0];
            if (remotes.length > 0) {
                const url = this._execGitSync(['remote', 'get-url', remote]);
                const parsed = parseGitHubRepoFromUrl(url);
                if (parsed) repo = parsed;
            }
        } catch {
            // non-git environment fallback
        }
        return { remote, repo, branch: DEFAULT_BRANCH };
    }

    getConfig() {
        const defaults = this._detectGitDefaults();
        const base = {
            repo: defaults.repo,
            branch: defaults.branch,
            remote: defaults.remote,
            proxyId: null,
            autoDrainSec: 15,
            runSmokeTest: true,
            autoCheckIntervalMin: 360,
            autoInstall: defaults.repo === DEFAULT_REPO && defaults.branch === DEFAULT_BRANCH,
            notifyWebhook: true,
        };
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(CONFIG_META_KEY);
            if (row) {
                const parsed = JSON.parse(row.value);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('更新配置格式异常');
                validateUpdateFlags(parsed);
                if (parsed.repo !== undefined) base.repo = parsed.repo.trim();
                if (parsed.branch !== undefined) base.branch = parsed.branch.trim();
                if (parsed.remote !== undefined) base.remote = parsed.remote.trim();
                if (!isValidGitHubRepo(base.repo) || !isValidGitBranch(base.branch) || !VALID_REMOTE_RE.test(base.remote)) {
                    throw new Error('更新来源配置异常');
                }
                if (typeof parsed.proxyId === 'string' && parsed.proxyId.trim()) base.proxyId = parsed.proxyId.trim();
                if (parsed.autoDrainSec != null && Number.isFinite(Number(parsed.autoDrainSec))) {
                    base.autoDrainSec = Math.max(0, Math.min(60, Math.round(Number(parsed.autoDrainSec))));
                }
                if (parsed.autoCheckIntervalMin !== undefined) {
                    base.autoCheckIntervalMin = Number(parsed.autoCheckIntervalMin);
                    if (!VALID_AUTO_CHECK_MINS.has(base.autoCheckIntervalMin)) throw new Error('检查周期异常');
                }
                base.autoInstall = parsed.autoInstall ?? base.autoInstall;
                base.runSmokeTest = parsed.runSmokeTest ?? base.runSmokeTest;
                base.notifyWebhook = parsed.notifyWebhook ?? base.notifyWebhook;
            }
        } catch {
            return { ...base, ...defaults, autoCheckIntervalMin: 0, autoInstall: false, notifyWebhook: false };
        }
        if (!base.autoCheckIntervalMin || base.repo !== DEFAULT_REPO || base.branch !== DEFAULT_BRANCH) {
            base.autoInstall = false;
        }
        return base;
    }

    updateConfig(patch = {}) {
        validateUpdateFlags(patch);
        const cur = this.getConfig();
        const next = { ...cur };
        if (patch.repo !== undefined) {
            const r = String(patch.repo || '').trim();
            if (!isValidGitHubRepo(r)) throw new Error('GitHub 仓库格式不合法，应为 owner/repo（禁止路径穿越或非法字符）');
            next.repo = r;
        }
        if (patch.branch !== undefined) {
            const b = String(patch.branch || '').trim();
            if (!isValidGitBranch(b)) {
                throw new Error('分支名称不合法');
            }
            next.branch = b;
        }
        if (patch.remote !== undefined) {
            const rm = String(patch.remote || '').trim();
            if (!VALID_REMOTE_RE.test(rm)) {
                throw new Error('Git 远端名称不合法');
            }
            next.remote = rm;
        }
        if (patch.proxyId !== undefined) {
            const pid = patch.proxyId ? String(patch.proxyId).trim() : null;
            if (pid && this.proxyRepo && !this.proxyRepo.getById(pid)) {
                throw new Error(`指定的代理节点不存在 (${pid})`);
            }
            next.proxyId = pid;
        }
        if (patch.autoDrainSec !== undefined) {
            const s = Number(patch.autoDrainSec);
            if (!Number.isFinite(s) || s < 0 || s > 60) throw new Error('排空等待秒数必须在 0–60 之间');
            next.autoDrainSec = Math.round(s);
        }
        if (patch.runSmokeTest !== undefined) {
            next.runSmokeTest = Boolean(patch.runSmokeTest);
        }
        if (patch.autoCheckIntervalMin !== undefined) {
            const mins = Number(patch.autoCheckIntervalMin);
            if (!VALID_AUTO_CHECK_MINS.has(mins)) {
                throw new Error('自动检测周期仅支持 关闭(0) / 30 / 120 / 360 / 720 / 1440 分钟');
            }
            next.autoCheckIntervalMin = mins;
        }
        if (patch.autoInstall !== undefined) next.autoInstall = patch.autoInstall === true;
        if (!next.autoCheckIntervalMin || next.repo !== DEFAULT_REPO || next.branch !== DEFAULT_BRANCH) {
            if (patch.autoInstall === true) {
                throw new Error('自动安装仅限默认仓库 main 分支，请先开启周期检查');
            }
            next.autoInstall = false;
        }
        if (patch.notifyWebhook !== undefined) {
            next.notifyWebhook = Boolean(patch.notifyWebhook);
        }
        this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_META_KEY, JSON.stringify(next));
        this.lastCheck = null;
        this.lastPreflight = null;
        if (this._schedulerStarted) {
            this.startAutoCheck();
        }
        return next;
    }

    startAutoCheck() {
        this.stopAutoCheck();
        this._schedulerStarted = true;
        const cfg = this.getConfig();
        if (!cfg.autoCheckIntervalMin || cfg.autoCheckIntervalMin <= 0) {
            this._autoCheckNextAt = null;
            return;
        }
        const intervalMs = cfg.autoCheckIntervalMin * 60_000;
        // Generation guard: a concurrent updateConfig()/startAutoCheck() while an auto-check is awaiting
        // the network must not leave the old timer chain alive next to the new one.
        const gen = (this._autoCheckGen = (this._autoCheckGen || 0) + 1);
        const scheduleNext = (delayMs) => {
            this._autoCheckNextAt = Date.now() + delayMs;
            this._autoCheckTimer = setTimeout(async () => {
                let retryMs = 0;
                try {
                    if (!this.activeJob) {
                        const result = await this.checkForUpdates({ silentAuto: true });
                        if (gen !== this._autoCheckGen) return;
                        this.lastAutoCheckAt = result.checkedAt || Date.now();
                        const liveCfg = this.getConfig();
                        if (liveCfg.autoInstall) await this.tryAutoInstall(result, gen);
                        else this.noteDecision('check-only', result.hasUpdate ? '检测到新版，当前仅检查' : '检查完成，当前仅检查');
                        if (gen !== this._autoCheckGen) return;
                        this.autoFailures = 0;
                        if (['busy', 'preflight', 'fetch-retry'].includes(this.autoDecision?.code)) retryMs = 5 * 60000;
                    } else retryMs = 5 * 60000;
                } catch {
                    if (gen !== this._autoCheckGen) return;
                    this.autoFailures++;
                    retryMs = Math.min(3600000, 300000 * 2 ** Math.min(4,this.autoFailures-1));
                    this.noteDecision('check-failed', `巡检失败 ${this.autoFailures} 次，已安排重试`);
                    if (this.autoFailures === 3 && this.getConfig().notifyWebhook) void this.notifier?.notify({
                        event:'system_update_check_failed', level:'warn', targetId:'global', title:'连续三次版本巡检失败', message:'请检查仓库、网络与更新代理。',
                    });
                }
                if (gen !== this._autoCheckGen) return;
                const latestCfg = this.getConfig();
                if (latestCfg.autoCheckIntervalMin > 0 && this._autoCheckTimer) {
                    scheduleNext(Math.min(retryMs || Infinity, latestCfg.autoCheckIntervalMin * 60_000));
                } else {
                    this._autoCheckNextAt = null;
                }
            }, delayMs);
            this._autoCheckTimer.unref?.();
        };
        // First silent check 25s after boot so admin badge populates without slowing startup
        scheduleNext(Math.min(intervalMs, 25_000));
    }

    noteDecision(code, message) {
        this.autoDecision = {code,message,at:Date.now()};
        return false;
    }
    automationState() {
        const tasks = this.getAutomation?.() || {};
        const snapshot = this.router?.getRuntimeSnapshot?.();
        const queued = snapshot?.queuedRequests || 0;
        const active = Math.max(this.router?.listInFlightRequests?.()?.length || 0,
            Object.values(snapshot?.inFlightByAccount || {}).reduce((n,v) => n + Number(v), 0));
        return {...tasks,queued,active,busy:Boolean(tasks.busy || tasks.backupRunning || tasks.protocolsRunning || queued || active)};
    }
    async tryAutoInstall(result, gen) {
        const cfg = this.getConfig();
        if (gen !== this._autoCheckGen || !cfg.autoInstall) return false;
        if (result.dirtyFiles?.length) return this.noteDecision('dirty','本机有未提交改动，已保护现场，请先同步版本');
        if (!result.hasUpdate) return this.noteDecision('current','未发现可安装的新版本');
        if (this.automationState().busy) return this.noteDecision('busy','网关、活动、备份或协议更新正忙，稍后再检查');
        const valid = v => /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);
        const version = v => v.split('.').map(n => String(Number(n)).padStart(6, '0')).join('');
        if (!cfg.autoInstall || !this._schedulerStarted || !cfg.autoCheckIntervalMin || cfg.repo !== DEFAULT_REPO || cfg.branch !== DEFAULT_BRANCH ||
            !result.hasUpdate || result.source !== 'git' || result.diverged || result.dirtyFiles?.length ||
            !valid(result.remoteVersion) || !valid(result.localVersion) || version(result.remoteVersion) <= version(result.localVersion) ||
            !/^[a-f0-9]{40}$/.test(result.remoteSha) || result.repo !== cfg.repo || result.branch !== cfg.branch ||
            !this.db || this.activeJob || result.updateMode === 'full-deps') return this.noteDecision('manual','来源、版本、分支或依赖变化需要人工核对');
        const key = 'system_auto_attempt_sha';
        if (this.db.prepare('SELECT value FROM app_meta WHERE key=?').get(key)?.value === result.remoteSha) return this.noteDecision('attempted','此提交已尝试安装，请查看更新历史');
        const pre = await this.runPreflight();
        if (gen !== this._autoCheckGen) return false;
        if (this.automationState().busy) return this.noteDecision('busy','预检期间有新任务，延后安装');
        if (!pre.ok || !pre.checks.some(c => c.id === 'disk') || pre.checks.some(c => c.status !== 'ok') || this.activeJob || this._checking) return this.noteDecision('preflight','更新预检未通过，请检查预检详情');
        const local = this.getLocalGitInfo();
        if (local.branch !== cfg.branch || local.commitSha !== result.localSha || local.dirtyFiles.length) return this.noteDecision('changed', '预检期间工作区发生变化，已停止安装');
        if (!this.getConfig().autoInstall) return this.noteDecision('paused', '自动安装已暂停，请检查更新配置');
        // Persist the claim before launching I/O. Only a confirmed pre-write transport failure may release it.
        this.db.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)').run(key, result.remoteSha);
        let job;
        try {
            job = this.startUpdate({ targetSha: result.remoteSha, expectedVersion: result.remoteVersion, automatic: true, runSmokeTest: true });
        } catch (err) {
            this.db.prepare('DELETE FROM app_meta WHERE key=? AND value=?').run(key, result.remoteSha);
            throw err;
        }
        this.noteDecision('started', `已启动 v${result.remoteVersion} 更新`);
        if (job?.completion) await job.completion;
        if (job?.status === 'failed' && this.autoDecision?.code === 'started') this.noteDecision('failed', '安装未完成，已保留失败记录');
        return job?.status !== 'failed';
    }

    stopAutoCheck() {
        this._schedulerStarted = false;
        this._autoCheckGen = (this._autoCheckGen || 0) + 1;
        if (this._autoCheckTimer) {
            clearTimeout(this._autoCheckTimer);
            this._autoCheckTimer = null;
        }
        this._autoCheckNextAt = null;
    }

    getHistory() {
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(HISTORY_META_KEY);
            if (row?.value) {
                const parsed = JSON.parse(row.value);
                return Array.isArray(parsed) ? parsed : [];
            }
        } catch {
            // ignore
        }
        return [];
    }

    _recordHistory(entry) {
        try {
            const prev = this.getHistory();
            const next = [entry, ...prev].slice(0, 20);
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(HISTORY_META_KEY, JSON.stringify(next));
        } catch {
            // ignore
        }
    }

    /** Back-fill the real result of a restart (known only after the watchdog's health check) into history. */
    _markHistoryOutcome(id, outcome, error = null) {
        if (!id || !outcome) return;
        try {
            const hist = this.getHistory();
            const entry = hist.find((h) => h && h.id === id);
            if (!entry || entry.outcome === outcome) return;
            entry.outcome = outcome;
            if (error) entry.error = redactSensitiveText(String(error)).slice(0, 300);
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(HISTORY_META_KEY, JSON.stringify(hist));
        } catch {
            // ignore
        }
    }

    /** Old process still alive with a 'restarting' job: the restart never happened. Free the job lock. */
    _releaseStuckRestart(job, persisted = null) {
        if (!job || this.activeJob !== job || job.status !== 'restarting') return false;
        const final = persisted && persisted.id === job.id && RESTART_FINAL_STATUSES.has(persisted.status) ? persisted : null;
        const next = final || {
            ...job,
            ...(persisted && persisted.id === job.id ? { steps: persisted.steps || job.steps } : {}),
            status: 'failed',
            completedAt: Date.now(),
            error: '看门狗未能触发服务重启（当前进程仍在运行），任务已释放；请手动重启服务或重试',
        };
        Object.assign(job, next);
        try { this._writePersistedState(job); } catch { /* ignore */ }
        this._markHistoryOutcome(job.id, job.status, job.error);
        this.activeJob = null;
        return true;
    }

    _armRestartGuard(job) {
        const { budgetMs } = computeRestartBudget(job);
        const t = setTimeout(() => {
            try { this._releaseStuckRestart(job, this._readPersistedState()); } catch { /* ignore */ }
        }, budgetMs + 5_000);
        t.unref?.();
    }

    getLocalGitInfo() {
        try {
            const gitDir = path.join(this.rootDir, '.git');
            if (!fs.existsSync(gitDir)) {
                return { gitAvailable: false, commitSha: '', shortSha: '', commitMessage: '', commitDate: '', branch: '', dirtyFiles: [] };
            }
            const rawLog = this._execGitSync(['log', '-1', '--format=%H%n%h%n%cI%n%s']);
            const [commitSha = '', shortSha = '', commitDate = '', commitMessage = ''] = rawLog.split(/\r?\n/);
            let branch = '';
            try {
                branch = this._execGitSync(['rev-parse', '--abbrev-ref', 'HEAD']);
            } catch {
                branch = 'detached';
            }
            let dirtyFiles = [];
            try {
                const st = this._execGitSync(['status', '--porcelain', '--untracked-files=no']);
                dirtyFiles = st ? st.split(/\r?\n/).filter(Boolean).slice(0, 20) : [];
            } catch {
                dirtyFiles = ['工作区状态读取失败'];
            }
            return { gitAvailable: true, commitSha, shortSha, commitMessage, commitDate, branch, dirtyFiles };
        } catch (err) {
            return { gitAvailable: false, commitSha: '', shortSha: '', commitMessage: '', commitDate: '', branch: '', dirtyFiles: [], error: formatExecError(err) };
        }
    }

    getRecentLocalCommits(limit = 8) {
        try {
            const gitDir = path.join(this.rootDir, '.git');
            if (!fs.existsSync(gitDir)) return [];
            const raw = this._execGitSync(['log', '-n', String(Math.max(1, Math.min(20, Number(limit) || 8))), '--format=%H\t%h\t%cI\t%an\t%s']);
            return raw
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => {
                    const [sha, shortSha, date, author, ...msgParts] = line.split('\t');
                    return { sha, shortSha, date, author, message: msgParts.join('\t') };
                });
        } catch {
            return [];
        }
    }

    getLocalVersion() {
        try {
            return String(JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf8')).version || '1.0.0').trim();
        } catch {
            return '1.0.0';
        }
    }

    getLatestTag() {
        try {
            return this._execGitSync(['describe', '--tags', '--abbrev=0'], 4_000).trim();
        } catch {
            return '';
        }
    }

    getWebBundleVersion() {
        try {
            const htmlPath = path.join(this.rootDir, 'dist', 'web', 'index.html');
            if (!fs.existsSync(htmlPath)) return '';
            const html = fs.readFileSync(htmlPath, 'utf8');
            const m = html.match(/index-[A-Za-z0-9_-]+\.js\?v=([A-Za-z0-9_.-]+)/);
            return m ? m[1] : '';
        } catch {
            return '';
        }
    }

    _getDiskFreeBytes() {
        try {
            if (typeof fs.statfsSync === 'function') {
                const st = fs.statfsSync(this.rootDir);
                return Number(st.bavail ?? st.bfree ?? 0) * Number(st.bsize || 4096);
            }
        } catch {
            // ignore
        }
        return null;
    }

    _getBackupSummary() {
        try {
            if (!this.dbPath || this.dbPath === ':memory:') return { count: 0, latest: null };
            const dir = path.join(path.dirname(this.dbPath), 'backups');
            const items = this.statsRepo?.listHotBackups?.(dir) || [];
            return { count: items.length, latest: items[0] || null };
        } catch {
            return { count: 0, latest: null };
        }
    }

    _readPersistedState() {
        try {
            if (!fs.existsSync(this.stateFile)) return null;
            return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        } catch {
            return null;
        }
    }

    _writePersistedState(job) {
        try {
            if (!this.dbPath || this.dbPath === ':memory:') return;
            fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
            fs.writeFileSync(this.stateFile, JSON.stringify(job, null, 2), { encoding: 'utf8', mode: 0o600 });
            try { fs.chmodSync(this.stateFile, 0o600); } catch { /* ignore */ }
        } catch {
            // ignore
        }
    }

    _resolveFetchTarget(config) {
        const httpsUrl = `https://github.com/${config.repo}.git`;
        try {
            const remoteUrl = this._execGitSync(['remote', 'get-url', config.remote]);
            const parsedRepo = parseGitHubRepoFromUrl(remoteUrl);
            if (parsedRepo && parsedRepo.toLowerCase() !== config.repo.toLowerCase()) {
                return { target: httpsUrl, isDirectHttps: true, transportLabel: 'HTTPS 直连' };
            }
            if (config.proxyId && !/^https?:\/\//i.test(remoteUrl)) {
                return { target: httpsUrl, isDirectHttps: true, transportLabel: 'HTTPS 代理' };
            }
            const isHttps = /^https?:\/\//i.test(remoteUrl);
            return { target: config.remote, isDirectHttps: isHttps, transportLabel: isHttps ? 'HTTPS 远端' : 'SSH 密钥直连' };
        } catch {
            return { target: httpsUrl, isDirectHttps: true, transportLabel: config.proxyId ? 'HTTPS 代理' : 'HTTPS 直连' };
        }
    }

    getWatchdogLogs() {
        try {
            if (!fs.existsSync(this.watchdogLogFile)) {
                return { ok: true, log: '', updatedAt: null };
            }
            const st = fs.statSync(this.watchdogLogFile);
            const raw = fs.readFileSync(this.watchdogLogFile, 'utf8');
            const tail = raw.length > 8192 ? raw.slice(-8192) : raw;
            return { ok: true, log: redactSensitiveText(tail), updatedAt: Math.round(st.mtimeMs) };
        } catch (err) {
            return { ok: true, log: `读取日志失败: ${redactSensitiveText(err?.message || String(err))}`, updatedAt: null };
        }
    }

    async runPreflight() {
        const config = this.getConfig();
        const local = this.getLocalGitInfo();
        const checks = [];
        const startedAt = Date.now();

        // 1. Git repository & worktree cleanliness
        if (!local.gitAvailable) {
            checks.push({ id: 'git', label: 'Git 仓库与工作区', status: 'error', detail: '当前目录非 Git 部署，无法执行原地在线更新' });
        } else if (local.dirtyFiles.length > 0) {
            checks.push({ id: 'git', label: 'Git 仓库与工作区', status: 'warn', detail: `存在 ${local.dirtyFiles.length} 个未提交修改（${local.dirtyFiles.slice(0, 2).join(', ')}）` });
        } else {
            checks.push({ id: 'git', label: 'Git 仓库与工作区', status: 'ok', detail: `工作区干净 · ${local.branch}@${local.shortSha}` });
        }

        // 2. Live GitHub reachability & latency
        let latencyMs = null;
        if (local.gitAvailable) {
            const t0 = Date.now();
            try {
                const proxyEnv = this._buildProxyEnvForGit(config.proxyId);
                const { target, transportLabel } = this._resolveFetchTarget(config);
                const { stdout } = await this._execGit(['ls-remote', target, `refs/heads/${config.branch}`], { env: proxyEnv, timeoutMs: 15_000 });
                latencyMs = Date.now() - t0;
                const sha = stdout.split(/\s+/)[0] || '';
                if (sha) {
                    const pxLabel = config.proxyId && this.proxyRepo ? (this.proxyRepo.getById(config.proxyId)?.label || config.proxyId) : transportLabel;
                    checks.push({ id: 'network', label: 'GitHub 连通与延迟', status: 'ok', detail: `${pxLabel} 连通正常 · ${latencyMs}ms · 远端 ${sha.slice(0, 7)}` });
                } else {
                    checks.push({ id: 'network', label: 'GitHub 连通与延迟', status: 'warn', detail: `远端未找到分支 ${config.branch} (${latencyMs}ms)` });
                }
            } catch (err) {
                latencyMs = Date.now() - t0;
                checks.push({ id: 'network', label: 'GitHub 连通与延迟', status: 'error', detail: `连接失败 (${latencyMs}ms): ${redactSensitiveText(err?.message || String(err))}` });
            }
        } else {
            checks.push({ id: 'network', label: 'GitHub 连通与延迟', status: 'warn', detail: '非 Git 模式将降级使用 GitHub REST API' });
        }

        // 3. Disk space check
        const freeBytes = this._getDiskFreeBytes();
        if (freeBytes != null) {
            const freeGb = freeBytes / (1024 * 1024 * 1024);
            checks.push({
                id: 'disk',
                label: '磁盘可用空间',
                status: freeGb < 0.3 ? 'error' : freeGb < 1.5 ? 'warn' : 'ok',
                detail: `剩余 ${freeGb >= 1 ? `${freeGb.toFixed(2)} GB` : `${Math.round(freeBytes / (1024 * 1024))} MB`}（热备安全冗余充足）`,
            });
        }

        // 4. PM2 & Watchdog readiness
        const pm2Managed = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
        const watchdogExists = fs.existsSync(path.join(this.rootDir, 'scripts', 'update-restart-watchdog.mjs'));
        checks.push({
            id: 'runtime',
            label: 'PM2 托管与看门狗',
            status: pm2Managed && watchdogExists ? 'ok' : watchdogExists ? 'warn' : 'error',
            detail: pm2Managed && watchdogExists
                ? `PM2 进程 #${process.env.pm_id ?? '?'} 托管中 · 看门狗脚本就绪`
                : watchdogExists
                    ? '独立进程模式（后端重启将发送 SIGTERM 由外层守护拉起）'
                    : '缺少 scripts/update-restart-watchdog.mjs',
        });

        // 5. In-flight requests
        const inFlightCount = this.router?.listInFlightRequests?.()?.length ?? 0;
        checks.push({
            id: 'inflight',
            label: '网关在途流状态',
            status: inFlightCount > 0 ? 'warn' : 'ok',
            detail: inFlightCount > 0 ? `当前有 ${inFlightCount} 个活跃流，重启前将排空最多 ${config.autoDrainSec}s` : '当前无在途请求，可立即零影响更新',
        });

        const automation = this.automationState();
        checks.push({id:'activities',label:'签到、活动与后台任务',status:automation.busy ? 'warn':'ok',
            detail:automation.busy ? '存在活跃请求、后台任务或三分钟内即将执行的计划' : '当前无冲突的后台任务'});
        const overallOk = checks.every((c) => c.status !== 'error');
        const result = {
            ok: overallOk,
            checkedAt: Date.now(),
            durationMs: Date.now() - startedAt,
            latencyMs,
            checks,
        };
        this.lastPreflight = result;
        return result;
    }

    getStatus() {
        const local = this.getLocalGitInfo();
        const config = this.getConfig();
        let persisted = this._readPersistedState();
        if (this.activeJob && this.activeJob.status === 'restarting' && persisted && persisted.id === this.activeJob.id && RESTART_FINAL_STATUSES.has(persisted.status)) {
            this._releaseStuckRestart(this.activeJob, persisted);
        }
        if (!this.activeJob && persisted && persisted.status === 'running' && Number(persisted.pid) !== process.pid) {
            // The process that owned this job died mid-update (crash/OOM/manual restart): never leave the UI spinning.
            persisted = {
                ...persisted,
                status: 'failed',
                interrupted: true,
                completedAt: persisted.completedAt || Date.now(),
                error: persisted.error || '更新任务执行期间服务进程已退出（崩溃或被重启），任务已中断；请核对当前版本后重试',
            };
            try { this._writePersistedState(persisted); } catch { /* ignore */ }
        }
        if (!this.activeJob && persisted && persisted.status === 'restarting') {
            const isNewProcess = !persisted.pid || Number(persisted.pid) !== process.pid;
            const commitMatchesTarget = Boolean(local.commitSha && persisted.targetSha && local.commitSha === persisted.targetSha);
            // Only the watchdog's own health probe may declare success: a matching commit alone does not
            // prove /health came back (the old process may still be the one answering, or the new one may
            // be crash-looping). Wait for the watchdog to write status=succeeded + healthOk=true.
            if (isNewProcess && commitMatchesTarget && persisted.healthOk === true) {
                persisted = {
                    ...persisted,
                    status: 'succeeded',
                    healthOk: true,
                    completedAt: persisted.completedAt || Date.now(),
                    error: null,
                };
            } else if (Date.now() > computeRestartBudget(persisted).deadlineAt) {
                persisted = {
                    ...persisted,
                    status: 'failed',
                    completedAt: persisted.completedAt || Date.now(),
                    error: persisted.error || '重启状态超时，请查看当前版本或 data/update-watchdog.log',
                };
            }
        }
        if (!this.activeJob && persisted?.id && persisted.restarted && RESTART_FINAL_STATUSES.has(persisted.status)) {
            this._markHistoryOutcome(persisted.id, persisted.status, persisted.status === 'succeeded' ? null : persisted.error);
        }
        const inFlightCount = this.router?.listInFlightRequests?.()?.length ?? 0;
        const pm2Managed = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
        const pkgVersion = this.getLocalVersion();
        const latestTag = local.gitAvailable ? this.getLatestTag() : '';
        const { transportLabel } = this._resolveFetchTarget(config);
        const backups = this._getBackupSummary();
        return {
            ok: true,
            pkgVersion,
            latestTag,
            webBundleVersion: this.getWebBundleVersion(),
            nodeVersion: process.version,
            uptimeSec: Math.round(process.uptime()),
            pm2Managed,
            inFlightCount,
            diskFreeBytes: this._getDiskFreeBytes(),
            transportLabel,
            backupCount: backups.count,
            latestBackup: backups.latest,
            autoCheckNextAt: this._autoCheckNextAt,
            autoDecision: this.autoDecision,
            autoFailures: this.autoFailures,
            lastAutoCheckAt: this.lastAutoCheckAt,
            automation: this.automationState(),
            local,
            recentCommits: this.getRecentLocalCommits(8),
            config,
            lastCheck: this.lastCheck,
            lastPreflight: this.lastPreflight,
            activeJob: this.activeJob,
            lastJob: this.activeJob || persisted,
            history: this.getHistory(),
        };
    }

    /**
     * Network git always runs with an isolated config so ~/.gitconfig `url.*.insteadOf` (e.g. a third-party
     * GitHub mirror) can never silently replace the code source. Credential helpers and safe.directory
     * are carried over explicitly via GIT_CONFIG_COUNT so private repos / foreign-owned dirs keep working.
     */
    _isolatedGitConfigEnv() {
        if (!this._isolatedGitCfg) {
            const pairs = [];
            try {
                const out = execFileSync('git', ['config', '--global', '--get-regexp', '^(credential\\..*|safe\\.directory|http\\.version)$'], {
                    env: this._gitEnv,
                    encoding: 'utf8',
                    timeout: 5_000,
                    stdio: ['ignore', 'pipe', 'ignore'],
                });
                for (const line of String(out || '').split(/\r?\n/)) {
                    const m = /^(\S+)(?:\s+(.*))?$/.exec(line.trim());
                    if (m) pairs.push([m[1], m[2] ?? '']);
                }
            }
            catch {
                // no global config / no matching keys
            }
            const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: String(pairs.length) };
            pairs.forEach(([k, v], i) => {
                env[`GIT_CONFIG_KEY_${i}`] = k;
                env[`GIT_CONFIG_VALUE_${i}`] = v;
            });
            this._isolatedGitCfg = env;
        }
        return { ...this._isolatedGitCfg };
    }

    _buildProxyEnvForGit(proxyId) {
        const isolated = this._isolatedGitConfigEnv();
        if (!proxyId || !this.proxyRepo) return isolated;
        const px = this.proxyRepo.getById(proxyId);
        if (!px || !px.url) return isolated;
        return {
            ...isolated,
            HTTPS_PROXY: px.url,
            https_proxy: px.url,
            HTTP_PROXY: px.url,
            http_proxy: px.url,
            ALL_PROXY: px.url,
            all_proxy: px.url,
        };
    }

    _buildProxyEnvForNpm(proxyId) {
        if (!proxyId || !this.proxyRepo) return {};
        const px = this.proxyRepo.getById(proxyId);
        if (!px || !px.url) return {};
        const npmUrl = px.url.replace(/^socks5h:\/\//i, 'socks5://');
        return {
            HTTPS_PROXY: npmUrl,
            https_proxy: npmUrl,
            HTTP_PROXY: npmUrl,
            http_proxy: npmUrl,
            ALL_PROXY: npmUrl,
            all_proxy: npmUrl,
        };
    }

    async _fetchGitHubJson(url, proxyId) {
        const headers = {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'channel-proxy-hub-updater/1.0',
        };
        if (proxyId && this.proxyRepo && this.transport?.requestWithExplicitProxy) {
            const px = this.proxyRepo.getById(proxyId);
            if (!px) throw new Error(`所选更新代理不存在 (${proxyId})`);
            const res = await this.transport.requestWithExplicitProxy('bound', px, {
                method: 'GET',
                url,
                headers,
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300) {
                const err = new Error(`GitHub API HTTP ${res.status}: ${redactSensitiveText(String(res.rawText || '').slice(0, 140))}`);
                err.httpStatus = res.status;
                throw err;
            }
            return res.data;
        }
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            const err = new Error(`GitHub API HTTP ${res.status}: ${redactSensitiveText(txt.slice(0, 140))}`);
            err.httpStatus = res.status;
            throw err;
        }
        return res.json();
    }

    async checkForUpdates(opts = {}) {
        if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'restarting')) {
            const err = new Error('更新/回滚任务进行中，请稍后再检查更新');
            err.statusCode = 409;
            throw err;
        }
        if (this._checking) {
            const err = new Error('已有一次更新检查正在进行');
            err.statusCode = 409;
            throw err;
        }
        this._checking = true;
        try {
            return await this._checkForUpdatesImpl(opts);
        }
        finally {
            this._checking = false;
        }
    }

    // Compare actual bytes, not just commit IDs or Git's cached file timestamps.
    async _trackedDrift(sha, indexSha = sha) {
        const { stdout } = await this._execGit(['ls-tree', '-rz', '--full-tree', sha]);
        const changes = [];
        const rows = stdout.split('\0').filter(Boolean);
        const digest = createHash('sha256');
        const checkedDirs = new Set();
        for (const row of rows) {
            const tab = row.indexOf('\t');
            const [mode, type, oid] = row.slice(0, tab).split(' ');
            const file = row.slice(tab + 1);
            if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`不支持的仓库条目：${file}`);
            const full = path.join(this.rootDir, file);
            for (let dir = path.dirname(full); dir !== this.rootDir && !checkedDirs.has(dir); dir = path.dirname(dir)) {
                const st = fs.lstatSync(dir, {throwIfNoEntry:false});
                if (st && !st.isDirectory()) throw new Error(`请先处理异常目录：${file}`);
                checkedDirs.add(dir);
            }
            let actual = 'missing';
            try {
                const stat = await fs.promises.lstat(full);
                if (!stat.isFile()) throw new Error(`请先处理非普通文件：${file}`);
                const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${stat.size}\0`);
                for await (const chunk of fs.createReadStream(full)) hash.update(chunk);
                actual = hash.digest('hex');
                if (process.platform !== 'win32' && Boolean(stat.mode & 0o100) !== (mode === '100755')) actual += ':mode';
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
            if (actual !== oid) {
                changes.push(file);
                digest.update(JSON.stringify([file, actual]));
            }
        }
        const staged = (await this._execGit(['diff', '--cached', '--no-renames', '--name-only', '-z', indexSha])).stdout.split('\0').filter(Boolean);
        if (staged.length) {
            digest.update((await this._execGit(['write-tree'])).stdout);
            changes.push(...staged);
        }
        return { files: [...new Set(changes)], count: rows.length, fingerprint: digest.update(sha).digest('hex') };
    }

    async _guardUpdatePaths(from, to) {
        const paths = async sha => new Set((await this._execGit(['ls-tree', '-rz', '--name-only', sha])).stdout.split('\0').filter(Boolean));
        const before = await paths(from);
        const stagedAdds = (await this._execGit(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', from])).stdout;
        if (stagedAdds) throw new Error('存在本地新增的暂存文件，请先提交或移出暂存区');
        const removed = (await this._execGit(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D', '-z', from])).stdout;
        for (const file of removed.split('\0').filter(Boolean)) {
            if (fs.lstatSync(path.join(this.rootDir, file), {throwIfNoEntry:false})) throw new Error(`暂存删除后重新创建的文件需手动处理：${file}`);
        }
        const after = await paths(to);
        for (const file of new Set([...before, ...after])) {
            if (/^(?:data|node_modules|logs|backups)(?:\/|$)|(?:^|\/)\.env(?:\.|$)/i.test(file))
                throw new Error(`目标包含受保护路径，已中止：${file}`);
            if (before.has(file) || !after.has(file)) continue;
            let dir = this.rootDir;
            for (const part of file.split('/')) {
                dir = path.join(dir, part);
                const st = fs.lstatSync(dir, {throwIfNoEntry:false});
                if (!st) break;
                if (!st.isDirectory() || dir === path.join(this.rootDir, file))
                    throw new Error(`未跟踪文件与新版本冲突，请先移出：${file}`);
            }
        }
    }

    async _updateMode(files, drift, from, to) {
        if (drift.some(f => f === 'package.json' || f === 'package-lock.json')) return 'full-deps';
        return this._refineUpdateMode(classifyUpdateMode(files), from, to);
    }

    async _checkForUpdatesImpl(opts = {}) {
        const config = this.getConfig();
        const local = this.getLocalGitInfo();
        const localVersion = this.getLocalVersion();
        const startedAt = Date.now();
        let source = 'git';
        let remoteSha = '';
        let remoteVersion = '';
        let aheadCount = 0;
        let localAheadCount = 0;
        let commits = [];
        let changedFiles = [];
        let changedFileStats = [];
        let gitFetchErr = null;

        // 1. Prefer native git fetch when inside a git repo (no GitHub API rate limit, exact file diff & numstat)
        if (local.gitAvailable) {
            try {
                const proxyEnv = this._buildProxyEnvForGit(config.proxyId);
                const { target: fetchTarget } = this._resolveFetchTarget(config);
                await this._execGit(['fetch', '--quiet', fetchTarget, config.branch], { env: proxyEnv, timeoutMs: 30_000 });
                const { stdout: shaOut } = await this._execGit(['rev-parse', 'FETCH_HEAD']);
                const ref = remoteSha = shaOut.trim();
                try {
                    const { stdout: pkgRaw } = await this._execGit(['show', `${ref}:package.json`]);
                    const parsedPkg = JSON.parse(pkgRaw);
                    if (parsedPkg?.version) remoteVersion = String(parsedPkg.version).trim();
                } catch {
                    // optional
                }
                if (remoteSha && local.commitSha && remoteSha !== local.commitSha) {
                    const { stdout: countOut } = await this._execGit(['rev-list', '--count', `${local.commitSha}..${ref}`]);
                    aheadCount = Math.max(0, Number(countOut.trim()) || 0);
                    try {
                        const { stdout: localAheadOut } = await this._execGit(['rev-list', '--count', `${ref}..${local.commitSha}`]);
                        localAheadCount = Math.max(0, Number(localAheadOut.trim()) || 0);
                    } catch {
                        localAheadCount = 0;
                    }
                    if (aheadCount > 0 || localAheadCount > 0) {
                        const { stdout: logOut } = await this._execGit(['log', `${local.commitSha}..${ref}`, '-n', '15', '--format=%H\t%h\t%cI\t%an\t%s']);
                        commits = logOut
                            .split(/\r?\n/)
                            .filter(Boolean)
                            .map((line) => {
                                const [sha, shortSha, date, author, ...msgParts] = line.split('\t');
                                return { sha, shortSha, date, author, message: msgParts.join('\t') };
                            });
                        const { stdout: diffOut } = await this._execGit(['diff', '--no-renames', '--name-only', `${local.commitSha}..${ref}`]);
                        changedFiles = diffOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
                        try {
                            const { stdout: numstatOut } = await this._execGit(['diff', '--no-renames', '--numstat', `${local.commitSha}..${ref}`]);
                            changedFileStats = numstatOut
                                .split(/\r?\n/)
                                .filter(Boolean)
                                .map((line) => {
                                    const [addStr, delStr, ...fileParts] = line.split('\t');
                                    const file = fileParts.join('\t').trim();
                                    return {
                                        file,
                                        additions: addStr === '-' ? 0 : Math.max(0, Number(addStr) || 0),
                                        deletions: delStr === '-' ? 0 : Math.max(0, Number(delStr) || 0),
                                        binary: addStr === '-',
                                        category: categorizeChangedFile(file),
                                    };
                                })
                                .filter((it) => it.file);
                        } catch {
                            changedFileStats = changedFiles.map((file) => ({ file, additions: 0, deletions: 0, binary: false, category: categorizeChangedFile(file) }));
                        }
                    }
                }
            } catch (err) {
                if (remoteSha) throw err;
                gitFetchErr = formatExecError(err);
            }
        }

        // 2. Fallback to GitHub REST API when git fetch failed or non-git deployment
        if (!remoteSha) {
            source = 'github-api';
            try {
                let usedHeadFallback = false;
                if (local.commitSha) {
                    try {
                        const cmpUrl = `https://api.github.com/repos/${config.repo}/compare/${encodeURIComponent(local.commitSha)}...${encodeURIComponent(config.branch)}`;
                        const cmp = await this._fetchGitHubJson(cmpUrl, config.proxyId);
                        const cmpCommits = Array.isArray(cmp?.commits) ? cmp.commits : [];
                        const cmpAhead = Math.max(0, Number(cmp?.ahead_by || 0));
                        if (cmpAhead > cmpCommits.length) {
                            // The compare API truncates its commit list (250); the last returned commit is then
                            // NOT the branch head. Resolve the true head explicitly.
                            try {
                                const head = await this._fetchGitHubJson(
                                    `https://api.github.com/repos/${config.repo}/commits/${encodeURIComponent(config.branch)}`,
                                    config.proxyId,
                                );
                                if (head?.sha) remoteSha = String(head.sha);
                            } catch {
                                // fall back to the newest commit returned by compare
                            }
                        }
                        if (!remoteSha) {
                            remoteSha = String(cmpCommits[cmpCommits.length - 1]?.sha || cmp?.base_commit?.sha || local.commitSha);
                        }
                        aheadCount = cmpAhead;
                        localAheadCount = Math.max(0, Number(cmp?.behind_by || 0));
                        commits = cmpCommits
                            .slice(-15)
                            .reverse()
                            .map((c) => ({
                                sha: String(c.sha || ''),
                                shortSha: String(c.sha || '').slice(0, 7),
                                date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
                                author: String(c.commit?.author?.name || c.author?.login || ''),
                                message: String(c.commit?.message || '').split(/\r?\n/)[0],
                            }));
                        const apiFiles = Array.isArray(cmp?.files) ? cmp.files : [];
                        changedFiles = apiFiles.map((f) => String(f.filename || '')).filter(Boolean);
                        changedFileStats = apiFiles
                            .filter((f) => f?.filename)
                            .map((f) => ({
                                file: String(f.filename),
                                additions: Math.max(0, Number(f.additions) || 0),
                                deletions: Math.max(0, Number(f.deletions) || 0),
                                binary: false,
                                category: categorizeChangedFile(f.filename),
                            }));
                    } catch (cmpErr) {
                        if (cmpErr?.httpStatus === 404) {
                            usedHeadFallback = true;
                        } else {
                            throw cmpErr;
                        }
                    }
                }
                if (!local.commitSha || usedHeadFallback) {
                    const headUrl = `https://api.github.com/repos/${config.repo}/commits/${encodeURIComponent(config.branch)}`;
                    const head = await this._fetchGitHubJson(headUrl, config.proxyId);
                    remoteSha = String(head?.sha || '');
                    aheadCount = remoteSha && remoteSha !== local.commitSha ? 1 : 0;
                    if (remoteSha) {
                        commits = [{
                            sha: remoteSha,
                            shortSha: remoteSha.slice(0, 7),
                            date: String(head?.commit?.committer?.date || ''),
                            author: String(head?.commit?.author?.name || ''),
                            message: String(head?.commit?.message || '').split(/\r?\n/)[0],
                        }];
                    }
                }
            } catch (apiErr) {
                throw new Error(`检测 GitHub 更新失败（git: ${redactSensitiveText(gitFetchErr || '不可用')}；API: ${redactSensitiveText(apiErr?.message || String(apiErr))}）`);
            }
        }

        if (!remoteVersion && remoteSha) {
            if (remoteSha === local.commitSha) {
                remoteVersion = localVersion;
            } else if (source === 'github-api') {
                try {
                    const pkgApi = await this._fetchGitHubJson(
                        `https://api.github.com/repos/${config.repo}/contents/package.json?ref=${encodeURIComponent(remoteSha)}`,
                        config.proxyId,
                    );
                    if (pkgApi?.content) {
                        const parsedPkg = JSON.parse(Buffer.from(String(pkgApi.content), 'base64').toString('utf8'));
                        if (parsedPkg?.version) remoteVersion = String(parsedPkg.version).trim();
                    }
                } catch {
                    // optional
                }
            }
        }

        const drift = local.gitAvailable ? await this._trackedDrift(local.commitSha) : {files: [], count: 0};
        const needsRepair = drift.files.length > 0;
        const localFiles = new Set(drift.files);
        changedFiles = [...new Set([...changedFiles, ...drift.files])];
        const stats = new Map(changedFileStats.map(item => [item.file, item]));
        changedFileStats = changedFiles.map(file => ({
            ...(stats.get(file) || { file, category: categorizeChangedFile(file), additions: 0, deletions: 0 }),
            localDrift: localFiles.has(file),
        }));
        const categoryCounts = { frontend: 0, backend: 0, channel: 0, deps: 0, docs: 0 };
        let totalAdditions = 0;
        let totalDeletions = 0;
        for (const item of changedFileStats) {
            if (categoryCounts[item.category] !== undefined) categoryCounts[item.category]++;
            totalAdditions += item.additions || 0;
            totalDeletions += item.deletions || 0;
        }

        const hasUpdate = Boolean(remoteSha && local.commitSha && (needsRepair || (remoteSha !== local.commitSha && (aheadCount > 0 || localAheadCount > 0))));
        const diverged = localAheadCount > 0;
        const updateMode = hasUpdate ? await this._updateMode(changedFiles, drift.files, local.commitSha, remoteSha) : 'up-to-date';
        const now = Date.now();
        const result = {
            checkedAt: now,
            latencyMs: now - startedAt,
            source,
            repo: config.repo,
            branch: config.branch,
            localVersion,
            remoteVersion: remoteVersion || (remoteSha === local.commitSha ? localVersion : ''),
            localSha: local.commitSha,
            localShortSha: local.shortSha,
            remoteSha,
            remoteShortSha: remoteSha.slice(0, 7),
            compareUrl: local.shortSha && remoteSha ? `https://github.com/${config.repo}/compare/${local.shortSha}...${remoteSha.slice(0, 7)}` : '',
            hasUpdate,
            aheadCount,
            localAheadCount,
            diverged,
            updateMode,
            commits,
            changedFilesCount: changedFiles.length,
            changedFiles, changedFileStats,
            needsRepair, driftCount: drift.files.length, checkedFiles: drift.count,
            driftFingerprint: drift.fingerprint,
            categoryCounts,
            totalAdditions,
            totalDeletions,
            canApplyInPlace: local.gitAvailable,
            dirtyFiles: needsRepair ? drift.files : local.dirtyFiles,
        };
        this.lastCheck = result;

        // Optional Webhook notification when background auto-check discovers a new commit (deduped per remoteSha)
        if (opts.silentAuto && hasUpdate && aheadCount > 0 && config.notifyWebhook && this.notifier && this._lastNotifiedSha !== remoteSha) {
            this._lastNotifiedSha = remoteSha;
            const verPair = result.remoteVersion && result.remoteVersion !== localVersion
                ? `v${localVersion} → v${result.remoteVersion}`
                : `${local.shortSha} → ${remoteSha.slice(0, 7)}`;
            void this.notifier.notify({
                event: 'system_update_available',
                level: 'info',
                targetId: `upd-${remoteSha.slice(0, 7)}`,
                title: `发现 GitHub 新版本可热更新 (${verPair})`,
                message: `仓库 ${config.repo}@${config.branch} 领先 ${aheadCount} 个提交（变更 ${changedFiles.length} 个文件，模式：${updateMode}）。最新提交：${commits[0]?.message || '-'}。可前往「系统设置 → 在线更新」一键热更新。`,
                details: { repo: config.repo, branch: config.branch, localVersion, remoteVersion: result.remoteVersion, localShortSha: local.shortSha, remoteShortSha: remoteSha.slice(0, 7), aheadCount, updateMode },
            });
        }
        return result;
    }

    /** Downgrade 'full-deps' to a plain restart when the manifests only changed their version fields. */
    async _refineUpdateMode(mode, fromSha, toSha) {
        if (mode !== 'full-deps' || !fromSha || !toSha) return mode;
        const show = async (sha, file) => {
            const { stdout } = await this._execGit(['show', `${sha}:${file}`], { timeoutMs: 10_000 });
            return stdout;
        };
        try {
            const [p0, p1, l0, l1] = await Promise.all([
                show(fromSha, 'package.json'), show(toSha, 'package.json'),
                show(fromSha, 'package-lock.json'), show(toSha, 'package-lock.json'),
            ]);
            return manifestsDifferBeyondVersion({ pkg: [p0, p1], lock: [l0, l1] }) ? 'full-deps' : 'backend-hot-restart';
        }
        catch {
            // Any read failure (missing file, objects not fetched): stay conservative.
            return mode;
        }
    }

    async _createHotBackup(tag = 'pre-update') {
        if (!this.db || !this.dbPath || this.dbPath === ':memory:') {
            return { skipped: 'in-memory-db' };
        }
        const backupDir = path.join(path.dirname(this.dbPath), 'backups');
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const d = new Date(Date.now() + 8 * 3600_000);
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
        const fileName = `hub-${tag}-${stamp}.db`;
        const target = path.join(backupDir, fileName);
        if (fs.existsSync(target)) {
            fs.rmSync(target, { force: true });
        }
        assertBackupHeadroomOrThrow(this.dbPath, backupDir);
        try {
            await runOnlineSqliteBackup(this.db, target);
        }
        catch (err) {
            try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
            throw new Error(`SQLite 热备失败：${err?.message || err}`);
        }
        try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
        const sizeBytes = fs.statSync(target).size;
        try {
            const preFiles = fs.readdirSync(backupDir)
                .filter((f) => PRE_UPDATE_BAK_RE.test(f))
                .map((f) => ({ name: f, full: path.join(backupDir, f), mtimeMs: fs.statSync(path.join(backupDir, f)).mtimeMs }))
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            for (let i = 5; i < preFiles.length; i++) {
                try { fs.rmSync(preFiles[i].full, { force: true }); } catch { /* ignore */ }
            }
        } catch {
            // ignore prune error
        }
        return { ok: true, fileName, sizeBytes };
    }

    async _installProductionDeps(proxyId) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const env = { ...this._gitEnv, ...this._buildProxyEnvForNpm(proxyId) };
        try {
            await execFileAsync(npmCmd, ['ci', '--omit=dev'], { cwd: this.rootDir, env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
        } catch {
            try {
                await execFileAsync(npmCmd, ['install', '--omit=dev'], { cwd: this.rootDir, env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
            } catch (err2) {
                throw new Error(`npm 依赖安装失败: ${formatExecError(err2)}`);
            }
            // `npm install` may rewrite the tracked lockfile; keep it pristine so the next update is not refused as dirty.
            try { await this._execGit(['checkout', '--', 'package-lock.json'], { timeoutMs: 10_000 }); } catch { /* ignore */ }
        }
    }

    async _verifyUpdatedCode(changedFiles, runFullSmoke = false) {
        const buildScript = path.join(this.rootDir, 'scripts', 'build-server.mjs');
        if (fs.existsSync(buildScript)) {
            try {
                await execFileAsync(process.execPath, [buildScript], { cwd: this.rootDir, env: this._gitEnv, timeout: 25_000 });
                await execFileAsync(process.execPath, [buildScript, '--check'], { cwd: this.rootDir, env: this._gitEnv, timeout: 25_000 });
            } catch (err) {
                throw new Error(`构建校验失败: ${formatExecError(err)}`);
            }
        }
        const jsFiles = changedFiles.filter((f) => JS_SYNTAX_FILE_RE.test(f) && fs.existsSync(path.join(this.rootDir, f)));
        for (const rel of jsFiles) {
            try {
                await execFileAsync(process.execPath, ['--check', path.join(this.rootDir, rel)], { cwd: this.rootDir, timeout: 10_000 });
            } catch (err) {
                throw new Error(`语法校验失败 (${rel}): ${formatExecError(err)}`);
            }
        }
        const distAppPath = path.join(this.rootDir, 'dist', 'app.js');
        if (fs.existsSync(distAppPath)) {
            try {
                await execFileAsync(
                    process.execPath,
                    ['-e', "import('./dist/app.js').then((m) => m.buildApp({ dbPath: ':memory:', disableScheduler: true })).then((a) => a.close())"],
                    { cwd: this.rootDir, env: { ...this._gitEnv, NODE_ENV: 'test' }, timeout: 20_000 }
                );
            } catch (err) {
                throw new Error(`独立启动自检失败: ${formatExecError(err)}`);
            }
        }
        if (runFullSmoke) {
            const smokePath = path.join(this.rootDir, 'scripts', 'smoke-test.mjs');
            if (fs.existsSync(smokePath)) {
                try {
                    await execFileAsync(process.execPath, ['--test', smokePath], {
                        cwd: this.rootDir,
                        env: { ...this._gitEnv, NODE_ENV: 'test' },
                        timeout: 120_000,
                        maxBuffer: 8 * 1024 * 1024,
                    });
                } catch (err) {
                    throw new Error(`Smoke 回归门禁未通过: ${formatExecError(err)}`);
                }
            }
        }
    }

    async _drainInFlight(maxWaitSec, pushStep) {
        const waitMs = Math.max(0, Math.round(Number(maxWaitSec || 0) * 1000));
        if (waitMs <= 0 || !this.router?.listInFlightRequests) return 0;
        const initial = this.router.listInFlightRequests().length;
        if (initial === 0) return 0;
        pushStep('drain', 'running', `检测到 ${initial} 个在途流式请求，等待排空（最多 ${Math.round(waitMs / 1000)}s）...`);
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 400));
            const rem = this.router.listInFlightRequests().length;
            if (rem === 0) {
                pushStep('drain', 'ok', '所有在途请求已自然完成，准备零中断切换');
                return 0;
            }
        }
        const rem = this.router.listInFlightRequests().length;
        pushStep('drain', 'ok', `排空等待结束（剩余 ${rem} 个长流由优雅关闭收尾）`);
        return rem;
    }

    _spawnRestartWatchdog(job, isRollback = false, restoreDepsOnRollback = false, proxyId = null) {
        const watchdog = path.join(this.rootDir, 'scripts', 'update-restart-watchdog.mjs');
        const args = [
            watchdog,
            '--cwd', this.rootDir,
            '--prev-sha', job.previousSha,
            '--target-sha', job.targetSha,
            '--expected-version', job.expectedVersion || '',
            '--port', String(process.env.PORT || 3065),
            '--host', String(process.env.HOST || '127.0.0.1'),
            '--app-name', String(process.env.name || 'channel-proxy-hub'),
            '--parent-pid', String(process.pid),
            '--state-file', this.stateFile,
            '--rollback', isRollback ? 'true' : 'false',
            '--restore-deps', restoreDepsOnRollback ? 'true' : 'false',
        ];
        if (process.env.pm_id !== undefined) {
            args.push('--pm-id', String(process.env.pm_id));
        }
        let logFd = 'ignore';
        try {
            if (this.dbPath && this.dbPath !== ':memory:') {
                fs.mkdirSync(path.dirname(this.watchdogLogFile), { recursive: true });
                logFd = fs.openSync(this.watchdogLogFile, 'a', 0o600);
            }
        } catch {
            logFd = 'ignore';
        }
        try {
            const child = spawn(process.execPath, args, {
                cwd: this.rootDir,
                // The watchdog's rollback `npm ci` must reach the registry the same way the update did.
                // Proxy goes via env only (never argv / log), so it is not visible in `ps` output or the watchdog log.
                env: { ...this._gitEnv, ...(restoreDepsOnRollback ? this._buildProxyEnvForNpm(proxyId) : {}) },
                detached: true,
                stdio: ['ignore', logFd, logFd],
            });
            child.unref();
        } finally {
            if (typeof logFd === 'number') {
                try { fs.closeSync(logFd); } catch { /* ignore */ }
            }
        }
    }

    startUpdate(options = {}) {
        if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'restarting')) {
            const err = new Error('已有更新任务正在执行，请等待当前任务完成');
            err.statusCode = 409;
            throw err;
        }
        if (this._checking) {
            const err = new Error('正在检查更新，请稍候几秒再执行热更新');
            err.statusCode = 409;
            throw err;
        }
        const local = this.getLocalGitInfo();
        if (!local.gitAvailable) {
            const err = new Error('当前部署目录不是 Git 仓库，无法执行在线拉取更新');
            err.statusCode = 400;
            throw err;
        }
        if (local.dirtyFiles.length > 0 && !options.repairFingerprint) {
            const err = new Error(`工作区存在未提交的本地修改 (${local.dirtyFiles.slice(0, 3).join(', ')})，已取消更新防止覆盖`);
            err.statusCode = 409;
            throw err;
        }
        const config = this.getConfig();
        const job = {
            id: `upd-${Date.now().toString(36)}`,
            action: 'update',
            expectedVersion: options.automatic ? options.expectedVersion : null,
            pid: process.pid,
            status: 'running',
            startedAt: Date.now(),
            completedAt: null,
            previousSha: local.commitSha,
            previousShortSha: local.shortSha,
            targetSha: '',
            targetShortSha: '',
            updateMode: null,
            restarted: false,
            reloadWebSuggested: false,
            backupFile: null,
            error: null,
            steps: [],
        };
        this.activeJob = job;
        this._writePersistedState(job);
        const completion = this._executeUpdateJob(job, config, options);
        if (options.automatic) Object.defineProperty(job, 'completion', { value: completion });
        return job;
    }

    async _executeUpdateJob(job, config, options) {
        const pushStep = (name, status, detail) => {
            job.steps.push({ name, status, detail: redactSensitiveText(detail), at: Date.now() });
            this._writePersistedState(job);
        };
        let appliedToWorktree = false;
        let depsInstalled = false;
        try {
            pushStep('fetch', 'running', `正在从 GitHub (${config.repo}@${config.branch}) 拉取最新代码...`);
            const proxyEnv = this._buildProxyEnvForGit(config.proxyId);
            const fetchTarget = options.automatic ? `https://github.com/${DEFAULT_REPO}.git` : this._resolveFetchTarget(config).target;
            try {
                await this._execGit(['fetch', '--quiet', fetchTarget, config.branch], { env: proxyEnv, timeoutMs: 45_000 });
            } catch (err) {
                // Never replay a failed checkout, build, smoke gate or restart.
                if (options.automatic && /timed? ?out|timeout|could not resolve|connection (?:reset|refused)|HTTP (?:429|5\d\d)|error: (?:429|5\d\d)|early EOF|network is unreachable/i.test(err.message)) {
                    const k = 'system_auto_fetch_retries';
                    this.db.transaction(() => {
                        const prev = JSON.parse(this.db.prepare('SELECT value FROM app_meta WHERE key=?').get(k)?.value || '{}');
                        const count = prev.sha === options.targetSha ? Number(prev.count) + 1 : 1;
                        if (count <= 3) {
                            this.db.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)').run(k, JSON.stringify({ sha: options.targetSha, count }));
                            this.db.prepare('DELETE FROM app_meta WHERE key=? AND value=?').run('system_auto_attempt_sha', options.targetSha);
                            this.noteDecision('fetch-retry', `拉取中断，工作区未切换，将复查后重试 (${count}/3)`);
                        }
                    });
                }
                throw err;
            }
            if (options.automatic && this._execGitSync(['rev-parse', 'FETCH_HEAD']) !== options.targetSha)
                throw new Error('远端版本已变化，停止本轮自动安装');

            const targetRef = options.targetSha && VALID_SHA_RE.test(String(options.targetSha))
                ? String(options.targetSha).trim()
                : 'FETCH_HEAD';
            const { stdout: targetSha } = await this._execGit(['rev-parse', targetRef]);
            job.targetSha = targetSha.trim();
            job.targetShortSha = job.targetSha.slice(0, 7);

            const drift = await this._trackedDrift(job.previousSha);
            const repair = drift.files.length > 0;
            if (repair && (options.automatic || options.repairFingerprint !== drift.fingerprint))
                throw new Error('本地文件存在差异，请重新检查并确认修复');
            if (job.targetSha !== this._execGitSync(['rev-parse', 'FETCH_HEAD']))
                throw new Error('远端版本已变化，请重新检查后再对齐');
            if (options.repairFingerprint && options.repairFingerprint !== drift.fingerprint)
                throw new Error('检查后的文件状态发生变化，请重新检查');
            if (job.targetSha === job.previousSha && !repair) {
                job.updateMode = 'up-to-date';
                job.status = 'succeeded';
                job.completedAt = Date.now();
                pushStep('fetch', 'ok', `当前已是最新版本 (${job.targetShortSha})，无需更新`);
                this.activeJob = null;
                return;
            }

            if (!options.forceReset) {
                try {
                    await this._execGit(['merge-base', '--is-ancestor', job.previousSha, job.targetSha], { timeoutMs: 10_000 });
                }
                catch {
                    throw new Error(`目标提交 ${job.targetShortSha} 不是当前版本 ${job.previousShortSha} 的后续提交（可能是旧版本或分叉提交），已拒绝更新；如需切换请使用回滚或强制重置`);
                }
            }
            // --no-renames: a file moved out of src/ must list BOTH paths, otherwise it is misclassified as frontend-only.
            const { stdout: diffOut } = await this._execGit(['diff', '--no-renames', '--name-only', `${job.previousSha}..${job.targetSha}`]);
            const changedFiles = [...new Set([...diffOut.split(/\r?\n/).filter(Boolean), ...drift.files])];
            job.updateMode = await this._updateMode(changedFiles, drift.files, job.previousSha, job.targetSha);
            await this._guardUpdatePaths(job.previousSha, job.targetSha);
            if (options.automatic) {
                const pkg = JSON.parse(this._execGitSync(['show', `${job.targetSha}:package.json`]));
                if (pkg.version !== options.expectedVersion || this._execGitSync(['status', '--porcelain', '--untracked-files=no']))
                    throw new Error('版本或本地状态已变化，停止自动更新');
                if (job.updateMode === 'full-deps' || changedFiles.some(f => f.startsWith('deploy/') || f === 'ecosystem.config.cjs'))
                    throw new Error('依赖或系统服务变更需要手动确认');
                for (const file of ['scripts/smoke-test.mjs', 'scripts/build-server.mjs', 'dist/app.js', 'scripts/update-restart-watchdog.mjs'])
                    this._execGitSync(['cat-file', '-e', `${job.targetSha}:${file}`]);
            }
            pushStep('fetch', 'ok', `同步目标 ${job.targetShortSha}（变更 ${changedFiles.length} 个文件，模式：${job.updateMode}）`);

            // Hot backup only after fetch succeeded and a new commit is about to be applied: a failed fetch or an
            // up-to-date / rejected update no longer leaves a useless pre-update snapshot behind.
            pushStep('backup', 'running', '正在生成 SQLite 更新前一致性热备...');
            const bak = await this._createHotBackup('pre-update');
            job.backupFile = bak?.fileName || null;
            if (options.automatic && !job.backupFile) throw new Error('自动更新要求数据库备份成功');
            pushStep('backup', 'ok', bak?.fileName ? `已备份 ${bak.fileName}` : '内存库模式跳过磁盘热备');

            if (options.automatic && (this.automationState().busy || !this.getConfig().autoInstall)) {
                this.db.prepare('DELETE FROM app_meta WHERE key=? AND value=?').run('system_auto_attempt_sha',job.targetSha);
                this.noteDecision('busy','备份期间出现任务或关闭了自动安装，暂缓应用');
                throw new Error('已暂缓更新，当前工作区未切换');
            }
            const current = this.getLocalGitInfo();
            const fresh = await this._trackedDrift(job.previousSha);
            if (current.commitSha !== job.previousSha || current.branch !== config.branch || fresh.fingerprint !== drift.fingerprint || (current.dirtyFiles.length && !repair))
                throw new Error('备份期间工作区发生变化，请重新检查');
            await this._guardUpdatePaths(job.previousSha, job.targetSha);
            if (repair || options.forceReset) {
                if (repair && (await this._execGit(['ls-files', '-v', '-z'])).stdout.split('\0').some(row => row && !row.startsWith('H ')))
                    throw new Error('索引存在忽略或冲突标记，请先恢复普通 Git 索引');
                const backupRef = `refs/cph-backups/${job.id}`;
                const env = { GIT_AUTHOR_NAME: 'Updater', GIT_AUTHOR_EMAIL: 'updater@localhost', GIT_COMMITTER_NAME: 'Updater', GIT_COMMITTER_EMAIL: 'updater@localhost' };
                const snapshot = repair ? (await this._execGit(['stash', 'create', job.id], {env})).stdout : '';
                if (repair && (!snapshot || (await this._trackedDrift(snapshot, `${snapshot}^2`)).files.length))
                    throw new Error('代码备份未能完整覆盖本地差异，已停止更新');
                await this._execGit(['update-ref', backupRef, snapshot || job.previousSha, '']);
                job.codeBackupRef = backupRef;
                if (snapshot) job.stashSha = snapshot;
                pushStep('backup', 'ok', `本地代码已备份至 ${backupRef}`);
            }
            pushStep('apply', 'running', `正在对齐目标提交 ${job.targetShortSha}...`);
            if (repair || options.forceReset) {
                await this._execGit(['reset', '--hard', job.targetSha], {timeoutMs: 30_000});
            } else {
                await this._execGit(['merge', '--ff-only', '--no-overwrite-ignore', job.targetSha], {timeoutMs: 30_000});
            }
            appliedToWorktree = true;
            const { stdout: headNow } = await this._execGit(['rev-parse', 'HEAD']);
            if (headNow.trim() !== job.targetSha) {
                throw new Error(`应用后 HEAD (${headNow.trim().slice(0, 7)}) 与目标 ${job.targetShortSha} 不一致`);
            }
            pushStep('apply', 'ok', `代码已切换至 ${job.targetShortSha}`);

            if (job.updateMode === 'full-deps') {
                pushStep('deps', 'running', '检测到依赖变更，正在执行 npm ci --omit=dev...');
                // npm ci removes node_modules before installing: mark as touched first so a failed install is restored.
                depsInstalled = true;
                await this._installProductionDeps(config.proxyId);
                pushStep('deps', 'ok', '依赖安装完成');
            }

            const runFullSmoke = options.runSmokeTest !== undefined ? Boolean(options.runSmokeTest) : Boolean(config.runSmokeTest);
            pushStep('verify', 'running', runFullSmoke ? '正在执行语法校验、独立启动自检与完整 Smoke 门禁...' : '正在执行语法校验与独立内存启动自检...');
            await this._verifyUpdatedCode(changedFiles, runFullSmoke);
            const verified = await this._trackedDrift(job.targetSha);
            if (verified.files.length || this._execGitSync(['rev-parse', 'HEAD']) !== job.targetSha)
                throw new Error(`更新后仍与目标提交不一致：${verified.files.slice(0, 3).join(', ')}`);
            pushStep('verify', 'ok', `已逐文件核验 ${verified.count} 个受版本控制的文件，启动自检通过`);

            if (options.automatic && job.updateMode !== 'frontend-only') {
                await this._drainInFlight(config.autoDrainSec, pushStep);
                if (this.automationState().busy || !this.getConfig().autoInstall) {
                    this.noteDecision('busy','校验期间出现新任务，撤回本次切换');
                    throw new Error('后台任务或网关忙碌，不执行自动重启');
                }
            }
            const newLocal = this.getLocalGitInfo();
            this._recordHistory({
                id: job.id,
                action: 'update',
                fromSha: job.previousSha,
                fromShortSha: job.previousShortSha,
                toSha: job.targetSha,
                toShortSha: job.targetShortSha,
                commitMessage: newLocal.commitMessage,
                updateMode: job.updateMode,
                backupFile: job.backupFile,
                codeBackupRef: job.codeBackupRef,
                durationMs: Date.now() - job.startedAt,
                at: Date.now(),
            });
            this.lastCheck = null;

            if (job.updateMode === 'frontend-only') {
                job.restarted = false;
                job.reloadWebSuggested = changedFiles.some((f) => f.startsWith('dist/web/') || f.startsWith('web/'));
                job.status = 'succeeded';
                job.completedAt = Date.now();
                pushStep('live', 'ok', '仅涉及前端/文档变更，已零重启热生效（刷新管理页面即可）');
                this.activeJob = null;
                return;
            }

            const drainSec = options.immediate ? 0 : config.autoDrainSec;
            if (!options.automatic) await this._drainInFlight(drainSec, pushStep);

            job.status = 'restarting';
            job.restarted = true;
            job.reloadWebSuggested = changedFiles.some((f) => f.startsWith('dist/web/'));
            pushStep('watchdog', 'ok', '正在启动独立看门狗执行平滑重启（启动异常将自动回滚）...');
            if (!options._dryRunNoRestart) {
                job.restoreDepsOnRollback = depsInstalled;
                this._writePersistedState(job);
                this._spawnRestartWatchdog(job, false, depsInstalled, config.proxyId);
                this._armRestartGuard(job);
            } else {
                job.status = 'succeeded';
                job.completedAt = Date.now();
                this._writePersistedState(job);
                this.activeJob = null;
            }
        } catch (err) {
            const msg = redactSensitiveText(err?.message || String(err));
            pushStep('error', 'error', msg);
            if (appliedToWorktree && job.previousSha) {
                try {
                    if (options.automatic) {
                        const current = this.getLocalGitInfo();
                        if (current.commitSha !== job.targetSha || current.dirtyFiles.length) throw new Error('检测到额外变更，保留现场，请人工回滚');
                    }
                    pushStep('rollback', 'running', `校验失败，正在自动还原工作区至 ${job.previousShortSha}...`);
                    await this._execGit(['reset', '--hard', job.previousSha], { timeoutMs: 15_000 });
                    const buildScript = path.join(this.rootDir, 'scripts', 'build-server.mjs');
                    if (fs.existsSync(buildScript)) {
                        await execFileAsync(process.execPath, [buildScript], { cwd: this.rootDir, env: this._gitEnv, timeout: 20_000 });
                    }
                    if (depsInstalled) {
                        pushStep('rollback', 'running', '正在还原旧版生产依赖 (npm ci --omit=dev)...');
                        await this._installProductionDeps(config.proxyId);
                    }
                    if (job.stashSha) await this._execGit(['stash', 'apply', '--index', job.stashSha]);
                    if (options.automatic && this.autoDecision?.code === 'busy') {
                        this.db.prepare('DELETE FROM app_meta WHERE key=? AND value=?').run('system_auto_attempt_sha',job.targetSha);
                    }
                    pushStep('rollback', 'ok', `已安全还原至 ${job.previousShortSha}，线上服务未受影响`);
                } catch (rbErr) {
                    pushStep('rollback', 'error', `还原失败: ${redactSensitiveText(rbErr?.message || String(rbErr))}`);
                }
            }
            job.status = 'failed';
            job.error = msg;
            job.completedAt = Date.now();
            this._writePersistedState(job);
            this.activeJob = null;
        }
    }

    startRollback(options = {}) {
        if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'restarting')) {
            const err = new Error('已有更新/回滚任务正在执行');
            err.statusCode = 409;
            throw err;
        }
        const local = this.getLocalGitInfo();
        if (!local.gitAvailable) {
            const err = new Error('当前部署目录不是 Git 仓库，无法回滚');
            err.statusCode = 400;
            throw err;
        }
        let targetSha = String(options.targetSha || '').trim();
        if (!targetSha) {
            const hist = this.getHistory();
            const last = hist.find((h) => h.fromSha && h.fromSha !== local.commitSha);
            targetSha = last?.fromSha || '';
        }
        if (!targetSha || !VALID_SHA_RE.test(targetSha)) {
            const err = new Error('未找到可回滚的历史提交 SHA');
            err.statusCode = 400;
            throw err;
        }
        try {
            const objType = this._execGitSync(['cat-file', '-t', targetSha]);
            if (objType !== 'commit') throw new Error('not a commit');
            targetSha = this._execGitSync(['rev-parse', targetSha]);
        } catch {
            const err = new Error(`目标提交 ${targetSha} 在本地 Git 历史中不存在`);
            err.statusCode = 404;
            throw err;
        }
        if (targetSha === local.commitSha) {
            const err = new Error('当前已处于该版本，无需回滚');
            err.statusCode = 400;
            throw err;
        }

        const config = this.getConfig();
        const job = {
            id: `rb-${Date.now().toString(36)}`,
            action: 'rollback',
            pid: process.pid,
            status: 'running',
            startedAt: Date.now(),
            completedAt: null,
            previousSha: local.commitSha,
            previousShortSha: local.shortSha,
            targetSha,
            targetShortSha: targetSha.slice(0, 7),
            updateMode: 'rollback',
            restarted: false,
            reloadWebSuggested: true,
            backupFile: null,
            error: null,
            steps: [],
        };
        this.activeJob = job;
        this._writePersistedState(job);
        void this._executeRollbackJob(job, config, options);
        return job;
    }

    async _executeRollbackJob(job, config, options) {
        const pushStep = (name, status, detail) => {
            job.steps.push({ name, status, detail: redactSensitiveText(detail), at: Date.now() });
            this._writePersistedState(job);
        };
        try {
            pushStep('backup', 'running', '正在生成回滚前 SQLite 一致性热备...');
            const bak = await this._createHotBackup('pre-rollback');
            job.backupFile = bak?.fileName || null;
            pushStep('backup', 'ok', bak?.fileName ? `已备份 ${bak.fileName}` : '内存库跳过');

            let changedFiles = [];
            try {
                const { stdout } = await this._execGit(['diff', '--no-renames', '--name-only', `${job.previousSha}..${job.targetSha}`]);
                changedFiles = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            } catch {
                changedFiles = [];
            }
            const needsDepsRestore = changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');

            pushStep('reset', 'running', `正在回滚代码至 ${job.targetShortSha}...`);
            await this._execGit(['reset', '--hard', job.targetSha], { timeoutMs: 20_000 });
            const buildScript = path.join(this.rootDir, 'scripts', 'build-server.mjs');
            if (fs.existsSync(buildScript)) {
                await execFileAsync(process.execPath, [buildScript], { cwd: this.rootDir, env: this._gitEnv, timeout: 20_000 });
            }
            if (needsDepsRestore) {
                pushStep('deps', 'running', '检测到依赖差异，正在还原目标版本生产依赖...');
                await this._installProductionDeps(config.proxyId);
                pushStep('deps', 'ok', '依赖已还原');
            }
            pushStep('reset', 'ok', `已切换至历史提交 ${job.targetShortSha}`);

            this._recordHistory({
                id: job.id,
                action: 'rollback',
                fromSha: job.previousSha,
                fromShortSha: job.previousShortSha,
                toSha: job.targetSha,
                toShortSha: job.targetShortSha,
                commitMessage: this.getLocalGitInfo().commitMessage,
                updateMode: 'rollback',
                backupFile: job.backupFile,
                durationMs: Date.now() - job.startedAt,
                at: Date.now(),
            });
            this.lastCheck = null;

            await this._drainInFlight(options.immediate ? 0 : config.autoDrainSec, pushStep);
            job.status = 'restarting';
            job.restarted = true;
            pushStep('watchdog', 'ok', '正在启动独立看门狗重启回滚版本...');
            if (!options._dryRunNoRestart) {
                this._spawnRestartWatchdog(job, true, false);
                this._armRestartGuard(job);
            } else {
                job.status = 'succeeded';
                job.completedAt = Date.now();
                this._writePersistedState(job);
                this.activeJob = null;
            }
        } catch (err) {
            const msg = redactSensitiveText(err?.message || String(err));
            pushStep('error', 'error', msg);
            job.status = 'failed';
            job.error = msg;
            job.completedAt = Date.now();
            this._writePersistedState(job);
            this.activeJob = null;
        }
    }
}
