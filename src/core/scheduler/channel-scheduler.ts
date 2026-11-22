import cron, { type ScheduledTask } from 'node-cron';
import { CHANNEL_IDS, type AccountRecord, type ChannelId, type ChannelPod } from '../../types/channel.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ConfigRepo } from '../../db/repos/config-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';
import type { StatsRepo } from '../../db/repos/stats-repo.js';
import type { SingleFlightRefreshMutex } from '../router/single-flight-refresh.js';

const TRAE_IAT_REFRESH_AGE_MS = 15 * 86400_000; // 15 days
const TRAE_EXPIRY_LEAD_MS = 24 * 3600_000; // 24 hours
const STANDARD_EXPIRY_LEAD_MS = 30 * 60_000; // 30 minutes

function decodeJwtIatAndExp(token: string): { iatMs?: number; expMs?: number } {
  const parts = token.trim().split('.');
  if (parts.length < 2) return {};
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<string, unknown>;
    const iat = Number(p.iat ?? 0);
    const exp = Number(p.exp ?? 0);
    return {
      iatMs: iat > 0 ? (iat < 1e11 ? iat * 1000 : iat) : undefined,
      expMs: exp > 0 ? (exp < 1e11 ? exp * 1000 : exp) : undefined,
    };
  } catch {
    return {};
  }
}

export function shouldProactivelyRefreshAccount(
  channelId: ChannelId,
  account: AccountRecord,
  now = Date.now()
): boolean {
  const refreshToken = String(account.credentials?.refreshToken || '').trim();
  if (!refreshToken) return false;
  const accessToken = String(account.credentials?.accessToken || '').trim();
  const jwtTimes = accessToken ? decodeJwtIatAndExp(accessToken) : {};
  const rawExp = Number(account.credentials?.expiresAt || 0);
  const expMs = rawExp > 0 ? (rawExp < 1e11 ? rawExp * 1000 : rawExp) : jwtTimes.expMs;

  if (channelId === 'trae') {
    if (expMs && expMs - now <= TRAE_EXPIRY_LEAD_MS) return true;
    const iatMs = jwtTimes.iatMs || Number(account.credentials?.refreshedAt || account.createdAt || 0);
    if (iatMs > 0 && now - iatMs >= TRAE_IAT_REFRESH_AGE_MS) return true;
    return false;
  }

  // WorkBuddy CN/Intl & Raccoon
  if (expMs && expMs - now <= STANDARD_EXPIRY_LEAD_MS) return true;
  return false;
}

export class ChannelScheduler {
  private readonly jobs = new Map<string, ScheduledTask>();
  private proactiveRefreshJob: ScheduledTask | null = null;
  private proactiveRefreshRunning = false;

  constructor(
    private readonly registry: Record<ChannelId, ChannelPod>,
    private readonly accountRepo: AccountRepo,
    private readonly configRepo: ConfigRepo,
    private readonly proxyRepo: ProxyRepo,
    private readonly statsRepo: StatsRepo,
    private readonly refreshMutex?: SingleFlightRefreshMutex
  ) {}

  startAll(): void {
    for (const channelId of CHANNEL_IDS) {
      this.reloadChannel(channelId);
    }
    this.startProactiveRefreshKeepalive();
  }

  /** Background proactive token refresh keepalive (runs every 15 minutes via each account's bound proxy) */
  startProactiveRefreshKeepalive(): void {
    if (this.proactiveRefreshJob) {
      this.proactiveRefreshJob.stop();
      this.proactiveRefreshJob = null;
    }
    this.proactiveRefreshJob = cron.schedule(
      '*/15 * * * *',
      () => {
        void this.runProactiveTokenRefreshPass();
      },
      { timezone: 'Asia/Shanghai' }
    );
  }

  async runProactiveTokenRefreshPass(): Promise<{ checked: number; refreshed: number; failed: number }> {
    if (this.proactiveRefreshRunning) return { checked: 0, refreshed: 0, failed: 0 };
    this.proactiveRefreshRunning = true;
    let checked = 0;
    let refreshed = 0;
    let failed = 0;
    const now = Date.now();
    try {
      for (const channelId of CHANNEL_IDS) {
        const pod = this.registry[channelId];
        if (!pod.refreshCredentials) continue;
        const accounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
        for (const acc of accounts) {
          checked++;
          if (!shouldProactivelyRefreshAccount(channelId, acc, now)) continue;
          try {
            const runRefresh = () => pod.refreshCredentials!(acc);
            const result = this.refreshMutex
              ? await this.refreshMutex.runExclusive(acc.id, runRefresh)
              : await runRefresh();
            if (result?.credentials) {
              this.accountRepo.update(channelId, acc.id, {
                credentials: result.credentials,
                lastError: null,
              });
              refreshed++;
            } else {
              failed++;
            }
          } catch (err: any) {
            failed++;
            this.accountRepo.update(channelId, acc.id, {
              lastError: `后台自动续期失败: ${err?.message || String(err)}`,
            });
          }
        }
      }
      return { checked, refreshed, failed };
    } finally {
      this.proactiveRefreshRunning = false;
    }
  }

