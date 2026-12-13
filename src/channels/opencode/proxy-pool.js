import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertSafeProxyHost } from '../../core/egress/ssrf-guard.js';
import { normalizeFlexibleProxyLine } from '../../db/repos/proxy-repo.js';
import { openCodeV1ModelUserAgent } from './index.js';

const execFileAsync = promisify(execFile);

let journalCache = { ts: 0, byHost: new Map(), hops: [] };
let journalRefreshInFlight = null;
function parseOpenCodeJournalLines(raw, globalByHostPort) {
    const byHost = new Map();
    const hops = [];
    const lines = String(raw || '').split('\n');
    const reqModelMap = new Map();
    const parsedLines = [];
    for (const line of lines) {
        if (!line || line[0] !== '{')
            continue;
        if (!line.includes('"proxy"') && !line.includes('"request_complete"') && !line.includes('"request_routed"'))
            continue;
        try {
            const obj = JSON.parse(line);
            if (obj.request_id && obj.model) {
                reqModelMap.set(String(obj.request_id), String(obj.model));
            }
            parsedLines.push(obj);
        }
        catch {
            continue;
        }
    }
    for (const obj of parsedLines) {
        const ev = String(obj.event || '');
        if (ev !== 'anonymous_attempt_succeeded' && ev !== 'anonymous_attempt_response_failed' && ev !== 'attempt_succeeded' && ev !== 'attempt_rejected') {
            continue;
        }
        const hostPort = normalizeJournalProxyHostPort(obj.proxy);
        const status = Number(obj.status || 0);
        const ok = status >= 200 && status < 300;
        const durationMs = Number(obj.duration_ms || 0);
        const time = obj.time || null;
        const model = String(obj.model || (obj.request_id ? reqModelMap.get(String(obj.request_id)) : '') || '');
        const attempt = Number(obj.attempt || 1);
        const prev = byHost.get(hostPort) || { okCount: 0, failCount: 0, lastStatus: null, lastLatencyMs: null, lastUsedAt: null, lastModel: '' };
        if (ok)
            prev.okCount += 1;
        else
            prev.failCount += 1;
        prev.lastStatus = status || prev.lastStatus;
        prev.lastLatencyMs = durationMs || prev.lastLatencyMs;
        prev.lastUsedAt = time || prev.lastUsedAt;
        prev.lastModel = model || prev.lastModel;
        byHost.set(hostPort, prev);
        const matched = hostPort === 'direct' ? null : globalByHostPort.get(hostPort);
        hops.push({
            time,
            model,
            hostPort,
            label: hostPort === 'direct' ? '本机直连 (direct)' : (matched?.label || hostPort),
            proxyDisplay: hostPort === 'direct' ? 'direct' : String(obj.proxy || hostPort).replace(/\/\/[^/@]+@/, '//***@'),
            status,
            ok,
            attempt,
            durationMs,
            event: ev,
        });
    }
    return { byHost, hops: hops.slice(-30).reverse() };
}
function triggerOpenCodeJournalRefresh(globalByHostPort) {
    if (journalRefreshInFlight)
        return journalRefreshInFlight;
    journalRefreshInFlight = execFileAsync('journalctl', ['-u', 'opencode2api', '-n', '600', '--no-pager', '-o', 'cat'], {
        encoding: 'utf8',
        timeout: 2500,
        maxBuffer: 2 * 1024 * 1024,
    }).then(({ stdout }) => {
        const parsed = parseOpenCodeJournalLines(stdout, globalByHostPort);
        journalCache = { ts: Date.now(), byHost: parsed.byHost, hops: parsed.hops };
        return parsed;
    }).catch(() => {
        journalCache = { ...journalCache, ts: Date.now() };
        return { byHost: journalCache.byHost, hops: journalCache.hops };
    }).finally(() => {
        journalRefreshInFlight = null;
    });
    return journalRefreshInFlight;
}

export function getOpenCodeStateDir() {
    return process.env.OPENCODE2API_STATE_DIR || '/opt/opencode2api/prod';
}

