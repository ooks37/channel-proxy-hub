import cron, { type ScheduledTask } from 'node-cron';
import { CHANNEL_IDS, type ChannelId, type ChannelPod } from '../../types/channel.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ConfigRepo } from '../../db/repos/config-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';
import type { StatsRepo } from '../../db/repos/stats-repo.js';

export class ChannelScheduler {
  private readonly jobs = new Map<string, ScheduledTask>();

  constructor(
    private readonly registry: Record<ChannelId, ChannelPod>,
    private readonly accountRepo: AccountRepo,
    private readonly configRepo: ConfigRepo,
    private readonly proxyRepo: ProxyRepo,
    private readonly statsRepo: StatsRepo
  ) {}

  startAll(): void {
    for (const channelId of CHANNEL_IDS) {
      this.reloadChannel(channelId);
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
  }

  async runBatchActivity(
    channelId: ChannelId,
    activityId: string,
    params?: Record<string, unknown>
  ): Promise<Array<{ accountId: string; accountName: string; success: boolean; message: string; rewardSummary?: string }>> {
    const pod = this.registry[channelId];
    const actSpec = pod.meta.activities.find((a) => a.id === activityId);
    const accounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
    const results: Array<{ accountId: string; accountName: string; success: boolean; message: string; rewardSummary?: string }> = [];

    for (const acc of accounts) {
      const proxy = acc.proxyMode === 'bound' && acc.proxyId ? this.proxyRepo.getById(channelId, acc.proxyId) : null;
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
        });
      } catch (err: any) {
        const message = err?.message || String(err);
        this.accountRepo.update(channelId, acc.id, { lastError: message });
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
    for (const suffix of ['checkin', 'claim']) {
      const key = `${channelId}:${suffix}`;
      const job = this.jobs.get(key);
      if (job) {
        job.stop();
        this.jobs.delete(key);
      }
    }
  }

  stopAll(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
  }
}
