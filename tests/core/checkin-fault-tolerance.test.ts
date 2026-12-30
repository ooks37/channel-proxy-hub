import { describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ConfigRepo } from '../../src/db/repos/config-repo.js';
import { StatsRepo } from '../../src/db/repos/stats-repo.js';
import {
  ChannelScheduler,
  RETRY_DELAYS_MS,
  isDefiniteRetryableFailure,
  isRetryableScheduledFailure,
  isTransientCheckinFailure,
} from '../../src/core/scheduler/channel-scheduler.js';
import { beijingDayStart } from '../../src/core/scheduler/activity-journal.js';

function makeFixture(channelId = 'workbuddy-cn', checkinCron = '5 9 * * *') {
  const db = createDatabase(':memory:');
  const accounts = new AccountRepo(db);
  const cfg = new ConfigRepo(db);
  const stats = new StatsRepo(db);
  const acc = accounts.create(channelId, { name: 'acc-1', credentials: { accessToken: 'tok-1' } });
  cfg.update(channelId, { autoCheckinEnabled: true, checkinCron, autoClaimEnabled: false });
  const pod: any = {
    meta: {
      id: channelId,
      activities: [
        { id: 'checkin', category: 'checkin', name: '每日签到' },
        { id: 'get_user_resource_summary', category: 'quota', name: '余额' },
      ],
    },
    executeActivity: vi.fn(async (id: string) =>
      id === 'get_user_resource_summary'
        ? { success: true, quotaUpdate: { remainCredits: 100 } }
        : { success: true, message: '签到成功' },
    ),
  };
  const scheduler = new ChannelScheduler({ [channelId]: pod }, accounts, cfg, {}, stats);
  scheduler.reloadChannel(channelId);
  return { db, accounts, cfg, stats, acc, pod, scheduler };
}

