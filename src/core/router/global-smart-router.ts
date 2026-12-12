import crypto from 'node:crypto';
import type {
  AccountRecord,
  ChannelId,
  GlobalModelRouteRecord,
  GlobalRouteTarget,
} from '../../types/channel.js';
import type { CooldownRepo } from '../../db/repos/cooldown-repo.js';
import type { AccountLimiter } from './account-limiter.js';
import { isAccountEligible, sortEligibleAccounts } from './account-selector.js';

export interface RouteRequestContext {
  sessionKey?: string;
  messages?: unknown[];
  system?: unknown;
  excludeAccountIds?: Set<string>;
  allowedChannels?: Set<ChannelId>;
  fallbackTargets?: GlobalRouteTarget[];
  fallbackDefaults?: {
    strategy?: GlobalModelRouteRecord['strategy'];
    stickyTtlSec?: number;
    queueTimeoutMs?: number;
  };
  queueTimeoutMsOverride?: number;
}

export interface RouteLease {
  leaseId: string;
  channelId: ChannelId;
  upstreamModel: string;
  unifiedModel: string;
  stickyScope: string;
  account: AccountRecord;
  stickyHit: boolean;
  sessionKey?: string;
  acquiredAt: number;
}

export interface RouteOutcome {
  success?: boolean;
  cancelled?: boolean;
  rateLimited?: boolean;
  is429?: boolean;
  failed?: boolean;
  cooldownMs?: number;
  reason?: string;
  breakSticky?: boolean;
}

export interface StickySessionSnapshot {
  stickyKey: string;
  channelId: ChannelId;
  accountId: string;
  upstreamModel: string;
  expiresAt: number;
}

export interface InFlightRequestSnapshot {
  id: string;
  leaseId: string;
  channelId: ChannelId;
  accountId: string;
  accountName: string;
  proxyLabel: string;
  model: string;
  upstreamModel: string;
  routeSource: string;
  protocol: string;
  startedAt: number;
  elapsedMs: number;
}

interface InFlightRequestInternal extends Omit<InFlightRequestSnapshot, 'elapsedMs'> {
  abort: () => void;
}

interface StickyEntry {
  channelId: ChannelId;
  accountId: string;
  upstreamModel: string;
  expiresAt: number;
}

interface Waiter {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface GlobalSmartRouterDeps {
  findRoute: (requestedModel: string) => GlobalModelRouteRecord | null;
  listChannelAccounts: (channelId: ChannelId) => AccountRecord[];
  onCooldownAccount?: (channelId: ChannelId, accountId: string, cooldownUntil: number) => void;
  cooldownRepo?: CooldownRepo;
  accountLimiter?: AccountLimiter;
}

export class NoAvailableAccountError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 503) {
    super(message);
    this.name = 'NoAvailableAccountError';
    this.statusCode = statusCode;
  }
}

export class GlobalSmartRouter {
  private readonly inFlight = new Map<string, number>();
  private readonly inFlightRequests = new Map<string, InFlightRequestInternal>();
  private readonly stickyMap = new Map<string, StickyEntry>();
  private readonly waiters: Waiter[] = [];
  private readonly activeLeases = new Set<string>();
  private rrCounter = 0;

  constructor(private readonly deps: GlobalSmartRouterDeps) {}

  registerInFlightRequest(entry: {
    id?: string;
    leaseId: string;
    channelId: ChannelId;
    accountId: string;
    accountName: string;
    proxyLabel: string;
    model: string;
    upstreamModel: string;
    routeSource: string;
    protocol: string;
    startedAt?: number;
    abort: () => void;
  }): string {
    const id = entry.id || `req-${entry.leaseId}`;
    this.inFlightRequests.set(id, {
      id,
      leaseId: entry.leaseId,
      channelId: entry.channelId,
      accountId: entry.accountId,
      accountName: entry.accountName,
      proxyLabel: entry.proxyLabel,
      model: entry.model,
      upstreamModel: entry.upstreamModel,
      routeSource: entry.routeSource,
      protocol: entry.protocol,
      startedAt: entry.startedAt ?? Date.now(),
      abort: entry.abort,
    });
    return id;
  }

  unregisterInFlightRequest(id: string): void {
    this.inFlightRequests.delete(id);
  }

