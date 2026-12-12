import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { CHANNEL_IDS, isChannelId, type ChannelId, type ChannelPod, type ProxyProtocol } from '../types/channel.js';
import type { SqliteDatabase } from '../db/index.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import {
  buildProxyUrlFromParts,
  normalizeFlexibleProxyLine,
  type ProxyRepo,
} from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { RouterRepo } from '../db/repos/router-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { ApiKeyRepo, GlobalSettingsRepo } from '../db/repos/api-key-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import type { GlobalSmartRouter } from '../core/router/global-smart-router.js';
import type { PromptSanitizer } from '../core/disguise/prompt-sanitizer.js';
import type { AccountLimiter } from '../core/router/account-limiter.js';
import type { ChannelScheduler } from '../core/scheduler/channel-scheduler.js';
import { importLegacyAccountsAutoDispatch } from '../core/importer/legacy-importer.js';

export interface AdminGlobalResourceDeps {
  db?: SqliteDatabase;
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  routerRepo?: RouterRepo;
  statsRepo: StatsRepo;
  apiKeyRepo: ApiKeyRepo;
  globalSettingsRepo: GlobalSettingsRepo;
  transport: AccountTransport;
  router?: GlobalSmartRouter;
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

  const VALID_PROXY_PROTOCOLS = new Set<ProxyProtocol>(['http', 'https', 'socks4', 'socks5', 'socks5h']);

