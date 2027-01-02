import { classifyActivity, buildGlobalActivityCatalog, getPrimaryCheckinActivity, isSkippedActivity, isWithinScheduleWindow } from '../core/scheduler/activity-catalog.js';
import { getDailySuiteActivities } from '../core/scheduler/channel-scheduler.js';
import { diagnoseAccountStatus, summarizeDiagnoses } from '../core/scheduler/account-diagnosis.js';
import { zcodeCaptchaPool } from '../channels/zcode-shared/captcha-pool.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_IDS, isChannelId } from '../types/channel.js';
import { getAdminPasswordConfig } from '../core/auth/admin-auth.js';
import { buildProxyUrlFromParts, normalizeFlexibleProxyLine, } from '../db/repos/proxy-repo.js';
import { buildAgentForProxyUrl } from '../core/egress/proxy-agent-factory.js';
import { tcpPingHost } from '../core/egress/account-transport.js';
import { importLegacyAccountsAutoDispatch } from '../core/importer/legacy-importer.js';
import { clearCustomApiKeyCooldowns } from '../channels/custom-api/index.js';
import { evaluateAccountRenewal } from '../db/repos/account-repo.js';
import { getBillingProfile } from '../db/repos/credit-token-ratios.js';
import { getClientVersionSnapshot, refreshAllClientVersions } from '../core/disguise/version-sync.js';
import { buildFullBackupJson, importFullBackupJson } from '../core/system/backup-io.js';
import { runOnlineSqliteBackup } from '../core/system/sqlite-backup.js';
let _prevCpuSnapshot = null;
function sampleHostCpuPercent() {
    const cpus = os.cpus() || [];
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
        const t = c.times || {};
        idle += Number(t.idle || 0);
        total += Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.idle || 0) + Number(t.irq || 0);
    }
    const prev = _prevCpuSnapshot;
    _prevCpuSnapshot = { idle, total };
    if (prev && total > prev.total) {
        const dTotal = total - prev.total;
        const dIdle = Math.max(0, idle - prev.idle);
        return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10));
    }
    if (total > 0) {
        return Math.max(0, Math.min(100, Math.round(((total - idle) / total) * 1000) / 10));
    }
    return 0;
}
function getFileSizeSafe(p) {
    try {
        return fs.statSync(p).size || 0;
    }
    catch {
        return 0;
    }
}
function getHostAvailableMemBytes() {
    if (os.platform() === 'linux') {
        try {
            const raw = fs.readFileSync('/proc/meminfo', 'utf-8');
            const m = raw.match(/^MemAvailable:\s*(\d+)\s*kB/m);
            if (m && m[1]) {
                const bytes = Number(m[1]) * 1024;
                if (Number.isFinite(bytes) && bytes > 0)
                    return bytes;
            }
        }
        catch {
            // fallback to os.freemem()
        }
    }
    return os.freemem();
}
function getDiskStatsSafe(targetDir) {
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(targetDir);
            const bsize = Number(st.bsize || 4096);
            const total = Number(st.blocks || 0) * bsize;
            const free = Number(st.bavail ?? st.bfree ?? 0) * bsize;
            const used = Math.max(0, total - free);
            const pct = total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
            return { diskTotalBytes: total, diskUsedBytes: used, diskFreeBytes: free, diskPercent: pct };
        }
    }
    catch {
        // ignore
    }
    return { diskTotalBytes: 0, diskUsedBytes: 0, diskFreeBytes: 0, diskPercent: null };
}
export function registerAdminGlobalResourceRoutes(app, deps) {
    const hasBoundKeyProfileProxy = (acc, proxyId) => {
        const profiles = acc?.credentials?._keyProfiles;
        if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles))
            return false;
        return Object.values(profiles).some((p) => p && p.proxyMode === 'bound' && p.proxyId === proxyId);
    };
    const evictProxyBoundAccounts = (proxyId) => {
        for (const cid of CHANNEL_IDS) {
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                if (acc.proxyId === proxyId || (cid === 'custom-api' && hasBoundKeyProfileProxy(acc, proxyId))) {
                    deps.transport.agentFactory.evictAccount(acc.id);
                }
            }
        }
    };
    const disableAndEvictProxyBoundAccounts = (proxyId) => {
        let disabledAccountCount = 0;
        for (const cid of CHANNEL_IDS) {
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                const matchesKeyProxy = cid === 'custom-api' && hasBoundKeyProfileProxy(acc, proxyId);
                if (acc.proxyId === proxyId || matchesKeyProxy) {
                    deps.transport.agentFactory.evictAccount(acc.id);
                    if (acc.proxyId === proxyId && acc.proxyMode === 'bound') {
                        deps.accountRepo.update(cid, acc.id, {
                            enabled: false,
                            proxyId: null,
                            lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏',
                        });
                        deps.quarantineManager?.clearAccountQuarantine?.(acc.id, 'missing_proxy');
                        disabledAccountCount++;
                    }
                }
            }
        }
        return disabledAccountCount;
    };
    const probeProxy = async (proxyId) => {
        const proxy = deps.proxyRepo.getById(proxyId);
        if (!proxy)
            return null;
        let httpsAgent = null;
        let httpAgent = null;
        try {
            const tcp = await tcpPingHost(proxy.host, proxy.port, 3500);
            if (!tcp.ok) {
                throw new Error(`代理端口不可达 (${tcp.error})`);
            }
            httpsAgent = buildAgentForProxyUrl(proxy.url, 'https:');
            httpAgent = (proxy.protocol === 'http' || proxy.protocol === 'https')
                ? buildAgentForProxyUrl(proxy.url, 'http:')
                : httpsAgent;
            const raceAbort = new AbortController();
            const runProbe = async (url, isHttp, parseFn) => {
                const t0 = Date.now();
                const res = await deps.transport.requestWithExplicitProxy('bound', proxy, {
                    method: 'GET',
                    url,
                    headers: { 'User-Agent': 'curl/8.5' },
                    timeoutMs: 5500,
                    signal: raceAbort.signal,
                    reuseAgent: isHttp ? httpAgent : httpsAgent,
                });
                if (res.status < 200 || res.status >= 300) {
                    throw new Error(`HTTP ${res.status}`);
                }
                const parsed = parseFn(res.data, res.rawText);
                if (!parsed || !parsed.exitIp) {
                    throw new Error('empty geoip');
                }
                return {
                    ...parsed,
                    latencyMs: Math.max(1, Date.now() - t0),
                };
            };
            const probes = [
                runProbe('http://myip.ipip.net/json', true, (d) => {
                    if (d?.ret !== 'ok' || !d?.data?.ip)
                        return null;
                    const loc = Array.isArray(d.data.location) ? d.data.location.filter(Boolean) : [];
                    const dedup = Array.from(new Set(loc.map((x) => String(x).trim()).filter(Boolean)));
                    return {
                        exitIp: String(d.data.ip).trim(),
                        exitRegion: dedup.slice(0, 3).join(' · ') || '连通正常',
                    };
                }),
                runProbe('http://ip-api.com/json/?fields=status,countryCode,regionName,city,as,isp,query', true, (d) => {
                    if (d?.status !== 'success' || !d?.query)
                        return null;
                    const asn = typeof d.as === 'string' ? d.as.split(' ')[0] : '';
                    const parts = [d.countryCode, d.city || d.regionName, asn || d.isp].filter(Boolean);
                    return {
                        exitIp: String(d.query).trim(),
                        exitRegion: parts.join(' · ') || '连通正常',
                    };
                }),
                runProbe('https://ipinfo.io/json', false, (d) => {
                    if (!d?.ip)
                        return null;
                    const org = typeof d.org === 'string' ? d.org.split(' ').slice(0, 2).join(' ') : '';
                    const parts = [d.country, d.city || d.region, org].filter(Boolean);
                    return {
                        exitIp: String(d.ip).trim(),
                        exitRegion: parts.join(' · ') || '连通正常',
                    };
                }),
            ];
            let winner;
            try {
                winner = await Promise.any(probes);
            }
            catch (aggErr) {
                const firstErr = Array.isArray(aggErr?.errors) && aggErr.errors[0] ? aggErr.errors[0].message : aggErr?.message;
                throw new Error(firstErr || '所有出口探针均超时或不可达');
            }
            finally {
                raceAbort.abort();
            }
            const exitIp = winner.exitIp;
            const exitRegion = `${winner.exitRegion} · 握手 ${tcp.latencyMs}ms`;
            const latencyMs = winner.latencyMs;
            deps.proxyRepo.updateCheckResult(proxyId, {
                probeOk: true,
                exitIp,
                exitRegion,
                latencyMs,
                lastError: null,
            });
            return { ok: true, id: proxyId, label: proxy.label, exitIp, exitRegion, latencyMs, tcpLatencyMs: tcp.latencyMs, protocol: proxy.protocol };
        }
        catch (err) {
            const errMsg = err?.message || '代理连通性测试失败';
            deps.proxyRepo.updateCheckResult(proxyId, {
                probeOk: false,
                exitIp: null,
                exitRegion: null,
                latencyMs: null,
                lastError: errMsg,
            });
            void deps.notifier?.notify({
                event: 'proxy_down',
                level: 'warn',
                targetId: proxyId,
                title: `代理节点不可用 [${proxy.label}]`,
                message: `节点 ${proxy.protocol}://${proxy.host}:${proxy.port} 探活失败: ${errMsg}`,
                details: { proxyId, label: proxy.label, errMsg },
            });
            throw new Error(errMsg);
        }
        finally {
            try { httpsAgent?.destroy(); } catch {}
            if (httpAgent && httpAgent !== httpsAgent) {
                try { httpAgent.destroy(); } catch {}
            }
        }
    };
    deps.scheduler?.setProxyProber?.(probeProxy);
    // ── 1. Unified Global Shared Proxy Pool (Managed Once, Referenced by All 8 Pods) ──
    app.get('/api/proxies', async () => {
        const proxies = deps.proxyRepo.listAll();
        const boundByProxy = new Map();
        if (deps.db) {
            const rows = deps.db
                .prepare("SELECT id, channel_id, name, proxy_id FROM channel_accounts WHERE proxy_mode = 'bound' AND proxy_id IS NOT NULL")
                .all();
            for (const row of rows) {
                const cid = String(row.channel_id);
                if (!deps.registry[cid]) continue;
                const chName = deps.registry[cid].meta?.name || cid;
                const pid = String(row.proxy_id);
                const arr = boundByProxy.get(pid) ?? [];
                arr.push({ id: String(row.id), channelId: cid, channelName: chName, name: String(row.name) });
                boundByProxy.set(pid, arr);
            }
        }
        else {
            for (const cid of CHANNEL_IDS) {
                const chName = deps.registry[cid].meta.name;
                for (const acc of deps.accountRepo.listByChannel(cid)) {
                    if (acc.proxyMode === 'bound' && acc.proxyId) {
                        const arr = boundByProxy.get(acc.proxyId) ?? [];
                        arr.push({ id: acc.id, channelId: cid, channelName: chName, name: acc.name });
                        boundByProxy.set(acc.proxyId, arr);
                    }
                }
            }
        }
        const gSettings = deps.globalSettingsRepo?.get?.() || {};
        const maxAccountsPerProxyPerChannel = Number(gSettings.maxAccountsPerProxyPerChannel ?? 0) || 0;
        return {
            maxAccountsPerProxyPerChannel,
            policy: { maxAccountsPerProxyPerChannel },
            proxies: proxies.map((p) => {
                const boundAccounts = boundByProxy.get(p.id) ?? [];
                const channelCounts = {};
                for (const ba of boundAccounts) {
                    channelCounts[ba.channelId] = (channelCounts[ba.channelId] || 0) + 1;
                }
                return {
                    ...p,
                    boundCount: boundAccounts.length,
                    boundAccounts,
                    channelCounts,
                };
            }),
        };
    });
    app.patch('/api/proxies/policy', async (req, reply) => {
        const body = req.body || {};
        const raw = body.maxAccountsPerProxyPerChannel;
        if (raw === undefined || raw === null || String(raw).trim() === '') {
            return reply.code(400).send({ error: '请提供有效的每 IP 单反代最大账号数（0 表示不限制）' });
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 1000) {
            return reply.code(400).send({ error: '每 IP 单反代最大账号数必须为 0 ~ 1000 之间的整数（0 表示不限制）' });
        }
        const settings = deps.globalSettingsRepo.update({
            maxAccountsPerProxyPerChannel: Math.round(n),
        });
        return {
            ok: true,
            maxAccountsPerProxyPerChannel: settings.maxAccountsPerProxyPerChannel,
            policy: { maxAccountsPerProxyPerChannel: settings.maxAccountsPerProxyPerChannel },
            settings,
        };
    });
    const VALID_PROXY_PROTOCOLS = new Set(['http', 'https', 'socks4', 'socks5', 'socks5h']);
    app.post('/api/proxies', async (req, reply) => {
        const body = req.body || {};
        try {
            if (typeof body.batchText === 'string') {
                const rawDefaultProto = String(body.defaultProtocol || 'socks5h').trim().toLowerCase();
                const defaultProtocol = VALID_PROXY_PROTOCOLS.has(rawDefaultProto)
                    ? rawDefaultProto
                    : 'socks5h';
                const lines = body.batchText
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .filter((l) => l && !l.startsWith('#'));
                let createdCount = 0;
                let reusedCount = 0;
                const proxies = [];
                const errors = [];
                lines.forEach((line, idx) => {
                    const [urlPart, ...rest] = line.split(/\s+/);
                    const labelPart = rest.join(' ').trim();
                    try {
                        const normalizedUrl = normalizeFlexibleProxyLine(urlPart, defaultProtocol);
                        const res = deps.proxyRepo.createOrReuse({ url: normalizedUrl, label: labelPart || `节点-${idx + 1}`, groupTag: body.groupTag }, 'global');
                        if (res.reused)
                            reusedCount++;
                        else
                            createdCount++;
                        proxies.push(res.proxy);
                    }
                    catch (lineErr) {
                        errors.push({ line, error: lineErr?.message || '格式无效' });
                    }
                });
                if (proxies.length === 0 && errors.length > 0) {
                    return reply.code(400).send({ error: `批量导入代理全部失败: ${errors[0].error}`, errors });
                }
                return { count: proxies.length, createdCount, reusedCount, proxies, errors };
            }
            let rawUrl = String(body.url || '').trim();
            if (!rawUrl && body.host != null && String(body.host).trim()) {
                const proto = String(body.protocol || 'socks5h').trim().toLowerCase();
                if (!VALID_PROXY_PROTOCOLS.has(proto)) {
                    return reply.code(400).send({ error: `不支持的代理协议 "${proto}"，仅支持 http/https/socks4/socks5/socks5h` });
                }
                const host = String(body.host).trim();
                const port = Number(body.port);
                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    return reply.code(400).send({ error: '代理端口不合法，请填写 1~65535 之间的整数' });
                }
                rawUrl = buildProxyUrlFromParts({
                    protocol: proto,
                    host,
                    port,
                    username: body.username != null && String(body.username).trim() ? String(body.username).trim() : null,
                    password: body.password != null && String(body.password) !== '' ? String(body.password) : null,
                });
            }
            const res = deps.proxyRepo.createOrReuse({ label: body.label, groupTag: body.groupTag, url: rawUrl }, 'global');
            return { proxy: res.proxy, reused: res.reused };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '添加代理失败' });
        }
    });
    app.patch('/api/proxies/:proxyId', async (req, reply) => {
        const proxyId = String(req.params.proxyId);
        const body = req.body || {};
        try {
            const updated = deps.proxyRepo.update(proxyId, {
                label: body.label,
                groupTag: body.groupTag,
                url: body.url,
                protocol: body.protocol,
                host: body.host,
                port: body.port != null ? Number(body.port) : undefined,
                username: body.username !== undefined ? (body.username || null) : undefined,
                password: body.password !== undefined ? (body.password || null) : undefined,
            });
            if (!updated)
                return reply.code(404).send({ error: '代理节点不存在' });
            // Hot-evict pooled connections for all bound accounts without unbinding them
            evictProxyBoundAccounts(proxyId);
            return { proxy: updated };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '更新代理节点失败' });
        }
    });
    app.post('/api/proxies/batch-delete', async (req) => {
        const body = req.body || {};
        let ids = Array.isArray(body.proxyIds) ? body.proxyIds.map(String) : [];
        if (body.onlyFailed) {
            ids = deps.proxyRepo
                .listAll()
                .filter((p) => p.probeOk === false)
                .map((p) => p.id);
        }
        let deletedCount = 0;
        let disabledAccountCount = 0;
        for (const id of ids) {
            disabledAccountCount += disableAndEvictProxyBoundAccounts(id);
            if (deps.proxyRepo.delete(id))
                deletedCount++;
        }
        return { ok: true, deletedCount, disabledAccountCount };
    });
    app.post('/api/proxies/:proxyId/test', async (req, reply) => {
        const proxyId = String(req.params.proxyId);
        const proxy = deps.proxyRepo.getById(proxyId);
        if (!proxy)
            return reply.code(404).send({ error: '代理节点不存在' });
        try {
            const result = await probeProxy(proxyId);
            return result;
        }
        catch (err) {
            return reply.code(502).send({ ok: false, error: err?.message || '代理连通性测试失败' });
        }
    });
    app.post('/api/proxies/test-all', async (req) => {
        const body = req.body || {};
        let proxies = deps.proxyRepo.listAll();
        if (body.onlyFailedOrUntested) {
            proxies = proxies.filter((p) => p.probeOk !== true);
        }
        const results = [];
        const queue = [...proxies];
        const worker = async () => {
            while (queue.length > 0) {
                const px = queue.shift();
                try {
                    const r = await probeProxy(px.id);
                    results.push({ id: px.id, label: px.label, ok: true, exitIp: r?.exitIp, exitRegion: r?.exitRegion, latencyMs: r?.latencyMs, tcpLatencyMs: r?.tcpLatencyMs });
                }
                catch (err) {
                    results.push({ id: px.id, label: px.label, ok: false, error: err?.message || '连接超时' });
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(10, Math.max(1, proxies.length)) }, () => worker()));
        const okCount = results.filter((r) => r.ok).length;
        return { total: results.length, okCount, results };
    });
    app.delete('/api/proxies/:proxyId', async (req) => {
        const proxyId = String(req.params.proxyId);
        // Evict pooled agents & Fail-Closed disable bound accounts across ALL channels
        const disabledAccountCount = disableAndEvictProxyBoundAccounts(proxyId);
        const deleted = deps.proxyRepo.delete(proxyId);
        return { deleted, disabledAccountCount };
    });
    app.get('/api/proxies/next', async (req) => {
        const q = req.query || {};
        const rawCid = String(q.channelId || '').trim();
        const channelId = isChannelId(rawCid) ? rawCid : null;
        const podRegion = channelId ? deps.registry[channelId]?.meta?.region || null : null;
        const rawRegion = String(q.region || podRegion || '').trim().toLowerCase();
        const region = rawRegion === 'cn' || rawRegion === 'intl' || rawRegion === 'global' ? rawRegion : null;
        const excludeAccountId = q.excludeAccountId ? String(q.excludeAccountId).trim() : null;
        const res = deps.proxyRepo.pickNextRoundRobinProxy({ channelId, region, advance: false, excludeAccountId });
        return {
            ok: true,
            channelId,
            region,
            nextProxy: res.proxy,
            poolSize: res.poolSize,
            availableCount: res.availableCount ?? 0,
            fullCount: res.fullCount ?? 0,
            eligibleCount: res.eligibleCount,
            totalCount: res.totalCount,
            index: res.index,
            regionMatched: res.regionMatched,
            poolKey: res.poolKey,
            cursorKey: res.cursorKey || null,
            allFailed: Boolean(res.allFailed),
            capReached: Boolean(res.capReached),
            maxAccountsPerProxy: res.maxAccountsPerProxy ?? null,
            limitSource: res.limitSource || 'unlimited',
            proxyBoundInChannel: res.proxyBoundInChannel ?? 0,
        };
    });
    app.post('/api/proxies/next', async (req) => {
        const body = req.body || {};
        const rawCid = String(body.channelId || '').trim();
        const channelId = isChannelId(rawCid) ? rawCid : null;
        const podRegion = channelId ? deps.registry[channelId]?.meta?.region || null : null;
        const rawRegion = String(body.region || podRegion || '').trim().toLowerCase();
        const region = rawRegion === 'cn' || rawRegion === 'intl' || rawRegion === 'global' ? rawRegion : null;
        const advance = body.advance !== false;
        const excludeAccountId = body.excludeAccountId ? String(body.excludeAccountId).trim() : null;
        const res = deps.proxyRepo.pickNextRoundRobinProxy({ channelId, region, advance, excludeAccountId });
        return {
            ok: true,
            channelId,
            region,
            proxy: res.proxy,
            nextProxy: res.proxy,
            poolSize: res.poolSize,
            availableCount: res.availableCount ?? 0,
            fullCount: res.fullCount ?? 0,
            eligibleCount: res.eligibleCount,
            totalCount: res.totalCount,
            index: res.index,
            regionMatched: res.regionMatched,
            poolKey: res.poolKey,
            cursorKey: res.cursorKey || null,
            allFailed: Boolean(res.allFailed),
            capReached: Boolean(res.capReached),
            maxAccountsPerProxy: res.maxAccountsPerProxy ?? null,
            limitSource: res.limitSource || 'unlimited',
            proxyBoundInChannel: res.proxyBoundInChannel ?? 0,
        };
    });
    // ── 2. Global Overview (Cross-Pod Analytics, Directory & Unified Legacy Import) ──
    app.get('/api/global/overview', async (req) => {
        const q = req.query || {};
        const now = Date.now();
        const rawFilter = String(q.channelId || '').trim();
        const filterChannel = isChannelId(rawFilter) ? rawFilter : undefined;
        const rawPeriod = String(q.period || 'all').trim().toLowerCase();
        const period = ['today', 'yesterday', 'week', '7d', 'month', 'prev_month', 'all'].includes(rawPeriod) ? rawPeriod : 'all';
        const rawAnalyticsCh = String(q.analyticsChannelId || '').trim();
        const analyticsChannel = isChannelId(rawAnalyticsCh) ? rawAnalyticsCh : undefined;
        const report = deps.statsRepo.getGlobalReport({
            period,
            channelId: analyticsChannel,
            month: typeof q.month === 'string' ? q.month : undefined,
        });
        const logQuery = deps.statsRepo.queryRequestLogs({
            channelId: filterChannel,
            statusGroup: q.statusGroup || q.status,
            onlyErrors: q.onlyErrors === 'true' || q.onlyErrors === '1',
            onlyFailover: q.onlyFailover === 'true' || q.onlyFailover === '1',
            excludeBlocked429: q.excludeBlocked429 === 'true' || q.excludeBlocked429 === '1',
            stickyHit: q.stickyHit,
            isTest: q.isTest,
            model: q.model,
            accountId: q.accountId,
            apiKeyId: q.apiKeyId,
            q: q.q,
            limit: Number(q.limit || 60),
            offset: Number(q.offset || 0),
        });
        const allProxiesList = deps.proxyRepo.listAll();
        const proxyById = new Map(allProxiesList.map((p) => [p.id, p]));
        const totalProxies = allProxiesList.length;
        const accountLookup = new Map();
        const diagnosisByAccId = new Map();
        const modelCooldownMap = deps.cooldownRepo?.listAllActive?.(now) ?? {};
        const cooldownCountByChannel = {};
        const allAccTemp = [];
        const allDiagnoses = [];
        for (const cid of CHANNEL_IDS) {
            const journalEntries = deps.scheduler?.journal?.entries?.(cid, now) || [];
            for (const a of deps.accountRepo.listByChannel(cid)) {
                accountLookup.set(a.id, a);
                allAccTemp.push(a);
                const mc = modelCooldownMap[a.id]?.length ?? 0;
                const ac = mc > 0 ? mc : (a.cooldownUntil && a.cooldownUntil > now ? 1 : 0);
                if (ac > 0) {
                    cooldownCountByChannel[cid] = (cooldownCountByChannel[cid] || 0) + ac;
                }
                const px = a.proxyMode === 'bound' && a.proxyId ? (proxyById.get(a.proxyId) || null) : null;
                const diag = diagnoseAccountStatus(a, {
                    quarantineEntry: deps.quarantineManager?.getEntry?.(a.id) ?? null,
                    liveStrike: deps.quarantineManager?.getLiveStrike?.(a.id) ?? null,
                    proxy: px,
                    proxyMissing: a.proxyMode === 'bound' && (!a.proxyId || !px),
                    modelCooldowns: modelCooldownMap[a.id] ?? [],
                    limitStatus: deps.accountLimiter?.evaluate?.(a, false, now) ?? null,
                    journalEntries,
                    now,
                });
                diagnosisByAccId.set(a.id, diag);
                allDiagnoses.push(diag);
            }
        }
        const globalIssueCounts = summarizeDiagnoses(allDiagnoses);
        const channels = CHANNEL_IDS.map((cid) => {
            const pod = deps.registry[cid];
            const accounts = deps.accountRepo.listByChannel(cid);
            for (const a of accounts)
                accountLookup.set(a.id, a);
            const models = deps.modelRepo.listByChannel(cid);
            const config = deps.configRepo.getOrCreate(cid, {
                checkinCron: pod.meta.defaultCheckinCron,
                claimCron: pod.meta.defaultClaimCron,
                defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
            });
            const probed = accounts.filter((a) => a.remainCredits !== null && Number.isFinite(Number(a.remainCredits)));
            const remainCredits = probed.length > 0
                ? Math.round(probed.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
                : null;
            const usedKnown = accounts.filter((a) => a.quotaDetail?.used != null && Number.isFinite(Number(a.quotaDetail.used)));
            const usedCredits = usedKnown.length > 0
                ? Math.round(usedKnown.reduce((s, a) => s + Number(a.quotaDetail.used || 0), 0) * 100) / 100
                : null;
            const expiringRemain = Math.round(accounts.reduce((s, a) => s + Number(a.quotaDetail?.expiringRemain || 0), 0) * 100) / 100;
            const nearestExpiryAt = accounts
                .map((a) => Number(a.nearestExpiryAt ?? a.quotaDetail?.nearestExpiryAt ?? 0))
                .filter((v) => v > now)
                .sort((a, b) => a - b)[0] ?? null;
            const stats = report.perChannel[cid] || {
                requests: 0,
                successRate: 1,
                totalTokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                uncachedInputTokens: 0,
                cacheHitRate: 0,
                stickyHits: 0,
                stickyHitRate: 0,
                failoverCount: 0,
                creditsCost: 0,
                avgLatencyMs: 0,
                avgTtftMs: 0,
                avgOutputTps: 0,
            };
            const todayAct = report.todayByChannel?.[cid] || { totalCount: 0, checkinOk: 0, checkinFail: 0, checkinCaptcha: 0, lastRunAt: null };
            const hasCheckinActivity = Boolean(pod.meta.activities?.some((a) => classifyActivity(cid, a).scheduleKind === 'daily_checkin'));
            const hasClaimSuite = Boolean(pod.meta.activities?.some((a) => a.category === 'claim' || a.category === 'growth'));
            return {
                channelId: cid,
                name: pod.meta.name,
                badge: pod.meta.badge,
                apiKey: config.apiKey,
                autoCheckinEnabled: config.autoCheckinEnabled,
                checkinCron: config.checkinCron,
                autoClaimEnabled: config.autoClaimEnabled,
                claimCron: config.claimCron,
                supportsAutoRefresh: Boolean(pod.refreshCredentials),
                renewableAccountCount: accounts.filter((a) => evaluateAccountRenewal(a).renewable).length,
                hasCheckinActivity,
                hasClaimSuite,
                todayCheckinOk: todayAct.checkinOk,
                todayCheckinFail: todayAct.checkinFail,
                todayCheckinCaptcha: todayAct.checkinCaptcha || 0,
                todayActivityCount: todayAct.totalCount,
                lastActivityAt: todayAct.lastRunAt,
                periodStats: report.channelPeriodStats?.[cid] || {
                    today: { requests: 0, successRate: 1, totalTokens: 0, cachedTokens: 0, inputTokens: 0, cacheHitRate: 0, creditsCost: 0 },
                    week: { requests: 0, successRate: 1, totalTokens: 0, cachedTokens: 0, inputTokens: 0, cacheHitRate: 0, creditsCost: 0 },
                    month: { requests: 0, successRate: 1, totalTokens: 0, cachedTokens: 0, inputTokens: 0, cacheHitRate: 0, creditsCost: 0 },
                },
                activeCooldownCount: cooldownCountByChannel[cid] || 0,
                loadBalanceStrategy: config.loadBalanceStrategy,
                defaultMaxConcurrency: config.defaultMaxConcurrency,
                sessionAffinityTtlSec: config.sessionAffinityTtlSec,
                maxRetries: config.maxRetries,
                accountCount: accounts.length,
                enabledAccountCount: accounts.filter((a) => a.enabled).length,
                issueCounts: summarizeDiagnoses(accounts.map((a) => diagnosisByAccId.get(a.id))),
                boundProxyCount: accounts.filter((a) => a.proxyMode === 'bound').length,
                enabledModelCount: models.filter((m) => m.enabled).length,
                probedAccountCount: probed.length,
                billingKind: getBillingProfile(cid).billingKind,
                billingUnit: getBillingProfile(cid).billingUnit,
                isFree: Boolean(getBillingProfile(cid).isFree),
                remainCredits,
                usedCredits,
                expiringRemain,
                nearestExpiryAt,
                ...stats,
            };
        });
        const rawSticky = deps.router?.listStickySessions() ?? [];
        const stickySessions = rawSticky.map((s) => {
            const acc = accountLookup.get(s.accountId);
            return {
                ...s,
                accountName: acc?.name || s.accountId,
                channelName: deps.registry[s.channelId]?.meta?.name || s.channelId,
                inFlight: deps.router?.getInFlightCount?.(s.accountId) ?? 0,
                maxConcurrency: acc?.maxConcurrency ?? null,
                remainCredits: acc?.remainCredits ?? null,
            };
        });
        const activeCooldowns = [];
        for (const [accId, list] of Object.entries(modelCooldownMap)) {
            const acc = accountLookup.get(accId);
            const chId = acc?.channelId || 'unknown';
            for (const item of list) {
                activeCooldowns.push({
                    accountId: accId,
                    accountName: acc?.name || accId,
                    channelId: chId,
                    channelName: deps.registry[chId]?.meta?.name || chId,
                    model: item.model,
                    cooldownUntil: item.cooldownUntil,
                    remainingSec: Math.max(0, Math.ceil((item.cooldownUntil - now) / 1000)),
                    consecutiveFailures: item.consecutiveFailures,
                    last429At: item.last429At,
                    reason: item.reason,
                });
            }
        }
        for (const acc of accountLookup.values()) {
            if (acc.cooldownUntil && acc.cooldownUntil > now && !(modelCooldownMap[acc.id] || []).some((m) => m.model === '*')) {
                activeCooldowns.push({
                    accountId: acc.id,
                    accountName: acc.name,
                    channelId: acc.channelId,
                    channelName: deps.registry[acc.channelId]?.meta?.name || acc.channelId,
                    model: '*',
                    cooldownUntil: acc.cooldownUntil,
                    remainingSec: Math.max(0, Math.ceil((acc.cooldownUntil - now) / 1000)),
                    consecutiveFailures: 1,
                    last429At: null,
                    reason: acc.lastError || null,
                });
            }
        }
        activeCooldowns.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
        const gSettings = deps.globalSettingsRepo.get();
        const cpus = os.cpus() || [];
        const cpuCores = cpus.length || 1;
        const cpuPercent = sampleHostCpuPercent();
        const loadAvg = os.loadavg().map((v) => Math.round(v * 100) / 100);
        const memTotalBytes = os.totalmem();
        const memFreeBytes = Math.min(memTotalBytes, getHostAvailableMemBytes());
        const memUsedBytes = Math.max(0, memTotalBytes - memFreeBytes);
        const memPercent = memTotalBytes > 0 ? Math.round((memUsedBytes / memTotalBytes) * 1000) / 10 : 0;
        const procMem = process.memoryUsage();
        const dbFilePath = deps.dbPath && deps.dbPath !== ':memory:' ? String(deps.dbPath) : '';
        const dbSizeBytes = dbFilePath
            ? getFileSizeSafe(dbFilePath) + getFileSizeSafe(dbFilePath + '-wal') + getFileSizeSafe(dbFilePath + '-shm')
            : 0;
        const diskDir = dbFilePath ? path.dirname(dbFilePath) : process.cwd();
        const diskStats = getDiskStatsSafe(diskDir);
        const allRoutesList = deps.routerRepo?.listAll?.() ?? [];
        const allKeysList = deps.apiKeyRepo?.listAll?.() ?? [];
        const serverStatus = {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            osUptimeSec: Math.round(os.uptime()),
            cpuCores,
            cpuModel: String(cpus[0]?.model || '').trim(),
            cpuPercent,
            loadAvg,
            memTotalBytes,
            memUsedBytes,
            memFreeBytes,
            memPercent,
            ...diskStats,
            dbSizeBytes,
            nodeVersion: process.version,
            pid: process.pid,
            processUptimeSec: Math.round(process.uptime()),
            processRssBytes: procMem.rss,
            heapUsedBytes: procMem.heapUsed,
            heapTotalBytes: procMem.heapTotal,
            cronJobsCount: deps.scheduler?.jobs?.size ?? 0,
            proactiveRefreshActive: Boolean(deps.scheduler?.proactiveRefreshJob),
            proactiveRefreshRunning: Boolean(deps.scheduler?.proactiveRefreshRunning),
            runningActivitiesCount: deps.scheduler?.runningActivities?.size ?? 0,
            proxyTotal: totalProxies,
            proxyHealthy: allProxiesList.filter((p) => p.probeOk === true || p.probeOk === 1).length,
            proxyFailed: allProxiesList.filter((p) => p.probeOk === false || p.probeOk === 0).length,
            proxyUntested: allProxiesList.filter((p) => p.probeOk == null).length,
            routesTotal: allRoutesList.length,
            routesEnabled: allRoutesList.filter((r) => r.enabled !== false).length,
            keysTotal: allKeysList.length,
            keysEnabled: allKeysList.filter((k) => k.enabled !== false).length,
            totalAccounts: channels.reduce((s, c) => s + Number(c.accountCount || 0), 0),
            enabledAccounts: channels.reduce((s, c) => s + Number(c.enabledAccountCount || 0), 0),
            renewableAccounts: channels.reduce((s, c) => s + Number(c.renewableAccountCount || 0), 0),
            issueCounts: globalIssueCounts,
            requireApiKey: Boolean(gSettings?.requireApiKey),
            effectiveRequireApiKey: Boolean((process.env.GLOBAL_GATEWAY_KEY || '').trim() ||
                gSettings?.requireApiKey ||
                (Boolean(getAdminPasswordConfig()?.enabled) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true')),
            passwordEnabled: Boolean(getAdminPasswordConfig()?.enabled),
        };
        return {
            period: report.period,
            analyticsChannel: report.filterChannel,
            overview: report.overview,
            scopedOverview: report.scopedOverview,
            periods: report.periods,
            serverStatus,
            hourly24h: report.hourly24h,
            todayHourly: report.todayHourly,
            daily30d: report.daily30d,
            monthDaily: report.monthDaily,
            weekly12w: report.weekly12w,
            monthly12m: report.monthly12m,
            byApiKey: report.byApiKey,
            byModel: report.byModel,
            byAccount: (report.byAccount || []).map((row) => {
                const rawAcc = accountLookup.get(row.accountId);
                return {
                    ...row,
                    renewal: rawAcc ? evaluateAccountRenewal(rawAcc) : evaluateAccountRenewal({ channelId: row.channelId, credentials: {} }),
                    diagnosis: diagnosisByAccId.get(row.accountId) || null,
                    quarantine: deps.quarantineManager?.getEntry?.(row.accountId) ?? null,
                };
            }),
            failoverSummary: report.failoverSummary,
            totalProxies,
            channels,
            recentLogs: logQuery.items,
            recentLogsTotal: logQuery.total,
            inFlightRequests: deps.router?.listInFlightRequests() ?? [],
            runtime: deps.router?.getRuntimeSnapshot?.() ?? { inFlightByAccount: {}, activeStickySessions: stickySessions.length, queuedRequests: 0 },
            stickySessions,
            activeCooldowns,
            creditHistory: deps.statsRepo.getCreditSnapshots?.({ days: 14 }) ?? { days: 14, totalPoints: 0, dailySeries: [], timelineSeries: [] },
            creditTokenRatios: deps.statsRepo.getCreditTokenRatios?.() ?? { generatedAt: Date.now(), perChannel: {} },
            cacheStats: deps.responseCache?.getStats?.() ?? { size: 0, hits: 0, misses: 0, stores: 0, hitRate: 0 },
            globalSettings: deps.globalSettingsRepo.get(),
        };
    });
    app.get('/api/global/credit-token-ratios', async () => {
        const raw = deps.statsRepo.getCreditTokenRatios?.() ?? { generatedAt: Date.now(), perChannel: {} };
        const channels = CHANNEL_IDS.map((cid) => {
            const pod = deps.registry[cid];
            const accounts = deps.accountRepo.listByChannel(cid);
            const probed = accounts.filter((a) => a.remainCredits !== null && Number.isFinite(Number(a.remainCredits)));
            const remainCredits = probed.length > 0
                ? Math.round(probed.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
                : null;
            const usedKnown = accounts.filter((a) => a.quotaDetail?.used != null && Number.isFinite(Number(a.quotaDetail.used)));
            const usedCredits = usedKnown.length > 0
                ? Math.round(usedKnown.reduce((s, a) => s + Number(a.quotaDetail.used || 0), 0) * 100) / 100
                : null;
            const entry = raw.perChannel?.[cid] || {};
            return {
                channelId: cid,
                name: pod?.meta?.name || cid,
                badge: pod?.meta?.badge || cid,
                accountCount: accounts.length,
                enabledAccountCount: accounts.filter((a) => a.enabled).length,
                remainCredits,
                usedCredits,
                ...entry,
            };
        });
        return {
            generatedAt: raw.generatedAt,
            overrides: raw.overrides || {},
            channels,
        };
    });
    app.put('/api/global/credit-token-ratios/overrides/:channelId', async (req, reply) => {
        const channelId = String(req.params?.channelId || '').trim();
        if (!channelId || !/^[a-z0-9_-]{1,64}$/i.test(channelId)) {
            return reply.code(400).send({ error: '无效的渠道 ID' });
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.tokensPerCredit !== undefined && body.tokensPerCredit !== null && body.tokensPerCredit !== '') {
            const v = Number(body.tokensPerCredit);
            if (!Number.isFinite(v) || v <= 0 || v > 1e10) {
                return reply.code(400).send({ error: 'tokensPerCredit 必须为有效正数' });
            }
        }
        if (body.weightedTokensPerCredit !== undefined && body.weightedTokensPerCredit !== null && body.weightedTokensPerCredit !== '') {
            const v = Number(body.weightedTokensPerCredit);
            if (!Number.isFinite(v) || v <= 0 || v > 1e10) {
                return reply.code(400).send({ error: 'weightedTokensPerCredit 必须为有效正数' });
            }
        }
        if (body.pricePer1KCredits !== undefined && body.pricePer1KCredits !== null && body.pricePer1KCredits !== '') {
            const v = Number(body.pricePer1KCredits);
            if (!Number.isFinite(v) || v < 0 || v > 1e6) {
                return reply.code(400).send({ error: 'pricePer1KCredits 必须为 0 ~ 1,000,000 的有效数字' });
            }
        }
        const saved = deps.statsRepo.saveCreditRatioOverride(channelId, body);
        return saved;
    });
    app.delete('/api/global/credit-token-ratios/overrides/:channelId', async (req, reply) => {
        const channelId = String(req.params?.channelId || '').trim();
        if (!channelId || !/^[a-z0-9_-]{1,64}$/i.test(channelId)) {
            return reply.code(400).send({ error: '无效的渠道 ID' });
        }
        return deps.statsRepo.deleteCreditRatioOverride(channelId);
    });
    app.post('/api/global/refresh-quotas', async (req) => {
        const body = req.body || {};
        const filterCids = Array.isArray(body.channelIds) && body.channelIds.length > 0
            ? new Set(body.channelIds.map(String))
            : null;
        const filterAccountIds = Array.isArray(body.accountIds) && body.accountIds.length > 0
            ? new Set(body.accountIds.map(String))
            : null;
        const mergeQuota = (prevDetail, quotaUpdate) => ({
            remain: quotaUpdate.remain !== undefined ? quotaUpdate.remain : prevDetail?.remain ?? null,
            remainKnown: quotaUpdate.remainKnown !== undefined ? quotaUpdate.remainKnown : prevDetail?.remainKnown ?? false,
            unlimited: quotaUpdate.unlimited !== undefined ? quotaUpdate.unlimited : prevDetail?.unlimited,
            total: quotaUpdate.total !== undefined ? quotaUpdate.total : prevDetail?.total ?? null,
            used: quotaUpdate.used !== undefined ? quotaUpdate.used : prevDetail?.used ?? null,
            planName: quotaUpdate.planName !== undefined ? quotaUpdate.planName : prevDetail?.planName,
            nearestExpiryAt: quotaUpdate.nearestExpiryAt !== undefined ? quotaUpdate.nearestExpiryAt : prevDetail?.nearestExpiryAt ?? null,
            expiringRemain: quotaUpdate.expiringRemain !== undefined ? quotaUpdate.expiringRemain : prevDetail?.expiringRemain ?? 0,
            packages: quotaUpdate.packages !== undefined ? quotaUpdate.packages : prevDetail?.packages ?? [],
            updatedAt: Date.now(),
        });
        const jobs = [];
        for (const cid of CHANNEL_IDS) {
            if (filterCids && !filterCids.has(cid))
                continue;
            const pod = deps.registry[cid];
            const quotaAct = pod?.meta?.activities?.find((a) => a.category === 'quota');
            if (!quotaAct)
                continue;
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                if (filterAccountIds && !filterAccountIds.has(String(acc.id)))
                    continue;
                if (acc.enabled || filterAccountIds) {
                    jobs.push({ cid, pod, quotaAct, acc });
                }
            }
        }
        const results = [];
        let refreshed = 0;
        let failed = 0;
        let idx = 0;
        const workerCount = Math.min(4, Math.max(1, jobs.length));
        const operation = Symbol('quota-refresh');
        deps.scheduler.planning.add(operation);
        try {
        await Promise.all(Array.from({ length: workerCount }, async () => {
            while (idx < jobs.length) {
                const job = jobs[idx++];
                try {
                    const runQuotaOnce = async (targetAcc) => {
                        let timer = null;
                        try {
                            return await Promise.race([
                                job.pod.executeActivity(job.quotaAct.id, targetAcc, {}),
                                new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('配额查询超时 (15s)')), 15_000); }),
                            ]);
                        }
                        finally {
                            if (timer) {
                                clearTimeout(timer);
                                timer = null;
                            }
                        }
                    };
                    const isQuotaAuthErr = (m) => /401|403|过期|失效|未登录|expired|unauthorized/i.test(String(m || ''));
                    let curAcc = job.acc;
                    let res;
                    try {
                        res = await runQuotaOnce(curAcc);
                    }
                    catch (firstErr) {
                        if (isQuotaAuthErr(firstErr?.message) && job.pod.refreshCredentials && deps.scheduler?.refreshAccountLocked) {
                            const refreshedCred = await deps.scheduler.refreshAccountLocked(job.cid, job.pod, curAcc, { requireEnabled: true }).catch(() => null);
                            if (refreshedCred?.account) {
                                curAcc = refreshedCred.account;
                                res = await runQuotaOnce(curAcc);
                            }
                            else {
                                throw firstErr;
                            }
                        }
                        else {
                            throw firstErr;
                        }
                    }
                    if (!res?.success && isQuotaAuthErr(res?.message) && job.pod.refreshCredentials && deps.scheduler?.refreshAccountLocked) {
                        const refreshedCred = await deps.scheduler.refreshAccountLocked(job.cid, job.pod, curAcc, { requireEnabled: true }).catch(() => null);
                        if (refreshedCred?.account) {
                            curAcc = refreshedCred.account;
                            res = await runQuotaOnce(curAcc);
                        }
                    }
                    const current = deps.accountRepo.getById(job.cid,curAcc.id);
                    if (!current || (curAcc.enabled && !current.enabled) || JSON.stringify(current.credentials) !== JSON.stringify(curAcc.credentials))
                        throw new Error('账号配置已改变，已忽略旧查询结果');
                    if (res?.updatedCredentials) deps.accountRepo.update(job.cid,curAcc.id,{credentials:res.updatedCredentials});
                    if (res?.quotaUpdate) {
                        const nextRemain = res.quotaUpdate.remainCredits !== undefined
                            ? res.quotaUpdate.remainCredits
                            : (res.quotaUpdate.remain !== undefined ? res.quotaUpdate.remain : curAcc.remainCredits);
                        const nextExpiry = res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : curAcc.nearestExpiryAt;
                        const nextDetail = mergeQuota(curAcc.quotaDetail, res.quotaUpdate);
                        deps.accountRepo.update(job.cid, curAcc.id, {
                            remainCredits: nextRemain,
                            nearestExpiryAt: nextExpiry,
                            quotaDetail: nextDetail,
                            lastError: res.success ? null : curAcc.lastError,
                        });
                        deps.statsRepo?.recordCreditSnapshot?.({
                            channelId: job.cid,
                            accountId: curAcc.id,
                            remainCredits: nextRemain,
                            usedCredits: res.quotaUpdate.used ?? nextDetail?.used ?? null,
                        });
                    }
                    if (res?.success)
                        refreshed++;
                    else
                        failed++;
                    results.push({
                        channelId: job.cid,
                        accountId: curAcc.id,
                        accountName: curAcc.name,
                        success: Boolean(res?.success),
                        remainCredits: res?.quotaUpdate?.remainCredits ?? res?.quotaUpdate?.remain ?? curAcc.remainCredits,
                        message: res?.message || (res?.success ? 'ok' : '查询失败'),
                    });
                }
                catch (err) {
                    failed++;
                    results.push({
                        channelId: job.cid,
                        accountId: job.acc.id,
                        accountName: job.acc.name,
                        success: false,
                        remainCredits: job.acc.remainCredits,
                        message: err?.message || '查询异常',
                    });
                }
                finally {
                    const result = results.at(-1);
                    if (result?.accountId === job.acc.id) deps.scheduler.recordQuotaOutcome(job.cid,job.acc,job.quotaAct,result);
                }
            }
        }));
        } finally { deps.scheduler.planning.delete(operation); }
        return {
            ok: true,
            totalTargets: jobs.length,
            refreshed,
            failed,
            results,
        };
    });
    app.get('/api/global/activities/catalog', async (req) => {
        const q = req.query || {};
        const filterChannelId = q.channelId ? String(q.channelId).trim() : null;
        const filterKind = q.kind ? String(q.kind).trim() : null;
        return buildGlobalActivityCatalog({
            registry: deps.registry,
            accountRepo: deps.accountRepo,
            configRepo: deps.configRepo,
            statsRepo: deps.statsRepo,
            filterChannelId,
            filterKind,
        });
    });
    app.post('/api/global/run-checkins', async (req) => {
        const body = req.body || {};
        const filterCids = Array.isArray(body.channelIds) && body.channelIds.length > 0
            ? new Set(body.channelIds.map(String))
            : null;
        const onlyPending = body.onlyPending !== false && !body.force;
        const includeDailySuite = body.includeDailySuite !== false;
        const results = [];
        const captchaPending = [];
        const seenCaptchaKeys = new Set();
        let triggeredChannels = 0;
        let totalSucceeded = 0;
        let totalFailed = 0;
        let totalCaptchaRequired = 0;
        let skippedAlreadyDone = 0;
        let totalSkipped = 0;
        let totalDeferred = 0;
        const now = Date.now();
        for (const cid of CHANNEL_IDS) {
            if (filterCids && !filterCids.has(cid))
                continue;
            const pod = deps.registry[cid];
            if (!pod)
                continue;
            const checkinAct = getPrimaryCheckinActivity(pod);
            const suiteActs = includeDailySuite ? getDailySuiteActivities(pod) : [];
            const cfg = includeDailySuite && deps.configRepo?.getOrCreate ? deps.configRepo.getOrCreate(cid) : null;
            const extraDailyActs = includeDailySuite && cfg?.extraSchedules?.length
                ? cfg.extraSchedules
                    .filter((ex) => ex?.enabled && ex.activityId && isWithinScheduleWindow(ex, now))
                    .map((ex) => (pod.meta.activities || []).find((a) => a.id === ex.activityId))
                    .filter((a) => {
                        if (!a) return false;
                        const m = classifyActivity(cid, a);
                        return m.scheduleKind === 'daily_checkin' || (m.scheduleKind === 'scheduled_recurring' && m.frequency === 'daily');
                    })
                : [];
            const orderedActs = [];
            const seenActIds = new Set();
            for (const a of [checkinAct, ...suiteActs, ...extraDailyActs]) {
                if (!a || !a.id || seenActIds.has(a.id)) continue;
                seenActIds.add(a.id);
                orderedActs.push(a);
            }
            if (orderedActs.length === 0)
                continue;
            const enabledAccounts = deps.accountRepo.listByChannel(cid).filter((a) => a.enabled);
            if (!enabledAccounts.length)
                continue;
            const accById = new Map(enabledAccounts.map((a) => [a.id, a]));
            const latestByAcc = onlyPending ? (deps.statsRepo.getLatestActivitiesByChannel?.(cid) || {}) : {};
            let channelTriggered = false;
            for (const act of orderedActs) {
                const targetIds = enabledAccounts
                    .filter((a) => {
                        if (!onlyPending)
                            return true;
                        const last = latestByAcc[a.id]?.[act.id];
                        if (last?.isToday && isSkippedActivity(last) && !last?.rawDetail?.windowNotOpen) { totalSkipped++; return false; }
                        if (last && (last.isTodaySuccess || (last.isToday && last.success))) {
                            skippedAlreadyDone++;
                            return false;
                        }
                        return true;
                    })
                    .map((a) => a.id);
                if (!targetIds.length)
                    continue;
                if (!channelTriggered) {
                    channelTriggered = true;
                    triggeredChannels++;
                }
                if (deps.scheduler?.runBatchActivity) {
                    const batchRes = await deps.scheduler.runBatchActivity(cid, act.id, {}, {
                        onlyAccountIds: targetIds,
                        onlyPending,
                        isScheduled: false,
                    });
                    const okCnt = batchRes.filter(r => r.success && !r.skipped).length;
                    const skipped = batchRes.filter(r => r.skipped).length;
                    const captchaItems = batchRes.filter(r => !r.success && !r.skipped && (r.data?.captchaRequired || Number(r.data?.code) === 3007));
                    const captchaCnt = captchaItems.length;
                    const deferred = Math.max(0, targetIds.length - batchRes.length);
                    const failCnt = Math.max(0, batchRes.length - okCnt - skipped - captchaCnt);
                    totalSkipped += skipped;
                    totalDeferred += deferred;
                    totalSucceeded += okCnt;
                    totalFailed += failCnt;
                    for (const item of captchaItems) {
                        const d = item.data || {};
                        const k = `${cid}:${d.activityId || act.id}:${item.accountId}:${d.planId || ''}`;
                        if (seenCaptchaKeys.has(k)) continue;
                        seenCaptchaKeys.add(k);
                        totalCaptchaRequired++;
                        captchaPending.push({
                            channelId: cid,
                            channelName: pod.meta.name,
                            activityId: d.activityId || act.id,
                            activityName: act.name,
                            accountId: item.accountId,
                            accountName: item.accountName || accById.get(item.accountId)?.name || item.accountId,
                            code: Number(d.code || 0) || undefined,
                            planId: d.planId ? String(d.planId) : undefined,
                            planName: d.planName ? String(d.planName) : undefined,
                            campaignId: d.campaignId ? String(d.campaignId) : undefined,
                            points: Number(d.points || 0) || undefined,
                            captchaConfig: d.captchaConfig || null,
                            message: item.message || '',
                        });
                    }
                    results.push({
                        channelId: cid,
                        channelName: pod.meta.name,
                        activityId: act.id,
                        activityName: act.name,
                        total: batchRes.length, skipped, deferred,
                        succeeded: okCnt,
                        captchaRequired: captchaCnt,
                        failed: failCnt,
                    });
                }
            }
            if (cid === 'zcode-cn' || cid === 'zcode-intl') {
                const region = cid === 'zcode-intl' ? 'intl' : 'cn';
                const persisted = zcodeCaptchaPool.getPendingClaims(region).filter((p) => p.channelId === cid);
                const cachedCfg = zcodeCaptchaPool.getConfig(region) || null;
                for (const p of persisted) {
                    const actId = p.activityId || 'daily_claim';
                    const actSpec = (pod.meta.activities || []).find((a) => a.id === actId) || checkinAct;
                    for (const accId of p.accountIds || []) {
                        const acc = accById.get(accId);
                        if (!acc) continue;
                        const k = `${cid}:${actId}:${accId}:${p.planId || ''}`;
                        if (seenCaptchaKeys.has(k)) continue;
                        seenCaptchaKeys.add(k);
                        if (!channelTriggered) {
                            channelTriggered = true;
                            triggeredChannels++;
                        }
                        totalCaptchaRequired++;
                        captchaPending.push({
                            channelId: cid,
                            channelName: pod.meta.name,
                            activityId: actId,
                            activityName: actSpec?.name || actId,
                            accountId: accId,
                            accountName: acc.name || accId,
                            code: 3007,
                            planId: p.planId ? String(p.planId) : undefined,
                            planName: p.planName ? String(p.planName) : undefined,
                            campaignId: p.campaignId ? String(p.campaignId) : undefined,
                            captchaConfig: cachedCfg,
                            message: `待验证礼包 [${p.planName || p.planId}]`,
                        });
                    }
                }
            }
        }
        return {
            ok: true,
            triggeredChannels,
            totalSucceeded,
            totalFailed,
            totalCaptchaRequired,
            skippedAlreadyDone, totalSkipped, totalDeferred,
            captchaPending,
            results,
        };
    });
    app.post('/api/global/cooldowns/clear', async (req) => {
        const body = req.body || {};
        const targetAccId = body.accountId ? String(body.accountId).trim() : '';
        const targetModel = body.model ? String(body.model).trim() : '';
        let cleared = 0;
        if (targetAccId) {
            cleared += Number(deps.cooldownRepo?.clearAccountCooldowns?.(targetAccId, targetModel || undefined) || 0);
            for (const cid of CHANNEL_IDS) {
                const acc = deps.accountRepo.getById(cid, targetAccId);
                if (!acc)
                    continue;
                if (cid === 'custom-api') {
                    clearCustomApiKeyCooldowns(acc.id);
                }
                if (!targetModel || targetModel === '*') {
                    if (acc.cooldownUntil || (acc.lastError && (acc.enabled || body.clearDisabledErrors === true))) {
                        deps.accountRepo.update(cid, acc.id, {
                            cooldownUntil: null,
                            ...(acc.enabled || body.clearDisabledErrors === true ? { lastError: null } : {}),
                        });
                        if (acc.cooldownUntil)
                            cleared++;
                    }
                }
            }
            return { ok: true, cleared };
        }
        for (const cid of CHANNEL_IDS) {
            if (body.channelId && String(body.channelId) !== cid)
                continue;
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                cleared += Number(deps.cooldownRepo?.clearAccountCooldowns?.(acc.id) || 0);
                if (cid === 'custom-api') {
                    clearCustomApiKeyCooldowns(acc.id);
                }
                if (acc.cooldownUntil || (acc.lastError && (acc.enabled || body.clearDisabledErrors === true))) {
                    deps.accountRepo.update(cid, acc.id, {
                        cooldownUntil: null,
                        ...(acc.enabled || body.clearDisabledErrors === true ? { lastError: null } : {}),
                    });
                    if (acc.cooldownUntil)
                        cleared++;
                }
            }
        }
        return { ok: true, cleared };
    });
    app.get('/api/global/in-flight', async () => {
        return {
            inFlightRequests: deps.router?.listInFlightRequests() ?? [],
            runtime: deps.router?.getRuntimeSnapshot(),
        };
    });
    app.post('/api/global/in-flight/:id/abort', async (req, reply) => {
        const id = String(req.params.id || '');
        const aborted = deps.router?.abortInFlightRequest(id) ?? false;
        if (!aborted) {
            return reply.code(404).send({ error: '该请求已结束或不存在' });
        }
        return { ok: true, id, aborted: true };
    });
    app.get('/api/logs', async (req) => {
        const q = req.query || {};
        const rawFilter = String(q.channelId || '').trim();
        const filterChannel = isChannelId(rawFilter) ? rawFilter : undefined;
        const logQuery = deps.statsRepo.queryRequestLogs({
            channelId: filterChannel,
            statusGroup: q.statusGroup || q.status,
            onlyErrors: q.onlyErrors === 'true' || q.onlyErrors === '1',
            onlyFailover: q.onlyFailover === 'true' || q.onlyFailover === '1',
            excludeBlocked429: q.excludeBlocked429 === 'true' || q.excludeBlocked429 === '1',
            stickyHit: q.stickyHit,
            isTest: q.isTest,
            model: q.model,
            accountId: q.accountId,
            apiKeyId: q.apiKeyId,
            q: q.q,
            limit: Number(q.limit || 50),
            offset: Number(q.offset || 0),
        });
        return {
            items: logQuery.items,
            total: logQuery.total,
            limit: logQuery.limit,
            offset: logQuery.offset,
            inFlightRequests: deps.router?.listInFlightRequests() ?? [],
        };
    });
    app.get('/api/global/reliability', async () => {
        const now = Date.now();
        const modelCooldownMap = deps.cooldownRepo?.listAllActive?.(now) ?? {};
        const accountLookup = new Map();
        const cooldownCountByChannel = {};
        const channels = CHANNEL_IDS.map((cid) => {
            const pod = deps.registry[cid];
            const accounts = deps.accountRepo.listByChannel(cid);
            let cdCount = 0;
            for (const a of accounts) {
                accountLookup.set(a.id, a);
                const mc = modelCooldownMap[a.id]?.length ?? 0;
                cdCount += mc > 0 ? mc : (a.cooldownUntil && a.cooldownUntil > now ? 1 : 0);
            }
            cooldownCountByChannel[cid] = cdCount;
            const config = deps.configRepo.getOrCreate(cid, {
                checkinCron: pod.meta.defaultCheckinCron,
                claimCron: pod.meta.defaultClaimCron,
                defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
            });
            return {
                channelId: cid,
                name: pod.meta.name,
                loadBalanceStrategy: config.loadBalanceStrategy,
                sessionAffinityTtlSec: config.sessionAffinityTtlSec,
                maxRetries: config.maxRetries,
                accountCount: accounts.length,
                enabledAccountCount: accounts.filter((a) => a.enabled).length,
                activeCooldownCount: cdCount,
            };
        });
        const activeCooldowns = [];
        const sinkWindowMs = 30 * 60_000;
        let sinkCount = 0;
        for (const [accId, list] of Object.entries(modelCooldownMap)) {
            const acc = accountLookup.get(accId);
            const chId = acc?.channelId || 'unknown';
            for (const item of list) {
                const in429Sink = Boolean(item.last429At && (now - item.last429At) <= sinkWindowMs);
                if (in429Sink) sinkCount++;
                activeCooldowns.push({
                    accountId: accId,
                    accountName: acc?.name || accId,
                    channelId: chId,
                    channelName: deps.registry[chId]?.meta?.name || chId,
                    model: item.model,
                    cooldownUntil: item.cooldownUntil,
                    remainingSec: Math.max(0, Math.ceil((item.cooldownUntil - now) / 1000)),
                    consecutiveFailures: item.consecutiveFailures,
                    last429At: item.last429At,
                    in429Sink,
                    transientConcurrency: Boolean(item.transientConcurrency),
                    reason: item.reason,
                });
            }
        }
        for (const acc of accountLookup.values()) {
            if (acc.cooldownUntil && acc.cooldownUntil > now && !(modelCooldownMap[acc.id] || []).some((m) => m.model === '*')) {
                activeCooldowns.push({
                    accountId: acc.id,
                    accountName: acc.name,
                    channelId: acc.channelId,
                    channelName: deps.registry[acc.channelId]?.meta?.name || acc.channelId,
                    model: '*',
                    cooldownUntil: acc.cooldownUntil,
                    remainingSec: Math.max(0, Math.ceil((acc.cooldownUntil - now) / 1000)),
                    consecutiveFailures: 1,
                    last429At: null,
                    in429Sink: false,
                    transientConcurrency: false,
                    reason: acc.lastError || null,
                });
            }
        }
        activeCooldowns.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
        const report = deps.statsRepo.getGlobalReport({ period: 'all' });
        return {
            globalSettings: deps.globalSettingsRepo.get(),
            activeCooldowns,
            sinkCount,
            failoverSummary: report.failoverSummary,
            channels,
        };
    });
    app.post('/api/logs/deduplicate', async (req) => {
        const windowMs = Number(req.body?.windowMs || 30_000);
        return deps.statsRepo.deduplicateBlockedLogs(windowMs);
    });
    app.get('/api/logs/:logId', async (req, reply) => {
        const log = deps.statsRepo.getRequestLogById(req.params.logId);
        if (!log)
            return reply.code(404).send({ error: '请求日志不存在或已清理' });
        return { log };
    });
    app.delete('/api/logs', async (req, reply) => {
        const q = req.query || {};
        const rawCid = String(q.channelId || '').trim();
        if (rawCid && !isChannelId(rawCid)) {
            return reply.code(400).send({ error: `无效的反代专区 ID: ${rawCid}` });
        }
        const channelId = rawCid ? rawCid : undefined;
        const type = q.type === 'requests' || q.type === 'activities' ? q.type : 'all';
        let olderThanDays;
        if (q.olderThanDays != null && String(q.olderThanDays).trim() !== '') {
            const parsedDays = Number(q.olderThanDays);
            if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
                return reply.code(400).send({ error: 'olderThanDays 必须为正数' });
            }
            olderThanDays = parsedDays;
        }
        const res = deps.statsRepo.clearLogs({ channelId, type, olderThanDays });
        return { ok: true, ...res };
    });
    // ── Response Cache Control ─────────────────────────────────────────
    app.get('/api/global/cache', async () => ({
        enabled: Boolean(deps.globalSettingsRepo.get().responseCacheEnabled),
        ...(deps.responseCache?.getStats?.() ?? { size: 0, hits: 0, misses: 0, stores: 0, hitRate: 0 }),
    }));
    app.delete('/api/global/cache', async () => {
        const cleared = deps.responseCache?.clear?.() ?? 0;
        return {
            ok: true,
            cleared,
            ...(deps.responseCache?.getStats?.() ?? { size: 0, hits: 0, misses: 0, stores: 0, hitRate: 0 }),
        };
    });
    // ── 3. Scoped Multi-API-Key Management (/api/keys) ──────────────────
    app.get('/api/keys', async () => {
        const now = Date.now();
        const stats24hMap = deps.statsRepo?.getApiKeyStats24h?.(now) ?? {};
        const emptyStats = { requests: 0, okRequests: 0, successRate: 100, r429Count: 0, totalTokens: 0, creditsCost: 0 };
        return {
            keys: deps.apiKeyRepo.listAll().map((k) => ({
                ...k,
                ...(deps.apiKeyRepo.getLiveRates ? { liveRates: deps.apiKeyRepo.getLiveRates(k.id, now) } : {}),
                stats24h: stats24hMap[k.id] || emptyStats,
                isExpiringSoon: Boolean(k.expiresAt && k.expiresAt > now && k.expiresAt - now <= 7 * 86400_000),
            })),
        };
    });
    app.post('/api/keys', async (req, reply) => {
        const body = req.body || {};
        try {
            const key = deps.apiKeyRepo.create({
                name: String(body.name || '').trim() || '新建全局密钥',
                keyValue: typeof body.keyValue === 'string' ? body.keyValue : undefined,
                enabled: body.enabled !== false,
                allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : [],
                allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels : [],
                expiresAt: body.expiresAt,
                rpmLimit: body.rpmLimit,
                tpmLimit: body.tpmLimit,
                maxTotalTokens: body.maxTotalTokens,
                quotaPeriod: body.quotaPeriod,
            });
            return { key };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '创建 API Key 失败（可能密钥值重复）' });
        }
    });
    app.patch('/api/keys/:keyId', async (req, reply) => {
        const keyId = String(req.params.keyId);
        const body = req.body || {};
        try {
            const updated = deps.apiKeyRepo.update(keyId, {
                name: typeof body.name === 'string' ? body.name : undefined,
                keyValue: typeof body.keyValue === 'string' ? body.keyValue : undefined,
                enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
                allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : undefined,
                allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels : undefined,
                expiresAt: body.expiresAt !== undefined ? body.expiresAt : undefined,
                rpmLimit: body.rpmLimit !== undefined ? body.rpmLimit : undefined,
                tpmLimit: body.tpmLimit !== undefined ? body.tpmLimit : undefined,
                maxTotalTokens: body.maxTotalTokens !== undefined ? body.maxTotalTokens : undefined,
                quotaPeriod: body.quotaPeriod !== undefined ? body.quotaPeriod : undefined,
            });
            if (!updated)
                return reply.code(404).send({ error: 'API Key 不存在' });
            return { key: updated };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '更新 API Key 失败' });
        }
    });
    app.post('/api/keys/:keyId/reset-usage', async (req, reply) => {
        const key = deps.apiKeyRepo.resetUsage(String(req.params.keyId));
        if (!key)
            return reply.code(404).send({ error: 'API Key 不存在' });
        return { ok: true, key };
    });
    app.delete('/api/keys/:keyId', async (req) => {
        const keyId = String(req.params.keyId);
        return { deleted: deps.apiKeyRepo.delete(keyId) };
    });
    // ── 4. Unified Global Gateway Settings (/api/settings) ──────────────
    app.get('/api/settings', async () => {
        const settings = deps.globalSettingsRepo.get();
        const envGatewayKeySet = Boolean((process.env.GLOBAL_GATEWAY_KEY || '').trim());
        const effectiveRequireApiKey = Boolean(envGatewayKeySet ||
            settings.requireApiKey ||
            (getAdminPasswordConfig().enabled && process.env.ALLOW_PUBLIC_GATEWAY !== 'true'));
        return {
            settings,
            envGatewayKeySet,
            effectiveRequireApiKey,
        };
    });
    app.patch('/api/settings', async (req) => {
        const body = req.body || {};
        const optNum = (v) => (v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
        const optBool = (v) => (typeof v === 'boolean' ? v : undefined);
        const prevSettings = deps.globalSettingsRepo.get();
        const retentionExplicit = optNum(body.logRetentionDays);
        const settings = deps.globalSettingsRepo.update({
            requireApiKey: optBool(body.requireApiKey),
            defaultMaxConcurrency: optNum(body.defaultMaxConcurrency),
            defaultStickyTtlSec: optNum(body.defaultStickyTtlSec),
            defaultQueueTimeoutMs: optNum(body.defaultQueueTimeoutMs),
            defaultStrategy: body.defaultStrategy,
            shortExpiryDays: optNum(body.shortExpiryDays),
            debugCaptureMode: body.debugCaptureMode,
            logRetentionDays: retentionExplicit,
            stickyEnabled: optBool(body.stickyEnabled),
            stickyMode: body.stickyMode,
            stickyBusyWaitMs: optNum(body.stickyBusyWaitMs),
            stickyPreserveOnOverflow: optBool(body.stickyPreserveOnOverflow),
            stickyScopeByApiKey: optBool(body.stickyScopeByApiKey),
            maxRetries: optNum(body.maxRetries),
            retryOn429: optBool(body.retryOn429),
            retryOn5xx: optBool(body.retryOn5xx),
            retryDelayMs: optNum(body.retryDelayMs),
            requestTimeoutMs: optNum(body.requestTimeoutMs),
            streamHeaderTimeoutMs: optNum(body.streamHeaderTimeoutMs),
            streamIdleStallMs: optNum(body.streamIdleStallMs),
            streamKeepaliveSec: optNum(body.streamKeepaliveSec),
            rateLimitCooldownSec: optNum(body.rateLimitCooldownSec),
            authErrorCooldownSec: optNum(body.authErrorCooldownSec),
            errorCooldownSec: optNum(body.errorCooldownSec),
            responseCacheEnabled: optBool(body.responseCacheEnabled),
            responseCacheTtlSec: optNum(body.responseCacheTtlSec),
            responseCacheMaxEntries: optNum(body.responseCacheMaxEntries),
            debugOkRetentionHours: optNum(body.debugOkRetentionHours),
            alertWebhookEnabled: optBool(body.alertWebhookEnabled),
            alertWebhookUrl: typeof body.alertWebhookUrl === 'string' ? body.alertWebhookUrl : undefined,
            alertWebhookType: typeof body.alertWebhookType === 'string' ? body.alertWebhookType : undefined,
            alertTelegramChatId: typeof body.alertTelegramChatId === 'string' ? body.alertTelegramChatId : undefined,
            alertCreditThreshold: optNum(body.alertCreditThreshold),
            alertFailureBurstThreshold: optNum(body.alertFailureBurstThreshold),
            maxAccountsPerProxyPerChannel: optNum(body.maxAccountsPerProxyPerChannel),
            autoCrossChannelFallback: optBool(body.autoCrossChannelFallback),
        });
        if (retentionExplicit !== undefined && settings.logRetentionDays !== prevSettings.logRetentionDays && settings.logRetentionDays > 0) {
            deps.statsRepo.clearLogs({ olderThanDays: settings.logRetentionDays });
        }
        const syncChannelConcurrencySticky = Boolean(body.applyToAllChannels);
        const syncChannelStickyOnly = !syncChannelConcurrencySticky && Boolean(body.syncChannelSticky);
        const retriesOverride = body.applyRetriesOverride === 'clear' || body.applyRetriesOverride === 'sync'
            ? body.applyRetriesOverride
            : undefined;
        if (syncChannelConcurrencySticky || syncChannelStickyOnly || retriesOverride) {
            for (const cid of CHANNEL_IDS) {
                const patch = {};
                if (syncChannelConcurrencySticky) {
                    patch.defaultMaxConcurrency = settings.defaultMaxConcurrency;
                    if (cid !== 'custom-api') {
                        patch.sessionAffinityTtlSec = settings.defaultStickyTtlSec;
                    }
                }
                else if (syncChannelStickyOnly && cid !== 'custom-api') {
                    patch.sessionAffinityTtlSec = settings.defaultStickyTtlSec;
                }
                if (retriesOverride === 'clear') {
                    patch.maxRetries = null;
                }
                else if (retriesOverride === 'sync') {
                    patch.maxRetries = settings.maxRetries;
                }
                if (Object.keys(patch).length > 0) {
                    deps.configRepo.update(cid, patch);
                }
            }
        }
        const syncRouteTiming = Boolean(body.applyToAllRoutes);
        const clearRouteRetries = retriesOverride === 'clear' && (syncRouteTiming || body.applyRetriesToRoutes !== false);
        const syncRouteRetries = retriesOverride === 'sync' && body.applyRetriesToRoutes === true;
        if (syncRouteTiming || clearRouteRetries || syncRouteRetries) {
            for (const r of deps.routerRepo.listAll()) {
                deps.routerRepo.upsert({
                    ...r,
                    ...(syncRouteTiming
                        ? {
                            stickyTtlSec: settings.defaultStickyTtlSec,
                            queueTimeoutMs: settings.defaultQueueTimeoutMs,
                        }
                        : {}),
                    ...(clearRouteRetries ? { maxRetries: null } : {}),
                    ...(syncRouteRetries ? { maxRetries: settings.maxRetries } : {}),
                });
            }
            deps.responseCache?.clear?.();
            deps.router?.clearStickySessions?.();
        }
        return { settings };
    });
    app.post('/api/global/import-legacy', async (req, reply) => {
        const body = req.body || {};
        const list = Array.isArray(body.accounts) ? body.accounts : Array.isArray(body) ? body : [];
        if (!list.length) {
            return reply.code(400).send({ error: '导入列表为空，请粘贴有效的 accounts.json 数组' });
        }
        const res = importLegacyAccountsAutoDispatch(list, deps.accountRepo, deps.proxyRepo);
        return {
            importedCount: res.importedCount,
            skippedCount: res.skippedCount,
            proxiesCreated: res.proxiesCreated,
            byChannel: res.byChannel,
            errors: res.errors,
        };
    });
    // ── 5. Outbound Prompt Sanitizer & Declarative Account Limiter (Milestone 3) ──
    app.get('/api/settings/prompt-sanitizer', async () => {
        return { rules: deps.promptSanitizer?.listRules() ?? [] };
    });
    app.put('/api/settings/prompt-sanitizer', async (req, reply) => {
        const body = req.body || {};
        if (!Array.isArray(body.rules)) {
            return reply.code(400).send({ error: '请求体必须包含 rules 数组' });
        }
        try {
            const saved = deps.promptSanitizer?.saveRules(body.rules) ?? [];
            deps.responseCache?.clear?.();
            return { rules: saved };
        }
        catch (err) {
            return reply.code(400).send({ error: `保存脱敏规则失败: ${err?.message || String(err)}` });
        }
    });
    app.post('/api/settings/prompt-sanitizer/test', async (req) => {
        const body = req.body || {};
        const channelId = isChannelId(String(body.channelId || ''))
            ? String(body.channelId)
            : 'workbuddy-cn';
        const rawRole = String(body.role || '').trim().toLowerCase();
        const role = ['system', 'developer', 'user', 'assistant', 'tool'].includes(rawRole)
            ? rawRole
            : 'user';
        const sampleText = String(body.text || '');
        const res = deps.promptSanitizer
            ? deps.promptSanitizer.sanitizeChatBody({ messages: [{ role, content: sampleText }] }, channelId)
            : { body: { messages: [{ role, content: sampleText }] }, hitCount: 0 };
        const outText = String(res.body.messages?.[0]?.content ?? sampleText);
        return { hitCount: res.hitCount, output: outText };
    });
    app.get('/api/settings/account-limiters', async () => {
        return { rules: deps.accountLimiter?.listRules() ?? [] };
    });
    app.put('/api/settings/account-limiters', async (req, reply) => {
        const body = req.body || {};
        if (!Array.isArray(body.rules)) {
            return reply.code(400).send({ error: '请求体必须包含 rules 数组' });
        }
        try {
            const saved = deps.accountLimiter?.saveRules(body.rules) ?? [];
            return { rules: saved };
        }
        catch (err) {
            return reply.code(400).send({ error: `保存限额规则失败: ${err?.message || String(err)}` });
        }
    });
    app.post('/api/settings/alerts/test', async (req, reply) => {
        if (!deps.notifier)
            return reply.code(500).send({ error: '告警模块未初始化' });
        const body = req.body || {};
        const gs = deps.globalSettingsRepo.get();
        const url = typeof body.alertWebhookUrl === 'string' && body.alertWebhookUrl.trim() ? body.alertWebhookUrl.trim() : gs.alertWebhookUrl;
        if (!url)
            return reply.code(400).send({ error: '请先填写 Webhook 地址再发送测试告警' });
        const res = await deps.notifier.notify({
            event: 'test_alert',
            level: 'info',
            title: '测试告警通知链路正常',
            message: `来自 ZYAPI 的连通性自检消息，当前节点运行正常。`,
        }, {
            force: true,
            url,
            type: body.alertWebhookType ?? gs.alertWebhookType,
            settingsOverride: { ...gs, alertTelegramChatId: body.alertTelegramChatId ?? gs.alertTelegramChatId },
        });
        if (!res.sent)
            return reply.code(400).send({ error: `测试告警发送失败: ${res.error || res.skipped || '未知错误'}` });
        return { ok: true, ...res };
    });
    app.get('/api/global/client-versions', async () => getClientVersionSnapshot());
    app.post('/api/global/client-versions/refresh', async (req) => {
        const body = req.body || {};
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : undefined;
        // Explicit admin refresh applies discovered versions to the runtime registry (legacy behavior).
        // Pass detectOnly=true to only observe without touching runtime state.
        return refreshAllClientVersions({ force: true, keys, apply: body.detectOnly !== true, reviewFor: key => deps.protocolWatchManager?.reviewFor(key) });
    });
    app.get('/api/backup/snapshots', async () => {
        const credentialEncryption = deps.accountRepo.getCredentialEncryptionStats?.() ?? { enabled: false, totalAccounts: 0, encryptedCount: 0, plaintextCount: 0 };
        if (!deps.dbPath || deps.dbPath === ':memory:')
            return { dir: null, items: [], credentialEncryption };
        const dir = path.join(path.dirname(deps.dbPath), 'backups');
        return { dir, items: deps.statsRepo.listHotBackups?.(dir) ?? [], credentialEncryption };
    });
    app.post('/api/backup/encrypt-credentials', async (_req, reply) => {
        try {
            return deps.accountRepo.migrateCredentialsEncryption();
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '加密迁移失败' });
        }
    });
    app.post('/api/backup/snapshot', async (req, reply) => {
        if (!deps.dbPath || deps.dbPath === ':memory:')
            return reply.code(400).send({ error: '内存数据库不支持磁盘热备' });
        const body = req.body || {};
        const keepDays = body.keepDays != null ? Number(body.keepDays) : 7;
        const dir = path.join(path.dirname(deps.dbPath), 'backups');
        return await deps.statsRepo.createHotBackup(dir, keepDays);
    });
    app.post('/api/backup/vacuum', async () => {
        const gs = deps.globalSettingsRepo.get();
        return deps.statsRepo.vacuumDatabase({ okDebugRetentionHours: gs.debugOkRetentionHours ?? 24, errDebugRetentionDays: 7 });
    });
    app.post('/api/settings/proactive-refresh/run', async () => {
        if (!deps.scheduler)
            return { checked: 0, refreshed: 0, failed: 0 };
        return deps.scheduler.runProactiveTokenRefreshPass();
    });
    // ── 6. Full Config JSON Export/Import & Online SQLite Snapshot Backup (Milestone 5) ──
    app.get('/api/backup/export-json', async (req, reply) => {
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return reply.code(403).send({ error: '禁止跨站导出全量备份' });
        }
        return buildFullBackupJson(deps);
    });
    app.post('/api/backup/import-json', async (req, reply) => {
        const body = req.body || {};
        try {
            return importFullBackupJson(deps, body);
        }
        catch (err) {
            const code = Number(err?.statusCode) || 400;
            const msg = err?.statusCode === 400 ? err.message : `全量备份导入失败（已回滚）: ${err?.message || String(err)}`;
            return reply.code(code).send({ error: msg });
        }
    });
    app.get('/api/backup/sqlite', async (req, reply) => {
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return reply.code(403).send({ error: '禁止跨站下载数据库备份' });
        }
        if (!deps.db) {
            return reply.code(500).send({ error: 'SQLite 数据库实例不可用' });
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-backup-'));
        try {
            fs.chmodSync(tmpDir, 0o700);
        }
        catch {
            // ignore chmod error on non-posix fs
        }
        const tmpFile = path.join(tmpDir, 'backup.db');
        const cleanupTmp = () => {
            try {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
            catch {
                // ignore cleanup error
            }
        };
        try {
            await runOnlineSqliteBackup(deps.db, tmpFile);
            try {
                fs.chmodSync(tmpFile, 0o600);
            }
            catch {
                // ignore chmod error on non-posix fs
            }
            const stream = fs.createReadStream(tmpFile);
            stream.once('close', cleanupTmp);
            stream.once('error', cleanupTmp);
            const dateStr = new Date().toISOString().slice(0, 10);
            return reply
                .header('Content-Type', 'application/x-sqlite3')
                .header('Content-Disposition', `attachment; filename="zyapi-${dateStr}.db"`)
                .send(stream);
        }
        catch (err) {
            cleanupTmp();
            throw err;
        }
    });
    // ── GitHub Online Hot-Update & Rollback Manager ──
    app.get('/api/system/update/status', async (_req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        return deps.updateManager.getStatus();
    });
    app.patch('/api/system/update/config', async (req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        try {
            const config = deps.updateManager.updateConfig(req.body || {});
            return { ok: true, config };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '更新配置校验失败' });
        }
    });
    app.post('/api/system/update/check', async (_req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        try {
            const result = await deps.updateManager.checkForUpdates();
            return { ok: true, ...result };
        }
        catch (err) {
            return reply.code(Number(err?.statusCode) || 502).send({ error: err?.message || '检测 GitHub 更新失败' });
        }
    });
    app.post('/api/system/update/preflight', async (_req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        try {
            return await deps.updateManager.runPreflight();
        }
        catch (err) {
            return reply.code(500).send({ error: err?.message || '环境体检失败' });
        }
    });
    app.get('/api/system/update/logs', async (_req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        return deps.updateManager.getWatchdogLogs();
    });
    app.post('/api/system/update/apply', async (req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        try {
            const body = req.body || {};
            // Internal/debug options (_dryRunNoRestart, allowDirty, runSmokeTest) are never accepted from HTTP.
            const job = deps.updateManager.startUpdate({
                ...(body.targetSha ? { targetSha: String(body.targetSha) } : {}),
                forceReset: body.forceReset === true,
                repairFingerprint: typeof body.repairFingerprint === 'string' ? body.repairFingerprint : undefined,
                immediate: body.immediate === true,
            });
            return { ok: true, job };
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ error: err?.message || '启动在线热更新失败' });
        }
    });
    app.post('/api/system/update/rollback', async (req, reply) => {
        if (!deps.updateManager) {
            return reply.code(503).send({ error: '系统更新管理器不可用' });
        }
        try {
            const job = deps.updateManager.startRollback(req.body || {});
            return { ok: true, job };
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ error: err?.message || '启动版本回滚失败' });
        }
    });
    app.post('/api/global/activities/catchup', async (req, reply) => {
        if (!deps.scheduler?.runDailyCatchupSweep) {
            return reply.code(503).send({ error: '活动调度模块不可用' });
        }
        try {
            const channelIds = Array.isArray(req.body?.channelIds) ? req.body.channelIds : null;
            return await deps.scheduler.runDailyCatchupSweep({
                channelIds,
                force: Boolean(req.body?.force),
            });
        }
        catch (err) {
            return reply.code(500).send({ ok: false, error: err?.message || '触发全局兜底补签失败' });
        }
    });
    // ── 6b. Optional Built-in Client Disguise Watch (official version tracker + audit) ──
    app.get('/api/system/disguise-watch/status', async (_req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        return deps.disguiseWatchManager.getStatus();
    });
    app.patch('/api/system/disguise-watch/config', async (req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        try {
            const res = deps.disguiseWatchManager.saveConfig(req.body || {});
            return { ok: true, ...res };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '保存伪装监控配置失败' });
        }
    });
    app.post('/api/system/disguise-watch/check', async (_req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        try {
            return await deps.disguiseWatchManager.runCheck({ trigger: 'manual' });
        }
        catch (err) {
            return reply.code(502).send({ ok: false, error: err?.message || '伪装监控巡检失败' });
        }
    });
    app.post('/api/system/disguise-watch/audit', async (_req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        try {
            const audit = deps.disguiseWatchManager.runAudit();
            return { ok: true, audit };
        }
        catch (err) {
            return reply.code(500).send({ error: err?.message || '伪装审计失败' });
        }
    });
    app.post('/api/system/disguise-watch/recover', async (req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        try {
            const queued = deps.disguiseWatchManager.recoverPendingRetries({
                trigger: 'manual-recover',
                force: Boolean(req.body?.force),
            });
            return { ok: true, queued, count: queued.length };
        }
        catch (err) {
            return reply.code(500).send({ ok: false, error: err?.message || '触发自主迭代恢复失败' });
        }
    });
    app.post('/api/system/disguise-watch/action', async (req, reply) => {
        if (!deps.disguiseWatchManager) {
            return reply.code(503).send({ error: '客户端伪装监控模块不可用' });
        }
        const body = req.body || {};
        try {
            const res = await deps.disguiseWatchManager.performUpdateAction({
                action: body.action,
                key: body.key,
                to: body.to,
                keys: body.keys,
                pushAfterDeploy: Boolean(body.pushAfterDeploy),
                modelKey: typeof body.modelKey === 'string' ? body.modelKey.trim() : '',
                applyOverrides: body.applyOverrides !== false,
                instructions: typeof body.instructions === 'string' ? body.instructions.trim() : '',
                patchId: typeof body.patchId === 'string' ? body.patchId.trim() : '',
            });
            return res;
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ ok: false, error: err?.message || '执行伪装更新操作失败' });
        }
    });

    app.get('/api/system/protocol-watch/status', async (_req, reply) => {
        if (!deps.protocolWatchManager) return reply.code(503).send({ error: '上游接口状态模块不可用' });
        return deps.protocolWatchManager.getStatus();
    });
    app.patch('/api/system/protocol-watch/config', async (req, reply) => {
        if (!deps.protocolWatchManager) return reply.code(503).send({ error: '上游接口状态模块不可用' });
        try { return { ok: true, ...deps.protocolWatchManager.saveConfig(req.body || {}) }; }
        catch (err) { return reply.code(400).send({ error: err?.message || '保存失败' }); }
    });
    app.post('/api/system/protocol-watch/check', async (_req, reply) => {
        if (!deps.protocolWatchManager) return reply.code(503).send({ error: '上游接口状态模块不可用' });
        try { return await deps.protocolWatchManager.runCheck({ trigger: 'manual' }); }
        catch (err) { return reply.code(502).send({ ok: false, error: err?.message || '检查失败' }); }
    });
    app.post('/api/system/protocol-watch/action', async (req, reply) => {
        if (!deps.protocolWatchManager) return reply.code(503).send({ error: '上游接口状态模块不可用' });
        try { return await deps.protocolWatchManager.performAction(req.body || {}); }
        catch (err) { return reply.code(Number(err?.statusCode) || 400).send({ ok: false, error: err?.message || '操作失败' }); }
    });
    app.patch('/api/system/protocol-watch/endpoints/:channelId', async (req, reply) => {
        if (!deps.protocolWatchManager) return reply.code(503).send({ error: '上游接口状态模块不可用' });
        try { return { ok: true, endpoint: deps.protocolWatchManager.saveEndpointConfig(req.params.channelId, req.body || {}) }; }
        catch (err) { return reply.code(400).send({ ok: false, error: err?.message || '保存失败' }); }
    });
    // ── 6c. Optional Built-in Protocol Update & External-Key Push/Sync Hub ──
    // External key-authenticated federation endpoints (exempt from admin password; strictly key-verified)
    // Federation endpoints are public (no admin password). Authenticate from headers in onRequest so an
    // unauthenticated caller never gets a body parsed, and cap each route's body far below the global 100MB.
    const PROTOCOL_SYNC_SMALL_BODY = 64 * 1024;
    const PROTOCOL_SYNC_PUSH_BODY = 4 * 1024 * 1024;
    const protocolSyncPublishGate = async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ ok: false, error: '协议同步模块不可用' });
        }
        const auth = deps.protocolSyncManager.verifyPublishKey(req);
        if (!auth.ok) {
            return reply.code(auth.status || 401).send({ ok: false, error: auth.error });
        }
        req.protocolSyncAuth = auth;
    };
    const protocolSyncReceiveGate = async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ ok: false, error: '协议同步模块不可用' });
        }
        const auth = deps.protocolSyncManager.verifyReceiveKey(req);
        if (!auth.ok) {
            return reply.code(auth.status || 401).send({ ok: false, error: auth.error });
        }
    };
    app.get('/api/protocol-sync/feed', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ ok: false, error: '协议同步模块不可用' });
        }
        const auth = deps.protocolSyncManager.verifyPublishKey(req);
        if (!auth.ok) {
            return reply.code(auth.status || 401).send({ ok: false, error: auth.error });
        }
        return deps.protocolSyncManager.buildFeedPayload({
            allowedClients: auth.keyRecord.allowedClients || ['*'],
        });
    });
    app.post('/api/protocol-sync/subscribe', { bodyLimit: PROTOCOL_SYNC_SMALL_BODY, onRequest: protocolSyncPublishGate }, async (req, reply) => {
        const auth = req.protocolSyncAuth;
        if (!auth?.ok) {
            return reply.code(401).send({ ok: false, error: '外接协议同步 Key 校验失败' });
        }
        const body = req.body || {};
        try {
            const allowed = auth.keyRecord.allowedClients || ['*'];
            const requestedRaw = Array.isArray(body.clientKeys) && body.clientKeys.length > 0 ? body.clientKeys.map(String) : allowed;
            let requested = requestedRaw;
            if (!allowed.includes('*')) {
                // Never silently widen: an out-of-scope or wildcard request must fail closed.
                const outOfScope = requestedRaw.includes('*') || requestedRaw.some((k) => !allowed.includes(k));
                if (outOfScope) {
                    return reply.code(403).send({ ok: false, error: '订阅的客户端超出该外接 Key 的允许范围' });
                }
                requested = requestedRaw;
            }
            const sub = deps.protocolSyncManager.addSubscriber({
                name: body.subscriberName || body.name,
                callbackUrl: body.callbackUrl,
                callbackKey: body.callbackKey,
                clientKeys: requested,
                enabled: true,
            }, { source: 'key-subscribe', keyId: auth.keyRecord.id });
            const feed = deps.protocolSyncManager.buildFeedPayload({ allowedClients: sub.clientKeys });
            return { ...feed, subscribed: true, subscriberId: sub.id };
        }
        catch (err) {
            return reply.code(400).send({ ok: false, error: err?.message || '注册推送订阅失败' });
        }
    });
    app.post('/api/protocol-sync/unsubscribe', { bodyLimit: PROTOCOL_SYNC_SMALL_BODY, onRequest: protocolSyncPublishGate }, async (req, reply) => {
        const auth = req.protocolSyncAuth;
        if (!auth?.ok) {
            return reply.code(401).send({ ok: false, error: '外接协议同步 Key 校验失败' });
        }
        const body = req.body || {};
        try {
            return deps.protocolSyncManager.removeSubscriber(body.subscriberId || body.callbackUrl, { keyId: auth.keyRecord.id });
        }
        catch (err) {
            return reply.code(404).send({ ok: false, error: err?.message || '取消订阅失败' });
        }
    });
    app.post('/api/protocol-sync/receive', { bodyLimit: PROTOCOL_SYNC_PUSH_BODY, onRequest: protocolSyncReceiveGate }, async (req, reply) => {
        const res = deps.protocolSyncManager.receivePush(req, req.body || {});
        return reply.code(res.status || (res.ok ? 200 : 400)).send(res);
    });

    // Admin management endpoints for Protocol Sync Hub
    app.get('/api/system/protocol-sync/status', async (_req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        return deps.protocolSyncManager.getStatus();
    });
    app.patch('/api/system/protocol-sync/config', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.saveConfig(req.body || {});
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '保存协议同步配置失败' });
        }
    });
    app.post('/api/system/protocol-sync/receive-key/reveal', async (_req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        return deps.protocolSyncManager.revealReceiveKey();
    });
    app.put('/api/system/protocol-sync/clients/:key', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            const body = req.body || {};
            const saved = deps.protocolSyncManager.upsertClientProtocol({ ...body, key: req.params.key }, { source: 'local' });
            let pushResult = null;
            if (body.pushNow) {
                pushResult = await deps.protocolSyncManager.pushToSubscribers({ clientKeys: [saved.key], trigger: 'manual-update' });
            }
            return { ok: true, client: saved, pushResult };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '保存客户端协议配置失败' });
        }
    });
    app.delete('/api/system/protocol-sync/clients/:key', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.deleteClientProtocol(req.params.key);
        }
        catch (err) {
            return reply.code(404).send({ error: err?.message || '删除客户端协议失败' });
        }
    });
    app.post('/api/system/protocol-sync/clients/:key/probe', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            const commit = Boolean(req.body && req.body.commit === true);
            return await deps.protocolSyncManager.probeCustomClient(req.params.key, { commit });
        }
        catch (err) {
            return reply.code(502).send({ ok: false, error: err?.message || '探测自定义客户端版本失败' });
        }
    });
    app.post('/api/system/protocol-sync/publish-keys', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'receiver') {
            return reply.code(403).send({ error: '当前为仅接收端模式，已禁用发送端操作' });
        }
        try {
            return deps.protocolSyncManager.createPublishKey(req.body || {});
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '签发外接同步密钥失败' });
        }
    });
    app.patch('/api/system/protocol-sync/publish-keys/:id', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.updatePublishKey(req.params.id, req.body || {});
        }
        catch (err) {
            return reply.code(404).send({ error: err?.message || '更新外接同步密钥失败' });
        }
    });
    app.delete('/api/system/protocol-sync/publish-keys/:id', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.deletePublishKey(req.params.id);
        }
        catch (err) {
            return reply.code(404).send({ error: err?.message || '删除外接同步密钥失败' });
        }
    });
    app.post('/api/system/protocol-sync/subscribers', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'receiver') {
            return reply.code(403).send({ error: '当前为仅接收端模式，已禁用发送端操作' });
        }
        try {
            const sub = deps.protocolSyncManager.addSubscriber(req.body || {}, { source: 'manual' });
            return { ok: true, subscriber: { ...sub, callbackKey: undefined, hasCallbackKey: true } };
        }
        catch (err) {
            return reply.code(Number(err?.statusCode) || 400).send({ error: err?.message || '添加下游推送目标失败' });
        }
    });
    app.delete('/api/system/protocol-sync/subscribers/:id', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.removeSubscriber(req.params.id);
        }
        catch (err) {
            return reply.code(404).send({ error: err?.message || '删除下游推送目标失败' });
        }
    });
    app.post('/api/system/protocol-sync/push', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'receiver') {
            return reply.code(403).send({ error: '当前为仅接收端模式，已禁用发送端推送' });
        }
        const body = req.body || {};
        try {
            return await deps.protocolSyncManager.pushToSubscribers({
                clientKeys: Array.isArray(body.clientKeys) ? body.clientKeys : null,
                subscriberId: body.subscriberId || null,
                trigger: 'manual',
            });
        }
        catch (err) {
            return reply.code(502).send({ ok: false, error: err?.message || '推送协议更新失败' });
        }
    });
    app.post('/api/system/protocol-sync/upstreams', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'publisher') {
            return reply.code(403).send({ error: '当前为仅发送端模式，已禁用接收端操作' });
        }
        try {
            const ups = deps.protocolSyncManager.addUpstream(req.body || {});
            let syncResult = null;
            if (req.body?.syncNow !== false) {
                try {
                    syncResult = await deps.protocolSyncManager.syncFromUpstream(ups.id);
                } catch (syncErr) {
                    syncResult = { ok: false, error: syncErr?.message || String(syncErr) };
                }
            }
            return { ok: true, upstream: { ...ups, apiKey: undefined, hasApiKey: true }, syncResult };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '添加上游同步源失败' });
        }
    });
    app.delete('/api/system/protocol-sync/upstreams/:id', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        try {
            return deps.protocolSyncManager.deleteUpstream(req.params.id);
        }
        catch (err) {
            return reply.code(404).send({ error: err?.message || '删除上游同步源失败' });
        }
    });
    app.post('/api/system/protocol-sync/upstreams/:id/sync', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'publisher') {
            return reply.code(403).send({ error: '当前为仅发送端模式，已禁用接收端操作' });
        }
        try {
            return await deps.protocolSyncManager.syncFromUpstream(req.params.id, {
                registerPush: req.body?.registerPush,
            });
        }
        catch (err) {
            return reply.code(502).send({ ok: false, error: err?.message || '同步上游协议失败' });
        }
    });
    app.post('/api/system/protocol-sync/sync-all', async (_req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'publisher') {
            return reply.code(403).send({ error: '当前为仅发送端模式，已禁用接收端操作' });
        }
        return deps.protocolSyncManager.syncAllUpstreams();
    });
    app.post('/api/system/protocol-sync/incoming/apply', async (req, reply) => {
        if (!deps.protocolSyncManager) {
            return reply.code(503).send({ error: '协议同步模块不可用' });
        }
        if (deps.protocolSyncManager.getRoleMode?.() === 'publisher') {
            return reply.code(403).send({ error: '当前为仅发送端模式，已禁用接收端操作' });
        }
        try {
            const body = req.body || {};
            return deps.protocolSyncManager.applyIncomingPending({
                keys: Array.isArray(body.keys) ? body.keys : null,
                apply: body.apply !== false,
            });
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '处理待确认的协议更新失败' });
        }
    });
    // ── 7. Universal OSS/S3 Cloud Backup Center ─────────────────────────
    app.get('/api/system/oss-backup/config', async (_req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        return deps.ossBackupManager.getStatus();
    });
    app.put('/api/system/oss-backup/config', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        try {
            const status = deps.ossBackupManager.saveConfig(req.body || {});
            return { ok: true, ...status };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '保存 OSS 备份配置失败' });
        }
    });
    app.post('/api/system/oss-backup/test', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        try {
            const res = await deps.ossBackupManager.testConnection(req.body && Object.keys(req.body).length > 0 ? req.body : null);
            return res;
        }
        catch (err) {
            return reply.code(400).send({ ok: false, error: err?.message || 'OSS 连通性测试失败' });
        }
    });
    app.post('/api/system/oss-backup/run', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        const body = req.body || {};
        try {
            const res = await deps.ossBackupManager.runBackup({
                trigger: 'manual',
                format: typeof body.format === 'string' && body.format.trim() ? body.format.trim() : null,
            });
            return res;
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ ok: false, error: err?.message || '执行 OSS 备份失败' });
        }
    });
    app.get('/api/system/oss-backup/list', async (_req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        try {
            return await deps.ossBackupManager.listBackups();
        }
        catch (err) {
            return reply.code(400).send({ ok: false, error: err?.message || '拉取云端备份列表失败' });
        }
    });
    app.get('/api/system/oss-backup/download', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
            return reply.code(403).send({ error: '禁止跨站下载备份文件' });
        }
        const key = String(req.query?.key || '').trim();
        if (!key) {
            return reply.code(400).send({ error: '缺少云端备份对象 key 参数' });
        }
        try {
            const dl = await deps.ossBackupManager.downloadBackup(key);
            const safeAscii = dl.fileName.replace(/[^\w.-]/g, '_');
            const encodedUtf8 = encodeURIComponent(dl.fileName);
            return reply
                .header('Content-Type', dl.contentType || 'application/octet-stream')
                .header('Content-Disposition', `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`)
                .send(dl.buffer);
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ error: err?.message || '下载云端备份失败' });
        }
    });
    app.post('/api/system/oss-backup/restore', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        const key = String(req.body?.key || '').trim();
        if (!key) {
            return reply.code(400).send({ error: '请先指定要恢复的云端备份文件 key' });
        }
        try {
            return await deps.ossBackupManager.restoreBackup(key);
        }
        catch (err) {
            const status = Number(err?.statusCode) || 400;
            return reply.code(status).send({ error: err?.message || '从 OSS 云端恢复失败' });
        }
    });
    app.delete('/api/system/oss-backup/object', async (req, reply) => {
        if (!deps.ossBackupManager) {
            return reply.code(503).send({ error: 'OSS 云备份管理器不可用' });
        }
        const key = String(req.body?.key || req.query?.key || '').trim();
        if (!key) {
            return reply.code(400).send({ error: '缺少要删除的云端备份文件 key' });
        }
        try {
            return await deps.ossBackupManager.deleteBackup(key);
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '删除云端备份失败' });
        }
    });
    // ── Account Risk-Control & 401 Circuit-Breaker Quarantine + Weekly Unban Probe ──
    app.get('/api/global/quarantine', async () => {
        const now = Date.now();
        const status = deps.quarantineManager
            ? deps.quarantineManager.getStatus(now)
            : {
                config: { enabled: true, auth401Enabled: true, probeIntervalDays: 7, authFailureThreshold: 3, riskFailureThreshold: 1, transientRetryHours: 6 },
                running: false,
                summary: { total: 0, dueNow: 0, riskBlocked: 0, auth401: 0, confirmed: 0, pendingVerification: 0, recoveredCount: 0 },
                items: [],
                recentRecoveries: [],
            };
        const pxMap = new Map((deps.proxyRepo?.listAll?.() || []).map((p) => [p.id, p]));
        const cdMap = deps.cooldownRepo?.listAllActive?.(now) ?? {};
        const allFlaggedAccounts = [];
        const allDiagnoses = [];
        for (const cid of CHANNEL_IDS) {
            const journalEntries = deps.scheduler?.journal?.entries?.(cid, now) || [];
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                const px = acc.proxyMode === 'bound' && acc.proxyId ? (pxMap.get(acc.proxyId) || null) : null;
                const diag = diagnoseAccountStatus(acc, {
                    quarantineEntry: deps.quarantineManager?.getEntry?.(acc.id) ?? null,
                    liveStrike: deps.quarantineManager?.getLiveStrike?.(acc.id) ?? null,
                    proxy: px,
                    proxyMissing: acc.proxyMode === 'bound' && (!acc.proxyId || !px),
                    modelCooldowns: cdMap[acc.id] ?? [],
                    limitStatus: deps.accountLimiter?.evaluate?.(acc, false, now) ?? null,
                    journalEntries,
                    now,
                });
                allDiagnoses.push(diag);
                if (diag.code !== 'healthy' && diag.code !== 'manual_disabled') {
                    allFlaggedAccounts.push({
                        accountId: acc.id,
                        channelId: cid,
                        channelName: deps.registry[cid]?.meta?.name || cid,
                        accountName: acc.name,
                        enabled: acc.enabled,
                        diagnosis: diag,
                    });
                }
            }
        }
        return {
            ...status,
            issueSummary: summarizeDiagnoses(allDiagnoses),
            allFlaggedAccounts,
        };
    });
    app.put('/api/global/quarantine/config', async (req, reply) => {
        if (!deps.quarantineManager) {
            return reply.code(503).send({ error: '隔断试探管理器未就绪' });
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const config = deps.quarantineManager.updateConfig(body);
        return { ok: true, config, status: deps.quarantineManager.getStatus() };
    });
    app.post('/api/global/quarantine/probe', async (req, reply) => {
        if (!deps.quarantineManager) {
            return reply.code(503).send({ error: '隔断试探管理器未就绪' });
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.channelId && body.accountId) {
            const res = await deps.quarantineManager.probeAccount(String(body.channelId), String(body.accountId), { force: true });
            return { ok: res.ok, single: true, result: res, status: deps.quarantineManager.getStatus() };
        }
        const dueOnly = body.forceAll ? false : (body.dueOnly !== false);
        const maxBatch = Number.isFinite(Number(body.maxBatch)) ? Math.min(50, Math.max(1, Math.round(Number(body.maxBatch)))) : 20;
        const sweep = await deps.quarantineManager.runDueProbes({ dueOnly, maxBatch });
        return { ok: !sweep.skipped, ...sweep, status: deps.quarantineManager.getStatus() };
    });
}
