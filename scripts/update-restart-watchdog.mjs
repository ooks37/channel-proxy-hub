#!/usr/bin/env node
/**
 * Detached restart & health-check watchdog for self-updates.
 * Survives parent Node process exit/restart, confirms the old PID actually exited
 * and /health comes back HTTP 200, and automatically rolls back to --prev-sha
 * (including npm ci --omit=dev when --restore-deps=true) if the new build fails to boot.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--') && i + 1 < argv.length) {
            out[a.slice(2)] = argv[++i];
        }
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
const cwd = path.resolve(args.cwd || process.cwd());
const expectedVersion = String(args['expected-version'] || '');
const prevSha = String(args['prev-sha'] || '').trim();
const targetSha = String(args['target-sha'] || '').trim();
const port = Number(args.port || 3065) || 3065;
const host = String(args.host || '127.0.0.1').trim();
const pmId = args['pm-id'] !== undefined && args['pm-id'] !== '' ? String(args['pm-id']) : '';
const appName = String(args['app-name'] || 'channel-proxy-hub').trim();
const parentPid = Number(args['parent-pid'] || 0) || 0;
const stateFile = path.resolve(args['state-file'] || path.join(cwd, 'data', 'update-state.json'));
const isRollback = args.rollback === 'true';
const restoreDeps = args['restore-deps'] === 'true';
const healthTimeoutMs = Math.max(3_000, Math.min(90_000, Number(args['health-timeout-ms'] || 30_000) || 30_000));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => {
    try {
        console.log(`[watchdog ${new Date().toISOString()}] ${msg}`);
    } catch {
        // ignore closed stdio
    }
};

function isPidAlive(pid) {
    if (!pid || pid <= 1) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

function readState() {
    try {
        return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
        return { steps: [] };
    }
}

function writeState(patch) {
    try {
        const prev = readState();
        const next = { ...prev, ...patch, updatedAt: Date.now() };
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(stateFile, 0o600); } catch { /* ignore */ }
    } catch {
        // ignore write errors
    }
}

function appendStep(name, status, detail = '') {
    log(`${name} [${status}]: ${detail}`);
    const st = readState();
    const steps = Array.isArray(st.steps) ? [...st.steps] : [];
    steps.push({ name, status, detail, at: Date.now() });
    writeState({ steps });
}

function resolvePm2Binary() {
    const sibling = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'pm2.cmd' : 'pm2');
    if (fs.existsSync(sibling)) return sibling;
    return process.platform === 'win32' ? 'pm2.cmd' : 'pm2';
}

function triggerProcessRestart() {
    const env = { ...process.env, HOME: process.env.HOME || '/root' };
    // 1. Prefer PM2 restart when running under PM2
    if (pmId !== '') {
        const pm2Bin = resolvePm2Binary();
        try {
            execFileSync(pm2Bin, ['restart', pmId], { cwd, env, timeout: 35_000, stdio: 'pipe' });
            return `pm2 restart ${pmId}`;
        } catch (err1) {
            log(`pm2 restart ${pmId} failed: ${err1?.message || err1}`);
            try {
                execFileSync(pm2Bin, ['restart', appName], { cwd, env, timeout: 35_000, stdio: 'pipe' });
                return `pm2 restart ${appName}`;
            } catch (err2) {
                log(`pm2 restart ${appName} failed: ${err2?.message || err2}`);
                // fall through to signal
            }
        }
    }
    // 2. Non-PM2 (systemd / Docker restart: unless-stopped): send SIGTERM to parent
    if (parentPid > 1 && isPidAlive(parentPid)) {
        try {
            process.kill(parentPid, 'SIGTERM');
            return `kill -TERM ${parentPid}`;
        } catch {
            // already exited
        }
    }
    return 'signal-noop';
}

// A process reporting a different commit is not the version we restarted into (HEAD moved, stale build...).
// Builds without a `commit` field, or an unknown expected SHA, are accepted for backward compatibility.
let lastCommitMismatch = '';
function commitMatches(reported, expected) {
    const exp = String(expected || '').trim().toLowerCase();
    const got = String(reported || '').trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(exp) || !/^[0-9a-f]{7,40}$/.test(got)) return true;
    return got.startsWith(exp) || exp.startsWith(got);
}

async function waitForHealth(timeoutMs = healthTimeoutMs, requireOldPidGone = true, expectedSha = '') {
    lastCommitMismatch = '';
    const checkHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const url = `http://${checkHost}:${port}/health`;
    const deadline = Date.now() + timeoutMs;
    await sleep(900);
    while (Date.now() < deadline) {
        // Prevent false positive from the OLD process still draining before exit
        if (requireOldPidGone && parentPid > 1 && isPidAlive(parentPid)) {
            await sleep(500);
            continue;
        }
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
            if (res.ok) {
                const json = await res.json().catch(() => null);
                if (json && json.ok && json.ready !== false) {
                    const strict = expectedVersion && expectedSha === targetSha;
                    const matches = strict ? json.service === 'zyapi' && json.version === expectedVersion &&
                        json.commit === targetSha && Number(json.channels) > 0 : commitMatches(json.commit, expectedSha);
                    if (matches) return true;
                    lastCommitMismatch = String(json.commit).slice(0, 12);
                }
            }
        } catch {
            // still restarting
        }
        await sleep(600);
    }
    return false;
}

