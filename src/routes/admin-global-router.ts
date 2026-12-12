import type { FastifyInstance } from 'fastify';
import { CHANNEL_IDS, type ChannelId, type ChannelPod, type GlobalRouteTarget } from '../types/channel.js';
import type { RouterRepo } from '../db/repos/router-repo.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { GlobalSmartRouter } from '../core/router/global-smart-router.js';

export interface AdminGlobalRouterDeps {
  routerRepo: RouterRepo;
  accountRepo: AccountRepo;
  modelRepo?: ModelRepo;
  registry: Record<ChannelId, ChannelPod>;
  router: GlobalSmartRouter;
}

export function registerAdminGlobalRouterRoutes(
  app: FastifyInstance,
  deps: AdminGlobalRouterDeps
): void {
  app.get('/api/global-router/routes', async () => {
    const routes = deps.routerRepo.listAll();
    const runtime = deps.router.getRuntimeSnapshot();
    const channelModels: Record<string, any[]> = {};
    const channelPools = CHANNEL_IDS.map((cid) => {
      const accounts = deps.accountRepo.listByChannel(cid);
      const enabled = accounts.filter((a) => a.enabled);
      const inFlightTotal = enabled.reduce((s, a) => s + (runtime.inFlightByAccount[a.id] ?? 0), 0);
      const maxCapTotal = enabled.reduce((s, a) => s + Math.max(1, a.maxConcurrency), 0);
      const soonestExpiry =
        enabled
          .map((a) => a.nearestExpiryAt)
          .filter((v): v is number => typeof v === 'number' && v > Date.now())
          .sort((a, b) => a - b)[0] ?? null;
      const probed = accounts.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
      const totalRemainCredits =
        probed.length > 0
          ? Math.round(probed.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
          : null;
      channelModels[cid] = deps.modelRepo
        ? deps.modelRepo.listByChannel(cid)
        : deps.registry[cid].meta.defaultModels;
      return {
        channelId: cid,
        channelName: deps.registry[cid].meta.name,
        enabledAccounts: enabled.length,
        totalAccounts: accounts.length,
        probedAccounts: probed.length,
        totalRemainCredits,
        inFlightTotal,
        maxCapTotal,
        soonestExpiry,
      };
    });
    return {
      routes,
      runtime,
      channelPools,
      channelModels,
      stickySessions: deps.router.listStickySessions(),
    };
  });

  app.post('/api/global-router/routes', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    const unifiedModel = String(body.unifiedModel || '').trim();
    if (!unifiedModel) {
      return reply.code(400).send({ error: 'unifiedModel 不能为空' });
    }
    const targets: GlobalRouteTarget[] = Array.isArray(body.targets)
      ? body.targets.map((t: any, idx: number) => ({
          channelId: t.channelId as ChannelId,
          upstreamModel: String(t.upstreamModel || unifiedModel).trim(),
          priority: Number(t.priority ?? idx + 1),
          weight: t.weight != null && Number.isFinite(Number(t.weight)) ? Math.max(1, Number(t.weight)) : 1,
          enabled: t.enabled !== false,
        }))
      : [];

    const route = deps.routerRepo.upsert({
      id: body.id ? String(body.id) : undefined,
      unifiedModel,
      displayName: body.displayName ? String(body.displayName).trim() : unifiedModel,
      aliases: Array.isArray(body.aliases)
        ? body.aliases.map((a: unknown) => String(a).trim()).filter(Boolean)
        : [],
      strategy: body.strategy || 'channel-then-expiry',
      stickyTtlSec: body.stickyTtlSec != null ? Number(body.stickyTtlSec) : 1800,
      queueTimeoutMs: body.queueTimeoutMs != null ? Number(body.queueTimeoutMs) : 3000,
      enabled: body.enabled !== false,
      targets,
    });
    return { route };
  });

  app.delete('/api/global-router/routes/:id', async (req) => {
    const id = String((req.params as Record<string, string>).id);
    return { deleted: deps.routerRepo.delete(id) };
  });

  app.get('/api/global-router/sticky', async () => {
    return { stickySessions: deps.router.listStickySessions() };
  });

  app.delete('/api/global-router/sticky', async () => {
    const cleared = deps.router.clearStickySessions();
    return { ok: true, cleared };
  });
}