  app.post('/api/proxies', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      if (typeof body.batchText === 'string') {
        const rawDefaultProto = String(body.defaultProtocol || 'socks5h').trim().toLowerCase() as ProxyProtocol;
        const defaultProtocol: ProxyProtocol = VALID_PROXY_PROTOCOLS.has(rawDefaultProto)
          ? rawDefaultProto
          : 'socks5h';
        const lines = body.batchText
          .split(/\r?\n/)
          .map((l: string) => l.trim())
          .filter((l: string) => l && !l.startsWith('#'));
        let createdCount = 0;
        let reusedCount = 0;
        const proxies: ReturnType<ProxyRepo['createOrReuse']>['proxy'][] = [];
        const errors: Array<{ line: string; error: string }> = [];
        lines.forEach((line: string, idx: number) => {
          const [urlPart, ...rest] = line.split(/\s+/);
          const labelPart = rest.join(' ').trim();
          try {
            const normalizedUrl = normalizeFlexibleProxyLine(urlPart, defaultProtocol);
            const res = deps.proxyRepo.createOrReuse(
              { url: normalizedUrl, label: labelPart || `节点-${idx + 1}`, groupTag: body.groupTag },
              'global'
            );
            if (res.reused) reusedCount++;
            else createdCount++;
            proxies.push(res.proxy);
          } catch (lineErr: any) {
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
        const proto = String(body.protocol || 'socks5h').trim().toLowerCase() as ProxyProtocol;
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

      const res = deps.proxyRepo.createOrReuse(
        { label: body.label, groupTag: body.groupTag, url: rawUrl },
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
    const q = (req.query as Record<string, string>) || {};
    const rawFilter = String(q.channelId || '').trim();
    const filterChannel = isChannelId(rawFilter) ? rawFilter : undefined;
    const report = deps.statsRepo.getGlobalReport();
    const logQuery = deps.statsRepo.queryRequestLogs({
      channelId: filterChannel,
      statusGroup: q.statusGroup || q.status,
      onlyErrors: q.onlyErrors === 'true' || q.onlyErrors === '1',
      onlyFailover: q.onlyFailover === 'true' || q.onlyFailover === '1',
      isTest: q.isTest,
      model: q.model,
      accountId: q.accountId,
      apiKeyId: q.apiKeyId,
      q: q.q,
      limit: Number(q.limit || 60),
      offset: Number(q.offset || 0),
    });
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
      recentLogs: logQuery.items,
      recentLogsTotal: logQuery.total,
      inFlightRequests: deps.router?.listInFlightRequests() ?? [],
    };
  });

  app.get('/api/global/in-flight', async () => {
    return {
      inFlightRequests: deps.router?.listInFlightRequests() ?? [],
      runtime: deps.router?.getRuntimeSnapshot(),
    };
  });

  app.post('/api/global/in-flight/:id/abort', async (req, reply) => {
    const id = String((req.params as Record<string, string>).id || '');
    const aborted = deps.router?.abortInFlightRequest(id) ?? false;
    if (!aborted) {
      return reply.code(404).send({ error: '该请求已结束或不存在' });
    }
    return { ok: true, id, aborted: true };
  });

  app.delete('/api/logs', async (req) => {
    const q = (req.query as Record<string, string>) || {};
    const rawCid = String(q.channelId || '').trim();
    const channelId = isChannelId(rawCid) ? rawCid : undefined;
    const type = q.type === 'requests' || q.type === 'activities' ? q.type : 'all';
    const olderThanDays = q.olderThanDays != null ? Number(q.olderThanDays) : undefined;
    const res = deps.statsRepo.clearLogs({ channelId, type, olderThanDays });
    return { ok: true, ...res };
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
      debugCaptureMode: body.debugCaptureMode,
      logRetentionDays:
        body.logRetentionDays != null ? Number(body.logRetentionDays) : undefined,
    });
    if (settings.logRetentionDays && settings.logRetentionDays > 0) {
      deps.statsRepo.clearLogs({ olderThanDays: settings.logRetentionDays });
    }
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

  // ── 6. Full Config JSON Export/Import & Online SQLite Snapshot Backup (Milestone 5) ──
  app.get('/api/backup/export-json', async () => {
    const channels: Record<string, any> = {};
    for (const cid of CHANNEL_IDS) {
      channels[cid] = {
        config: deps.configRepo.getOrCreate(cid),
        accounts: deps.accountRepo.listByChannel(cid),
        models: deps.modelRepo.listByChannel(cid),
      };
    }
    return {
      version: '1.0.0',
      exportedAt: Date.now(),
      globalSettings: deps.globalSettingsRepo.get(),
      apiKeys: deps.apiKeyRepo.listAll(),
      proxies: deps.proxyRepo.listAll(),
      globalRoutes: deps.routerRepo?.listAll() ?? [],
      promptSanitizerRules: deps.promptSanitizer?.listRules() ?? [],
      accountLimiterRules: deps.accountLimiter?.listRules() ?? [],
      channels,
    };
  });

  app.post('/api/backup/import-json', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    if (!body || typeof body !== 'object' || (!body.channels && !body.proxies && !body.globalSettings)) {
      return reply.code(400).send({ error: '无效的全量备份 JSON 格式' });
    }
    let proxiesImported = 0;
    let accountsImported = 0;
    let routesImported = 0;
    let keysImported = 0;
    const proxyIdMap = new Map<string, string>();

    if (body.globalSettings && typeof body.globalSettings === 'object') {
      deps.globalSettingsRepo.update(body.globalSettings);
    }

    if (Array.isArray(body.proxies)) {
      for (const p of body.proxies) {
        if (!p?.url) continue;
        try {
          const created = deps.proxyRepo.createOrReuse(
            { label: p.label, groupTag: p.groupTag, url: p.url },
            'global'
          );
          if (p.id) proxyIdMap.set(String(p.id), created.proxy.id);
          if (!created.reused) proxiesImported++;
        } catch {
          // skip invalid proxy
        }
      }
    }

    if (Array.isArray(body.apiKeys)) {
      const existingKeys = new Set(deps.apiKeyRepo.listAll().map((k) => k.keyValue));
      for (const k of body.apiKeys) {
        if (!k?.keyValue || existingKeys.has(String(k.keyValue))) continue;
        try {
          deps.apiKeyRepo.create({
            name: k.name || '导入密钥',
            keyValue: k.keyValue,
            enabled: k.enabled !== false,
            allowedChannels: k.allowedChannels,
            allowedModels: k.allowedModels,
          });
          existingKeys.add(String(k.keyValue));
          keysImported++;
        } catch {
          // ignore duplicate
        }
      }
    }

    if (Array.isArray(body.globalRoutes) && deps.routerRepo) {
      for (const r of body.globalRoutes) {
        if (!r?.unifiedModel) continue;
        deps.routerRepo.upsert({
          unifiedModel: r.unifiedModel,
          displayName: r.displayName || r.unifiedModel,
          aliases: Array.isArray(r.aliases) ? r.aliases : [],
          strategy: r.strategy,
          stickyTtlSec: r.stickyTtlSec,
          queueTimeoutMs: r.queueTimeoutMs,
          enabled: r.enabled !== false,
          targets: Array.isArray(r.targets) ? r.targets : [],
        });
        routesImported++;
      }
    }

    if (Array.isArray(body.promptSanitizerRules) && deps.promptSanitizer) {
      deps.promptSanitizer.saveRules(body.promptSanitizerRules);
    }

    if (Array.isArray(body.accountLimiterRules) && deps.accountLimiter) {
      deps.accountLimiter.saveRules(body.accountLimiterRules);
    }

    if (body.channels && typeof body.channels === 'object') {
      for (const cid of CHANNEL_IDS) {
        const chData = body.channels[cid];
        if (!chData || typeof chData !== 'object') continue;
        if (chData.config && typeof chData.config === 'object') {
          deps.configRepo.update(cid, chData.config);
          deps.scheduler?.reloadChannel(cid);
        }
        if (Array.isArray(chData.models)) {
          for (const m of chData.models) {
            if (!m?.modelId) continue;
            deps.modelRepo.upsert(cid, {
              modelId: m.modelId,
              upstreamId: m.upstreamId || m.modelId,
              displayName: m.displayName || m.modelId,
              aliases: Array.isArray(m.aliases) ? m.aliases : [],
              enabled: m.enabled !== false,
              capabilities: m.capabilities || {},
            });
          }
        }
        if (Array.isArray(chData.accounts)) {
          const existingNames = new Set(
            deps.accountRepo.listByChannel(cid).map((a) => `${a.name}::${JSON.stringify(a.credentials)}`)
          );
          for (const a of chData.accounts) {
            if (!a?.credentials) continue;
            const sig = `${a.name}::${JSON.stringify(a.credentials)}`;
            if (existingNames.has(sig)) continue;
            const mappedProxyId =
              a.proxyId && proxyIdMap.has(String(a.proxyId))
                ? proxyIdMap.get(String(a.proxyId))!
                : a.proxyId && deps.proxyRepo.getById(String(a.proxyId))
                ? String(a.proxyId)
                : null;
            const wasBound = a.proxyMode === 'bound';
            const missingBoundProxy = wasBound && !mappedProxyId;
            const createdAcc = deps.accountRepo.create(cid, {
              name: a.name || `${cid}-imported`,
              enabled: missingBoundProxy ? false : a.enabled !== false,
              proxyMode: wasBound ? 'bound' : 'direct',
              proxyId: mappedProxyId ?? (wasBound && a.proxyId ? String(a.proxyId) : null),
              maxConcurrency: a.maxConcurrency,
              priority: a.priority,
              remainCredits: a.remainCredits,
              nearestExpiryAt: a.nearestExpiryAt,
              credentials: a.credentials,
              fingerprint: a.fingerprint,
              quotaDetail: a.quotaDetail,
            });
            if (missingBoundProxy || a.checkinState) {
              deps.accountRepo.update(cid, createdAcc.id, {
                ...(a.checkinState ? { checkinState: a.checkinState } : {}),
                ...(missingBoundProxy
                  ? {
                      lastError:
                        '导入备份时原绑定代理未找到，已自动停用并保持 Fail-Closed 防止直连泄漏',
                    }
                  : {}),
              });
            }
            existingNames.add(sig);
            accountsImported++;
          }
        }
      }
    }

    return {
      ok: true,
      proxiesImported,
      accountsImported,
      routesImported,
      keysImported,
    };
  });

  app.get('/api/backup/sqlite', async (_req, reply) => {
    if (!deps.db) {
      return reply.code(500).send({ error: 'SQLite 数据库实例不可用' });
    }
    const tmpFile = path.join(
      os.tmpdir(),
      `cph-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`
    );
    const cleanupTmp = () => {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
    };
    try {
      const escaped = tmpFile.replace(/'/g, "''");
      deps.db.exec(`VACUUM INTO '${escaped}'`);
      const stream = fs.createReadStream(tmpFile);
      stream.once('close', cleanupTmp);
      stream.once('error', cleanupTmp);
      const dateStr = new Date().toISOString().slice(0, 10);
      return reply
        .header('Content-Type', 'application/x-sqlite3')
        .header('Content-Disposition', `attachment; filename="channel-proxy-hub-${dateStr}.db"`)
        .send(stream);
    } catch (err) {
      cleanupTmp();
      throw err;
    }
  });
}