// Escape the hub's process tree. PM2 treekill walks children by ppid, so a watchdog that is still the hub's
// child gets killed by the very `pm2 restart` it issues, and health-check/auto-rollback never run.
// Re-spawn detached and exit immediately: the real watchdog is reparented to init.
if (args.daemonized !== 'true' && process.env.CPH_WATCHDOG_NO_FORK !== '1') {
    const child = spawn(process.execPath, [...process.argv.slice(1), '--daemonized', 'true'], {
        cwd,
        env: process.env,
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.unref();
    process.exit(0);
}

(async () => {
    // Allow parent HTTP response to flush cleanly to admin UI first
    await sleep(450);

    appendStep('restart', 'running', '正在触发服务平滑重启...');
    const method = triggerProcessRestart();
    if (method === 'signal-noop' && parentPid > 1 && isPidAlive(parentPid)) {
        // Nothing restarted the hub: fail fast so the still-running old process releases the job lock.
        appendStep('restart', 'error', '未能触发服务重启（pm2 不可用且无法向父进程发送 SIGTERM）');
        writeState({ status: 'failed', healthOk: false, restarted: false, completedAt: Date.now(), error: '看门狗未能触发服务重启，请手动重启服务' });
        process.exit(1);
    }
    appendStep('restart', 'ok', `已执行重启 (${method})，等待新进程上线并探活 /health...`);

    const healthy = await waitForHealth(healthTimeoutMs, parentPid > 1, targetSha);
    if (healthy) {
        appendStep('health', 'ok', '新版本 /health 探活通过，热更新已完成');
        writeState({
            status: 'succeeded',
            healthOk: true,
            restarted: true,
            completedAt: Date.now(),
            error: null,
        });
        process.exit(0);
    }

    // Health check failed -> automatic rollback if possible
    const secLabel = Math.round(healthTimeoutMs / 1000);
    appendStep('health', 'error', lastCommitMismatch
        ? `新版本 ${secLabel} 秒内未通过 /health 探活（服务报告的 commit ${lastCommitMismatch} 与目标 ${targetSha.slice(0, 7)} 不一致）`
        : `新版本 ${secLabel} 秒内未通过 /health 探活`);
    if (!isRollback && prevSha && /^[0-9a-f]{7,40}$/i.test(prevSha)) {
        try {
            const env = { ...process.env, HOME: process.env.HOME || '/root' };
            appendStep('auto_rollback', 'running', `正在自动回滚至 ${prevSha.slice(0, 7)}...`);
            execFileSync('git', ['reset', '--hard', prevSha], { cwd, env, timeout: 15_000, stdio: 'pipe' });
            const buildScript = path.join(cwd, 'scripts', 'build-server.mjs');
            if (fs.existsSync(buildScript)) {
                execFileSync(process.execPath, [buildScript], { cwd, env, timeout: 20_000, stdio: 'pipe' });
            }
            if (restoreDeps) {
                const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
                appendStep('auto_rollback', 'running', '正在还原旧版生产依赖 (npm ci --omit=dev)...');
                try {
                    execFileSync(npmCmd, ['ci', '--omit=dev'], { cwd, env, timeout: 180_000, stdio: 'pipe' });
                } catch {
                    execFileSync(npmCmd, ['install', '--omit=dev'], { cwd, env, timeout: 180_000, stdio: 'pipe' });
                    try { execFileSync('git', ['checkout', '--', 'package-lock.json'], { cwd, env, timeout: 10_000, stdio: 'pipe' }); } catch { /* ignore */ }
                }
            }
            const { stashSha, codeBackupRef } = readState();
            if (stashSha && /^[0-9a-f]{40}$/.test(stashSha) && /^refs\/cph-backups\/upd-[a-z0-9]+$/.test(codeBackupRef)) {
                const saved = execFileSync('git', ['rev-parse', codeBackupRef], {cwd, env, encoding:'utf8'}).trim();
                if (saved === stashSha) execFileSync('git', ['stash', 'apply', '--index', saved], {cwd, env, timeout: 15000, stdio:'pipe'});
            }
            const rbMethod = triggerProcessRestart();
            const recovered = await waitForHealth(healthTimeoutMs, false, prevSha);
            appendStep('auto_rollback', recovered ? 'ok' : 'error', recovered
                ? `已自动回滚至 ${prevSha.slice(0, 7)} 并恢复服务 (${rbMethod})`
                : `已回滚至 ${prevSha.slice(0, 7)}，但探活未确认，请检查 pm2 logs`);
            writeState({
                status: 'rolled_back',
                healthOk: recovered,
                restarted: true,
                completedAt: Date.now(),
                error: `版本 ${targetSha.slice(0, 7)} 启动探活超时，已自动回滚至 ${prevSha.slice(0, 7)}`,
            });
            process.exit(recovered ? 0 : 1);
        } catch (rbErr) {
            appendStep('auto_rollback', 'error', `自动回滚失败: ${rbErr?.message || String(rbErr)}`);
        }
    }

    writeState({
        status: 'failed',
        healthOk: false,
        completedAt: Date.now(),
        error: `版本 ${targetSha.slice(0, 7)} 重启探活失败，请查看 pm2 logs 或 data/update-watchdog.log`,
    });
    process.exit(1);
})();