export function getOpenCodeConfigPath() {
    return process.env.OPENCODE2API_CONFIG_PATH || path.join(getOpenCodeStateDir(), 'config.json');
}

export function parseOpenCodeProxyEntry(rawEntry) {
    const raw = String(rawEntry || '').trim();
    const isPooled = /^pool\+/i.test(raw) || /#pool$/i.test(raw);
    const cleaned = raw.replace(/^pool\+/i, '').replace(/#pool$/i, '').trim();
    if (!cleaned || cleaned.toLowerCase() === 'direct') {
        return {
            key: 'direct',
            rawClean: 'direct',
            display: isPooled ? 'direct#pool' : 'direct',
            isDirect: true,
            isPooled,
            scheme: 'direct',
            host: 'direct',
            port: 0,
            hostPort: 'direct',
            valid: cleaned.toLowerCase() === 'direct',
        };
    }
    try {
        const u = new URL(cleaned);
        const scheme = u.protocol.replace(/:$/, '').toLowerCase();
        const host = u.hostname.toLowerCase();
        const defaultPort = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080;
        const port = Number(u.port || defaultPort);
        const hostPort = `${host}:${port}`;
        const hasAuth = Boolean(u.username || u.password);
        const display = `${scheme}://${hasAuth ? '***@' : ''}${hostPort}${isPooled ? '#pool' : ''}`;
        return {
            key: `${scheme}://${hostPort}`,
            rawClean: cleaned,
            display,
            isDirect: false,
            isPooled,
            scheme,
            host,
            port,
            hostPort,
            valid: ['http', 'https', 'socks5', 'socks5h'].includes(scheme) && Boolean(host) && Number.isFinite(port) && port > 0,
        };
    }
    catch {
        return {
            key: `invalid:${raw.slice(0, 32)}`,
            rawClean: cleaned,
            display: '无效代理地址',
            isDirect: false,
            isPooled,
            scheme: 'unknown',
            host: '',
            port: 0,
            hostPort: '',
            valid: false,
        };
    }
}

export function normalizeToOpenCodeProxyUrl(rawInput) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed)
        throw new Error('代理地址不能为空');
    const isPooled = /^pool\+/i.test(trimmed) || /#pool$/i.test(trimmed);
    const body = trimmed.replace(/^pool\+/i, '').replace(/#pool$/i, '').trim();
    if (body.toLowerCase() === 'direct') {
        return isPooled ? 'direct#pool' : 'direct';
    }
    const normalized = normalizeFlexibleProxyLine(body) || body;
    let u;
    try {
        u = new URL(normalized);
    }
    catch {
        throw new Error(`代理 URL 格式无效: ${trimmed.slice(0, 60)}`);
    }
    const proto = u.protocol.toLowerCase();
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(proto)) {
        throw new Error(`不支持的代理协议 ${proto}（仅支持 socks5 / http / https）`);
    }
    assertSafeProxyHost(u.hostname);
    // Go opencode2api uses socks5:// (not socks5h://)
    if (proto === 'socks5h:') {
        u.protocol = 'socks5:';
    }
    const out = u.toString().replace(/\/$/, '');
    return isPooled ? `${out}#pool` : out;
}

function normalizeJournalProxyHostPort(rawProxy) {
    const s = String(rawProxy || '').trim();
    if (!s || s === 'direct')
        return 'direct';
    const parsed = parseOpenCodeProxyEntry(s);
    if (parsed.valid && parsed.hostPort)
        return parsed.hostPort;
    const m = s.match(/([0-9a-zA-Z._-]+:\d{2,5})/);
    return m ? m[1].toLowerCase() : s;
}

export function readOpenCodeJournalTelemetry(globalByHostPort = new Map(), opts = {}) {
    if (opts.skipJournal || process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.OPENCODE2API_SKIP_JOURNAL === '1') {
        return { byHost: new Map(), hops: [] };
    }
    const now = Date.now();
    if (opts.forceRefresh || now - journalCache.ts >= 5_000) {
        void triggerOpenCodeJournalRefresh(globalByHostPort);
    }
    return { byHost: journalCache.byHost, hops: journalCache.hops };
}

