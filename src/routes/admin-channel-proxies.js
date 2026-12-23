import { CHANNEL_IDS } from '../types/channel.js';
import { buildAgentForProxyUrl } from '../core/egress/proxy-agent-factory.js';
import { normalizeFlexibleProxyLine } from '../db/repos/proxy-repo.js';
import { tcpPingHost } from '../core/egress/account-transport.js';

export function registerAdminChannelProxyRoutes(app, deps, helpers) {
    const { assertChannelId } = helpers;

    // ── Proxies (backward-compatible aliases delegating to unified Global Proxy Pool) ──
    app.get('/api/channels/:channelId/proxies', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return { channelId, proxies: deps.proxyRepo.listAll() };
    });
    app.post('/api/channels/:channelId/proxies', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        try {
            if (typeof body.batchText === 'string') {
                const defaultProtocol = String(body.defaultProtocol || 'socks5h').trim().toLowerCase() || 'socks5h';
                const lines = body.batchText
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .filter((l) => l && !l.startsWith('#'));
                const created = [];
                const errors = [];
                lines.forEach((line, idx) => {
                    const [urlPart, ...rest] = line.split(/\s+/);
                    const labelPart = rest.join(' ').trim();
                    try {
                        const normalizedUrl = normalizeFlexibleProxyLine(urlPart, defaultProtocol);
                        created.push(deps.proxyRepo.createOrReuse({ url: normalizedUrl, label: labelPart || `节点-${idx + 1}` }, 'global').proxy);
                    }
                    catch (lineErr) {
                        errors.push({ line, error: lineErr?.message || '格式无效' });
                    }
                });
                if (created.length === 0 && errors.length > 0) {
                    return reply.code(400).send({ error: `批量导入代理全部失败: ${errors[0].error}`, errors });
                }
                return { count: created.length, proxies: created, errors };
            }
            const res = deps.proxyRepo.createOrReuse({ label: body.label, url: String(body.url || '') }, 'global');
            return { proxy: res.proxy, reused: res.reused };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '添加代理失败' });
        }
    });
    app.post('/api/channels/:channelId/proxies/:proxyId/test', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const proxyId = String(req.params.proxyId);
        const proxy = deps.proxyRepo.getById(proxyId);
        if (!proxy)
            return reply.code(404).send({ error: '代理不存在' });
        let httpsAgent = null;
        let httpAgent = null;
        try {
            const tcp = await tcpPingHost(proxy.host, proxy.port, 3500);
            if (!tcp.ok)
                throw new Error(`代理端口不可达 (${tcp.error})`);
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
                if (res.status < 200 || res.status >= 300)
                    throw new Error(`HTTP ${res.status}`);
                const parsed = parseFn(res.data);
                if (!parsed || !parsed.exitIp)
                    throw new Error('empty geoip');
                return { ...parsed, latencyMs: Math.max(1, Date.now() - t0) };
            };
            let winner;
            try {
                winner = await Promise.any([
                    runProbe('http://myip.ipip.net/json', true, (d) => d?.ret === 'ok' && d?.data?.ip
                        ? { exitIp: String(d.data.ip).trim(), exitRegion: Array.from(new Set((d.data.location || []).filter(Boolean))).slice(0, 3).join(' · ') || '连通正常' }
                        : null),
                    runProbe('http://ip-api.com/json/?fields=status,countryCode,regionName,city,as,isp,query', true, (d) => d?.status === 'success' && d?.query
                        ? { exitIp: String(d.query).trim(), exitRegion: [d.countryCode, d.city || d.regionName, d.isp].filter(Boolean).join(' · ') || '连通正常' }
                        : null),
                    runProbe('https://ipinfo.io/json', false, (d) => d?.ip
                        ? { exitIp: String(d.ip).trim(), exitRegion: [d.country, d.city || d.region].filter(Boolean).join(' · ') || '连通正常' }
                        : null),
                ]);
            }
            catch (aggErr) {
                const firstErr = Array.isArray(aggErr?.errors) && aggErr.errors[0] ? aggErr.errors[0].message : aggErr?.message;
                throw new Error(firstErr || '所有出口探针均超时或不可达');
            }
            finally {
                raceAbort.abort();
            }
            const exitRegion = `${winner.exitRegion} · 握手 ${tcp.latencyMs}ms`;
            deps.proxyRepo.updateCheckResult(proxyId, {
                probeOk: true,
                exitIp: winner.exitIp,
                exitRegion,
                latencyMs: winner.latencyMs,
                lastError: null,
            });
            return { ok: true, exitIp: winner.exitIp, exitRegion, latencyMs: winner.latencyMs, tcpLatencyMs: tcp.latencyMs, protocol: proxy.protocol };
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
            return reply.code(502).send({ ok: false, error: errMsg });
        }
        finally {
            try { httpsAgent?.destroy(); } catch {}
            if (httpAgent && httpAgent !== httpsAgent) {
                try { httpAgent.destroy(); } catch {}
            }
        }
    });
    app.delete('/api/channels/:channelId/proxies/:proxyId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const proxyId = String(req.params.proxyId);
        let disabledAccountCount = 0;
        for (const cid of CHANNEL_IDS) {
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                const profiles = cid === 'custom-api' ? acc?.credentials?._keyProfiles : null;
                const matchesKeyProxy = Boolean(profiles && typeof profiles === 'object' && !Array.isArray(profiles) && Object.values(profiles).some((p) => p && p.proxyMode === 'bound' && p.proxyId === proxyId));
                if (acc.proxyId === proxyId || matchesKeyProxy) {
                    deps.transport.agentFactory.evictAccount(acc.id);
                    if (acc.proxyId === proxyId && acc.proxyMode === 'bound') {
                        deps.accountRepo.update(cid, acc.id, {
                            enabled: false,
                            proxyId: null,
                            lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏',
                        });
                        disabledAccountCount++;
                    }
                }
            }
        }
        const deleted = deps.proxyRepo.delete(proxyId);
        return { deleted, disabledAccountCount };
    });
}
