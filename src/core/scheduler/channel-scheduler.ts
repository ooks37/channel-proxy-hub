import crypto from 'node:crypto';
import cron, { type ScheduledTask } from 'node-cron';
import { CHANNEL_IDS, type AccountRecord, type ChannelId, type ChannelPod } from '../../types/channel.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ConfigRepo } from '../../db/repos/config-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';
import type { StatsRepo } from '../../db/repos/stats-repo.js';
import type { GlobalSettingsRepo } from '../../db/repos/api-key-repo.js';
import type { SingleFlightRefreshMutex } from '../router/single-flight-refresh.js';
import { redactProxyUrl } from '../egress/proxy-agent-factory.js';

const TRAE_IAT_REFRESH_AGE_MS = 15 * 86400_000; // 15 days
const TRAE_EXPIRY_LEAD_MS = 24 * 3600_000; // 24 hours
const STANDARD_EXPIRY_LEAD_MS = 30 * 60_000; // 30 minutes

function isTestEnv(): boolean {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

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
  private readonly runningActivities = new Set<string>();
  private proactiveRefreshJob: ScheduledTask | null = null;
  private logRetentionJob: ScheduledTask | null = null;
  private proactiveRefreshRunning = false;
  private stopped = false;

  constructor(
    private readonly registry: Record<ChannelId, ChannelPod>,
    private readonly accountRepo: AccountRepo,
    private readonly configRepo: ConfigRepo,
    private readonly proxyRepo: ProxyRepo,
    private readonly statsRepo: StatsRepo,
    private readonly refreshMutex?: SingleFlightRefreshMutex,
    private readonly globalSettingsRepo?: GlobalSettingsRepo
  ) {}

  startAll(): void {
    this.stopped = false;
    for (const channelId of CHANNEL_IDS) {
      this.reloadChannel(channelId);
    }
    this.startProactiveRefreshKeepalive();
    this.startLogRetentionCleanup();
  }

  /** Daily automatic log retention cleanup at 03:30 Asia/Shanghai */
  startLogRetentionCleanup(): void {
    if (this.logRetentionJob) {
      this.logRetentionJob.stop();
      this.logRetentionJob = null;
    }
    this.logRetentionJob = cron.schedule(
      '30 3 * * *',
      () => {
        try {
          const days = this.globalSettingsRepo?.get().logRetentionDays ?? 30;
          if (days > 0) {
            this.statsRepo.clearLogs({ olderThanDays: days });
          }
        } catch {
          // ignore retention cleanup error
        }
      },
      { timezone: 'Asia/Shanghai' }
    );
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
        void this.runProactiveTokenRefreshPass(true);
      },
      { timezone: 'Asia/Shanghai' }
    );
  }

  async runProactiveTokenRefreshPass(isScheduled = false): Promise<{ checked: number; refreshed: number; failed: number }> {
    if (this.proactiveRefreshRunning) return { checked: 0, refreshed: 0, failed: 0 };
    this.proactiveRefreshRunning = true;
    let checked = 0;
    let refreshed = 0;
    let failed = 0;
    const now = Date.now();
    try {
      for (const channelId of CHANNEL_IDS) {
        if (this.stopped) break;
        const pod = this.registry[channelId];
        if (!pod.refreshCredentials) continue;
        const accounts = shuffleInPlace(this.accountRepo.listByChannel(channelId).filter((a) => a.enabled));
        for (const acc of accounts) {
          if (this.stopped) break;
          checked++;
          if (!shouldProactivelyRefreshAccount(channelId, acc, now)) continue;
          if (isScheduled && !isTestEnv()) {
            await sleep(1000 + crypto.randomInt(0, 2500));
          }
          try {
            const staleAccess = String(acc.credentials?.accessToken || '');
            const runRefresh = async () => {
              // Re-read fresh DB record inside mutex to prevent replaying an already-rotated single-use refreshToken
              const fresh = this.accountRepo.getById(channelId, acc.id);
              if (!fresh || !fresh.enabled) return null;
              if (staleAccess && String(fresh.credentials?.accessToken || '') !== staleAccess) {
                return { credentials: fresh.credentials, alreadyRotated: true };
              }
              const r = await pod.refreshCredentials!(fresh);
              if (r?.credentials) {
                this.accountRepo.update(channelId, acc.id, {
                  credentials: r.credentials,
                  lastError: null,
                });
              }
              return r;
            };
            const result = this.refreshMutex
              ? await this.refreshMutex.runExclusive(acc.id, runRefresh)
              : await runRefresh();
            if (result?.credentials) {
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

  private scheduleActivityCron(key: string, expr: string, channelId: ChannelId, activityId: string): void {
    const task = cron.schedule(
      expr,
      () => {
        void (async () => {
          // Anti-ban startup jitter (0-90s) so all accounts & channels never fire on exact :00 second
          if (!isTestEnv()) {
            const jitterMs = crypto.randomInt(3_000, 90_000);
            await sleep(jitterMs);
          }
          if (this.stopped) return;
          await this.runBatchActivity(channelId, activityId, undefined, { isScheduled: true });
        })();
      },
      { timezone: 'Asia/Shanghai' }
    );
    this.jobs.set(key, task);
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
        this.scheduleActivityCron(`${channelId}:checkin`, cfg.checkinCron, channelId, checkinActivity.id);
      }
    }

    if (cfg.autoClaimEnabled && cron.validate(cfg.claimCron)) {
      const claimActivity = pod.meta.activities.find((a) => a.category === 'claim');
      if (claimActivity) {
        this.scheduleActivityCron(`${channelId}:claim`, cfg.claimCron, channelId, claimActivity.id);
      }
    }

    // Expanded custom scheduled activities (growth_daily, cat_travel, weekly_claim, quota sync, keepalive, etc.)
    for (const extra of cfg.extraSchedules || []) {
      if (!extra?.enabled || !extra.activityId || !cron.validate(extra.cron)) continue;
      if (!pod.meta.activities.some((a) => a.id === extra.activityId)) continue;
      this.scheduleActivityCron(`${channelId}:extra:${extra.activityId}`, extra.cron, channelId, extra.activityId);
    }
  }

  async runBatchActivity(
    channelId: ChannelId,
    activityId: string,
    params?: Record<string, unknown>,
    opts?: { isScheduled?: boolean }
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
    const lockKey = `${channelId}:${activityId}`;
    if (this.runningActivities.has(lockKey)) {
      return [];
    }
    this.runningActivities.add(lockKey);

    try {
      const pod = this.registry[channelId];
      const actSpec = pod.meta.activities.find((a) => a.id === activityId);
      const accounts = this.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
      if (opts?.isScheduled && accounts.length > 1) {
        shuffleInPlace(accounts);
      }
      const results: Array<{
        accountId: string;
        accountName: string;
        success: boolean;
        message: string;
        rewardSummary?: string;
        data?: Record<string, unknown>;
      }> = [];

      for (let i = 0; i < accounts.length; i++) {
        if (this.stopped && opts?.isScheduled) break;
        // Anti-ban human-like spacing (2-6s) between accounts during scheduled runs
        if (i > 0 && opts?.isScheduled && !isTestEnv()) {
          await sleep(2_000 + crypto.randomInt(0, 4_000));
        }
        const acc = accounts[i];
        const proxy = acc.proxyMode === 'bound' && acc.proxyId ? this.proxyRepo.getById(acc.proxyId) : null;
        const safeProxyUrl = redactProxyUrl(proxy?.url);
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
                planName: res.quotaUpdate.planName ?? acc.quotaDetail?.planName,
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
            proxyUrl: safeProxyUrl,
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
            proxyUrl: safeProxyUrl,
            activityId,
            activityName: actSpec?.name ?? activityId,
            success: false,
            message,
          });
          results.push({ accountId: acc.id, accountName: acc.name, success: false, message });
        }
      }
      return results;
    } finally {
      this.runningActivities.delete(lockKey);
    }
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
    this.stopped = true;
    if (this.proactiveRefreshJob) {
      this.proactiveRefreshJob.stop();
      this.proactiveRefreshJob = null;
    }
    if (this.logRetentionJob) {
      this.logRetentionJob.stop();
      this.logRetentionJob = null;
    }
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
  }
}
