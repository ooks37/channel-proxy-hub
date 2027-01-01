import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { classifyActivity, getPrimaryCheckinActivity } from '../../src/core/scheduler/activity-catalog.js';
import { zcodeCaptchaPool } from '../../src/channels/zcode-shared/captcha-pool.js';
import { describeCronZh } from '../../web/overlays/cph-activities-v2.js';
import { buildApp } from '../../src/app.js';

describe('Unified Check-in + Gift-Claim Pipeline (ZCode & Multi-Activity Channels, v1.38.0)', () => {
  it('unifies ZCode daily_claim as primary checkin, folds report_activation into it, and formats multi-window crons cleanly', () => {
    for (const cid of ['zcode-cn', 'zcode-intl']) {
      const dc = classifyActivity(cid, { id: 'daily_claim', category: 'claim' });
      const ra = classifyActivity(cid, { id: 'report_activation', category: 'checkin' });
      expect(dc.scheduleKind).toBe('daily_checkin');
      expect(dc.isPrimaryCheckin).toBe(true);
      expect(ra.includedInPrimaryCheckin).toBe(true);
    }
    expect(describeCronZh('1,31 10,19,20 * * *')).toBe('每天 10:01 / 10:31 / 19:01 / 19:31 / 20:01 / 20:31');
    expect(describeCronZh('5,35 10,19,20 * * *')).toBe('每天 10:05 / 10:35 / 19:05 / 19:35 / 20:05 / 20:35');
  });

  it('POST /api/global/run-checkins runs unified daily_claim (activation + gift claim) for ZCode AND daily suite for WorkBuddy CN', async () => {
    const calledUrls: string[] = [];
    const mockTransport: any = {
      agentFactory: { evictAccount() {}, evictAll() {} },
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        const u = String(opts.url || '');
        calledUrls.push(u);
        if (u.includes('/event/report')) return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
        if (u.includes('/billing/balance')) return { status: 200, data: { code: 0, data: { plans: [], balances: [] } }, rawText: '{}' };
        if (u.includes('/billing/preview')) {
          return {
            status: 200,
            data: { code: 0, data: { plans: [{ plan_id: 'start-daily-ok', name: 'Start Plan 每日礼包', priority: 100 }] } },
            rawText: '{}',
          };
        }
        if (u.includes('/marketing/touch')) return { status: 200, data: { code: 0, data: { deliveries: [] } }, rawText: '{}' };
        if (u.includes('/billing/claim')) {
          return {
            status: 200,
            data: { code: 0, data: { plan: { plan_id: 'start-daily-ok', name: 'Start Plan 每日礼包' } } },
            rawText: '{}',
          };
        }
        return { status: 200, data: { code: 0, data: {} }, rawText: '{}' };
      }),
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
      // Create a ZCode CN account with JWT
      const payloadB64 = Buffer.from(JSON.stringify({ sub: 'u-zcode-1', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url');
      const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${payloadB64}.sig`;
      const accRes = await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/accounts',
        payload: { name: 'ZCode-Auto-1', credentials: { jwt: fakeJwt, zcodePlan: 'start-plan' } },
      });
      expect(accRes.statusCode).toBe(200);

      // Single global check-in call must run daily_claim on zcode-cn (NOT report_activation alone!),
      // firing BOTH /event/report AND /billing/claim!
      const runRes = await app.inject({
        method: 'POST',
        url: '/api/global/run-checkins',
        payload: { channelIds: ['zcode-cn'], onlyPending: true },
      });
      expect(runRes.statusCode).toBe(200);
      const body = runRes.json();
      expect(body.triggeredChannels).toBe(1);
      expect(body.totalSucceeded).toBe(1);
      expect(body.results[0].activityId).toBe('daily_claim');
      expect(calledUrls.some((u) => u.includes('/event/report'))).toBe(true);
      expect(calledUrls.some((u) => u.includes('/billing/claim'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('persists ZCode 3007 pending claims to SQLite across restarts and migrates legacy split crons idempotently', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-v138-unit-'));
    const dbPath = path.join(tmpDir, 'hub.db');
    let app1: any = null;
    let app2: any = null;
    try {
      app1 = await buildApp({ dbPath, disableScheduler: true });
      await app1.close();
      app1 = null;

      // Simulate legacy HK split config
      const rawDb = new Database(dbPath);
      rawDb.prepare("DELETE FROM app_meta WHERE key = 'zcode_unified_checkin_claim_v1380'").run();
      rawDb.prepare("UPDATE channel_configs SET checkin_cron = '58 18 * * *' WHERE channel_id = 'zcode-cn'").run();
      rawDb.prepare("UPDATE channel_configs SET checkin_cron = '1 19 * * *', claim_cron = '6 19 * * *' WHERE channel_id = 'zcode-intl'").run();
      rawDb.close();

      app2 = await buildApp({ dbPath, disableScheduler: true });
      const cn = (await app2.inject({ method: 'GET', url: '/api/channels/zcode-cn' })).json();
      const intl = (await app2.inject({ method: 'GET', url: '/api/channels/zcode-intl' })).json();
      expect(cn.config.checkinCron).toBe('1,31 10,19,20 * * *');
      expect(intl.config.checkinCron).toBe('5,35 10,19,20 * * *');
      expect(intl.config.claimCron).toBe('5,35 10,19,20 * * *');

      // Record pending claim -> persisted to SQLite -> clears memory -> re-attach hydrates it back!
      zcodeCaptchaPool.clearPendingClaims();
      zcodeCaptchaPool.recordPendingClaim({
        channelId: 'zcode-intl',
        region: 'intl',
        planId: 'weekend-gift-2027',
        planName: '周末礼包',
        activityId: 'daily_claim',
        accountId: 'acc-intl-1',
      });
      // Wipe in-memory map without touching DB, then re-attach to simulate PM2 restart
      zcodeCaptchaPool.buckets.intl.pendingClaims.clear();
      expect(zcodeCaptchaPool.getPendingClaims('intl')).toHaveLength(0);
      const dbRead = new Database(dbPath);
      zcodeCaptchaPool.attachDb(dbRead);
      const hydrated = zcodeCaptchaPool.getPendingClaims('intl');
      expect(hydrated).toHaveLength(1);
      expect(hydrated[0].planId).toBe('weekend-gift-2027');
      expect(hydrated[0].accountIds).toEqual(['acc-intl-1']);
      zcodeCaptchaPool.clearPendingClaims();
      dbRead.close();
    } finally {
      zcodeCaptchaPool.attachDb(null);
      if (app1) await app1.close();
      if (app2) await app2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