export function readOpenCodeProxyPoolState(globalProxies = [], opts = {}) {
    const configPath = opts.configPath || getOpenCodeConfigPath();
    const globalByHostPort = new Map();
    for (const gp of globalProxies || []) {
        const hp = `${String(gp.host || '').trim().toLowerCase()}:${Number(gp.port || 0)}`;
        if (gp.host && gp.port)
            globalByHostPort.set(hp, gp);
    }

    if (!fs.existsSync(configPath)) {
        return {
            proxyPool: {
                exists: false,
                writable: false,
                configPath,
                directEnabled: false,
                totalExits: 0,
                exits: [],
                unassignedGlobalProxies: (globalProxies || []).map((gp) => ({
                    id: gp.id,
                    label: gp.label || `${gp.host}:${gp.port}`,
                    protocol: gp.protocol,
                    host: gp.host,
                    port: gp.port,
                    region: gp.exitRegion || gp.groupTag || '',
                    latencyMs: gp.latencyMs ?? null,
                    probeOk: gp.probeOk ?? null,
                })),
                warp: { enabled: false, poolSize: 2, stack: 'ipv6' },
                recentHops: [],
            },
            engineConfig: null,
        };
    }

    let rawCfg;
    try {
        rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    catch (err) {
        return {
            proxyPool: {
                exists: true,
                writable: false,
                configPath,
                error: `解析 config.json 失败: ${err.message}`,
                directEnabled: false,
                totalExits: 0,
                exits: [],
                unassignedGlobalProxies: [],
                warp: { enabled: false, poolSize: 2, stack: 'ipv6' },
                recentHops: [],
            },
            engineConfig: null,
        };
    }

    let writable = false;
    try {
        fs.accessSync(configPath, fs.constants.R_OK | fs.constants.W_OK);
        writable = true;
    }
    catch {
        writable = false;
    }

    const telemetry = readOpenCodeJournalTelemetry(globalByHostPort, opts);
    const rawProxies = Array.isArray(rawCfg.proxies) ? rawCfg.proxies : [];
    const usedHostPorts = new Set();
    let directEnabled = false;

    const exits = rawProxies.map((entry, index) => {
        const parsed = parseOpenCodeProxyEntry(entry);
        if (parsed.isDirect)
            directEnabled = true;
        if (parsed.hostPort)
            usedHostPorts.add(parsed.hostPort);
        const matched = parsed.isDirect ? null : globalByHostPort.get(parsed.hostPort);
        const t = telemetry.byHost.get(parsed.hostPort) || null;
        return {
            index,
            key: parsed.key,
            display: parsed.display,
            isDirect: parsed.isDirect,
            isPooled: parsed.isPooled,
            scheme: parsed.scheme,
            host: parsed.host,
            port: parsed.port,
            hostPort: parsed.hostPort,
            valid: parsed.valid,
            matchedProxyId: matched?.id || null,
            label: parsed.isDirect ? '本机直连 (direct)' : (matched?.label || parsed.host || parsed.display),
            region: parsed.isDirect ? '本机出口' : (matched?.exitRegion || matched?.groupTag || ''),
            groupTag: matched?.groupTag || '',
            probeOk: matched?.probeOk ?? null,
            globalLatencyMs: matched?.latencyMs ?? null,
            okCount: t?.okCount || 0,
            failCount: t?.failCount || 0,
            lastStatus: t?.lastStatus ?? null,
            lastLatencyMs: t?.lastLatencyMs ?? null,
            lastUsedAt: t?.lastUsedAt ?? null,
            lastModel: t?.lastModel || '',
        };
    });

    const unassignedGlobalProxies = (globalProxies || [])
        .filter((gp) => !usedHostPorts.has(`${String(gp.host || '').trim().toLowerCase()}:${Number(gp.port || 0)}`))
        .map((gp) => ({
            id: gp.id,
            label: gp.label || `${gp.host}:${gp.port}`,
            protocol: gp.protocol,
            host: gp.host,
            port: gp.port,
            region: gp.exitRegion || gp.groupTag || '',
            groupTag: gp.groupTag || '',
            latencyMs: gp.latencyMs ?? null,
            probeOk: gp.probeOk ?? null,
        }));

    const perf = rawCfg.performance && typeof rawCfg.performance === 'object' ? rawCfg.performance : {};
    const retry = rawCfg.retry && typeof rawCfg.retry === 'object' ? rawCfg.retry : {};
    const mods = rawCfg.models && typeof rawCfg.models === 'object' ? rawCfg.models : {};
    const rot = rawCfg.rotation && typeof rawCfg.rotation === 'object' ? rawCfg.rotation : {};
    const warp = rawCfg.warp && typeof rawCfg.warp === 'object' ? rawCfg.warp : {};
    const reasoning = rawCfg.reasoning && typeof rawCfg.reasoning === 'object' ? rawCfg.reasoning : {};

    return {
        proxyPool: {
            exists: true,
            writable,
            configPath,
            directEnabled,
            totalExits: exits.length,
            exits,
            unassignedGlobalProxies,
            warp: {
                enabled: Boolean(warp.enabled),
                poolSize: Number(warp.pool_size ?? 2),
                stack: String(warp.stack || 'ipv6'),
            },
            recentHops: telemetry.hops,
        },
        engineConfig: {
            listen: String(rawCfg.listen || '127.0.0.1:18080'),
            anonymous: rawCfg.anonymous !== false,
            freeOnly: Boolean(mods.free_only),
            refreshSeconds: Number(mods.refresh_seconds ?? 300),
            prefer: String(rawCfg.prefer || 'zen'),
            reasoningEffort: String(reasoning.effort || 'high'),
            maxAnonymousExits: Number(perf.max_anonymous_exits ?? 10),
            failureCooldownSeconds: Number(perf.failure_cooldown_seconds ?? 15),
            connectTimeoutSeconds: Number(perf.connect_timeout_seconds ?? 8),
            freeTierBlockSeconds: Number(perf.free_tier_block_seconds ?? 0),
            maxRetries: Number(retry.max_attempts ?? 3),
            timeoutSeconds: Number(retry.timeout_seconds ?? 300),
            firstOutputSeconds: Number(rot.first_output_seconds ?? 30),
            sotaOrder: Array.isArray(rot.sota?.order) ? rot.sota.order.map(String) : [],
            zenKeyCount: Array.isArray(rawCfg.zen_keys) ? rawCfg.zen_keys.length : 0,
            goKeyCount: Array.isArray(rawCfg.go_keys) ? rawCfg.go_keys.length : 0,
            serverKeyCount: Array.isArray(rawCfg.server_keys) ? rawCfg.server_keys.length : 0,
        },
    };
}

function writeConfigAtomically(configPath, cfgObj) {
    const bakPath = `${configPath}.bak`;
    const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
    try {
        if (fs.existsSync(configPath)) {
            fs.copyFileSync(configPath, bakPath);
            fs.chmodSync(bakPath, 0o600);
        }
    }
    catch {
        // ignore backup permission edge
    }
    const serialized = JSON.stringify(cfgObj, null, 2) + '\n';
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, configPath);
}

