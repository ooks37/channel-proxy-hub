import type { FastifyInstance } from 'fastify';
import { CHANNEL_IDS, isChannelId, type ChannelId, type ChannelPod } from '../types/channel.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ProxyRepo } from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import { importLegacyAccountsAutoDispatch } from '../core/importer/legacy-importer.js';

export interface AdminGlobalResourceDeps {
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  statsRepo: StatsRepo;
  transport: AccountTransport;
}

export function registerAdminGlobalResourceRoutes(
  app: FastifyInstance,
  deps: AdminGlobalResourceDeps
): void {
  const probeProxy = async (proxyId: string) => {
    const proxy = deps.proxyRepo.getById(proxyId);
    if (!proxy) return null;
    const start = Date.now();
    const res = await deps.transport.requestWithExplicitProxy<Record<string, any>>('bound', proxy, {
      method: 'GET',
      url: 'https://api.ipify.org?format=json',
      timeoutMs: 12_000,
    });
    const latencyMs = Date.now() - start;
    const exitIp = String(res.data?.ip || '').trim() || null;
    deps.proxyRepo.updateCheckResult(proxyId, {
      exitIp,
      exitRegion: proxy.protocol === 'socks5h' ? 'socks5h 远端DNS通过' : '连通正常',
      latencyMs,
    });
    return { ok: true, id: proxyId, label: proxy.label, exitIp, latencyMs, protocol: proxy.protocol };
  };

  // ── 1. Unified Global Shared Proxy Pool (Managed Once, Referenced by All 8 Pods) ──
  app.get('/api/proxies', async () => {
    const proxies = deps.proxyRepo.listAll();
    const boundByProxy = new Map<string, Array<{ id: string; channelId: ChannelId; channelName: string; name: string }>>();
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
    return {
      proxies: proxies.map((p) => {
        const boundAccounts = boundByProxy.get(p.id) ?? [];
        return {
          ...p,
          boundCount: boundAccounts.length,
          boundAccounts,
        };
      }),
    };
  });

  app.post('/api/proxies', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      if (typeof body.batchText === 'string') {
        const lines = body.batchText
          .split(/\r?\n/)
          .map((l: string) => l.trim())
          .filter((l: string) => l && !l.startsWith('#'));
        let createdCount = 0;
        let reusedCount = 0;
        const proxies = lines.map((line: string, idx: number) => {
          const [urlPart, ...rest] = line.split(/\s+/);
          const labelPart = rest.join(' ').trim();
          const res = deps.proxyRepo.createOrReuse(
            { url: urlPart, label: labelPart || `节点-${idx + 1}` },
            'global'
          );
          if (res.reused) reusedCount++;
          else createdCount++;
          return res.proxy;
        });
        return { count: proxies.length, createdCount, reusedCount, proxies };
      }
      const res = deps.proxyRepo.createOrReuse(
        { label: body.label, url: String(body.url || '') },
        'global'
      );
      return { proxy: res.proxy, reused: res.reused };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '添加代理失败' });
    }
  });

  app.post('/api/proxies/:proxyId/test', async (req, reply) => {
    const proxyId = String((req.params as Record<string, string>).proxyId);
    const proxy = deps.proxyRepo.getById(proxyId);
    if (!proxy) return reply.code(404).send({ error: '代理节点不存在' });
    try {
      const result = await probeProxy(proxyId);
      return result;
    } catch (err: any) {
      return reply.code(502).send({ ok: false, error: err?.message || '代理连通性测试失败' });
    }
  });

  app.post('/api/proxies/test-all', async () => {
    const proxies = deps.proxyRepo.listAll();
    const results: Array<{ id: string; label: string; ok: boolean; exitIp?: string | null; latencyMs?: number; error?: string }> = [];
    const queue = [...proxies];
    const worker = async () => {
      while (queue.length > 0) {
        const px = queue.shift()!;
        try {
          const r = await probeProxy(px.id);
          results.push({ id: px.id, label: px.label, ok: true, exitIp: r?.exitIp, latencyMs: r?.latencyMs });
        } catch (err: any) {
          results.push({ id: px.id, label: px.label, ok: false, error: err?.message || '连接超时' });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, proxies.length)) }, () => worker()));
    const okCount = results.filter((r) => r.ok).length;
    return { total: results.length, okCount, results };
  });

  app.delete('/api/proxies/:proxyId', async (req) => {
    const proxyId = String((req.params as Record<string, string>).proxyId);
    // Evict pooled agents across ALL 8 channels so Fail-Closed engages immediately on every bound account
    for (const cid of CHANNEL_IDS) {
      for (const acc of deps.accountRepo.listByChannel(cid)) {
        if (acc.proxyId === proxyId) {
          deps.transport.agentFactory.evictAccount(acc.id);
        }
      }
    }
    const deleted = deps.proxyRepo.delete(proxyId);
    return { deleted };
  });

  // ── 2. Global Overview (Cross-Pod Analytics, Directory & Unified Legacy Import) ──
  app.get('/api/global/overview', async (req) => {
    const rawFilter = String((req.query as Record<string, string>).channelId || '').trim();
    const filterChannel = isChannelId(rawFilter) ? rawFilter : undefined;
    const report = deps.statsRepo.getGlobalReport();
    const recentLogs = deps.statsRepo.listGlobalRequestLogs(60, filterChannel);
    const totalProxies = deps.proxyRepo.listAll().length;

    const channels = CHANNEL_IDS.map((cid) => {
      const pod = deps.registry[cid];
      const accounts = deps.accountRepo.listByChannel(cid);
      const models = deps.modelRepo.listByChannel(cid);
      const config = deps.configRepo.getOrCreate(cid, {
        checkinCron: pod.meta.defaultCheckinCron,
        claimCron: pod.meta.defaultClaimCron,
        defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
      });
      const stats = report.perChannel[cid] || {
        requests: 0,
        successRate: 1,
        totalTokens: 0,
        cacheHitRate: 0,
        avgLatencyMs: 0,
      };
      return {
        channelId: cid,
        name: pod.meta.name,
        badge: pod.meta.badge,
        apiKey: config.apiKey,
        autoCheckinEnabled: config.autoCheckinEnabled,
        checkinCron: config.checkinCron,
        accountCount: accounts.length,
        enabledAccountCount: accounts.filter((a) => a.enabled).length,
        boundProxyCount: accounts.filter((a) => a.proxyMode === 'bound').length,
        enabledModelCount: models.filter((m) => m.enabled).length,
        ...stats,
      };
    });

    return {
      overview: report.overview,
      hourly24h: report.hourly24h,
      daily30d: report.daily30d,
      totalProxies,
      channels,
      recentLogs,
    };
  });

  app.post('/api/global/import-legacy', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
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
}
