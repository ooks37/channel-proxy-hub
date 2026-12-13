import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

const FRONTEND_ONLY_PREFIXES = ['dist/web/', 'web/', 'docs/', '.github/', 'tests/'];
const FRONTEND_ONLY_EXACT = new Set(['README.md', '.gitignore', 'tsconfig.json', 'vitest.config.ts']);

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
    // Matches https://github.com/owner/repo(.git) or git@github.com:owner/repo(.git) or git@github-cph:owner/repo.git
    const m = s.match(/(?:github[^/:]*[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
    if (m && isValidGitHubRepo(m[1])) {
        return m[1];
    }
    return null;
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
        this.proxyRepo = deps.proxyRepo || null;
        this.transport = deps.transport || null;
        this.stateFile = path.join(this.rootDir, 'data', 'update-state.json');
        this.watchdogLogFile = path.join(this.rootDir, 'data', 'update-watchdog.log');
        this.activeJob = null;
        this.lastCheck = null;
        this._gitEnv = { ...process.env, HOME: process.env.HOME || '/root', GIT_TERMINAL_PROMPT: '0' };
    }

    _execGitSync(args, timeoutMs = 8_000) {
        return execFileSync('git', args, {
            cwd: this.rootDir,
            env: this._gitEnv,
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
            return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
        } catch (err) {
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
            runSmokeTest: false,
        };
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(CONFIG_META_KEY);
            if (row?.value) {
                const parsed = JSON.parse(row.value);
                if (parsed && typeof parsed === 'object') {
                    if (typeof parsed.repo === 'string' && isValidGitHubRepo(parsed.repo.trim())) base.repo = parsed.repo.trim();
                    if (typeof parsed.branch === 'string' && isValidGitBranch(parsed.branch.trim())) base.branch = parsed.branch.trim();
                    if (typeof parsed.remote === 'string' && VALID_REMOTE_RE.test(parsed.remote.trim())) base.remote = parsed.remote.trim();
                    if (parsed.proxyId === null || (typeof parsed.proxyId === 'string' && parsed.proxyId.trim())) {
                        base.proxyId = parsed.proxyId ? parsed.proxyId.trim() : null;
                    }
                    if (parsed.autoDrainSec != null && Number.isFinite(Number(parsed.autoDrainSec))) {
                        base.autoDrainSec = Math.max(0, Math.min(60, Math.round(Number(parsed.autoDrainSec))));
                    }
                    if (parsed.runSmokeTest !== undefined) {
                        base.runSmokeTest = Boolean(parsed.runSmokeTest);
                    }
                }
            }
        } catch {
            // ignore corrupt meta
        }
        return base;
    }

    updateConfig(patch = {}) {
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
        this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_META_KEY, JSON.stringify(next));
        this.lastCheck = null;
        return next;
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
            const next = [entry, ...prev].slice(0, 15);
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(HISTORY_META_KEY, JSON.stringify(next));
        } catch {
            // ignore
        }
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
                dirtyFiles = [];
            }
            return { gitAvailable: true, commitSha, shortSha, commitMessage, commitDate, branch, dirtyFiles };
        } catch (err) {
            return { gitAvailable: false, commitSha: '', shortSha: '', commitMessage: '', commitDate: '', branch: '', dirtyFiles: [], error: formatExecError(err) };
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
                return { target: httpsUrl, isDirectHttps: true };
            }
            if (config.proxyId && !/^https?:\/\//i.test(remoteUrl)) {
                return { target: httpsUrl, isDirectHttps: true };
            }
            return { target: config.remote, isDirectHttps: /^https?:\/\//i.test(remoteUrl) };
        } catch {
            return { target: httpsUrl, isDirectHttps: true };
        }
    }

    getRecentLocalCommits(limit = 6) {
        try {
            const gitDir = path.join(this.rootDir, '.git');
            if (!fs.existsSync(gitDir)) return [];
            const raw = this._execGitSync(['log', '-n', String(Math.max(1, Math.min(15, Number(limit) || 6))), '--format=%H\t%h\t%cI\t%an\t%s']);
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

    getStatus() {
        const local = this.getLocalGitInfo();
        const config = this.getConfig();
        let persisted = this._readPersistedState();
        // Only promote restarting -> succeeded when a NEW process (different pid) booted on targetSha
        if (!this.activeJob && persisted && persisted.status === 'restarting') {
            const isNewProcess = !persisted.pid || Number(persisted.pid) !== process.pid;
            if (isNewProcess && local.commitSha && persisted.targetSha && local.commitSha === persisted.targetSha) {
                persisted = {
                    ...persisted,
                    status: 'succeeded',
                    healthOk: true,
                    completedAt: persisted.completedAt || Date.now(),
                    error: null,
                };
            } else if (Date.now() - Number(persisted.startedAt || 0) > 75_000) {
                persisted = {
                    ...persisted,
                    status: 'failed',
                    completedAt: persisted.completedAt || Date.now(),
                    error: persisted.error || '重启状态超时，请查看当前版本或 data/update-watchdog.log',
                };
            }
        }
        const inFlightCount = this.router?.listInFlightRequests?.()?.length ?? 0;
        const pm2Managed = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
        let pkgVersion = '1.0.0';
        try {
            pkgVersion = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf8')).version || '1.0.0';
        } catch {
            // ignore
        }
        return {
            ok: true,
            pkgVersion,
            webBundleVersion: this.getWebBundleVersion(),
            nodeVersion: process.version,
            uptimeSec: Math.round(process.uptime()),
            pm2Managed,
            inFlightCount,
            local,
            recentCommits: this.getRecentLocalCommits(6),
            config,
            lastCheck: this.lastCheck,
            activeJob: this.activeJob,
            lastJob: this.activeJob || persisted,
            history: this.getHistory(),
        };
    }

    _buildProxyEnvForGit(proxyId) {
        if (!proxyId || !this.proxyRepo) return {};
        const px = this.proxyRepo.getById(proxyId);
        if (!px || !px.url) return {};
        // Bypass system/global git insteadOf mirrors (e.g. ghfast.top) when explicitly routing through an outbound proxy
        return {
            HTTPS_PROXY: px.url,
            https_proxy: px.url,
            HTTP_PROXY: px.url,
            http_proxy: px.url,
            ALL_PROXY: px.url,
            all_proxy: px.url,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
        };
    }

    _buildProxyEnvForNpm(proxyId) {
        if (!proxyId || !this.proxyRepo) return {};
        const px = this.proxyRepo.getById(proxyId);
        if (!px || !px.url) return {};
        // npm's fetch stack prefers socks5:// over socks5h://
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

    async checkForUpdates() {
        const config = this.getConfig();
        const local = this.getLocalGitInfo();
        const now = Date.now();
        let source = 'git';
        let remoteSha = '';
        let aheadCount = 0;
        let localAheadCount = 0;
        let commits = [];
        let changedFiles = [];
        let gitFetchErr = null;

        // 1. Prefer native git fetch when inside a git repo (no GitHub API rate limit, exact file diff)
        if (local.gitAvailable) {
            try {
                const proxyEnv = this._buildProxyEnvForGit(config.proxyId);
                const { target: fetchTarget } = this._resolveFetchTarget(config);
                await this._execGit(['fetch', '--quiet', fetchTarget, config.branch], { env: proxyEnv, timeoutMs: 30_000 });
                const ref = 'FETCH_HEAD';
                const { stdout: shaOut } = await this._execGit(['rev-parse', ref]);
                remoteSha = shaOut.trim();
                if (remoteSha && local.commitSha && remoteSha !== local.commitSha) {
                    const { stdout: countOut } = await this._execGit(['rev-list', '--count', `${local.commitSha}..${ref}`]);
                    aheadCount = Math.max(0, Number(countOut.trim()) || 0);
                    try {
                        const { stdout: localAheadOut } = await this._execGit(['rev-list', '--count', `${ref}..${local.commitSha}`]);
                        localAheadCount = Math.max(0, Number(localAheadOut.trim()) || 0);
                    } catch {
                        localAheadCount = 0;
                    }
                    if (aheadCount > 0) {
                        const { stdout: logOut } = await this._execGit(['log', `${local.commitSha}..${ref}`, '-n', '15', '--format=%H\t%h\t%cI\t%an\t%s']);
                        commits = logOut
                            .split(/\r?\n/)
                            .filter(Boolean)
                            .map((line) => {
                                const [sha, shortSha, date, author, ...msgParts] = line.split('\t');
                                return { sha, shortSha, date, author, message: msgParts.join('\t') };
                            });
                        const { stdout: diffOut } = await this._execGit(['diff', '--name-only', `${local.commitSha}..${ref}`]);
                        changedFiles = diffOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
                    }
                }
            } catch (err) {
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
                        remoteSha = String(cmp?.commits?.[cmp.commits.length - 1]?.sha || cmp?.base_commit?.sha || local.commitSha);
                        aheadCount = Math.max(0, Number(cmp?.ahead_by || 0));
                        localAheadCount = Math.max(0, Number(cmp?.behind_by || 0));
                        commits = (Array.isArray(cmp?.commits) ? cmp.commits : [])
                            .slice(-15)
                            .reverse()
                            .map((c) => ({
                                sha: String(c.sha || ''),
                                shortSha: String(c.sha || '').slice(0, 7),
                                date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
                                author: String(c.commit?.author?.name || c.author?.login || ''),
                                message: String(c.commit?.message || '').split(/\r?\n/)[0],
                            }));
                        changedFiles = (Array.isArray(cmp?.files) ? cmp.files : []).map((f) => String(f.filename || '')).filter(Boolean);
                    } catch (cmpErr) {
                        // Local commit not yet on GitHub (HTTP 404) -> fall back to branch head commit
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

        const hasUpdate = Boolean(remoteSha && local.commitSha && remoteSha !== local.commitSha && aheadCount > 0);
        const diverged = Boolean(aheadCount > 0 && localAheadCount > 0);
        const updateMode = hasUpdate ? classifyUpdateMode(changedFiles) : 'up-to-date';
        const result = {
            checkedAt: now,
            source,
            repo: config.repo,
            branch: config.branch,
            localSha: local.commitSha,
            localShortSha: local.shortSha,
            remoteSha,
            remoteShortSha: remoteSha.slice(0, 7),
            hasUpdate,
            aheadCount,
            localAheadCount,
            diverged,
            updateMode,
            commits,
            changedFilesCount: changedFiles.length,
            changedFiles: changedFiles.slice(0, 60),
            canApplyInPlace: local.gitAvailable,
            dirtyFiles: local.dirtyFiles,
        };
        this.lastCheck = result;
        return result;
    }

    _createHotBackup(tag = 'pre-update') {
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
        const escaped = target.replace(/'/g, "''");
        this.db.exec(`VACUUM INTO '${escaped}'`);
        try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
        const sizeBytes = fs.statSync(target).size;
        // Retain at most the newest 5 pre-update / pre-rollback snapshots to prevent disk bloat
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
        // Syntax check every changed .js / .mjs / .cjs file
        const jsFiles = changedFiles.filter((f) => JS_SYNTAX_FILE_RE.test(f) && fs.existsSync(path.join(this.rootDir, f)));
        for (const rel of jsFiles) {
            try {
                await execFileAsync(process.execPath, ['--check', path.join(this.rootDir, rel)], { cwd: this.rootDir, timeout: 10_000 });
            } catch (err) {
                throw new Error(`语法校验失败 (${rel}): ${formatExecError(err)}`);
            }
        }
        // Fast isolated boot dry-run in child process (catches broken imports / startup exceptions before restarting live process!)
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

    _spawnRestartWatchdog(job, isRollback = false, restoreDepsOnRollback = false) {
        const watchdog = path.join(this.rootDir, 'scripts', 'update-restart-watchdog.mjs');
        const args = [
            watchdog,
            '--cwd', this.rootDir,
            '--prev-sha', job.previousSha,
            '--target-sha', job.targetSha,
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
                logFd = fs.openSync(this.watchdogLogFile, 'w', 0o600);
            }
        } catch {
            logFd = 'ignore';
        }
        try {
            const child = spawn(process.execPath, args, {
                cwd: this.rootDir,
                env: this._gitEnv,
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
        const local = this.getLocalGitInfo();
        if (!local.gitAvailable) {
            const err = new Error('当前部署目录不是 Git 仓库，无法执行在线拉取更新');
            err.statusCode = 400;
            throw err;
        }
        if (local.dirtyFiles.length > 0 && !options.allowDirty) {
            const err = new Error(`工作区存在未提交的本地修改 (${local.dirtyFiles.slice(0, 3).join(', ')})，已取消更新防止覆盖`);
            err.statusCode = 409;
            throw err;
        }
        const config = this.getConfig();
        const job = {
            id: `upd-${Date.now().toString(36)}`,
            action: 'update',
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
        void this._executeUpdateJob(job, config, options);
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
            pushStep('backup', 'running', '正在生成 SQLite 更新前一致性热备...');
            const bak = this._createHotBackup('pre-update');
            job.backupFile = bak?.fileName || null;
            pushStep('backup', 'ok', bak?.fileName ? `已备份 ${bak.fileName}` : '内存库模式跳过磁盘热备');

            pushStep('fetch', 'running', `正在从 GitHub (${config.repo}@${config.branch}) 拉取最新代码...`);
            const proxyEnv = this._buildProxyEnvForGit(config.proxyId);
            const { target: fetchTarget } = this._resolveFetchTarget(config);
            await this._execGit(['fetch', '--quiet', fetchTarget, config.branch], { env: proxyEnv, timeoutMs: 45_000 });

            const targetRef = options.targetSha && VALID_SHA_RE.test(String(options.targetSha))
                ? String(options.targetSha).trim()
                : 'FETCH_HEAD';
            const { stdout: targetSha } = await this._execGit(['rev-parse', targetRef]);
            job.targetSha = targetSha.trim();
            job.targetShortSha = job.targetSha.slice(0, 7);

            if (job.targetSha === job.previousSha) {
                job.updateMode = 'up-to-date';
                job.status = 'succeeded';
                job.completedAt = Date.now();
                pushStep('fetch', 'ok', `当前已是最新版本 (${job.targetShortSha})，无需更新`);
                this.activeJob = null;
                return;
            }

            const { stdout: diffOut } = await this._execGit(['diff', '--name-only', `${job.previousSha}..${job.targetSha}`]);
            const changedFiles = diffOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            job.updateMode = classifyUpdateMode(changedFiles);
            pushStep('fetch', 'ok', `发现新版本 ${job.targetShortSha}（变更 ${changedFiles.length} 个文件，模式：${job.updateMode}）`);

            pushStep('apply', 'running', `正在应用提交 ${job.targetShortSha}...`);
            try {
                await this._execGit(['merge', '--ff-only', job.targetSha], { timeoutMs: 20_000 });
            } catch (ffErr) {
                if (options.forceReset) {
                    await this._execGit(['reset', '--hard', job.targetSha], { timeoutMs: 20_000 });
                } else {
                    throw new Error(`无法 fast-forward 合并（本地分支与远端分叉）：${redactSensitiveText(ffErr?.message || String(ffErr))}`);
                }
            }
            appliedToWorktree = true;
            pushStep('apply', 'ok', `代码已切换至 ${job.targetShortSha}`);

            if (job.updateMode === 'full-deps') {
                pushStep('deps', 'running', '检测到依赖变更，正在执行 npm ci --omit=dev...');
                await this._installProductionDeps(config.proxyId);
                depsInstalled = true;
                pushStep('deps', 'ok', '依赖安装完成');
            }

            const runFullSmoke = options.runSmokeTest !== undefined ? Boolean(options.runSmokeTest) : Boolean(config.runSmokeTest);
            pushStep('verify', 'running', runFullSmoke ? '正在执行语法校验、独立启动自检与完整 Smoke 门禁...' : '正在执行语法校验与独立内存启动自检...');
            await this._verifyUpdatedCode(changedFiles, runFullSmoke);
            pushStep('verify', 'ok', '代码校验与启动自检全部通过');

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
                at: Date.now(),
            });
            this.lastCheck = null;

            // Frontend-only / docs-only: true ZERO-RESTART hot reload!
            if (job.updateMode === 'frontend-only') {
                job.restarted = false;
                job.reloadWebSuggested = changedFiles.some((f) => f.startsWith('dist/web/') || f.startsWith('web/'));
                job.status = 'succeeded';
                job.completedAt = Date.now();
                pushStep('live', 'ok', '仅涉及前端/文档变更，已零重启热生效（刷新管理页面即可）');
                this.activeJob = null;
                return;
            }

            // Backend update: drain in-flight streams -> spawn detached restart & health-check watchdog
            const drainSec = options.immediate ? 0 : config.autoDrainSec;
            await this._drainInFlight(drainSec, pushStep);

            job.status = 'restarting';
            job.restarted = true;
            job.reloadWebSuggested = changedFiles.some((f) => f.startsWith('dist/web/'));
            pushStep('watchdog', 'ok', '正在启动独立看门狗执行平滑重启（启动异常将自动回滚）...');
            if (!options._dryRunNoRestart) {
                this._spawnRestartWatchdog(job, false, depsInstalled);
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
            const bak = this._createHotBackup('pre-rollback');
            job.backupFile = bak?.fileName || null;
            pushStep('backup', 'ok', bak?.fileName ? `已备份 ${bak.fileName}` : '内存库跳过');

            let changedFiles = [];
            try {
                const { stdout } = await this._execGit(['diff', '--name-only', `${job.previousSha}..${job.targetSha}`]);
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
                at: Date.now(),
            });
            this.lastCheck = null;

            await this._drainInFlight(options.immediate ? 0 : config.autoDrainSec, pushStep);
            job.status = 'restarting';
            job.restarted = true;
            pushStep('watchdog', 'ok', '正在启动独立看门狗重启回滚版本...');
            if (!options._dryRunNoRestart) {
                this._spawnRestartWatchdog(job, true, false);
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