export async function restartOpenCodeEngine(engineOrigin = 'http://127.0.0.1:18080', opts = {}) {
    if (opts.skipRestart || process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.OPENCODE2API_SKIP_RESTART === '1') {
        return { restarted: false, ready: true, skipped: true };
    }
    await execFileAsync('systemctl', ['restart', 'opencode2api'], { timeout: 10_000 });
    const deadline = Date.now() + 7_000;
    let lastHealth = null;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 350));
        try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 1500);
            try {
                const res = await fetch(`${engineOrigin}/healthz`, { signal: ac.signal });
                if (res.ok) {
                    const data = await res.json();
                    lastHealth = data;
                    if (data?.ready) {
                        journalCache.ts = 0;
                        return { restarted: true, ready: true, health: data };
                    }
                }
            }
            finally {
                clearTimeout(timer);
            }
        }
        catch {
            // still starting
        }
    }
    return { restarted: true, ready: Boolean(lastHealth?.ready), health: lastHealth };
}

export async function mutateOpenCodeProxyPool(action, payload = {}, globalProxies = [], opts = {}) {
    const configPath = opts.configPath || getOpenCodeConfigPath();
    const engineOrigin = opts.engineOrigin || `http://127.0.0.1:${String(process.env.OPENCODE2API_ENGINE_PORT || '18080').trim()}`;

    if (action === 'restart-engine') {
        const rs = await restartOpenCodeEngine(engineOrigin, opts);
        const state = readOpenCodeProxyPoolState(globalProxies, { ...opts, forceRefresh: true });
        return { ok: true, message: rs.ready ? 'opencode2api 引擎已重启并就绪' : '已发送重启指令，引擎正在启动', ...rs, ...state };
    }

    if (!fs.existsSync(configPath)) {
        throw new Error(`未找到 opencode2api 配置文件 (${configPath})`);
    }
    let cfg;
    try {
        cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
        throw new Error(`读取 opencode2api 配置文件失败 (${configPath}): ${err?.message || 'JSON 格式无效'}`);
    }
    const curList = Array.isArray(cfg?.proxies) ? [...cfg.proxies] : [];
    const globalById = new Map((globalProxies || []).map((p) => [p.id, p]));
    const globalHostPorts = new Set((globalProxies || []).map((p) => `${String(p.host || '').trim().toLowerCase()}:${Number(p.port || 0)}`));
    let message = '配置已更新';

    if (action === 'sync-global') {
        const includeDirect = payload.includeDirect !== false;
        const keepCustom = payload.keepCustom !== false;
        const onlyHealthy = Boolean(payload.onlyHealthy);
        const seen = new Set();
        const next = [];
        if (includeDirect) {
            next.push('direct');
            seen.add('direct');
        }
        for (const gp of globalProxies || []) {
            if (onlyHealthy && gp.probeOk === false)
                continue;
            try {
                const url = normalizeToOpenCodeProxyUrl(gp.url);
                const parsed = parseOpenCodeProxyEntry(url);
                if (parsed.valid && !seen.has(parsed.hostPort)) {
                    seen.add(parsed.hostPort);
                    next.push(url);
                }
            }
            catch {
                // skip invalid/unsafe proxy
            }
        }
        if (keepCustom) {
            for (const entry of curList) {
                const parsed = parseOpenCodeProxyEntry(entry);
                if (!parsed.valid || parsed.isDirect)
                    continue;
                if (!globalHostPorts.has(parsed.hostPort) && !seen.has(parsed.hostPort)) {
                    seen.add(parsed.hostPort);
                    next.push(entry);
                }
            }
        }
        if (next.length === 0 && !cfg.warp?.enabled) {
            throw new Error('同步后出口池不能为空（请至少保留直连出口或启用一个全局代理）');
        }
        cfg.proxies = next;
        if (cfg.performance && typeof cfg.performance === 'object' && Number(cfg.performance.max_anonymous_exits || 0) > 0 && Number(cfg.performance.max_anonymous_exits) < next.length) {
            cfg.performance.max_anonymous_exits = next.length;
        }
        message = `已同步全局代理池，当前共 ${next.length} 个轮询出口`;
    }
    else if (action === 'toggle-direct') {
        const want = payload.enabled !== undefined ? Boolean(payload.enabled) : !curList.some((x) => parseOpenCodeProxyEntry(x).isDirect);
        const withoutDirect = curList.filter((x) => !parseOpenCodeProxyEntry(x).isDirect);
        if (!want && withoutDirect.length === 0 && !cfg.warp?.enabled) {
            throw new Error('至少需要保留 1 个有效出口或启用 WARP 出口池');
        }
        cfg.proxies = want ? ['direct', ...withoutDirect] : withoutDirect;
        message = want ? '已开启本机直连 (direct) 出口' : '已关闭本机直连 (direct) 出口';
    }
    else if (action === 'add-global') {
        const ids = Array.isArray(payload.proxyIds) ? payload.proxyIds : (payload.proxyId ? [payload.proxyId] : []);
        const seen = new Set(curList.map((x) => parseOpenCodeProxyEntry(x).hostPort));
        let added = 0;
        for (const id of ids) {
            const gp = globalById.get(String(id));
            if (!gp)
                continue;
            const url = normalizeToOpenCodeProxyUrl(gp.url);
            const parsed = parseOpenCodeProxyEntry(url);
            if (parsed.valid && !seen.has(parsed.hostPort)) {
                seen.add(parsed.hostPort);
                curList.push(url);
                added++;
            }
        }
        cfg.proxies = curList;
        if (cfg.performance && Number(cfg.performance.max_anonymous_exits || 0) > 0 && Number(cfg.performance.max_anonymous_exits) < curList.length) {
            cfg.performance.max_anonymous_exits = curList.length;
        }
        message = added > 0 ? `已加入 ${added} 个全局代理到 OpenCode 轮询池` : '所选代理已在轮询池中';
    }
    else if (action === 'add-custom') {
        const rawLines = Array.isArray(payload.urls)
            ? payload.urls
            : String(payload.text || payload.url || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
        if (rawLines.length === 0)
            throw new Error('请填写至少一条代理地址');
        const seen = new Set(curList.map((x) => parseOpenCodeProxyEntry(x).hostPort));
        let added = 0;
        for (const line of rawLines) {
            const url = normalizeToOpenCodeProxyUrl(line);
            const parsed = parseOpenCodeProxyEntry(url);
            if (parsed.valid && !seen.has(parsed.hostPort)) {
                seen.add(parsed.hostPort);
                curList.push(url);
                added++;
            }
        }
        cfg.proxies = curList;
        if (cfg.performance && Number(cfg.performance.max_anonymous_exits || 0) > 0 && Number(cfg.performance.max_anonymous_exits) < curList.length) {
            cfg.performance.max_anonymous_exits = curList.length;
        }
        message = added > 0 ? `已添加 ${added} 个自定义出口到轮询池` : '输入的代理地址均已存在';
    }
    else if (action === 'remove') {
        const rmKeys = new Set(Array.isArray(payload.keys) ? payload.keys.map(String) : (payload.key ? [String(payload.key)] : []));
        const rmIndex = typeof payload.index === 'number' ? payload.index : -1;
        const next = curList.filter((entry, idx) => {
            if (idx === rmIndex)
                return false;
            const p = parseOpenCodeProxyEntry(entry);
            return !rmKeys.has(p.key) && !rmKeys.has(p.hostPort);
        });
        if (next.length === 0 && !cfg.warp?.enabled) {
            throw new Error('至少需保留 1 个轮询出口（或先启用 WARP 出口池）');
        }
        cfg.proxies = next;
        message = `已移除所选出口，剩余 ${next.length} 个轮询出口`;
    }
    else if (action === 'reorder') {
        const from = Number(payload.fromIndex);
        const to = Number(payload.toIndex);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= curList.length || to >= curList.length) {
            throw new Error('排序索引超出范围');
        }
        const [item] = curList.splice(from, 1);
        curList.splice(to, 0, item);
        cfg.proxies = curList;
        message = '已调整轮询出口优先顺序';
    }
    else if (action === 'save-policy') {
        if (payload.anonymous !== undefined)
            cfg.anonymous = Boolean(payload.anonymous);
        if (payload.prefer === 'zen' || payload.prefer === 'go')
            cfg.prefer = payload.prefer;
        cfg.models = { ...(cfg.models || {}) };
        if (payload.freeOnly !== undefined)
            cfg.models.free_only = Boolean(payload.freeOnly);
        cfg.reasoning = { ...(cfg.reasoning || {}) };
        if (['low', 'medium', 'high'].includes(String(payload.reasoningEffort || '').toLowerCase())) {
            cfg.reasoning.effort = String(payload.reasoningEffort).toLowerCase();
        }
        cfg.performance = { ...(cfg.performance || {}) };
        const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v))));
        if (payload.maxAnonymousExits !== undefined && Number.isFinite(Number(payload.maxAnonymousExits))) {
            cfg.performance.max_anonymous_exits = clampInt(payload.maxAnonymousExits, 0, 100);
        }
        if (payload.failureCooldownSeconds !== undefined && Number.isFinite(Number(payload.failureCooldownSeconds))) {
            cfg.performance.failure_cooldown_seconds = clampInt(payload.failureCooldownSeconds, 1, 3600);
        }
        if (payload.connectTimeoutSeconds !== undefined && Number.isFinite(Number(payload.connectTimeoutSeconds))) {
            cfg.performance.connect_timeout_seconds = clampInt(payload.connectTimeoutSeconds, 2, 60);
        }
        if (payload.freeTierBlockSeconds !== undefined && Number.isFinite(Number(payload.freeTierBlockSeconds))) {
            cfg.performance.free_tier_block_seconds = clampInt(payload.freeTierBlockSeconds, 0, 86400);
        }
        cfg.retry = { ...(cfg.retry || {}) };
        if (payload.maxRetries !== undefined && Number.isFinite(Number(payload.maxRetries))) {
            cfg.retry.max_attempts = clampInt(payload.maxRetries, 1, 10);
        }
        if (payload.timeoutSeconds !== undefined && Number.isFinite(Number(payload.timeoutSeconds))) {
            cfg.retry.timeout_seconds = clampInt(payload.timeoutSeconds, 15, 1800);
        }
        if (payload.warp && typeof payload.warp === 'object') {
            cfg.warp = { ...(cfg.warp || {}) };
            if (payload.warp.enabled !== undefined)
                cfg.warp.enabled = Boolean(payload.warp.enabled);
            if (payload.warp.poolSize !== undefined && Number.isFinite(Number(payload.warp.poolSize))) {
                cfg.warp.pool_size = clampInt(payload.warp.poolSize, 1, 16);
            }
            if (['ipv4', 'ipv6', 'dual'].includes(String(payload.warp.stack || '').toLowerCase())) {
                cfg.warp.stack = String(payload.warp.stack).toLowerCase();
            }
        }
        if (payload.firstOutputSeconds !== undefined && Number.isFinite(Number(payload.firstOutputSeconds))) {
            cfg.rotation = { ...(cfg.rotation || {}) };
            cfg.rotation.first_output_seconds = clampInt(payload.firstOutputSeconds, 5, 120);
        }
        if (Array.isArray(payload.sotaOrder)) {
            cfg.rotation = { ...(cfg.rotation || {}), sota: { ...(cfg.rotation?.sota || { alias: 'sota' }), order: payload.sotaOrder.map((x) => String(x).trim()).filter(Boolean) } };
        }
        message = '引擎轮询与容灾策略已保存';
    }
    else {
        throw new Error(`未知操作: ${action}`);
    }

    writeConfigAtomically(configPath, cfg);
    const rs = await restartOpenCodeEngine(engineOrigin, opts);
    const state = readOpenCodeProxyPoolState(globalProxies, { ...opts, forceRefresh: true });
    return { ok: true, message: rs.ready ? `${message}，引擎已热重载就绪` : `${message}（引擎重启中）`, ...rs, ...state };
}