describe('Check-in & activity full-day fault tolerance', () => {
  it('recognizes Chinese timeouts, HTTP 5xx/429, proxy timeouts, and aborted errors as retryable while excluding auth/captcha', () => {
    expect(RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(7);
    for (const msg of [
      '请求超时 (20000ms)',
      '请求超时 (12000ms)',
      'PhanthyWork 每日签到领取失败 (HTTP 503): Activity service is temporarily unavailable.',
      '绑定代理 [华为云 (socks5h://1.2.3.4:3333)] 出站失败（Fail-Closed 已阻断，严禁回退直连）: connect ETIMEDOUT 1.2.3.4:3333',
      '绑定代理 [华为云 浪 (socks5h://1.2.3.4:3333)] 出站失败: Proxy connection timed out',
      'aborted',
      'read ETIMEDOUT',
    ]) {
      expect(isRetryableScheduledFailure(msg), msg).toBe(true);
      expect(isTransientCheckinFailure(msg), msg).toBe(true);
    }
    for (const msg of ['请求超时 (20000ms)', 'HTTP 503: temporarily unavailable', 'connect ETIMEDOUT 1.2.3.4:3333', 'Proxy connection timed out']) {
      expect(isDefiniteRetryableFailure(msg), msg).toBe(true);
    }
    // Raw mid-flight socket reset stays uncertain when thrown
    expect(isDefiniteRetryableFailure('read ECONNRESET')).toBe(false);
    // Auth & captcha must not enter generic network retries
    expect(isRetryableScheduledFailure('HTTP 401: Unauthorized')).toBe(false);
    expect(isRetryableScheduledFailure('触发人机滑块验证 (3007)')).toBe(false);
  });

  it('evicts stale proxy agent and immediately retries on connect/timeout failure, then schedules delayed retry if still failing', async () => {
    const f = makeFixture();
    try {
      const evictAccount = vi.fn();
      f.scheduler.setAgentFactory({ evictAccount });
      let attempt = 0;
      f.pod.executeActivity = vi.fn(async (id: string) => {
        if (id === 'get_user_resource_summary') return { success: true, quotaUpdate: { remainCredits: 50 } };
        attempt++;
        if (attempt <= 2) return { success: false, message: '绑定代理出站失败: connect ETIMEDOUT 1.2.3.4:3333' };
        return { success: true, message: '补签成功' };
      });

      const jobKey = 'workbuddy-cn:checkin';
      const spec = f.scheduler.scheduleSpecs.get(jobKey);
      const r1 = await f.scheduler.runBatchActivity('workbuddy-cn', 'checkin', {}, { isScheduled: true, retryRound: 0, jobKey, expectedSpec: spec });
      // Attempt 1 failed -> evicted socket + immediate retry (attempt 2) also failed -> scheduled delayed retry!
      expect(evictAccount).toHaveBeenCalledWith(f.acc.id);
      expect(attempt).toBe(2);
      expect(r1[0].success).toBe(false);
      expect(f.scheduler.getChannelScheduleStatus('workbuddy-cn').pendingRetries).toHaveLength(1);

      // Delayed retry fires (25ms in test env) and succeeds on attempt 3!
      await new Promise((r) => setTimeout(r, 120));
      expect(attempt).toBe(3);
      expect(f.scheduler.getChannelScheduleStatus('workbuddy-cn').pendingRetries).toHaveLength(0);
      expect(f.stats.getLatestActivitiesByChannel('workbuddy-cn')[f.acc.id].checkin.isTodaySuccess).toBe(true);
    } finally {
      f.scheduler.stopAll();
      f.db.close();
    }
  });

  it('schedules delayed retry on Chinese timeout "请求超时 (20000ms)" and HTTP 503 instead of abandoning for the day', async () => {
    const f = makeFixture();
    try {
      let n = 0;
      f.pod.executeActivity = vi.fn(async (id: string) => {
        if (id === 'get_user_resource_summary') return { success: true, quotaUpdate: { remainCredits: 88 } };
        n++;
        if (n <= 2) return { success: false, message: '请求超时 (20000ms)' };
        if (n <= 4) return { success: false, message: 'HTTP 503: Activity service is temporarily unavailable.' };
        return { success: true, message: '恢复后签到成功' };
      });

      const jobKey = 'workbuddy-cn:checkin';
      const spec = f.scheduler.scheduleSpecs.get(jobKey);
      await f.scheduler.runBatchActivity('workbuddy-cn', 'checkin', {}, { isScheduled: true, retryRound: 0, jobKey, expectedSpec: spec });
      expect(f.scheduler.getChannelScheduleStatus('workbuddy-cn').pendingRetries).toHaveLength(1);

      // Wait for round 1 (25ms) + round 2 (50ms) retries to recover
      await new Promise((r) => setTimeout(r, 250));
      expect(f.stats.getLatestActivitiesByChannel('workbuddy-cn')[f.acc.id].checkin.isTodaySuccess).toBe(true);
    } finally {
      f.scheduler.stopAll();
      f.db.close();
    }
  });

  it('intra-day catch-up sweep recovers exhausted failures & re-logged-in 401 accounts, respects schedule time and skips permanent 401/uncertain', async () => {
    const f = makeFixture('workbuddy-cn', '5 9 * * *');
    try {
      const accReauth = f.accounts.create('workbuddy-cn', { name: 'reauth-acc', credentials: { accessToken: 'old' } });
      const accDeadAuth = f.accounts.create('workbuddy-cn', { name: 'dead-auth', credentials: { accessToken: 'dead' } });
      const accUncertain = f.accounts.create('workbuddy-cn', { name: 'uncertain-acc', credentials: { accessToken: 'u' } });
      const day = beijingDayStart(Date.now());
      const morning = day + 9 * 3600_000 + 6 * 60_000;
      const noon = day + 12 * 3600_000 + 30 * 60_000;

      // 1) acc-1 exhausted its morning retries due to proxy outage
      f.stats.recordActivity({ channelId: 'workbuddy-cn', accountId: f.acc.id, accountName: f.acc.name, activityId: 'checkin', activityName: '每日签到', success: false, message: '请求超时 (20000ms)', createdAt: morning });
      f.scheduler.journal.set('workbuddy-cn', 'checkin', [f.acc.id], { state: 'exhausted' });

      // 2) reauth-acc failed with 401 at 09:06, then user actually changed credentials at 11:00
      f.stats.recordActivity({ channelId: 'workbuddy-cn', accountId: accReauth.id, accountName: accReauth.name, activityId: 'checkin', activityName: '每日签到', success: false, message: 'HTTP 401: Unauthorized', createdAt: morning });
      f.scheduler.journal.set('workbuddy-cn', 'checkin', [accReauth.id], { state: 'failed' });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(morning + 2 * 3600_000);
      try { f.accounts.update('workbuddy-cn', accReauth.id, { credentials: { accessToken: 'renewed' } }); }
      finally { clock.mockRestore(); }
      f.accounts.invalidate();

      // 3) dead-auth failed with permanent APIG.0301 and was NOT re-logged in
      f.stats.recordActivity({ channelId: 'workbuddy-cn', accountId: accDeadAuth.id, accountName: accDeadAuth.name, activityId: 'checkin', activityName: '每日签到', success: false, message: 'HTTP 401: APIG.0301 Unauthorized', createdAt: morning });
      f.scheduler.journal.set('workbuddy-cn', 'checkin', [accDeadAuth.id], { state: 'failed' });
      f.db.prepare('UPDATE channel_accounts SET updated_at = ? WHERE id = ?').run(morning - 60_000, accDeadAuth.id);
      f.accounts.invalidate();

      // 4) uncertain-acc had an unhandled mid-flight write reset -> must NOT be auto-replayed
      f.scheduler.journal.set('workbuddy-cn', 'checkin', [accUncertain.id], { state: 'uncertain' });

      // Before 09:05 -> catch-up must NOT run prematurely
      const early = await f.scheduler.runDailyCatchupSweep({ now: day + 8 * 3600_000 });
      expect(early.results).toHaveLength(0);

      // At 12:30 -> catch-up runs ONLY for acc-1 (exhausted) and reauth-acc (re-authenticated)!
      const ranIds: string[] = [];
      f.pod.executeActivity = vi.fn(async (id: string, acc: any) => {
        if (id === 'checkin') ranIds.push(acc.id);
        return { success: true, message: '兜底补签成功' };
      });
      const sweep = await f.scheduler.runDailyCatchupSweep({ now: noon });
      expect(sweep.ok).toBe(true);
      expect(ranIds.sort()).toEqual([f.acc.id, accReauth.id].sort());
      expect(f.scheduler.getChannelScheduleStatus('workbuddy-cn').catchup?.ok).toBe(2);

      // Second sweep at 16:30 -> already succeeded today, must NOT repeat!
      ranIds.length = 0;
      await f.scheduler.runDailyCatchupSweep({ now: day + 16 * 3600_000 + 30 * 60_000 });
      expect(ranIds).toHaveLength(0);
    } finally {
      f.scheduler.stopAll();
      f.db.close();
    }
  });

  it('recoverMissed still recovers missed check-ins even when routine token/quota refreshes updated account.updatedAt', async () => {
    const f = makeFixture('workbuddy-cn', '5 9 * * *');
    try {
      const day = beijingDayStart(Date.now());
      const due = day + 9 * 3600_000 + 5 * 60_000;
      // Account created yesterday, but updatedAt was bumped AFTER 09:05 by a routine quota/token refresh
      f.db.prepare('UPDATE channel_accounts SET created_at = ?, updated_at = ? WHERE id = ?').run(day - 86400_000, due + 300_000, f.acc.id);
      f.db.prepare('UPDATE channel_configs SET updated_at = ?').run(day - 86400_000);
      f.cfg.cache.clear();
      f.accounts.invalidate();

      await f.scheduler.recoverMissed(due - 60_000, due + 600_000);
      expect(f.pod.executeActivity).toHaveBeenCalledWith('checkin', expect.objectContaining({ id: f.acc.id }), undefined);
    } finally {
      f.scheduler.stopAll();
      f.db.close();
    }
  });
});


describe('recovery guardrails', () => {
  it('only catches up on changed credentials, not a new balance, and skips repeat writes', async () => {
    const f = makeFixture();
    const day = beijingDayStart(Date.now());
    const now = day + 13 * 3600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const key = 'workbuddy-cn';
      f.stats.recordActivity({ channelId: key, accountId: f.acc.id, accountName: 'fixture', activityId: 'checkin', activityName: 'checkin', success: false, message: 'HTTP 401', createdAt: now-3600000 });
      const sweep = () => f.scheduler.runDailyCatchupSweep({ now, recoveryOnly: true });
      f.accounts.update(key, f.acc.id, { remainCredits: 5, credentials: f.acc.credentials });
      await sweep();
      expect(f.pod.executeActivity).not.toHaveBeenCalled();
      f.accounts.update(key, f.acc.id, { credentials: { accessToken: 'renewed' } });
      f.accounts.update(key, f.acc.id, { lastError: null });
      f.pod.executeActivity.mockResolvedValue({ success:false, alreadyCompleted:true, message:'done' });
      await sweep(); await sweep();
      expect(f.pod.executeActivity).toHaveBeenCalledTimes(1);
      expect(f.scheduler.journal.entries(key)).toHaveLength(0);
    } finally { clock.mockRestore(); f.scheduler.stopAll(); f.db.close(); }
  });
  it('skips captcha even if the response also reports a transient failure', async () => {
    const f = makeFixture();
    try {
      f.pod.executeActivity.mockResolvedValue({success:false,message:'HTTP 503',data:{captchaRequired:true}});
      await f.scheduler.runBatchActivity('workbuddy-cn','checkin',{}, {isScheduled:true});
      await f.scheduler.runDailyCatchupSweep({force:true});
      expect(f.pod.executeActivity).toHaveBeenCalledTimes(1);
      expect(f.scheduler.journal.entries('workbuddy-cn')[0].state).toBe('captcha_required');
    } finally { f.scheduler.stopAll(); f.db.close(); }
  });
  it('isolates failures by job and does not duplicate a successful daily check-in', async () => {
    const f = makeFixture();
    const warn = vi.spyOn(console,'error').mockImplementation(()=>{});
    try {
      const specs = f.scheduler.scheduleSpecs;
      const good = specs.get('workbuddy-cn:checkin');
      specs.clear();
      specs.set('bad', {...good,channelId:'bad'});
      specs.set('workbuddy-cn:checkin',good);
      f.scheduler.registry.bad = f.pod;
      vi.spyOn(f.stats,'getLatestActivitiesByChannel').mockImplementationOnce(()=>{throw Error('unavailable')});
      const sweep = await f.scheduler.runDailyCatchupSweep({ now: beijingDayStart(Date.now())+13*3600000,recoveryOnly:true });
      expect(sweep.ok).toBe(false);
      expect(sweep.results[1]).toMatchObject({ok:1,attempted:1});
      delete f.scheduler.registry.bad;
      await f.scheduler.runDailyCatchupSweep({force:true});
      expect(f.pod.executeActivity.mock.calls.filter(c=>c[0]==='checkin')).toHaveLength(1);
    } finally { warn.mockRestore(); f.scheduler.stopAll(); f.db.close(); }
  });
});