  listInFlightRequests(): InFlightRequestSnapshot[] {
    const now = Date.now();
    const list: InFlightRequestSnapshot[] = [];
    for (const r of this.inFlightRequests.values()) {
      list.push({
        id: r.id,
        leaseId: r.leaseId,
        channelId: r.channelId,
        accountId: r.accountId,
        accountName: r.accountName,
        proxyLabel: r.proxyLabel,
        model: r.model,
        upstreamModel: r.upstreamModel,
        routeSource: r.routeSource,
        protocol: r.protocol,
        startedAt: r.startedAt,
        elapsedMs: Math.max(0, now - r.startedAt),
      });
    }
    return list.sort((a, b) => a.startedAt - b.startedAt);
  }

  abortInFlightRequest(id: string): boolean {
    const entry = this.inFlightRequests.get(id);
    if (!entry) return false;
    this.inFlightRequests.delete(id);
    try {
      entry.abort();
    } catch {
      // ignore
    }
    return true;
  }

  computeImplicitSessionKey(model: string, messages?: unknown[], topSystem?: unknown): string | undefined {
    let sysText =
      typeof topSystem === 'string'
        ? topSystem.slice(0, 512)
        : topSystem
        ? JSON.stringify(topSystem).slice(0, 512)
        : '';
    let firstUser = '';
    if (Array.isArray(messages)) {
      for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const obj = m as Record<string, unknown>;
        const role = String(obj.role || '');
        const text = typeof obj.content === 'string' ? obj.content : JSON.stringify(obj.content ?? '');
        if ((role === 'system' || role === 'developer') && !sysText) {
          sysText = text.slice(0, 512);
        } else if (role === 'user' && !firstUser) {
          firstUser = text.slice(0, 512);
          break;
        }
      }
    }
    if (!sysText && !firstUser) return undefined;
    return crypto
      .createHash('sha256')
      .update(`${model.toLowerCase()}|${sysText}|${firstUser}`)
      .digest('hex')
      .slice(0, 24);
  }

  getInFlightCount(accountId: string): number {
    return this.inFlight.get(accountId) ?? 0;
  }

  listStickySessions(): StickySessionSnapshot[] {
    const now = Date.now();
    const out: StickySessionSnapshot[] = [];
    for (const [stickyKey, v] of this.stickyMap.entries()) {
      if (v.expiresAt <= now) {
        this.stickyMap.delete(stickyKey);
      } else {
        out.push({ stickyKey, ...v });
      }
    }
    return out.sort((a, b) => a.expiresAt - b.expiresAt);
  }

  clearStickySessions(): number {
    const count = this.stickyMap.size;
    this.stickyMap.clear();
    return count;
  }

  getRuntimeSnapshot(): {
    inFlightByAccount: Record<string, number>;
    activeStickySessions: number;
    queuedRequests: number;
  } {
    const now = Date.now();
    for (const [k, v] of this.stickyMap.entries()) {
      if (v.expiresAt <= now) this.stickyMap.delete(k);
    }
    const mapObj: Record<string, number> = {};
    for (const [accId, cnt] of this.inFlight.entries()) {
      if (cnt > 0) mapObj[accId] = cnt;
    }
    return {
      inFlightByAccount: mapObj,
      activeStickySessions: this.stickyMap.size,
      queuedRequests: this.waiters.length,
    };
  }

  private isEligibleForModel(
    acc: AccountRecord,
    upstreamModel: string,
    now: number,
    excludeAccountIds?: Set<string>
  ): boolean {
    if (!isAccountEligible(acc, this.getInFlightCount(acc.id), now, excludeAccountIds)) {
      return false;
    }
    if (this.deps.cooldownRepo?.isBlocked(acc.id, upstreamModel, now)) {
      return false;
    }
    if (this.deps.accountLimiter) {
      const lim = this.deps.accountLimiter.evaluate(acc, true, now);
      if (lim.limited) return false;
    }
    return true;
  }

  /** Deprioritizes accounts that hit 429 within the past 30 minutes (30m 429-Sink) below clean accounts */
  private apply429SinkSort(accounts: AccountRecord[], upstreamModel: string, now: number): AccountRecord[] {
    if (!this.deps.cooldownRepo || accounts.length <= 1) return accounts;
    const clean: AccountRecord[] = [];
    const sunk: AccountRecord[] = [];
    for (const acc of accounts) {
      if (this.deps.cooldownRepo.isIn429Sink(acc.id, upstreamModel, now)) {
        sunk.push(acc);
      } else {
        clean.push(acc);
      }
    }
    return clean.length > 0 && sunk.length > 0 ? [...clean, ...sunk] : accounts;
  }

  async acquireChannelLease(
    channelId: ChannelId,
    upstreamModel: string,
    options: {
      strategy?: 'expiry-first' | 'balance-first' | 'round-robin' | 'priority';
      stickyTtlSec?: number;
      queueTimeoutMs?: number;
      sessionKey?: string;
      messages?: unknown[];
      system?: unknown;
      excludeAccountIds?: Set<string>;
      queueTimeoutMsOverride?: number;
    } = {}
  ): Promise<RouteLease> {
    const syntheticRoute: GlobalModelRouteRecord = {
      id: `direct-${channelId}`,
      unifiedModel: upstreamModel,
      displayName: upstreamModel,
      aliases: [],
      strategy:
        options.strategy === 'balance-first'
          ? 'balance-first'
          : options.strategy === 'round-robin'
          ? 'weighted-rr'
          : 'channel-then-expiry',
      stickyTtlSec: options.stickyTtlSec ?? 1800,
      queueTimeoutMs: options.queueTimeoutMs ?? 3000,
      enabled: true,
      targets: [{ channelId, upstreamModel, priority: 1, enabled: true }],
      createdAt: 0,
      updatedAt: 0,
    };
    return this.acquireForRoute(
      syntheticRoute,
      {
        sessionKey: options.sessionKey,
        messages: options.messages,
        system: options.system,
        excludeAccountIds: options.excludeAccountIds,
        queueTimeoutMsOverride: options.queueTimeoutMsOverride,
      },
      `channel:${channelId}:${upstreamModel}`,
      options.strategy
    );
  }

  async acquireRouteLease(
    requestedModel: string,
    context: RouteRequestContext = {}
  ): Promise<RouteLease> {
    let route = this.deps.findRoute(requestedModel);
    if (!route && context.fallbackTargets && context.fallbackTargets.length > 0) {
      route = {
        id: `auto-${requestedModel}`,
        unifiedModel: requestedModel,
        displayName: requestedModel,
        aliases: [],
        strategy: context.fallbackDefaults?.strategy ?? 'channel-then-expiry',
        stickyTtlSec: context.fallbackDefaults?.stickyTtlSec ?? 1800,
        queueTimeoutMs: context.fallbackDefaults?.queueTimeoutMs ?? 3000,
        enabled: true,
        targets: context.fallbackTargets,
        createdAt: 0,
        updatedAt: 0,
      };
    }
    if (!route) {
      throw new NoAvailableAccountError(
        `全局路由未找到模型 "${requestedModel}"，请在「全局路由」配置规则或在对应反代专区启用该模型`,
        404
      );
    }
    if (context.allowedChannels && context.allowedChannels.size > 0) {
      const scopedTargets = route.targets.filter((t) => context.allowedChannels!.has(t.channelId));
      if (scopedTargets.length === 0) {
        throw new NoAvailableAccountError(
          `当前 API Key 未授权访问模型 "${requestedModel}" 所属的反代专区`,
          403
        );
      }
      route = { ...route, targets: scopedTargets };
    }
    return this.acquireForRoute(route, context, `global:${route.unifiedModel}`);
  }

  acquirePinnedLease(channelId: ChannelId, upstreamModel: string, accountId: string): RouteLease {
    const acc = this.deps.listChannelAccounts(channelId).find((a) => a.id === accountId);
    if (!acc) {
      throw new NoAvailableAccountError(`指定的测试账号 (${accountId}) 不存在于专区 ${channelId}`, 404);
    }
    const syntheticRoute: GlobalModelRouteRecord = {
      id: `test-${channelId}`,
      unifiedModel: upstreamModel,
      displayName: upstreamModel,
      aliases: [],
      strategy: 'channel-then-expiry',
      stickyTtlSec: 0,
      queueTimeoutMs: 0,
      enabled: true,
      targets: [{ channelId, upstreamModel, priority: 1, enabled: true }],
      createdAt: 0,
      updatedAt: 0,
    };
    return this.reserveSlot(
      syntheticRoute,
      `test:${channelId}:${upstreamModel}`,
      syntheticRoute.targets[0],
      acc,
      false
    );
  }

  private async acquireForRoute(
    route: GlobalModelRouteRecord,
    context: RouteRequestContext,
    stickyScope: string,
    directInnerStrategy?: 'expiry-first' | 'balance-first' | 'round-robin' | 'priority'
  ): Promise<RouteLease> {
    const sessionKey =
      context.sessionKey?.trim() ||
      this.computeImplicitSessionKey(route.unifiedModel, context.messages, context.system);
    const waitMs =
      context.queueTimeoutMsOverride !== undefined
        ? context.queueTimeoutMsOverride
        : route.queueTimeoutMs;
    const deadline = Date.now() + Math.max(0, waitMs);

    while (true) {
      const lease = this.tryAcquireSync(
        route,
        stickyScope,
        sessionKey,
        context.excludeAccountIds,
        directInnerStrategy
      );
      if (lease) return lease;

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new NoAvailableAccountError(
          `模型 "${route.unifiedModel}" 所有顺位渠道账号均不可用、冷却中或已达并发/限额上限`,
          429
        );
      }

      await this.waitForSlot(Math.min(remaining, 250));
    }
  }

  private tryAcquireSync(
    route: GlobalModelRouteRecord,
    stickyScope: string,
    sessionKey: string | undefined,
    excludeAccountIds?: Set<string>,
    directInnerStrategy?: 'expiry-first' | 'balance-first' | 'round-robin' | 'priority'
  ): RouteLease | null {
    const now = Date.now();
    const enabledTargets = route.targets
      .filter((t) => t.enabled)
      .sort((a, b) => a.priority - b.priority);
    if (enabledTargets.length === 0) return null;

    // 1. Sticky Session Affinity
    if (sessionKey && route.stickyTtlSec > 0) {
      const stickyKey = `${stickyScope}::${sessionKey}`;
      const sticky = this.stickyMap.get(stickyKey);
      if (sticky && sticky.expiresAt > now) {
        const target = enabledTargets.find(
          (t) => t.channelId === sticky.channelId && t.upstreamModel === sticky.upstreamModel
        );
        if (target) {
          const accounts = this.deps.listChannelAccounts(sticky.channelId);
          const acc = accounts.find((a) => a.id === sticky.accountId);
          if (acc && this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds)) {
            sticky.expiresAt = now + route.stickyTtlSec * 1000;
            return this.reserveSlot(route, stickyScope, target, acc, true, sessionKey);
          }
        }
      } else if (sticky) {
        this.stickyMap.delete(stickyKey);
      }
    }

    // 2. Global FEFO across all targets
    if (route.strategy === 'global-expiry-first') {
      const candidates: Array<{ target: GlobalRouteTarget; account: AccountRecord; sunk: boolean }> = [];
      for (const target of enabledTargets) {
        const accs = this.deps.listChannelAccounts(target.channelId);
        for (const acc of accs) {
          if (this.isEligibleForModel(acc, target.upstreamModel, now, excludeAccountIds)) {
            candidates.push({
              target,
              account: acc,
              sunk: Boolean(this.deps.cooldownRepo?.isIn429Sink(acc.id, target.upstreamModel, now)),
            });
          }
        }
      }
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => {
        if (a.sunk !== b.sunk) return a.sunk ? 1 : -1;
        const aExp =
          a.account.nearestExpiryAt && a.account.nearestExpiryAt > now
            ? a.account.nearestExpiryAt
            : Number.MAX_SAFE_INTEGER;
        const bExp =
          b.account.nearestExpiryAt && b.account.nearestExpiryAt > now
            ? b.account.nearestExpiryAt
            : Number.MAX_SAFE_INTEGER;
        if (aExp !== bExp) return aExp - bExp;
        if (a.target.priority !== b.target.priority) return a.target.priority - b.target.priority;
        return (b.account.remainCredits ?? Number.MAX_SAFE_INTEGER) - (a.account.remainCredits ?? Number.MAX_SAFE_INTEGER);
      });
      const chosen = candidates[0];
      return this.reserveSlot(route, stickyScope, chosen.target, chosen.account, false, sessionKey);
    }

    // 3. Priority-cascaded per-channel selection (or weighted round-robin across targets)
    const innerStrategy =
      directInnerStrategy ??
      (route.strategy === 'balance-first'
        ? 'balance-first'
        : route.strategy === 'weighted-rr'
        ? 'round-robin'
        : 'expiry-first');

    const orderedTargets =
      route.strategy === 'weighted-rr' && enabledTargets.length > 1
        ? (() => {
            const expanded: GlobalRouteTarget[] = [];
            for (const t of enabledTargets) {
              const w = Math.max(1, Math.min(20, Math.round(t.weight ?? 1)));
              for (let i = 0; i < w; i++) expanded.push(t);
            }
            const start = this.rrCounter % expanded.length;
            const rotated = [...expanded.slice(start), ...expanded.slice(0, start)];
            const dedup: GlobalRouteTarget[] = [];
            const seen = new Set<string>();
            for (const t of rotated) {
              if (!seen.has(t.channelId)) {
                seen.add(t.channelId);
                dedup.push(t);
              }
            }
            return dedup;
          })()
        : enabledTargets;

    for (const target of orderedTargets) {
      const accs = this.deps
        .listChannelAccounts(target.channelId)
        .filter((a) => this.isEligibleForModel(a, target.upstreamModel, now, excludeAccountIds));
      if (accs.length === 0) continue;

      const sorted = this.apply429SinkSort(
        sortEligibleAccounts(accs, innerStrategy, this.inFlight, this.rrCounter++, now),
        target.upstreamModel,
        now
      );
      return this.reserveSlot(route, stickyScope, target, sorted[0], false, sessionKey);
    }

    return null;
  }

  private reserveSlot(
    route: GlobalModelRouteRecord,
    stickyScope: string,
    target: GlobalRouteTarget,
    account: AccountRecord,
    stickyHit: boolean,
    sessionKey?: string
  ): RouteLease {
    const cur = this.inFlight.get(account.id) ?? 0;
    this.inFlight.set(account.id, cur + 1);
    const leaseId = crypto.randomBytes(8).toString('hex');
    this.activeLeases.add(leaseId);
    this.deps.cooldownRepo?.beginAttempt(account.id, target.upstreamModel);

    if (sessionKey && route.stickyTtlSec > 0) {
      const now = Date.now();
      if (this.stickyMap.size >= 4096) {
        for (const [k, v] of this.stickyMap.entries()) {
          if (v.expiresAt <= now) this.stickyMap.delete(k);
        }
        if (this.stickyMap.size >= 4096) {
          const oldest = this.stickyMap.keys().next().value;
          if (oldest) this.stickyMap.delete(oldest);
        }
      }
      const stickyKey = `${stickyScope}::${sessionKey}`;
      this.stickyMap.set(stickyKey, {
        channelId: target.channelId,
        accountId: account.id,
        upstreamModel: target.upstreamModel,
        expiresAt: now + route.stickyTtlSec * 1000,
      });
    }

    return {
      leaseId,
      channelId: target.channelId,
      upstreamModel: target.upstreamModel,
      unifiedModel: route.unifiedModel,
      stickyScope,
      account,
      stickyHit,
      sessionKey,
      acquiredAt: Date.now(),
    };
  }

  releaseLease(lease: RouteLease, outcome?: RouteOutcome): void {
    this.inFlightRequests.delete(`req-${lease.leaseId}`);
    if (!this.activeLeases.delete(lease.leaseId)) {
      return;
    }
    const cur = this.inFlight.get(lease.account.id) ?? 0;
    if (cur <= 1) {
      this.inFlight.delete(lease.account.id);
    } else {
      this.inFlight.set(lease.account.id, cur - 1);
    }

    if (outcome?.cancelled) {
      this.deps.cooldownRepo?.cancelAttempt(lease.account.id, lease.upstreamModel);
    } else if (outcome?.rateLimited || outcome?.failed) {
      if (this.deps.cooldownRepo) {
        this.deps.cooldownRepo.recordFailure(lease.account.id, lease.upstreamModel, {
          is429: outcome.is429 ?? outcome.rateLimited,
          cooldownMs: outcome.cooldownMs,
          reason: outcome.reason,
        });
      } else {
        const cooldownUntil = Date.now() + (outcome.cooldownMs ?? 60_000);
        lease.account.cooldownUntil = cooldownUntil;
        this.deps.onCooldownAccount?.(lease.channelId, lease.account.id, cooldownUntil);
      }
    } else if (!outcome || outcome.success !== false) {
      this.deps.cooldownRepo?.recordSuccess(lease.account.id, lease.upstreamModel);
    }

    if ((outcome?.breakSticky || outcome?.rateLimited || outcome?.failed) && lease.sessionKey) {
      const stickyKey = `${lease.stickyScope}::${lease.sessionKey}`;
      const existing = this.stickyMap.get(stickyKey);
      if (existing && existing.accountId === lease.account.id) {
        this.stickyMap.delete(stickyKey);
      }
    }

    // Wake 1 waiter per released slot to avoid thundering-herd SQLite scans
    if (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  private waitForSlot(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve();
        }, ms),
      };
      this.waiters.push(waiter);
    });
  }
}
