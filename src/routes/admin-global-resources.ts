import type { FastifyInstance } from 'fastify';
import { CHANNEL_IDS, isChannelId, type ChannelId, type ChannelPod } from '../types/channel.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ProxyRepo } from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { ApiKeyRepo, GlobalSettingsRepo } from '../db/repos/api-key-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import type { PromptSanitizer } from '../core/disguise/prompt-sanitizer.js';
import type { AccountLimiter } from '../core/router/account-limiter.js';
import type { ChannelScheduler } from '../core/scheduler/channel-scheduler.js';
import { importLegacyAccountsAutoDispatch } from '../core/importer/legacy-importer.js';

export interface AdminGlobalResourceDeps {
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  statsRepo: StatsRepo;
  apiKeyRepo: ApiKeyRepo;
  globalSettingsRepo: GlobalSettingsRepo;
  transport: AccountTransport;
  promptSanitizer?: PromptSanitizer;
  accountLimiter?: AccountLimiter;
  scheduler?: ChannelScheduler;
}

export function registerAdminGlobalResourceRoutes(
  app: FastifyInstance,
  deps: AdminGlobalResourceDeps
): void {
  const evictProxyBoundAccounts = (proxyId: string) => {
    for (const cid of CHANNEL_IDS) {
      for (const acc of deps.accountRepo.listByChannel(cid)) {
        if (acc.proxyId === proxyId) {
          deps.transport.agentFactory.evictAccount(acc.id);
        }
      }
    }
  };

  const probeProxy = async (proxyId: string) => {
    const proxy = deps.proxyRepo.getById(proxyId);
    if (!proxy) return null;
    const start = Date.now();
    try {
      // 1. Try ipwho.is for GeoIP country/city + ASN through the bound proxy
      let exitIp: string | null = null;
      let exitRegion: string | null = null;
      try {
        const geoRes = await deps.transport.requestWithExplicitProxy<Record<string, any>>('bound', proxy, {
          method: 'GET',
          url: 'https://ipwho.is/',
          timeoutMs: 10_000,
        });
        if (geoRes.status >= 200 && geoRes.status < 300 && geoRes.data?.ip && geoRes.data?.success !== false) {
          exitIp = String(geoRes.data.ip).trim();
          const country = String(geoRes.data.country_code || geoRes.data.country || '').trim();
          const city = String(geoRes.data.city || geoRes.data.region || '').trim();
          const asn = geoRes.data.connection?.asn ? `AS${geoRes.data.connection.asn}` : '';
          const org = String(geoRes.data.connection?.isp || geoRes.data.connection?.org || '').trim();
          exitRegion = [country, city, asn || org].filter(Boolean).join(' · ') || '连通正常';
        }
      } catch {
        // Fallback to api.ipify.org if ipwho.is is rate-limited
      }

      if (!exitIp) {
        const res = await deps.transport.requestWithExplicitProxy<Record<string, any>>('bound', proxy, {
          method: 'GET',
          url: 'https://api.ipify.org?format=json',
          timeoutMs: 10_000,
        });
        exitIp = String(res.data?.ip || '').trim() || null;
        if (!exitIp) {
          throw new Error(`探针未返回有效出口 IP (HTTP ${res.status})`);
        }
        exitRegion = proxy.protocol === 'socks5h' ? 'socks5h 远端DNS通过' : '连通正常';
      }

      const latencyMs = Date.now() - start;
      deps.proxyRepo.updateCheckResult(proxyId, {
        probeOk: true,
        exitIp,
        exitRegion,
        latencyMs,
        lastError: null,
      });
      return { ok: true, id: proxyId, label: proxy.label, exitIp, exitRegion, latencyMs, protocol: proxy.protocol };
    } catch (err: any) {
      const errMsg = err?.message || '代理连通性测试失败';
      // Persist probe failure & clear stale green exitIp!
      deps.proxyRepo.updateCheckResult(proxyId, {
        probeOk: false,
        exitIp: null,
        exitRegion: null,
        latencyMs: null,
        lastError: errMsg,
      });
      throw new Error(errMsg);
    }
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
            { url: urlPart, label: labelPart || `节点-${idx + 1}`, groupTag: body.groupTag },
            'global'
          );
          if (res.reused) reusedCount++;
          else createdCount++;
          return res.proxy;
        });
        return { count: proxies.length, createdCount, reusedCount, proxies };
      }
      const res = deps.proxyRepo.createOrReuse(
        { label: body.label, groupTag: body.groupTag, url: String(body.url || '') },
        'global'
      );
      return { proxy: res.proxy, reused: res.reused };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '添加代理失败' });
    }
  });

  app.patch('/api/proxies/:proxyId', async (req, reply) => {
    const proxyId = String((req.params as Record<string, string>).proxyId);
    const body = (req.body as Record<string, any>) || {};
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
      if (!updated) return reply.code(404).send({ error: '代理节点不存在' });
      // Hot-evict pooled connections for all bound accounts without unbinding them
      evictProxyBoundAccounts(proxyId);
      return { proxy: updated };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '更新代理节点失败' });
    }
  });

  app.post('/api/proxies/batch-delete', async (req) => {
    const body = (req.body as Record<string, any>) || {};
    let ids: string[] = Array.isArray(body.proxyIds) ? body.proxyIds.map(String) : [];
    if (body.onlyFailed) {
      ids = deps.proxyRepo
        .listAll()
        .filter((p) => p.probeOk === false)
        .map((p) => p.id);
    }
    let deletedCount = 0;
    for (const id of ids) {
      evictProxyBoundAccounts(id);
      if (deps.proxyRepo.delete(id)) deletedCount++;
    }
    return { ok: true, deletedCount };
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
      byApiKey: report.byApiKey,
      totalProxies,
      channels,
      recentLogs,
    };
  });

  // ── 3. Scoped Multi-API-Key Management (/api/keys) ──────────────────
  app.get('/api/keys', async () => {
    return { keys: deps.apiKeyRepo.listAll() };
  });

  app.post('/api/keys', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const key = deps.apiKeyRepo.create({
        name: String(body.name || '').trim() || '新建全局密钥',
        keyValue: typeof body.keyValue === 'string' ? body.keyValue : undefined,
        enabled: body.enabled !== false,
        allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : [],
        allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels : [],
      });
      return { key };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '创建 API Key 失败（可能密钥值重复）' });
    }
  });

  app.patch('/api/keys/:keyId', async (req, reply) => {
    const keyId = String((req.params as Record<string, string>).keyId);
    const body = (req.body as Record<string, any>) || {};
    try {
      const updated = deps.apiKeyRepo.update(keyId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        keyValue: typeof body.keyValue === 'string' ? body.keyValue : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : undefined,
        allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels : undefined,
      });
      if (!updated) return reply.code(404).send({ error: 'API Key 不存在' });
      return { key: updated };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '更新 API Key 失败' });
    }
  });

  app.delete('/api/keys/:keyId', async (req) => {
    const keyId = String((req.params as Record<string, string>).keyId);
    return { deleted: deps.apiKeyRepo.delete(keyId) };
  });

  // ── 4. Unified Global Gateway Settings (/api/settings) ──────────────
  app.get('/api/settings', async () => {
    return {
      settings: deps.globalSettingsRepo.get(),
      envGatewayKeySet: Boolean((process.env.GLOBAL_GATEWAY_KEY || '').trim()),
    };
  });

  app.patch('/api/settings', async (req) => {
    const body = (req.body as Record<string, any>) || {};
    const settings = deps.globalSettingsRepo.update({
      requireApiKey: typeof body.requireApiKey === 'boolean' ? body.requireApiKey : undefined,
      defaultMaxConcurrency:
        body.defaultMaxConcurrency != null ? Number(body.defaultMaxConcurrency) : undefined,
      defaultStickyTtlSec:
        body.defaultStickyTtlSec != null ? Number(body.defaultStickyTtlSec) : undefined,
      defaultQueueTimeoutMs:
        body.defaultQueueTimeoutMs != null ? Number(body.defaultQueueTimeoutMs) : undefined,
      defaultStrategy: body.defaultStrategy,
    });
    if (body.applyToAllChannels) {
      for (const cid of CHANNEL_IDS) {
        deps.configRepo.update(cid, {
          defaultMaxConcurrency: settings.defaultMaxConcurrency,
          sessionAffinityTtlSec: settings.defaultStickyTtlSec,
        });
      }
    }
    return { settings };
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

  // ── 5. Outbound Prompt Sanitizer & Declarative Account Limiter (Milestone 3) ──
  app.get('/api/settings/prompt-sanitizer', async () => {
    return { rules: deps.promptSanitizer?.listRules() ?? [] };
  });

  app.put('/api/settings/prompt-sanitizer', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    const rules = Array.isArray(body.rules) ? body.rules : [];
    try {
      const saved = deps.promptSanitizer?.saveRules(rules) ?? [];
      return { rules: saved };
    } catch (err: any) {
      return reply.code(400).send({ error: `保存脱敏规则失败: ${err?.message || String(err)}` });
    }
  });

  app.post('/api/settings/prompt-sanitizer/test', async (req) => {
    const body = (req.body as Record<string, any>) || {};
    const channelId = isChannelId(String(body.channelId || ''))
      ? (String(body.channelId) as ChannelId)
      : 'workbuddy-cn';
    const role = ['system', 'user', 'assistant', 'tool'].includes(String(body.role || ''))
      ? String(body.role)
      : 'user';
    const sampleText = String(body.text || '');
    const res = deps.promptSanitizer
      ? deps.promptSanitizer.sanitizeChatBody(
          { messages: [{ role, content: sampleText }] },
          channelId
        )
      : { body: { messages: [{ role, content: sampleText }] }, hitCount: 0 };
    const outText = String((res.body.messages as any[])?.[0]?.content ?? sampleText);
    return { hitCount: res.hitCount, output: outText };
  });

  app.get('/api/settings/account-limiters', async () => {
    return { rules: deps.accountLimiter?.listRules() ?? [] };
  });

  app.put('/api/settings/account-limiters', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    const rules = Array.isArray(body.rules) ? body.rules : [];
    try {
      const saved = deps.accountLimiter?.saveRules(rules) ?? [];
      return { rules: saved };
    } catch (err: any) {
      return reply.code(400).send({ error: `保存限额规则失败: ${err?.message || String(err)}` });
    }
  });

  app.post('/api/settings/proactive-refresh/run', async () => {
    if (!deps.scheduler) return { checked: 0, refreshed: 0, failed: 0 };
    return deps.scheduler.runProactiveTokenRefreshPass();
  });
}