  reloadChannel(channelId: ChannelId): void {
    this.stopChannel(channelId);
    const pod = this.registry[channelId];
    const cfg = this.configRepo.getOrCreate(channelId, {
      checkinCron: pod.meta.defaultCheckinCron,
      claimCron: pod.meta.defaultClaimCron,
      defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
    });

    if (cfg.autoCheckinEnabled && cron.validate(cfg.checkinCron)) {
      const checkinActivity = pod.meta.activities.find((a) => a.category === 'checkin');
      if (checkinActivity) {
        const task = cron.schedule(
          cfg.checkinCron,
          () => {
            void this.runBatchActivity(channelId, checkinActivity.id);
          },
          { timezone: 'Asia/Shanghai' }
        );
        this.jobs.set(`${channelId}:checkin`, task);
      }
    }

    if (cfg.autoClaimEnabled && cron.validate(cfg.claimCron)) {
      const claimActivity = pod.meta.activities.find((a) => a.category === 'claim');
      if (claimActivity) {
        const task = cron.schedule(
          cfg.claimCron,
          () => {
            void this.runBatchActivity(channelId, claimActivity.id);
          },
          { timezone: 'Asia/Shanghai' }
        );
        this.jobs.set(`${channelId}:claim`, task);
      }
    }

    // Expanded custom scheduled activities (growth_daily, cat_travel, weekly_claim, quota sync, keepalive, etc.)
    for (const extra of cfg.extraSchedules || []) {
      if (!extra?.enabled || !extra.activityId || !cron.validate(extra.cron)) continue;
      if (!pod.meta.activities.some((a) => a.id === extra.activityId)) continue;
      const key = `${channelId}:extra:${extra.activityId}`;
      const task = cron.schedule(
        extra.cron,
        () => {
          void this.runBatchActivity(channelId, extra.activityId);
        },
        { timezone: 'Asia/Shanghai' }
      );
      this.jobs.set(key, task);
    }
  }

  async runBatchActivity(
    channelId: ChannelId,
    activityId: string,
    params?: Record<string, unknown>
  ): Promise<
    Array<{
      accountId: string;
      accountName: string;
      success: boolean;
      message: string;
      rewardSummary?: string;
      data?: Record<string, unknown>;
    }>
  > {
    const pod = this.registry[channelId];
    const actSpec = pod.meta.activities.find((a) => a.id === activityId);
    const accounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
    const results: Array<{
      accountId: string;
      accountName: string;
      success: boolean;
      message: string;
      rewardSummary?: string;
      data?: Record<string, unknown>;
    }> = [];

    for (const acc of accounts) {
      const proxy = acc.proxyMode === 'bound' && acc.proxyId ? this.proxyRepo.getById(acc.proxyId) : null;
      try {
        const res = await pod.executeActivity(activityId, acc, params);
        if (res.quotaUpdate) {
          this.accountRepo.update(channelId, acc.id, {
            remainCredits:
              res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : acc.remainCredits,
            nearestExpiryAt:
              res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : acc.nearestExpiryAt,
            quotaDetail: {
              remain: res.quotaUpdate.remain ?? acc.quotaDetail?.remain ?? null,
              remainKnown: res.quotaUpdate.remainKnown ?? acc.quotaDetail?.remainKnown ?? false,
              unlimited: res.quotaUpdate.unlimited ?? acc.quotaDetail?.unlimited,
              total: res.quotaUpdate.total ?? acc.quotaDetail?.total ?? null,
              used: res.quotaUpdate.used ?? acc.quotaDetail?.used ?? null,
              nearestExpiryAt: res.quotaUpdate.nearestExpiryAt ?? acc.quotaDetail?.nearestExpiryAt ?? null,
              expiringRemain: res.quotaUpdate.expiringRemain ?? acc.quotaDetail?.expiringRemain ?? 0,
              packages: res.quotaUpdate.packages ?? acc.quotaDetail?.packages ?? [],
              updatedAt: Date.now(),
            },
            lastError: res.success ? null : res.message,
          });
        }
        if (activityId.includes('checkin')) {
          this.accountRepo.update(channelId, acc.id, {
            checkinState: {
              ...acc.checkinState,
              lastRunAt: Date.now(),
              lastSuccess: res.success,
              lastMessage: res.message,
            },
          });
        }
        this.statsRepo.recordActivity({
          channelId,
          accountId: acc.id,
          accountName: acc.name,
          proxyId: acc.proxyId,
          proxyUrl: proxy?.url ?? null,
          activityId,
          activityName: actSpec?.name ?? activityId,
          success: res.success,
          alreadyCompleted: res.alreadyCompleted,
          rewardSummary: res.rewardSummary ?? null,
          message: res.message,
          rawDetail: res.data ?? null,
        });
        results.push({
          accountId: acc.id,
          accountName: acc.name,
          success: res.success,
          message: res.message,
          rewardSummary: res.rewardSummary,
          data: res.data,
        });
      } catch (err: any) {
        const message = err?.message || String(err);
        this.accountRepo.update(channelId, acc.id, { lastError: message });
        // Fix catch-block bug: always persist failed checkinState!
        if (activityId.includes('checkin')) {
          this.accountRepo.update(channelId, acc.id, {
            checkinState: {
              ...acc.checkinState,
              lastRunAt: Date.now(),
              lastSuccess: false,
              lastMessage: message,
            },
          });
        }
        this.statsRepo.recordActivity({
          channelId,
          accountId: acc.id,
          accountName: acc.name,
          proxyId: acc.proxyId,
          proxyUrl: proxy?.url ?? null,
          activityId,
          activityName: actSpec?.name ?? activityId,
          success: false,
          message,
        });
        results.push({ accountId: acc.id, accountName: acc.name, success: false, message });
      }
    }
    return results;
  }

  stopChannel(channelId: ChannelId): void {
    const prefix = `${channelId}:`;
    for (const [key, job] of Array.from(this.jobs.entries())) {
      if (key.startsWith(prefix)) {
        job.stop();
        this.jobs.delete(key);
      }
    }
  }

  stopAll(): void {
    if (this.proactiveRefreshJob) {
      this.proactiveRefreshJob.stop();
      this.proactiveRefreshJob = null;
    }
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
  }
}
