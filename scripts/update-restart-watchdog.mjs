#!/usr/bin/env node
/**
 * Detached restart & health-check watchdog for self-updates.
 * Survives parent Node process exit/restart, verifies /health comes back HTTP 200,
 * and automatically rolls back to --prev-sha if the new build fails to boot.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
const prevSha = String(args['prev-sha'] || '').trim();
const targetSha = String(args['target-sha'] || '').trim();
const port = Number(args.port || 3065) || 3065;
const host = String(args.host || '127.0.0.1').trim();
const pmId = args['pm-id'] !== undefined && args['pm-id'] !== '' ? String(args['pm-id']) : '';
const appName = String(args['app-name'] || 'channel-proxy-hub').trim();
const parentPid = Number(args['parent-pid'] || 0) || 0;
const stateFile = path.resolve(args['state-file'] || path.join(cwd, 'data', 'update-state.json'));
const isRollback = args.rollback === 'true';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
        fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
    } catch {
        // ignore write errors
    }
}

function appendStep(name, status, detail = '') {
    const st = readState();
    const steps = Array.isArray(st.steps) ? [...st.steps] : [];
    steps.push({ name, status, detail, at: Date.now() });
    writeState({ steps });
}

function triggerProcessRestart() {
    const env = { ...process.env, HOME: process.env.HOME || '/root' };
    // 1. Prefer PM2 restart when running under PM2
    if (pmId !== '') {
        try {
            execFileSync('pm2', ['restart', pmId], { cwd, env, timeout: 20_000, stdio: 'pipe' });
            return `pm2 restart ${pmId}`;
        } catch {
            try {
                execFileSync('pm2', ['restart', appName], { cwd, env, timeout: 20_000, stdio: 'pipe' });
                return `pm2 restart ${appName}`;
            } catch {
                // fall through to signal
            }
        }
    }
    // 2. Non-PM2 (systemd / Docker restart: unless-stopped): send SIGTERM to parent
    if (parentPid > 1) {
        try {
            process.kill(parentPid, 'SIGTERM');
            return `kill -TERM ${parentPid}`;
        } catch {
            // already exited
        }
    }
    return 'signal-noop';
}

async function waitForHealth(timeoutMs = 25_000) {
    const checkHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const url = `http://${checkHost}:${port}/health`;
    const deadline = Date.now() + timeoutMs;
    await sleep(1200);
    while (Date.now() < deadline) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
            if (res.ok) {
                const json = await res.json().catch(() => null);
                if (json && json.ok) return true;
            }
        } catch {
            // still restarting
        }
        await sleep(700);
    }
    return false;
}

(async () => {
    // Allow parent HTTP response to flush cleanly to admin UI first
    await sleep(450);

    appendStep('restart', 'running', '正在触发服务平滑重启...');
    const method = triggerProcessRestart();
    appendStep('restart', 'ok', `已执行重启 (${method})，等待 /health 就绪...`);

    const healthy = await waitForHealth(25_000);
    if (healthy) {
        appendStep('health', 'ok', '新版本 /health 探活通过，更新已完成');
        writeState({
            status: 'succeeded',
            healthOk: true,
            restarted: true,
            completedAt: Date.now(),
            error: null,
        });
        process.exit(0);
    }

    // Health check failed after 25s -> automatic rollback if possible
    appendStep('health', 'error', '新版本 25 秒内未通过 /health 探活');
    if (!isRollback && prevSha && /^[0-9a-f]{7,40}$/i.test(prevSha)) {
        try {
            const env = { ...process.env, HOME: process.env.HOME || '/root' };
            appendStep('auto_rollback', 'running', `正在自动回滚至 ${prevSha.slice(0, 7)}...`);
            execFileSync('git', ['reset', '--hard', prevSha], { cwd, env, timeout: 15_000, stdio: 'pipe' });
            const buildScript = path.join(cwd, 'scripts', 'build-server.mjs');
            if (fs.existsSync(buildScript)) {
                execFileSync(process.execPath, [buildScript], { cwd, env, timeout: 15_000, stdio: 'pipe' });
            }
            const rbMethod = triggerProcessRestart();
            const recovered = await waitForHealth(25_000);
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
        error: '服务重启后健康检查超时，请检查 pm2 logs',
    });
    process.exit(1);
})();
