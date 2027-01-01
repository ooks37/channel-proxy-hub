import { describe, it, expect, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { ModelRepo } from '../../src/db/repos/model-repo.js';
import { CooldownRepo } from '../../src/db/repos/cooldown-repo.js';
import {
  sanitizeDiagnosticMessage,
  diagnoseAccountStatus,
  summarizeDiagnoses,
  extractAccountFailureEvidence,
} from '../../src/core/scheduler/account-diagnosis.js';
import { AccountQuarantineManager } from '../../src/core/scheduler/account-quarantine.js';
import { ChannelScheduler } from '../../src/core/scheduler/channel-scheduler.js';
import { buildApp } from '../../src/app.js';

describe('Unified Account Diagnosis, 401/Risk Annotations & Deep Bugfixes (v1.37.0)', () => {
  it('sanitizes raw HTML error pages (e.g. openresty 401) into clean human-readable diagnostics', () => {
    const rawHtml =
      '签到失败 (HTTP 401): <html>\r\n<head><title>401 Authorization Required</title></head>\r\n<body>\r\n<center><h1>401 Authorization Required</h1></center>\r\n<hr><center>openresty</center>\r\n</body>\r\n</html>';
    const clean = sanitizeDiagnosticMessage(rawHtml);
    expect(clean).toContain('签到失败 (HTTP 401)');
    expect(clean).toContain('401 Authorization Required');
    expect(clean).toContain('openresty');
    expect(clean).not.toMatch(/<html|<title|<center|<body/i);
  });

  it('classifies every account state accurately (risk_blocked, auth_401, token_revoked, proxy_missing, proxy_down, captcha_required, quota_exhausted, cooldown, manual_disabled, healthy)', () => {
    const now = 1_700_000_000_000;

    // 1. Risk-controlled / banned
    const dRisk = diagnoseAccountStatus(
      { id: 'a1', enabled: false, lastError: '710022004 verify_decision 风控拦截' },
      { now },
    );
    expect(dRisk.code).toBe('risk_blocked');
    expect(dRisk.label).toBe('风控封控');
    expect(dRisk.isAuthOrRisk).toBe(true);

    // 2. HTML 401 inside checkinState.lastMessage when lastError is null (reproduces live HK workbuddy-cn-c2d357f871e5!)
    const dHtml401 = diagnoseAccountStatus(
      {
        id: 'a2',
        enabled: false,
        lastError: null,
        checkinState: {
          lastSuccess: false,
          lastRunAt: now - 60_000,
          lastMessage:
            '签到失败 (HTTP 401): <html><head><title>401 Authorization Required</title></head><body><center>openresty</center></body></html>',
        },
      },
      { now },
    );
    expect(dHtml401.code).toBe('auth_401');
    expect(dHtml401.label).toBe('401 鉴权失效');
    expect(dHtml401.source).toBe('checkin_state');
    expect(dHtml401.reason).toContain('401 Authorization Required');
    expect(dHtml401.reason).not.toContain('<html');
    expect(dHtml401.isAuthOrRisk).toBe(true);

    // 3. Stale checkinState.lastMessage older than credentialsChangedAt is ignored
    const dFreshCreds = diagnoseAccountStatus(
      {
        id: 'a2b',
        enabled: true,
        lastError: null,
        checkinState: {
          lastSuccess: false,
          lastRunAt: now - 120_000,
          credentialsChangedAt: now - 10_000,
          lastMessage: '签到失败 (HTTP 401): expired',
        },
      },
      { now },
    );
    expect(dFreshCreds.code).toBe('healthy');

    // 4. Token permanently revoked
    const dRevoked = diagnoseAccountStatus(
      { id: 'a3', enabled: false, lastError: 'STS5.1806 refresh token has been used (invalid_grant)' },
      { now },
    );
    expect(dRevoked.code).toBe('token_revoked');
    expect(dRevoked.label).toBe('令牌已吊销');
    expect(dRevoked.isAuthOrRisk).toBe(true);

    // 5. Proxy missing (Fail-Closed)
    const dProxyMissing = diagnoseAccountStatus(
      { id: 'a4', enabled: false, proxyMode: 'bound', proxyId: null, lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏' },
      { proxyMissing: true, now },
    );
    expect(dProxyMissing.code).toBe('proxy_missing');
    expect(dProxyMissing.label).toBe('代理缺失阻断');
    expect(dProxyMissing.isAuthOrRisk).toBe(false);

    // 6. Proxy down on enabled account
    const dProxyDown = diagnoseAccountStatus(
      { id: 'a5', enabled: true, proxyMode: 'bound', proxyId: 'px-1' },
      { proxy: { id: 'px-1', label: 'HK-01', probeOk: false, lastError: 'connect ETIMEDOUT' }, now },
    );
    expect(dProxyDown.code).toBe('proxy_down');
    expect(dProxyDown.label).toBe('代理节点异常');

    // 7. Captcha required from activity journal
    const dCaptcha = diagnoseAccountStatus(
      { id: 'a6', enabled: true, lastError: null },
      { journalEntries: [{ accountId: 'a6', activityId: 'weekly_claim', state: 'captcha_required', at: now - 1000 }], now },
    );
    expect(dCaptcha.code).toBe('captcha_required');
    expect(dCaptcha.label).toBe('需人机验证');

    // 8. Quota exhausted
    const dQuota = diagnoseAccountStatus(
      { id: 'a7', enabled: true, remainCredits: 0, quotaDetail: { unlimited: false } },
      { now },
    );
    expect(dQuota.code).toBe('quota_exhausted');
    expect(dQuota.label).toBe('额度耗尽');

    // 9. Cooldown
    const dCd = diagnoseAccountStatus(
      { id: 'a8', enabled: true, remainCredits: 100, cooldownUntil: now + 60_000 },
      { now },
    );
    expect(dCd.code).toBe('cooldown');
    expect(dCd.label).toBe('限流冷却中');

    // 10. Manual disabled
    const dManual = diagnoseAccountStatus({ id: 'a9', enabled: false, lastError: null }, { now });
    expect(dManual.code).toBe('manual_disabled');
    expect(dManual.label).toBe('手动停用');

    // 11. Healthy
    const dHealthy = diagnoseAccountStatus({ id: 'a10', enabled: true, remainCredits: 50 }, { now });
    expect(dHealthy.code).toBe('healthy');
    expect(dHealthy.label).toBe('运行中');

    const summary = summarizeDiagnoses([dRisk, dHtml401, dRevoked, dProxyMissing, dProxyDown, dCaptcha, dQuota, dCd, dManual, dHealthy]);
    expect(summary.riskBlocked).toBe(1);
    expect(summary.auth401).toBe(1);
    expect(summary.tokenRevoked).toBe(1);
    expect(summary.authOrRiskTotal).toBe(3);
    expect(summary.proxyBlocked).toBe(2);
    expect(summary.captchaRequired).toBe(1);
    expect(summary.quotaExhausted).toBe(1);
    expect(summary.cooldown).toBe(1);
    expect(summary.manualDisabled).toBe(1);
    expect(summary.totalIssues).toBe(8);
  });

  it('adopts disabled accounts whose lastError is null via checkinState HTML 401 or activity_recovery_v1 journal and backfills sanitized lastError', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const registry: any = {
      'workbuddy-cn': {
        meta: { id: 'workbuddy-cn', activities: [{ id: 'get_user_resource_summary', category: 'quota' }] },
        refreshCredentials: vi.fn(async () => { throw new Error('STS5.1806 invalid_grant'); }),
        executeActivity: vi.fn(async () => ({ success: false, message: 'HTTP 401 Unauthorized', statusCode: 401 })),
      },
    };
    const probeInferenceFn = vi.fn(async () => ({
      supported: true,
      ok: false,
      status: 401,
      errKind: 'token_expired',
      message: 'HTTP 401 Unauthorized',
    }));
    const qm = new AccountQuarantineManager({ db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, probeInferenceFn });

    // Reproduces exact live HK workbuddy-cn-c2d357f871e5 failure shape
    const wbAcc = accountRepo.create('workbuddy-cn', {
      name: '152****0746',
      credentials: { accessToken: 'expired-tok' },
    });
    accountRepo.update('workbuddy-cn', wbAcc.id, {
      enabled: false,
      lastError: null,
      checkinState: {
        lastSuccess: false,
        lastRunAt: 1_700_000_000_000,
        lastMessage:
          '签到失败 (HTTP 401): <html><head><title>401 Authorization Required</title></head><body><center>openresty</center></body></html>',
      },
    });

    // Account with null lastError & empty checkinState, only recorded as auth_required in activity_recovery_v1 journal
    const jAcc = accountRepo.create('zcode-cn', {
      name: 'Journal-401',
      credentials: { accessToken: 'expired-z' },
    });
    accountRepo.update('zcode-cn', jAcc.id, { enabled: false, lastError: null });
    db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(
      'activity_recovery_v1:zcode-cn',
      JSON.stringify([{ accountId: jAcc.id, activityId: 'daily_claim', state: 'auth_required', at: 1_700_000_000_000 }]),
    );

    // Must still skip proxy-missing Fail-Closed and manual disabled
    const pxMissing = accountRepo.create('phanthy-work', {
      name: 'NoProxy',
      proxyMode: 'bound',
      proxyId: null,
      credentials: { cookie: 'x' },
    });
    accountRepo.update('phanthy-work', pxMissing.id, {
      enabled: false,
      lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏',
    });

    const adopted = qm.adoptExistingDisabledAccounts(1_700_000_050_000);
    expect(adopted.adopted).toBe(2);

    const wbEntry = qm.getEntry(wbAcc.id);
    expect(wbEntry).toBeTruthy();
    expect(wbEntry?.category).toBe('auth_401');
    expect(wbEntry?.reason).toContain('401 Authorization Required');
    expect(wbEntry?.reason).not.toContain('<html');

    const wbReloaded = accountRepo.getById('workbuddy-cn', wbAcc.id)!;
    expect(wbReloaded.lastError).toContain('401 隔断');
    expect(wbReloaded.lastError).not.toContain('<html');

    const jEntry = qm.getEntry(jAcc.id);
    expect(jEntry).toBeTruthy();
    expect(jEntry?.category).toBe('auth_401');
    expect(qm.getEntry(pxMissing.id)).toBeNull();

    // Also test recordActivityFailure spaced strike escalation -> mandatory confirmation -> quarantine
    const activeAcc = accountRepo.create('workbuddy-cn', {
      name: 'Act-401',
      credentials: { accessToken: 'tok-act' },
    });
    const s1 = qm.recordActivityFailure('workbuddy-cn', activeAcc, { statusCode: 401, message: 'HTTP 401 Unauthorized', activityId: 'daily_checkin', now: 1_700_000_060_000 });
    expect(s1.quarantined).toBe(false);
    expect(qm.getLiveStrike(activeAcc.id)?.count).toBe(1);
    const s2 = qm.recordActivityFailure('workbuddy-cn', activeAcc, { statusCode: 401, message: 'HTTP 401 Unauthorized', activityId: 'daily_checkin', now: 1_700_000_080_000 });
    expect(s2.quarantined).toBe(false);
    const s3 = qm.recordActivityFailure('workbuddy-cn', activeAcc, { statusCode: 401, message: 'HTTP 401 Unauthorized', activityId: 'daily_checkin', now: 1_700_000_100_000 });
    expect(s3.quarantined).toBe(false);
    expect(s3.pendingConfirmation).toBe(true);
    await qm.waitForPendingConfirmations();
    expect(accountRepo.getById('workbuddy-cn', activeAcc.id)?.enabled).toBe(false);
    expect(qm.getEntry(activeAcc.id)?.confirmed).toBe(true);

    // Risk-blocked activity failure quarantines on 1st strike
    const riskActAcc = accountRepo.create('doubao', { name: 'Act-Risk', credentials: { cookieHeader: 's=1' } });
    const sr = qm.recordActivityFailure('doubao', riskActAcc, { message: '账号异常 710022004 风控拦截', activityId: 'daily_checkin', now: 1_700_000_120_000 });
    expect(sr.quarantined).toBe(true);
    expect(sr.category).toBe('risk_blocked');

    db.close();
  });

  it('prevents cross-job stop bugs in ChannelScheduler (startProactiveRefreshKeepalive preserves dailyCatchupJob; startClientVersionSync preserves quarantineProbeJob)', () => {
    const scheduler: any = new ChannelScheduler({
      db: createDatabase(':memory:'),
      registry: {},
      accountRepo: { listByChannel: () => [] },
      configRepo: { get: () => ({}) },
      logRepo: {},
      statsRepo: {},
    });

    const dailyStop = vi.fn();
    const quarantineStop = vi.fn();
    scheduler.dailyCatchupJob = { stop: dailyStop };
    scheduler.quarantineProbeJob = { stop: quarantineStop };

    scheduler.startProactiveRefreshKeepalive();
    expect(dailyStop).not.toHaveBeenCalled();
    expect(scheduler.dailyCatchupJob).toBeTruthy();

    scheduler.startClientVersionSync();
    expect(quarantineStop).not.toHaveBeenCalled();
    expect(scheduler.quarantineProbeJob).toBeTruthy();

    scheduler.stopAll();
    expect(dailyStop).toHaveBeenCalledTimes(1);
    expect(quarantineStop).toHaveBeenCalledTimes(1);
  });

  it('fixes PATCH proxyMode=auto binding, preserves disabled lastError on clear-cooldown, and attaches diagnosis/issueCounts across channel & global APIs', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { default: Database } = await import('better-sqlite3');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-diag-test-'));
    const dbPath = path.join(tmpDir, 'hub.db');
    const app = await buildApp({ dbPath, disableScheduler: true });
    const rawDb = new Database(dbPath);
    try {
      // Create a healthy public proxy in the pool
      const pxRes = await app.inject({
        method: 'POST',
        url: '/api/proxies',
        payload: { label: 'HK-Pool-1', url: 'http://8.8.8.8:8080', groupTag: 'intl' },
      });
      expect(pxRes.statusCode).toBe(200);
      const px = pxRes.json().proxy;
      expect(px?.id).toBeTruthy();

      // Create an enabled direct account in workbuddy-intl
      const accRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-intl/accounts',
        payload: {
          name: 'AutoProxy-Target',
          proxyMode: 'direct',
          credentials: { accessToken: 'tok-valid' },
        },
      });
      expect(accRes.statusCode).toBe(200);
      const acc = accRes.json().account;
      expect(acc.proxyMode).toBe('direct');
      expect(acc.proxyId).toBeNull();

      // Regression test: PATCH with proxyMode: 'auto' must bind the picked proxy (NOT wipe to direct!)
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/channels/workbuddy-intl/accounts/${acc.id}`,
        payload: { proxyMode: 'auto' },
      });
      expect(patchRes.statusCode).toBe(200);
      const patched = patchRes.json().account;
      expect(patched.proxyMode).toBe('bound');
      expect(patched.proxyId).toBe(px.id);

      // Create a disabled 401 account to test clear-cooldown preservation & API diagnosis
      const disAccRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/accounts',
        payload: { name: 'Disabled-401-Check', credentials: { accessToken: 'dead-tok' } },
      });
      expect(disAccRes.statusCode).toBe(200);
      const disAcc = disAccRes.json().account;

      // Simulate disabled account with 401 lastError
      await app.inject({
        method: 'PATCH',
        url: `/api/channels/workbuddy-cn/accounts/${disAcc.id}`,
        payload: { enabled: false },
      });
      // Inject HTML 401 error directly via SQLite (mimicking live HK runtime error)
      rawDb
        .prepare('UPDATE channel_accounts SET last_error = ? WHERE id = ?')
        .run('签到失败 (HTTP 401): <html><title>401 Authorization Required</title><center>openresty</center></html>', disAcc.id);

      // Clear cooldown on disabled account must NOT wipe lastError of disabled 401 account
      const clearCh = await app.inject({
        method: 'POST',
        url: `/api/channels/workbuddy-cn/accounts/${disAcc.id}/clear-cooldown`,
        payload: {},
      });
      expect(clearCh.statusCode).toBe(200);

      // Global clear cooldown must also preserve disabled account's lastError
      const clearGl = await app.inject({
        method: 'POST',
        url: '/api/global/cooldowns/clear',
        payload: {},
      });
      expect(clearGl.statusCode).toBe(200);

      // Verify GET /api/channels/workbuddy-cn/accounts exposes diagnosis & issueCounts
      const listRes = await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/accounts' });
      expect(listRes.statusCode).toBe(200);
      const listJson = listRes.json();
      const targetRow = listJson.accounts.find((a: any) => a.id === disAcc.id);
      expect(targetRow).toBeTruthy();
      expect(targetRow.lastError).toContain('401');
      expect(targetRow.diagnosis?.code).toBe('auth_401');
      expect(targetRow.diagnosis?.label).toBe('401 鉴权失效');
      expect(targetRow.diagnosis?.reason).not.toContain('<html');
      expect(listJson.issueCounts?.auth401).toBeGreaterThanOrEqual(1);
      expect(listJson.issueCounts?.authOrRiskTotal).toBeGreaterThanOrEqual(1);

      // Verify GET /api/channels exposes issueCounts per channel
      const chsRes = await app.inject({ method: 'GET', url: '/api/channels' });
      expect(chsRes.statusCode).toBe(200);
      const wbCh = chsRes.json().channels.find((c: any) => c.meta?.id === 'workbuddy-cn');
      expect(wbCh?.stats?.issueCounts?.auth401).toBeGreaterThanOrEqual(1);

      // Verify GET /api/global/overview exposes diagnosis on byAccount & issueCounts on channels/serverStatus
      const ovRes = await app.inject({ method: 'GET', url: '/api/global/overview' });
      expect(ovRes.statusCode).toBe(200);
      const ov = ovRes.json();
      const ovRow = ov.byAccount.find((a: any) => a.accountId === disAcc.id);
      expect(ovRow?.diagnosis?.code).toBe('auth_401');
      expect(ovRow?.diagnosis?.label).toBe('401 鉴权失效');
      expect(ov.serverStatus?.issueCounts?.auth401).toBeGreaterThanOrEqual(1);

      // Verify GET /api/global/quarantine includes allFlaggedAccounts + issueSummary (and adopted the 401 account!)
      const qRes = await app.inject({ method: 'GET', url: '/api/global/quarantine' });
      expect(qRes.statusCode).toBe(200);
      const qJson = qRes.json();
      expect(qJson.items.some((it: any) => it.accountId === disAcc.id)).toBe(true);
      expect(qJson.allFlaggedAccounts.some((f: any) => f.accountId === disAcc.id && f.diagnosis?.code === 'auth_401')).toBe(true);
      expect(qJson.issueSummary?.auth401).toBeGreaterThanOrEqual(1);
    } finally {
      rawDb.close();
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extractAccountFailureEvidence prioritizes quarantine -> lastError -> checkinState -> activity_journal', () => {
    const now = 1_700_000_000_000;
    const evQ = extractAccountFailureEvidence(
      { id: 'x', lastError: 'err', checkinState: { lastSuccess: false, lastMessage: 'cs' } },
      { quarantineEntry: { category: 'risk_blocked', reason: 'banned', quarantinedAt: now }, now },
    );
    expect(evQ?.source).toBe('quarantine');
    expect(evQ?.category).toBe('risk_blocked');
  });
});
