import crypto from 'node:crypto';
import cron from 'node-cron';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CHANNEL_IDS,
  isChannelId,
  type ChannelActivityPreview,
  type ChannelId,
  type ChannelPod,
} from '../types/channel.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ProxyRepo } from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import type { ChannelScheduler } from '../core/scheduler/channel-scheduler.js';
import type { RemoteLoginManager } from '../core/auth/remote-login-manager.js';
import type { GlobalSmartRouter } from '../core/router/global-smart-router.js';
import type { CooldownRepo } from '../db/repos/cooldown-repo.js';
import type { AccountLimiter } from '../core/router/account-limiter.js';
import type { SingleFlightRefreshMutex } from '../core/router/single-flight-refresh.js';
import { importLegacyAccountsForChannel } from '../core/importer/legacy-importer.js';
import { ensureAccountFingerprint, randomDigits } from '../core/disguise/fingerprint-store.js';
import { zcodeCaptchaPool } from '../channels/zcode-shared/captcha-pool.js';
import { redactProxyUrl } from '../core/egress/proxy-agent-factory.js';
import type { BrowserInputCommand } from '../core/auth/remote-browser-session.js';

export interface AdminChannelDeps {
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  statsRepo: StatsRepo;
  transport: AccountTransport;
  scheduler: ChannelScheduler;
  loginManager: RemoteLoginManager;
  router: GlobalSmartRouter;
  cooldownRepo?: CooldownRepo;
  accountLimiter?: AccountLimiter;
  refreshMutex?: SingleFlightRefreshMutex;
}

function assertChannelId(req: FastifyRequest, reply: FastifyReply): ChannelId | null {
  const raw = String((req.params as Record<string, string>).channelId || '');
  if (!isChannelId(raw)) {
    reply.code(404).send({ error: `未知反代专区: ${raw}` });
    return null;
  }
  return raw;
}