export async function probeOpenCodeProxyExits(transport, payload = {}, globalProxies = [], opts = {}) {
    const configPath = opts.configPath || getOpenCodeConfigPath();
    if (!fs.existsSync(configPath)) {
        throw new Error(`未找到 opencode2api 配置文件 (${configPath})`);
    }
    let cfg;
    try {
        cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
        throw new Error(`读取 opencode2api 配置文件失败 (${configPath}): ${err?.message || 'JSON 格式无效'}`);
    }
    const rawProxies = Array.isArray(cfg?.proxies) ? cfg.proxies : [];
    const targetKeys = Array.isArray(payload.keys) && payload.keys.length > 0
        ? new Set(payload.keys.map(String))
        : (payload.key ? new Set([String(payload.key)]) : null);
    const globalByHostPort = new Map((globalProxies || []).map((p) => [`${String(p.host || '').trim().toLowerCase()}:${Number(p.port || 0)}`, p]));

    const items = rawProxies
        .map((raw, index) => ({ raw, index, parsed: parseOpenCodeProxyEntry(raw) }))
        .filter((x) => !targetKeys || targetKeys.has(x.parsed.key) || targetKeys.has(x.parsed.hostPort));

    const results = new Array(items.length);
    const CONC = 5;
    let cursor = 0;

    async function probeOne(item) {
        const { raw, index, parsed } = item;
        const matched = parsed.isDirect ? null : globalByHostPort.get(parsed.hostPort);
        const label = parsed.isDirect ? '本机直连 (direct)' : (matched?.label || parsed.host || parsed.display);
        if (!parsed.valid) {
            return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'unreachable', httpStatus: 0, latencyMs: 0, detail: '代理地址无效' };
        }
        const t0 = Date.now();
        try {
            const proxyObj = parsed.isDirect ? null : { url: parsed.rawClean, label, protocol: parsed.scheme };
            const res = await transport.requestWithExplicitProxy(parsed.isDirect ? 'direct' : 'bound', proxyObj, {
                method: 'GET',
                url: 'https://opencode.ai/zen/v1/models',
                headers: {
                    Accept: 'application/json',
                    'User-Agent': openCodeV1ModelUserAgent('openai-chat'),
                },
                timeoutMs: 6500,
            });
            const latencyMs = Math.max(1, Date.now() - t0);
            const st = Number(res.status || 0);
            if (st >= 200 && st < 300) {
                return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'available', httpStatus: st, latencyMs, detail: `上游畅通 (HTTP ${st})` };
            }
            if (st === 429) {
                return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'limited', httpStatus: st, latencyMs, detail: '上游暂时限流 (HTTP 429)' };
            }
            if (st === 403) {
                return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'blocked', httpStatus: st, latencyMs, detail: '该出口被 OpenCode 上游拦截 (HTTP 403)' };
            }
            if (st === 401) {
                return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'available', httpStatus: st, latencyMs, detail: '已连通上游 (需鉴权 HTTP 401)' };
            }
            return { index, key: parsed.key, hostPort: parsed.hostPort, label, verdict: 'blocked', httpStatus: st, latencyMs, detail: `上游异常响应 (HTTP ${st})` };
        }
        catch (err) {
            const latencyMs = Math.max(1, Date.now() - t0);
            const msg = String(err?.message || err);
            const is407 = msg.includes('407');
            return {
                index,
                key: parsed.key,
                hostPort: parsed.hostPort,
                label,
                verdict: is407 ? 'auth_error' : 'unreachable',
                httpStatus: is407 ? 407 : 0,
                latencyMs,
                detail: msg.slice(0, 140),
            };
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONC, Math.max(1, items.length)) }, async () => {
        while (cursor < items.length) {
            const i = cursor++;
            results[i] = await probeOne(items[i]);
        }
    }));

    return {
        checkedAt: Date.now(),
        total: results.length,
        available: results.filter((r) => r.verdict === 'available').length,
        limited: results.filter((r) => r.verdict === 'limited').length,
        blocked: results.filter((r) => r.verdict === 'blocked').length,
        unreachable: results.filter((r) => r.verdict === 'unreachable' || r.verdict === 'auth_error').length,
        results,
    };
}
