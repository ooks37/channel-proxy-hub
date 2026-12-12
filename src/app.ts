import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { CHANNEL_IDS } from './types/channel.js';
import { createDatabase } from './db/index.js';
import { AccountRepo } from './db/repos/account-repo.js';
import { ProxyRepo } from './db/repos/proxy-repo.js';
import { ModelRepo } from './db/repos/model-repo.js';
import { ConfigRepo } from './db/repos/config-repo.js';
import { RouterRepo } from './db/repos/router-repo.js';
import { StatsRepo } from './db/repos/stats-repo.js';
import { ApiKeyRepo, GlobalSettingsRepo } from './db/repos/api-key-repo.js';
import { CooldownRepo } from './db/repos/cooldown-repo.js';
import { AccountTransport } from './core/egress/account-transport.js';
import { GlobalSmartRouter } from './core/router/global-smart-router.js';
import { SingleFlightRefreshMutex } from './core/router/single-flight-refresh.js';
import { AccountLimiter } from './core/router/account-limiter.js';
import { PromptSanitizer } from './core/disguise/prompt-sanitizer.js';
import { ChannelScheduler } from './core/scheduler/channel-scheduler.js';
import { RemoteLoginManager } from './core/auth/remote-login-manager.js';
import { initAdminAuthSalt, registerAdminAuthRoutes, verifyAdminRequest } from './core/auth/admin-auth.js';
import { createChannelRegistry } from './channels/registry.js';
import { registerAdminChannelRoutes } from './routes/admin-channels.js';
import { registerAdminGlobalRouterRoutes } from './routes/admin-global-router.js';
import { registerAdminGlobalResourceRoutes } from './routes/admin-global-resources.js';
import { registerProxyGatewayRoutes } from './routes/proxy-gateway.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BuildAppOptions {
  dbPath?: string;
  disableScheduler?: boolean;
  transportOverride?: AccountTransport;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'hub.db');
  const db = createDatabase(dbPath);
  initAdminAuthSalt(db);
  const accountRepo = new AccountRepo(db);
  accountRepo.backfillMissingFingerprints();
  const proxyRepo = new ProxyRepo(db);
  const modelRepo = new ModelRepo(db);
  const configRepo = new ConfigRepo(db);
  const routerRepo = new RouterRepo(db);
  const statsRepo = new StatsRepo(db);
  const apiKeyRepo = new ApiKeyRepo(db);
  const globalSettingsRepo = new GlobalSettingsRepo(db);
  const cooldownRepo = new CooldownRepo(db);
  const promptSanitizer = new PromptSanitizer(db);
  const accountLimiter = new AccountLimiter(db, (cid, accountId, reason) => {
    accountRepo.update(cid, accountId, {
      enabled: false,
      lastError: `触发声明式限额自动停用: ${reason}`,
    });
  });
  apiKeyRepo.ensureDefaultKey();

  const transport =
    options.transportOverride ??
    new AccountTransport({
      resolveProxy: (acc) =>
        acc.proxyMode === 'bound' && acc.proxyId
          ? proxyRepo.getById(acc.proxyId)
          : null,
    });

  const registry = createChannelRegistry(transport);

  // Seed default channel models and configs once per channel (strictly isolated)
  for (const cid of CHANNEL_IDS) {
    const pod = registry[cid];
    configRepo.getOrCreate(cid, {
      checkinCron: pod.meta.defaultCheckinCron,
      claimCron: pod.meta.defaultClaimCron,
      defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
    });
    if (modelRepo.listByChannel(cid).length === 0) {
      for (const m of pod.meta.defaultModels) {
        modelRepo.upsert(cid, {
          modelId: m.modelId,
          upstreamId: m.upstreamId,
          displayName: m.displayName,
          aliases: m.aliases,
          enabled: true,
          capabilities: m.capabilities ?? { chat: true },
        });
      }
    }
  }

  // Seed a starter DeepSeek V4.1 Flash cross-channel route if global routes are empty
  if (routerRepo.listAll().length === 0) {
    routerRepo.upsert({
      unifiedModel: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash（跨渠道优先路由示例）',
      aliases: ['deepseek-flash', 'deepseek-v4-flash'],
      strategy: 'channel-then-expiry',
      stickyTtlSec: 1800,
      queueTimeoutMs: 3000,
      enabled: true,
      targets: [
        { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
        { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
        { channelId: 'workbuddy-intl', upstreamModel: 'deepseek-v4.1-flash', priority: 3, enabled: true },
        { channelId: 'modelscope-cn', upstreamModel: 'deepseek-ai/DeepSeek-V3.2', priority: 4, enabled: true },
      ],
    });
  }

  const router = new GlobalSmartRouter({
    findRoute: (model) => routerRepo.findByModelOrAlias(model),
    listChannelAccounts: (cid) => accountRepo.listByChannel(cid),
    onCooldownAccount: (cid, accountId, cooldownUntil) => {
      accountRepo.update(cid, accountId, { cooldownUntil });
    },
    cooldownRepo,
    accountLimiter,
  });

  const refreshMutex = new SingleFlightRefreshMutex();
  const scheduler = new ChannelScheduler(
    registry,
    accountRepo,
    configRepo,
    proxyRepo,
    statsRepo,
    refreshMutex,
    globalSettingsRepo
  );
  const loginManager = new RemoteLoginManager(transport, accountRepo, proxyRepo);

  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  const explicitCorsOrigins = new Set(
    String(process.env.ADMIN_CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  await app.register(cors, {
    delegator: (req, callback) => {
      const urlPath = (req.url || '').split('?')[0];
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!urlPath.startsWith('/api/')) {
        callback(null, { origin: true, credentials: false });
        return;
      }
      if (!origin) {
        callback(null, { origin: false, credentials: true });
        return;
      }
      let allowed = explicitCorsOrigins.has(origin);
      if (!allowed) {
        try {
          const parsed = new URL(origin);
          const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
          if (
            (reqHost && parsed.host.toLowerCase() === reqHost) ||
            parsed.hostname === 'localhost' ||
            parsed.hostname === '127.0.0.1'
          ) {
            allowed = true;
          }
        } catch {
          allowed = false;
        }
      }
      callback(null, { origin: allowed, credentials: allowed });
    },
  });

  app.get('/health', async () => ({
    ok: true,
    service: 'channel-proxy-hub',
    channels: CHANNEL_IDS.length,
    uptimeSec: Math.round(process.uptime()),
  }));

  registerAdminAuthRoutes(app);

  // Protect ALL /api/* admin endpoints via strict allowlist when admin password is enabled
  const PUBLIC_ADMIN_PATHS = new Set(['/api/auth/status', '/api/auth/login', '/api/auth/logout']);
  app.addHook('onRequest', async (req, reply) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname.startsWith('/api/') && !PUBLIC_ADMIN_PATHS.has(pathname)) {
      if (!verifyAdminRequest(req)) {
        return reply.code(401).send({ error: '请先登录管理后台' });
      }
    }
  });

  registerAdminGlobalResourceRoutes(app, {
    db,
    registry,
    accountRepo,
    proxyRepo,
    modelRepo,
    configRepo,
    routerRepo,
    statsRepo,
    apiKeyRepo,
    globalSettingsRepo,
    transport,
    router,
    promptSanitizer,
    accountLimiter,
    scheduler,
  });

  registerAdminChannelRoutes(app, {
    registry,
    accountRepo,
    proxyRepo,
    modelRepo,
    configRepo,
    statsRepo,
    transport,
    scheduler,
    loginManager,
    router,
    cooldownRepo,
    accountLimiter,
    refreshMutex,
  });

  registerAdminGlobalRouterRoutes(app, {
    routerRepo,
    accountRepo,
    modelRepo,
    registry,
    router,
  });

  registerProxyGatewayRoutes(app, {
    registry,
    accountRepo,
    proxyRepo,
    modelRepo,
    configRepo,
    routerRepo,
    statsRepo,
    apiKeyRepo,
    globalSettingsRepo,
    transport,
    router,
    refreshMutex,
    promptSanitizer,
    accountLimiter,
  });

  // Serve built Vue 3 console if present
  const webDistCandidates = [
    path.resolve(__dirname, '..', 'dist', 'web'),
    path.resolve(process.cwd(), 'dist', 'web'),
  ];
  const webDistDir = webDistCandidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (webDistDir) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/v1/')) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  if (!options.disableScheduler) {
    scheduler.startAll();
  }

  app.addHook('onClose', async () => {
    scheduler.stopAll();
    loginManager.shutdown();
    transport.agentFactory?.evictAll?.();
    db.close();
  });

  return app;
}