export function registerAdminChannelRoutes(app: FastifyInstance, deps: AdminChannelDeps): void {
  const triggerBestEffortQuotaProbe = (channelId: ChannelId, accountId: string): void => {
    if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
    const pod = deps.registry[channelId];
    const quotaAct = pod?.meta?.activities?.find((a) => a.category === 'quota');
    if (!quotaAct) return;
    setTimeout(() => {
      void (async () => {
        const account = deps.accountRepo.getById(channelId, accountId);
        if (!account || !account.enabled) return;
        try {
          const res = await pod.executeActivity(quotaAct.id, account, {});
          if (res.quotaUpdate) {
            deps.accountRepo.update(channelId, account.id, {
              remainCredits:
                res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : account.remainCredits,
              nearestExpiryAt:
                res.quotaUpdate.nearestExpiryAt !== undefined
                  ? res.quotaUpdate.nearestExpiryAt
                  : account.nearestExpiryAt,
              quotaDetail: {
                remain: res.quotaUpdate.remain ?? account.quotaDetail?.remain ?? null,
                remainKnown: res.quotaUpdate.remainKnown ?? account.quotaDetail?.remainKnown ?? false,
                unlimited: res.quotaUpdate.unlimited ?? account.quotaDetail?.unlimited,
                total: res.quotaUpdate.total ?? account.quotaDetail?.total ?? null,
                used: res.quotaUpdate.used ?? account.quotaDetail?.used ?? null,
                planName: res.quotaUpdate.planName ?? account.quotaDetail?.planName,
                nearestExpiryAt: res.quotaUpdate.nearestExpiryAt ?? account.quotaDetail?.nearestExpiryAt ?? null,
                expiringRemain: res.quotaUpdate.expiringRemain ?? account.quotaDetail?.expiringRemain ?? 0,
                packages: res.quotaUpdate.packages ?? account.quotaDetail?.packages ?? [],
                updatedAt: Date.now(),
              },
              lastError: res.success ? null : account.lastError,
            });
          }
        } catch {
          // best-effort background probe never surfaces noise
        }
      })();
    }, 300);
  };

  const syncChannelRemoteModels = async (channelId: ChannelId, requestedAccountId?: string) => {
    const pod = deps.registry[channelId];
    if (!pod.syncModels) {
      throw new Error(`专区 ${pod.meta.name} 暂不支持远端模型同步`);
    }
    const accounts = deps.accountRepo.listByChannel(channelId);
    const chosen = requestedAccountId
      ? accounts.find((a) => a.id === requestedAccountId)
      : accounts.find((a) => a.enabled) || accounts[0];
    if (!chosen) {
      throw new Error(`请先在 ${pod.meta.name} 中添加至少一个账号后再获取上游模型目录`);
    }
    const remoteModels = await pod.syncModels(chosen);
    const existing = deps.modelRepo.listByChannel(channelId);
    const existingMap = new Map(existing.map((m) => [m.modelId.toLowerCase(), m]));
    const remoteIdSet = new Set(remoteModels.map((m) => m.modelId.toLowerCase()));
    let addedCount = 0;
    let updatedCount = 0;
    let prunedCount = 0;

    for (const rm of remoteModels) {
      const key = rm.modelId.toLowerCase();
      const prev = existingMap.get(key);
      if (prev) {
        const mergedAliases = Array.from(new Set([...(prev.aliases || []), ...(rm.aliases || [])]));
        const keepCustomCredits = Boolean(prev.capabilities?.customCredits && prev.capabilities?.credits);
        const prevReasoningEffort =
          typeof prev.capabilities?.reasoningEffort === 'string' && prev.capabilities.reasoningEffort.trim()
            ? prev.capabilities.reasoningEffort.trim()
            : undefined;
        const mergedCaps: Record<string, unknown> = {
          ...(prev.capabilities || {}),
          ...(rm.capabilities || {}),
        };
        if (keepCustomCredits) {
          mergedCaps.credits = prev.capabilities.credits;
          mergedCaps.customCredits = true;
        }
        if (prevReasoningEffort) {
          mergedCaps.reasoningEffort = prevReasoningEffort;
        }
        deps.modelRepo.upsert(channelId, {
          modelId: prev.modelId,
          upstreamId: rm.upstreamId || prev.upstreamId,
          displayName: rm.displayName || prev.displayName,
          aliases: mergedAliases,
          enabled: prev.enabled,
          capabilities: mergedCaps,
        });
        updatedCount++;
      } else {
        deps.modelRepo.upsert(channelId, {
          modelId: rm.modelId,
          upstreamId: rm.upstreamId,
          displayName: rm.displayName,
          aliases: rm.aliases || [],
          enabled: true,
          capabilities: rm.capabilities || { chat: true },
        });
        addedCount++;
      }
    }

    // Prune legacy / retired upstream models that are no longer in the active catalog (keep user-manual entries)
    if (remoteModels.length > 0) {
      for (const prev of existing) {
        if (!remoteIdSet.has(prev.modelId.toLowerCase()) && !prev.capabilities?.manual) {
          if (deps.modelRepo.delete(channelId, prev.modelId)) {
            prunedCount++;
          }
        }
      }
    }

    return {
      channelId,
      accountId: chosen.id,
      accountName: chosen.name,
      fetchedCount: remoteModels.length,
      addedCount,
      updatedCount,
      prunedCount,
      models: deps.modelRepo.listByChannel(channelId),
    };
  };

  // Top-level list of all isolated pods (pure navigation metadata + per-pod summary badges)
  app.get('/api/channels', async () => {
    const globalProxyCount = deps.proxyRepo.listAll().length;
    const channels = CHANNEL_IDS.map((cid) => {
      const pod = deps.registry[cid];
      const accounts = deps.accountRepo.listByChannel(cid);
      const models = deps.modelRepo.listByChannel(cid);
      const config = deps.configRepo.getOrCreate(cid, {
        checkinCron: pod.meta.defaultCheckinCron,
        claimCron: pod.meta.defaultClaimCron,
        defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
      });
      const probedAccounts = accounts.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
      const totalRemainCredits =
        probedAccounts.length > 0
          ? Math.round(probedAccounts.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
          : null;
      return {
        meta: pod.meta,
        stats: {
          accountCount: accounts.length,
          enabledAccountCount: accounts.filter((a) => a.enabled).length,
          boundProxyCount: accounts.filter((a) => a.proxyMode === 'bound').length,
          proxyCount: globalProxyCount,
          modelCount: models.filter((m) => m.enabled).length,
          totalModelCount: models.length,
          probedAccountCount: probedAccounts.length,
          totalRemainCredits,
          supportsModelSync: Boolean(pod.syncModels),
        },
        config,
      };
    });
    return { channels, globalProxyCount };
  });

  // Single channel overview + config
  app.get('/api/channels/:channelId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const pod = deps.registry[channelId];
    const config = deps.configRepo.getOrCreate(channelId, {
      checkinCron: pod.meta.defaultCheckinCron,
      claimCron: pod.meta.defaultClaimCron,
      defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
    });
    return { meta: pod.meta, config };
  });

  app.patch('/api/channels/:channelId/config', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    if (typeof body.checkinCron === 'string' && !cron.validate(body.checkinCron.trim())) {
      return reply.code(400).send({ error: `无效的签到 Cron 表达式: ${body.checkinCron}` });
    }
    if (typeof body.claimCron === 'string' && !cron.validate(body.claimCron.trim())) {
      return reply.code(400).send({ error: `无效的领取 Cron 表达式: ${body.claimCron}` });
    }
    let extraSchedules: Array<{ activityId: string; cron: string; enabled: boolean }> | undefined;
    if (Array.isArray(body.extraSchedules)) {
      extraSchedules = [];
      for (const item of body.extraSchedules) {
        if (!item || typeof item.activityId !== 'string' || typeof item.cron !== 'string') continue;
        const c = item.cron.trim();
        if (!cron.validate(c)) {
          return reply.code(400).send({ error: `无效的扩展任务 Cron 表达式 (${item.activityId}): ${c}` });
        }
        extraSchedules.push({
          activityId: item.activityId.trim(),
          cron: c,
          enabled: item.enabled !== false,
        });
      }
    }
    const config = deps.configRepo.update(channelId, {
      apiKey: typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined,
      autoCheckinEnabled: typeof body.autoCheckinEnabled === 'boolean' ? body.autoCheckinEnabled : undefined,
      checkinCron: typeof body.checkinCron === 'string' ? body.checkinCron.trim() : undefined,
      autoClaimEnabled: typeof body.autoClaimEnabled === 'boolean' ? body.autoClaimEnabled : undefined,
      claimCron: typeof body.claimCron === 'string' ? body.claimCron.trim() : undefined,
      defaultMaxConcurrency: body.defaultMaxConcurrency != null ? Number(body.defaultMaxConcurrency) : undefined,
      loadBalanceStrategy: body.loadBalanceStrategy,
      sessionAffinityTtlSec: body.sessionAffinityTtlSec != null ? Number(body.sessionAffinityTtlSec) : undefined,
      extraSchedules,
    });
    deps.scheduler.reloadChannel(channelId);
    return { config };
  });

  // ── Accounts (strictly isolated by :channelId) ──────────────────────
  app.get('/api/channels/:channelId/accounts', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const now = Date.now();
    const accounts = deps.accountRepo.listByChannel(channelId).map((acc) => ({
      ...deps.accountRepo.toPublicAccount(acc),
      inFlight: deps.router.getInFlightCount(acc.id),
      modelCooldowns: deps.cooldownRepo?.listActiveForAccount(acc.id, now) ?? [],
      limitStatus: deps.accountLimiter?.evaluate(acc, false, now) ?? {
        limited: false,
        todayTokens: 0,
        todayRequests: 0,
      },
    }));
    return { channelId, accounts };
  });

  app.post('/api/channels/:channelId/accounts/:accountId/clear-cooldown', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const accountId = String((req.params as Record<string, string>).accountId);
    const existing = deps.accountRepo.getById(channelId, accountId);
    if (!existing) return reply.code(404).send({ error: '账号不存在' });
    const body = (req.body as Record<string, any>) || {};
    const targetModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    const cleared = deps.cooldownRepo?.clearAccountCooldowns(accountId, targetModel) ?? 0;
    if (!targetModel && existing.cooldownUntil) {
      deps.accountRepo.update(channelId, accountId, { cooldownUntil: null });
    }
    return { ok: true, accountId, clearedModelCooldowns: cleared };
  });

  app.post('/api/channels/:channelId/accounts', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const pod = deps.registry[channelId];
    const proxyMode = body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct';
    const proxyId = proxyMode === 'bound' ? String(body.proxyId || '') || null : null;
    if (proxyMode === 'bound' && (!proxyId || !deps.proxyRepo.getById(proxyId))) {
      return reply.code(400).send({ error: '所选代理节点不存在于全局代理池' });
    }
    const created = deps.accountRepo.create(channelId, {
      name: String(body.name || `${pod.meta.shortName}-${Date.now().toString().slice(-4)}`),
      enabled: body.enabled !== false,
      proxyMode,
      proxyId,
      maxConcurrency: Number(body.maxConcurrency ?? pod.meta.defaultMaxConcurrency),
      priority: Number(body.priority ?? 100),
      remainCredits: body.remainCredits != null ? Number(body.remainCredits) : null,
      nearestExpiryAt: body.nearestExpiryAt != null ? Number(body.nearestExpiryAt) : null,
      credentials: (body.credentials && typeof body.credentials === 'object' ? body.credentials : {}) as Record<string, unknown>,
      fingerprint: body.fingerprint && typeof body.fingerprint === 'object' ? body.fingerprint : {},
    });
    // Ensure persistent hardware fingerprint right on creation
    const fp = ensureAccountFingerprint(created);
    const updated = deps.accountRepo.update(channelId, created.id, { fingerprint: fp })!;
    triggerBestEffortQuotaProbe(channelId, updated.id);
    return { account: deps.accountRepo.toPublicAccount(updated) };
  });

  app.patch('/api/channels/:channelId/accounts/:accountId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const accountId = String((req.params as Record<string, string>).accountId);
    const body = (req.body as Record<string, any>) || {};
    if (body.proxyMode === 'bound' && body.proxyId && !deps.proxyRepo.getById(String(body.proxyId))) {
      return reply.code(400).send({ error: '绑定的代理节点不存在于全局代理池' });
    }
    const existing = deps.accountRepo.getById(channelId, accountId);
    if (!existing) return reply.code(404).send({ error: '账号不存在' });

    let nextCreds: Record<string, unknown> | undefined;
    if (body.credentials && typeof body.credentials === 'object') {
      nextCreds = { ...existing.credentials };
      for (const [k, v] of Object.entries(body.credentials as Record<string, unknown>)) {
        if (v === null || v === '__CLEAR__') {
          delete nextCreds[k];
        } else if (typeof v === 'string') {
          // If explicit clearFields includes k or replaceCredentials is true, allow clearing with ''
          if (v === '' && (body.replaceCredentials || (Array.isArray(body.clearCredentialKeys) && body.clearCredentialKeys.includes(k)))) {
            delete nextCreds[k];
          } else if (v !== '') {
            nextCreds[k] = v;
          }
        } else if (v !== undefined) {
          nextCreds[k] = v;
        }
      }
    }

    const updated = deps.accountRepo.update(channelId, accountId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      proxyMode: body.proxyMode,
      proxyId: body.proxyId !== undefined ? (body.proxyId || null) : undefined,
      maxConcurrency: body.maxConcurrency != null ? Number(body.maxConcurrency) : undefined,
      priority: body.priority != null ? Number(body.priority) : undefined,
      remainCredits: body.remainCredits !== undefined ? (body.remainCredits === null || body.remainCredits === '' ? null : Number(body.remainCredits)) : undefined,
      nearestExpiryAt: body.nearestExpiryAt !== undefined ? (body.nearestExpiryAt === null || body.nearestExpiryAt === '' ? null : Number(body.nearestExpiryAt)) : undefined,
      credentials: nextCreds,
      lastError: body.lastError !== undefined ? body.lastError : undefined,
    });
    if (body.proxyMode !== undefined || body.proxyId !== undefined) {
      deps.transport.agentFactory.evictAccount(accountId);
    }
    return { account: deps.accountRepo.toPublicAccount(updated!) };
  });

  app.post('/api/channels/:channelId/accounts/:accountId/refresh-token', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const accountId = String((req.params as Record<string, string>).accountId);
    const acc = deps.accountRepo.getById(channelId, accountId);
    if (!acc) return reply.code(404).send({ error: '账号不存在' });
    const pod = deps.registry[channelId];
    if (!pod.refreshCredentials) {
      return reply.code(400).send({ error: `${pod.meta.name} 不支持在线刷新令牌（请直接重新登录或更新凭证）` });
    }
    try {
      const doRefresh = () => pod.refreshCredentials!(acc);
      const res = deps.refreshMutex
        ? await deps.refreshMutex.runExclusive(acc.id, doRefresh)
        : await doRefresh();
      if (!res?.credentials) {
        return reply.code(400).send({ error: '刷新令牌失败（可能缺少 refreshToken 或上游已吊销该会话）' });
      }
      const updated = deps.accountRepo.update(channelId, accountId, {
        credentials: res.credentials,
        lastError: null,
      })!;
      return { ok: true, account: deps.accountRepo.toPublicAccount(updated) };
    } catch (err: any) {
      return reply.code(502).send({ error: `刷新令牌失败: ${err?.message || String(err)}` });
    }
  });

  app.post('/api/channels/:channelId/accounts/:accountId/rotate-fingerprint', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const accountId = String((req.params as Record<string, string>).accountId);
    const acc = deps.accountRepo.getById(channelId, accountId);
    if (!acc) return reply.code(404).send({ error: '账号不存在' });
    const nextFp = {
      ...acc.fingerprint,
      deviceId: channelId === 'trae' ? randomDigits(16) : crypto.randomUUID(),
      machineId: crypto.randomUUID(),
      deviceMid: crypto.randomUUID(),
      installationId: crypto.randomUUID(),
    };
    const nextCreds = { ...acc.credentials };
    if ('deviceId' in nextCreds) nextCreds.deviceId = nextFp.deviceId;
    if ('machineId' in nextCreds) nextCreds.machineId = nextFp.machineId;
    const updated = deps.accountRepo.update(channelId, accountId, {
      fingerprint: nextFp,
      credentials: nextCreds,
    })!;
    return { ok: true, account: deps.accountRepo.toPublicAccount(updated) };
  });

  app.post('/api/channels/:channelId/accounts/batch', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const accountIds: string[] = Array.isArray(body.accountIds) ? body.accountIds.map(String) : [];
    const action = String(body.action || '');
    if (accountIds.length === 0) {
      return reply.code(400).send({ error: '请先勾选至少一个账号' });
    }
    let affected = 0;
    for (const id of accountIds) {
      const acc = deps.accountRepo.getById(channelId, id);
      if (!acc) continue;
      if (action === 'enable' || action === 'disable') {
        deps.accountRepo.update(channelId, id, { enabled: action === 'enable' });
        affected++;
      } else if (action === 'bind-proxy') {
        const proxyMode = body.proxyMode === 'bound' && body.proxyId ? 'bound' : 'direct';
        const proxyId = proxyMode === 'bound' ? String(body.proxyId) : null;
        deps.accountRepo.update(channelId, id, { proxyMode, proxyId });
        deps.transport.agentFactory.evictAccount(id);
        affected++;
      } else if (action === 'set-concurrency') {
        deps.accountRepo.update(channelId, id, { maxConcurrency: Math.max(1, Number(body.maxConcurrency || 2)) });
        affected++;
      } else if (action === 'set-priority') {
        deps.accountRepo.update(channelId, id, { priority: Number(body.priority ?? 100) });
        affected++;
      } else if (action === 'clear-cooldown') {
        deps.cooldownRepo?.clearAccountCooldowns(id);
        deps.accountRepo.update(channelId, id, { cooldownUntil: null, lastError: null });
        affected++;
      } else if (action === 'delete') {
        deps.transport.agentFactory.evictAccount(id);
        deps.cooldownRepo?.clearAccountCooldowns(id);
        if (deps.accountRepo.delete(channelId, id)) affected++;
      }
    }
    return { ok: true, action, affected };
  });

  app.delete('/api/channels/:channelId/accounts/:accountId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const accountId = String((req.params as Record<string, string>).accountId);
    deps.transport.agentFactory.evictAccount(accountId);
    const deleted = deps.accountRepo.delete(channelId, accountId);
    return { deleted };
  });

  app.post('/api/channels/:channelId/accounts/import-legacy', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const list = Array.isArray(body.accounts) ? body.accounts : Array.isArray(body) ? body : [];
    const res = importLegacyAccountsForChannel(channelId, list, deps.accountRepo, deps.proxyRepo);
    return {
      channelId,
      importedCount: res.importedCount,
      skippedCount: res.skippedCount,
      accounts: res.accounts.map((a) => deps.accountRepo.toPublicAccount(a)),
    };
  });

  // ── Remote Headless Linux Login (Pre-Login Proxy Binding & Cloud Isolated Browser) ──
  app.get('/api/channels/:channelId/login/capabilities', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    return {
      channelId,
      cloudBrowserAvailable: deps.loginManager.browserManager.isAvailable(),
    };
  });

  app.post('/api/channels/:channelId/login/start', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    try {
      const result = await deps.loginManager.start({
        channelId,
        mode: body.mode,
        proxyMode: body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct',
        proxyId: body.proxyId ? String(body.proxyId) : null,
        accountName: body.accountName ? String(body.accountName) : undefined,
        useCloudBrowser: Boolean(body.useCloudBrowser),
        oauthVendor: body.oauthVendor === 'google' ? 'google' : body.oauthVendor === 'zai' ? 'zai' : undefined,
        captchaVerifyParam: body.captchaVerifyParam ? String(body.captchaVerifyParam) : undefined,
        deviceId: body.deviceId ? String(body.deviceId) : undefined,
        phone: body.phone ? String(body.phone) : undefined,
        password: body.password ? String(body.password) : undefined,
        accessToken: body.accessToken ? String(body.accessToken) : undefined,
        refreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
        jwt: body.jwt ? String(body.jwt) : undefined,
        apiKey: body.apiKey ? String(body.apiKey) : undefined,
        uid: body.uid ? String(body.uid) : undefined,
      });
      if (result.account) {
        triggerBestEffortQuotaProbe(channelId, result.account.id);
      }
      if (Array.isArray(result.accounts)) {
        for (const a of result.accounts) {
          triggerBestEffortQuotaProbe(channelId, a.id);
        }
      }
      return {
        ...result,
        account: result.account ? deps.accountRepo.toPublicAccount(result.account) : undefined,
        accounts: result.accounts ? result.accounts.map((a) => deps.accountRepo.toPublicAccount(a)) : undefined,
      };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '发起远程登录失败' });
    }
  });

  app.post('/api/channels/autoclaw-cn/login/sms/send', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const res = await deps.loginManager.sendAutoClawSms({
        proxyMode: body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct',
        proxyId: body.proxyId ? String(body.proxyId) : null,
        phone: String(body.phone || ''),
        accountName: body.accountName ? String(body.accountName) : undefined,
      });
      return res;
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '发送短信验证码失败' });
    }
  });

  app.post('/api/channels/autoclaw-cn/login/sms/verify', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const res = await deps.loginManager.verifyAutoClawSms({
        loginId: String(body.loginId || ''),
        code: String(body.code || ''),
        accountName: body.accountName ? String(body.accountName) : undefined,
      });
      triggerBestEffortQuotaProbe('autoclaw-cn', res.account.id);
      return {
        session: res.session,
        account: deps.accountRepo.toPublicAccount(res.account),
      };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '短信验证码登录失败' });
    }
  });

  app.post('/api/channels/autoclaw-intl/login/oauth-captcha-config', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const cfg = await deps.loginManager.getAutoClawOauthCaptchaConfig(
        body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct',
        body.proxyId ? String(body.proxyId) : null
      );
      return cfg;
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '拉取 AutoClaw 国际版滑块配置失败' });
    }
  });

  app.get('/api/channels/raccoon/login/captcha-config', async () => {
    return deps.loginManager.getRaccoonCaptchaConfig();
  });

  app.post('/api/channels/raccoon/login/captcha-config', async () => {
    return deps.loginManager.getRaccoonCaptchaConfig();
  });

  app.post('/api/channels/raccoon/login/sms/send', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const res = await deps.loginManager.sendRaccoonSms({
        proxyMode: body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct',
        proxyId: body.proxyId ? String(body.proxyId) : null,
        phone: String(body.phone || ''),
        nationCode: body.nationCode ? String(body.nationCode) : undefined,
        captchaVerifyParam: String(body.captchaVerifyParam || body.captcha_param || ''),
        accountName: body.accountName ? String(body.accountName) : undefined,
      });
      return res;
    } catch (err: any) {
      return reply.code(400).send({
        error: err?.message || '发送小浣熊短信验证码失败',
        captchaFailed: Boolean(err?.captchaFailed),
      });
    }
  });

  app.post('/api/channels/raccoon/login/sms/verify', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    try {
      const res = await deps.loginManager.verifyRaccoonSms({
        loginId: String(body.loginId || ''),
        code: String(body.code || ''),
        accountName: body.accountName ? String(body.accountName) : undefined,
      });
      triggerBestEffortQuotaProbe('raccoon', res.account.id);
      return {
        session: res.session,
        account: deps.accountRepo.toPublicAccount(res.account),
      };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '小浣熊短信验证码登录失败' });
    }
  });

  app.post('/api/channels/:channelId/login/:loginId/browser/open', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const loginId = String((req.params as Record<string, string>).loginId);
    try {
      const browser = await deps.loginManager.openCloudBrowser(channelId, loginId);
      return {
        ok: true,
        session: deps.loginManager.getStatus(loginId),
        browser: browser.getSnapshot(),
      };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '启动云端隔离浏览器失败' });
    }
  });

  app.get('/api/channels/:channelId/login/:loginId/browser/stream', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const loginId = String((req.params as Record<string, string>).loginId);
    const status = deps.loginManager.getStatus(loginId);
    if (!status || status.channelId !== channelId) {
      return reply.code(404).send({ error: '登录任务不存在' });
    }
    const browser = deps.loginManager.browserManager.get(loginId);
    if (!browser) {
      return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const sendEvent = (event: string, data: unknown) => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      try {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // ignore write race
      }
    };

    let unsubFrame: (() => void) | null = null;
    let unsubClose: (() => void) | null = null;
    let statusTimer: ReturnType<typeof setInterval> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unsubFrame) {
        unsubFrame();
        unsubFrame = null;
      }
      if (unsubClose) {
        unsubClose();
        unsubClose = null;
      }
      if (statusTimer) {
        clearInterval(statusTimer);
        statusTimer = null;
      }
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      try {
        if (!reply.raw.writableEnded) reply.raw.end();
      } catch {
        // ignore
      }
    };

    req.raw.once('close', cleanup);
    reply.raw.once('close', cleanup);

    sendEvent('status', status);
    const latestFrame = browser.getLatestFrame();
    if (latestFrame) {
      sendEvent('frame', latestFrame);
    } else {
      void browser.captureSingleFrame();
    }

    unsubFrame = browser.onFrame((frame) => {
      sendEvent('frame', frame);
    });
    unsubClose = browser.onClose((reason) => {
      const latestStatus = deps.loginManager.getStatus(loginId);
      if (latestStatus) sendEvent('status', latestStatus);
      sendEvent('closed', { reason });
      cleanup();
    });

    let lastStatusSig = `${status.status}|${status.hint}|${status.error || ''}`;
    statusTimer = setInterval(() => {
      const cur = deps.loginManager.getStatus(loginId);
      if (!cur) {
        sendEvent('closed', { reason: '会话已失效' });
        cleanup();
        return;
      }
      const sig = `${cur.status}|${cur.hint}|${cur.error || ''}`;
      if (sig !== lastStatusSig) {
        lastStatusSig = sig;
        sendEvent('status', cur);
      }
      if (cur.status !== 'pending') {
        sendEvent('closed', { reason: cur.status });
        cleanup();
      }
    }, 1500);

    keepaliveTimer = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      try {
        reply.raw.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, 15_000);
  });

  app.post('/api/channels/:channelId/login/:loginId/browser/input', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const loginId = String((req.params as Record<string, string>).loginId);
    const status = deps.loginManager.getStatus(loginId);
    if (!status || status.channelId !== channelId) {
      return reply.code(404).send({ error: '登录任务不存在' });
    }
    const browser = deps.loginManager.browserManager.get(loginId);
    if (!browser) {
      return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
    }
    const body = (req.body as BrowserInputCommand) || ({} as BrowserInputCommand);
    if (!body.type) {
      return reply.code(400).send({ error: '缺少输入指令 type' });
    }
    try {
      await browser.dispatchInput(body);
      return { ok: true };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '发送交互指令失败' });
    }
  });

  app.post('/api/channels/:channelId/login/submit-callback', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    try {
      const res = await deps.loginManager.submitCallback(
        channelId,
        String(body.loginId || ''),
        String(body.callbackUrl || '')
      );
      triggerBestEffortQuotaProbe(channelId, res.account.id);
      return {
        session: res.session,
        account: deps.accountRepo.toPublicAccount(res.account),
      };
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || '提交回调换证失败' });
    }
  });

  app.get('/api/channels/:channelId/login/status/:loginId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const loginId = String((req.params as Record<string, string>).loginId);
    const status = deps.loginManager.getStatus(loginId);
    if (!status || status.channelId !== channelId) {
      return reply.code(404).send({ error: '登录任务不存在' });
    }
    return { session: status };
  });

  app.post('/api/channels/:channelId/login/cancel/:loginId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const loginId = String((req.params as Record<string, string>).loginId);
    return { canceled: deps.loginManager.cancel(loginId) };
  });

  // ── Proxies (backward-compatible aliases delegating to unified Global Proxy Pool) ──
  app.get('/api/channels/:channelId/proxies', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    return { channelId, proxies: deps.proxyRepo.listAll() };
  });

  app.post('/api/channels/:channelId/proxies', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    try {
      if (typeof body.batchText === 'string') {
        const lines = body.batchText
          .split(/\r?\n/)
          .map((l: string) => l.trim())
          .filter((l: string) => l && !l.startsWith('#'));
        const created = lines.map((line: string, idx: number) => {
          const [urlPart, ...rest] = line.split(/\s+/);
          const labelPart = rest.join(' ').trim();
          return deps.proxyRepo.createOrReuse(
            { url: urlPart, label: labelPart || `节点-${idx + 1}` },
            'global'
          ).proxy;
        });
        return { count: created.length, proxies: created };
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

  app.post('/api/channels/:channelId/proxies/:proxyId/test', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const proxyId = String((req.params as Record<string, string>).proxyId);
    const proxy = deps.proxyRepo.getById(proxyId);
    if (!proxy) return reply.code(404).send({ error: '代理不存在' });

    const start = Date.now();
    try {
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
      return { ok: true, exitIp, latencyMs, protocol: proxy.protocol };
    } catch (err: any) {
      return reply.code(502).send({ ok: false, error: err?.message || '代理连通性测试失败' });
    }
  });

  app.delete('/api/channels/:channelId/proxies/:proxyId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const proxyId = String((req.params as Record<string, string>).proxyId);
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

  // In-memory read-only activity eligibility preview cache: channelId -> accountId -> activityId -> preview
  const activityPreviewCache = new Map<ChannelId, Record<string, Record<string, ChannelActivityPreview>>>();

  // ── Channel-Exclusive Activities & Check-in ─────────────────────────
  app.get('/api/channels/:channelId/activities', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const pod = deps.registry[channelId];
    return {
      channelId,
      activities: pod.meta.activities,
      recentLogs: deps.statsRepo.listActivityLogs(channelId, 50),
      latestByAccount: deps.statsRepo.getLatestActivitiesByChannel(channelId),
      previewsByAccount: activityPreviewCache.get(channelId) ?? {},
      supportsPreview: Boolean(pod.previewActivities),
    };
  });

  app.post('/api/channels/:channelId/activities/preview', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const pod = deps.registry[channelId];
    const body = (req.body as Record<string, any>) || {};
    const targetAccountId = body.accountId ? String(body.accountId) : null;
    const accounts = targetAccountId
      ? [deps.accountRepo.getById(channelId, targetAccountId)].filter(Boolean)
      : deps.accountRepo.listByChannel(channelId).filter((a) => a.enabled);

    const existingCache = { ...(activityPreviewCache.get(channelId) ?? {}) };
    const updatedForRequest: Record<string, Record<string, ChannelActivityPreview>> = {};

    for (const acc of accounts) {
      if (!acc) continue;
      if (!pod.previewActivities) {
        updatedForRequest[acc.id] = {};
        continue;
      }
      try {
        const map = await pod.previewActivities(acc);
        existingCache[acc.id] = map;
        updatedForRequest[acc.id] = map;
      } catch (err: any) {
        const msg = err?.message || String(err);
        const errMap: Record<string, ChannelActivityPreview> = {};
        for (const act of pod.meta.activities) {
          if (act.category !== 'quota' && act.category !== 'maintenance') {
            errMap[act.id] = {
              activityId: act.id,
              status: 'error',
              label: '探测失败',
              detail: msg,
              checkedAt: Date.now(),
            };
          }
        }
        existingCache[acc.id] = errMap;
        updatedForRequest[acc.id] = errMap;
      }
    }

    activityPreviewCache.set(channelId, existingCache);
    return {
      channelId,
      supportsPreview: Boolean(pod.previewActivities),
      probedAccounts: accounts.length,
      previewsByAccount: existingCache,
      updatedPreviews: updatedForRequest,
    };
  });

  app.post('/api/channels/:channelId/activities/:activityId/run', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const activityId = String((req.params as Record<string, string>).activityId);
    const body = (req.body as Record<string, any>) || {};
    const accountId = body.accountId ? String(body.accountId) : null;
    const params = body.params && typeof body.params === 'object' ? body.params : {};

    if (!accountId) {
      const results = await deps.scheduler.runBatchActivity(channelId, activityId, params);
      return { channelId, activityId, batch: true, results };
    }

    const account = deps.accountRepo.getById(channelId, accountId);
    if (!account) return reply.code(404).send({ error: '账号不存在于当前专区' });
    const pod = deps.registry[channelId];
    const actSpec = pod.meta.activities.find((a) => a.id === activityId);
    const proxy = account.proxyMode === 'bound' && account.proxyId ? deps.proxyRepo.getById(account.proxyId) : null;

    try {
      const res = await pod.executeActivity(activityId, account, params);
      if (res.quotaUpdate) {
        deps.accountRepo.update(channelId, account.id, {
          remainCredits: res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : account.remainCredits,
          nearestExpiryAt: res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : account.nearestExpiryAt,
          quotaDetail: {
            remain: res.quotaUpdate.remain ?? account.quotaDetail?.remain ?? null,
            remainKnown: res.quotaUpdate.remainKnown ?? account.quotaDetail?.remainKnown ?? false,
            unlimited: res.quotaUpdate.unlimited ?? account.quotaDetail?.unlimited,
            total: res.quotaUpdate.total ?? account.quotaDetail?.total ?? null,
            used: res.quotaUpdate.used ?? account.quotaDetail?.used ?? null,
            planName: res.quotaUpdate.planName ?? account.quotaDetail?.planName,
            nearestExpiryAt: res.quotaUpdate.nearestExpiryAt ?? account.quotaDetail?.nearestExpiryAt ?? null,
            expiringRemain: res.quotaUpdate.expiringRemain ?? account.quotaDetail?.expiringRemain ?? 0,
            packages: res.quotaUpdate.packages ?? account.quotaDetail?.packages ?? [],
            updatedAt: Date.now(),
          },
          lastError: res.success ? null : res.message,
        });
      }
      if (activityId.includes('checkin')) {
        deps.accountRepo.update(channelId, account.id, {
          checkinState: {
            ...account.checkinState,
            lastRunAt: Date.now(),
            lastSuccess: res.success,
            lastMessage: res.message,
          },
        });
      }
      deps.statsRepo.recordActivity({
        channelId,
        accountId: account.id,
        accountName: account.name,
        proxyId: account.proxyId,
        proxyUrl: proxy?.url ? redactProxyUrl(proxy.url) : null,
        activityId,
        activityName: actSpec?.name ?? activityId,
        success: res.success,
        alreadyCompleted: res.alreadyCompleted,
        rewardSummary: res.rewardSummary ?? null,
        message: res.message,
        rawDetail: res.data ?? null,
      });
      return { channelId, activityId, accountId, result: res };
    } catch (err: any) {
      const message = err?.message || String(err);
      deps.accountRepo.update(channelId, account.id, { lastError: message });
      if (activityId.includes('checkin')) {
        deps.accountRepo.update(channelId, account.id, {
          checkinState: {
            ...account.checkinState,
            lastRunAt: Date.now(),
            lastSuccess: false,
            lastMessage: message,
          },
        });
      }
      deps.statsRepo.recordActivity({
        channelId,
        accountId: account.id,
        accountName: account.name,
        proxyId: account.proxyId,
        proxyUrl: proxy?.url ? redactProxyUrl(proxy.url) : null,
        activityId,
        activityName: actSpec?.name ?? activityId,
        success: false,
        message,
      });
      return reply.code(502).send({ channelId, activityId, accountId, result: { success: false, message } });
    }
  });

  // ── Channel Models ──────────────────────────────────────────────────
  app.get('/api/channels/:channelId/models', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    return { channelId, models: deps.modelRepo.listByChannel(channelId) };
  });

  app.post('/api/channels/:channelId/models', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const modelId = String(body.modelId || '').trim();
    if (!modelId) {
      return reply.code(400).send({ error: 'modelId 不能为空' });
    }
    const originalModelId =
      typeof body.originalModelId === 'string' && body.originalModelId.trim()
        ? body.originalModelId.trim()
        : undefined;
    const model = deps.modelRepo.upsert(
      channelId,
      {
        modelId,
        upstreamId: String(body.upstreamId || modelId).trim(),
        displayName: String(body.displayName || modelId).trim(),
        aliases: Array.isArray(body.aliases) ? body.aliases.map(String) : [],
        enabled: body.enabled !== false,
        capabilities:
          body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {},
      },
      originalModelId
    );
    return { model };
  });

  deps.loginManager.onAccountCreated = (cid, aid) => {
    triggerBestEffortQuotaProbe(cid, aid);
  };

  app.post('/api/channels/:channelId/models/sync', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const requestedAccountId = body.accountId ? String(body.accountId) : undefined;
    try {
      return await syncChannelRemoteModels(channelId, requestedAccountId);
    } catch (err: any) {
      const msg = err?.message || '同步远端模型目录失败';
      const isUserErr = msg.includes('暂不支持') || msg.includes('添加至少一个账号');
      return reply.code(isUserErr ? 400 : 502).send({ error: msg });
    }
  });

  app.post('/api/channels/:channelId/models/batch-toggle', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const body = (req.body as Record<string, any>) || {};
    const enabled = Boolean(body.enabled);
    const filterIds = Array.isArray(body.modelIds)
      ? new Set(body.modelIds.map((x: unknown) => String(x)))
      : null;
    const models = deps.modelRepo.listByChannel(channelId);
    let affected = 0;
    for (const m of models) {
      if (filterIds && !filterIds.has(m.modelId)) continue;
      if (m.enabled !== enabled) {
        deps.modelRepo.upsert(channelId, {
          modelId: m.modelId,
          upstreamId: m.upstreamId,
          displayName: m.displayName,
          aliases: m.aliases,
          enabled,
          capabilities: m.capabilities,
        });
        affected++;
      }
    }
    return { ok: true, channelId, enabled, affected, models: deps.modelRepo.listByChannel(channelId) };
  });

  app.post('/api/models/sync-all', async () => {
    const results: Array<{
      channelId: ChannelId;
      channelName: string;
      ok: boolean;
      skipped?: boolean;
      fetchedCount: number;
      addedCount: number;
      updatedCount: number;
      accountName?: string;
      error?: string;
    }> = [];

    for (const cid of CHANNEL_IDS) {
      const pod = deps.registry[cid];
      if (!pod.syncModels) {
        results.push({
          channelId: cid,
          channelName: pod.meta.name,
          ok: true,
          skipped: true,
          fetchedCount: 0,
          addedCount: 0,
          updatedCount: 0,
          error: '无远端目录接口',
        });
        continue;
      }
      const accounts = deps.accountRepo.listByChannel(cid);
      if (accounts.length === 0) {
        results.push({
          channelId: cid,
          channelName: pod.meta.name,
          ok: true,
          skipped: true,
          fetchedCount: 0,
          addedCount: 0,
          updatedCount: 0,
          error: '暂无账号',
        });
        continue;
      }
      try {
        const r = await syncChannelRemoteModels(cid);
        results.push({
          channelId: cid,
          channelName: pod.meta.name,
          ok: true,
          fetchedCount: r.fetchedCount,
          addedCount: r.addedCount,
          updatedCount: r.updatedCount,
          accountName: r.accountName,
        });
      } catch (err: any) {
        results.push({
          channelId: cid,
          channelName: pod.meta.name,
          ok: false,
          fetchedCount: 0,
          addedCount: 0,
          updatedCount: 0,
          error: err?.message || '同步失败',
        });
      }
    }

    const totalFetched = results.reduce((s, r) => s + r.fetchedCount, 0);
    const totalAdded = results.reduce((s, r) => s + r.addedCount, 0);
    const totalUpdated = results.reduce((s, r) => s + r.updatedCount, 0);
    return { results, totalFetched, totalAdded, totalUpdated };
  });

  app.delete('/api/channels/:channelId/models/:modelId', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const modelId = decodeURIComponent(String((req.params as Record<string, string>).modelId));
    return { deleted: deps.modelRepo.delete(channelId, modelId) };
  });

  // ── ZCode Shared Aliyun Captcha Token Pool ──────────────────────────
  app.get('/api/zcode/captcha', async (req) => {
    const q = (req.query as Record<string, string>) || {};
    const region = q.region === 'cn' || q.region === 'intl' ? q.region : undefined;
    return zcodeCaptchaPool.getStats(region);
  });

  app.post('/api/zcode/captcha', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    const topBucket = body.bucket === 'cn' || body.bucket === 'intl' ? body.bucket : undefined;
    const list = Array.isArray(body.tokens)
      ? body.tokens.map((t: any) => ({
          param: String(t?.param || ''),
          region: t?.region ? String(t.region) : undefined,
          bucket: t?.bucket === 'cn' || t?.bucket === 'intl' ? t.bucket : topBucket,
        }))
      : body.param
      ? [
          {
            param: String(body.param),
            region: body.region ? String(body.region) : undefined,
            bucket: topBucket,
          },
        ]
      : [];
    if (list.length === 0) {
      return reply.code(400).send({ error: '缺少验证码参数 param 或 tokens[]' });
    }
    const accepted = zcodeCaptchaPool.push(list);
    return { accepted, ...zcodeCaptchaPool.getStats(topBucket) };
  });

  // ── Channel-Isolated Reports & Live Audit Logs ──────────────────────
  app.get('/api/channels/:channelId/reports', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    return deps.statsRepo.getChannelReport(channelId);
  });

  app.get('/api/channels/:channelId/logs', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const q = (req.query as Record<string, string>) || {};
    const limit = Number(q.limit || 100);
    const offset = Number(q.offset || 0);
    const reqRes = deps.statsRepo.queryRequestLogs({
      channelId,
      statusGroup: q.statusGroup || q.status,
      onlyErrors: q.onlyErrors === 'true' || q.onlyErrors === '1',
      onlyFailover: q.onlyFailover === 'true' || q.onlyFailover === '1',
      isTest: q.isTest,
      model: q.model,
      accountId: q.accountId,
      apiKeyId: q.apiKeyId,
      q: q.q,
      limit,
      offset,
    });
    const actRes = deps.statsRepo.queryActivityLogs({
      channelId,
      success: q.success,
      accountId: q.accountId,
      activityId: q.activityId,
      q: q.q,
      limit,
      offset,
    });
    return {
      channelId,
      requestLogs: reqRes.items,
      requestTotal: reqRes.total,
      activityLogs: actRes.items,
      activityTotal: actRes.total,
      limit: reqRes.limit,
      offset: reqRes.offset,
    };
  });

  app.delete('/api/channels/:channelId/logs', async (req, reply) => {
    const channelId = assertChannelId(req, reply);
    if (!channelId) return;
    const q = (req.query as Record<string, string>) || {};
    const type =
      q.type === 'requests' || q.type === 'activities' ? q.type : 'all';
    const olderThanDays = q.olderThanDays != null ? Number(q.olderThanDays) : undefined;
    const res = deps.statsRepo.clearLogs({ channelId, type, olderThanDays });
    return { ok: true, channelId, ...res };
  });
}
