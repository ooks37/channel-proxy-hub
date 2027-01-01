import { describe, it, expect, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { ModelRepo } from '../../src/db/repos/model-repo.js';
import { CooldownRepo } from '../../src/db/repos/cooldown-repo.js';
import {
  AccountQuarantineManager,
  classifyQuarantineReason,
  DEFAULT_PROBE_INTERVAL_DAYS,
} from '../../src/core/scheduler/account-quarantine.js';
import { buildApp } from '../../src/app.js';

describe('Account Risk-Control & 401 Circuit-Breaker Quarantine + Weekly Unban Probe (v1.32.0)', () => {
  it('classifies risk-control / ban (incl. Doubao 710022004) and 401 auth errors while ignoring transient/client/proxy failures', () => {
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'risk_blocked', message: '检测到异常行为' })).toBe('risk_blocked');
    expect(classifyQuarantineReason({ statusCode: 200, errKind: 'quota_limited', message: 'doubao code 710022004 verify_decision required' })).toBe('risk_blocked');
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'fatal', message: 'Your account has been suspended due to abuse' })).toBe('risk_blocked');
    expect(classifyQuarantineReason({ statusCode: 401, errKind: 'token_expired', message: 'HTTP 401 Unauthorized' })).toBe('auth_401');
    expect(classifyQuarantineReason({ statusCode: 401, errKind: 'session_revoked', message: 'session revoked' })).toBe('auth_401');
    expect(classifyQuarantineReason({ statusCode: 401, errKind: 'upstream_error', message: 'STS5.1806 invalid_grant' })).toBe('auth_401');

    // Must NOT quarantine content safety, concurrency, rate limit 429, context overflow, auth_unconfirmed, proxy outage, generic 403, or bare UMID/401 digits
    expect(classifyQuarantineReason({ statusCode: 400, errKind: 'content_blocked', message: 'content policy' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 429, errKind: 'concurrency_limited', message: 'busy' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 429, errKind: 'quota_limited', message: 'Too Many Requests' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'auth_unconfirmed', message: 'gateway reject' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'token_expired', message: 'HTTP 403 Forbidden' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'token_expired', message: 'Just a moment... Cloudflare' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 400, errKind: 'fatal', message: 'maximum context length exceeded' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 401, errKind: 'token_expired', message: '401', isProxyErr: true })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 0, errKind: '', message: '缺少 UMID 设备风控组件' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 500, errKind: 'upstream_error', message: 'request_id req-401-111409 failed' })).toBeNull();
  });

  it('circuit-breaks risk-blocked immediately and requires spaced strikes + live confirmation for 401, preserves credentials, and resets on live success', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const notifications: any[] = [];
    const notifier = { notify: vi.fn((n: any) => notifications.push(n)) };

    const registry: any = {
      'workbuddy-intl': {
        meta: { id: 'workbuddy-intl', activities: [{ id: 'get_quota', category: 'quota' }] },
        refreshCredentials: vi.fn(async () => { throw new Error('STS5.1806 invalid_grant'); }),
        executeActivity: vi.fn(async () => ({ success: false, message: 'HTTP 401 Unauthorized', raw: { statusCode: 401 } })),
      },
    };
    const probeInferenceFn = vi.fn(async () => ({
      supported: true,
      ok: false,
      status: 401,
      errKind: 'token_expired',
      message: 'HTTP 401 Unauthorized',
    }));

    const qm = new AccountQuarantineManager({
      db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, notifier, probeInferenceFn,
    });

    const riskAcc = accountRepo.create('doubao', {
      name: 'Doubao-Risk',
      credentials: { cookieHeader: 'sessionid=keep_me_secret' },
      remainCredits: 888,
    });
    const r1 = qm.recordLiveGatewayFailure('doubao', riskAcc, {
      statusCode: 200,
      errKind: 'quota_limited',
      message: '710022004 verify_decision risk control',
      now: 1_700_000_000_000,
    });
    expect(r1.quarantined).toBe(true);
    expect(r1.category).toBe('risk_blocked');
    const savedRisk = accountRepo.getById('doubao', riskAcc.id)!;
    expect(savedRisk.enabled).toBe(false);
    expect(savedRisk.credentials.cookieHeader).toBe('sessionid=keep_me_secret');
    expect(savedRisk.remainCredits).toBe(888);
    expect(savedRisk.lastError).toContain('风控隔断');
    expect(qm.getEntry(riskAcc.id)?.nextProbeAt).toBe(1_700_000_000_000 + DEFAULT_PROBE_INTERVAL_DAYS * 86400_000);

    // 401 requires 3 spaced consecutive strikes (bursts within 15s dedupe to 1) AND live confirmation before disabling!
    const authAcc = accountRepo.create('workbuddy-intl', {
      name: 'WBIntl-401',
      credentials: { accessToken: 'tok-1', refreshToken: 'ref-1' },
    });
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_001_000 }).quarantined).toBe(false);
    // Burst within 15s must NOT increment strike count
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_002_000 }).dedupedBurst).toBe(true);
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_020_000 }).count).toBe(2);
    qm.recordLiveGatewaySuccess(authAcc.id);
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_040_000 }).count).toBe(1);
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_060_000 }).count).toBe(2);
    const s3 = qm.recordLiveGatewayFailure('workbuddy-intl', authAcc, { statusCode: 401, errKind: 'token_expired', message: '401 Unauthorized', now: 1_700_000_080_000 });
    expect(s3.quarantined).toBe(false);
    expect(s3.pendingConfirmation).toBe(true);
    // Still enabled until confirmation finishes
    expect(accountRepo.getById('workbuddy-intl', authAcc.id)?.enabled).toBe(true);
    await qm.waitForPendingConfirmations();
    expect(accountRepo.getById('workbuddy-intl', authAcc.id)?.enabled).toBe(false);
    expect(qm.getEntry(authAcc.id)?.category).toBe('auth_401');
    expect(qm.getEntry(authAcc.id)?.confirmed).toBe(true);
    expect(qm.getEntry(authAcc.id)?.confirmationMethod).toBe('refresh+inference_401');
    expect(notifications.some((n) => n.event === 'account_quarantined' && n.level === 'info')).toBe(true);

    db.close();
  });

  it('adopts existing disabled 401/risk accounts while strictly excluding Fail-Closed missing-proxy, limiter, manual, and local-engine stops', () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const qm = new AccountQuarantineManager({ db, registry: {}, accountRepo, proxyRepo });

    const a401 = accountRepo.create('workbuddy-intl', { name: 'Old-401', credentials: { accessToken: 't1' } });
    accountRepo.update('workbuddy-intl', a401.id, { enabled: false, lastError: '刷新令牌已吊销/失效，已自动停用隔离（invalid_grant）' });

    const aRisk = accountRepo.create('doubao', { name: 'Old-Risk', credentials: { cookieHeader: 'sessionid=x' } });
    accountRepo.update('doubao', aRisk.id, { enabled: false, lastError: '触发风控 710022004 账号异常' });

    const aProxyDel = accountRepo.create('workbuddy-intl', { name: 'Deleted-Proxy', proxyMode: 'bound', proxyId: null, credentials: { accessToken: 't2' } });
    accountRepo.update('workbuddy-intl', aProxyDel.id, { enabled: false, lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏' });

    const aProxyMissing401 = accountRepo.create('workbuddy-intl', { name: 'Missing-Proxy-401', proxyMode: 'bound', proxyId: 'nonexistent-px', credentials: { accessToken: 't3' } });
    accountRepo.update('workbuddy-intl', aProxyMissing401.id, { enabled: false, lastError: '401 Unauthorized' });

    const aLimiter = accountRepo.create('workbuddy-intl', { name: 'Limiter-Stop', credentials: { accessToken: 't4' } });
    accountRepo.update('workbuddy-intl', aLimiter.id, { enabled: false, lastError: '触发声明式限额自动停用: daily requests' });

    const aManual = accountRepo.create('workbuddy-intl', { name: 'Manual-Stop', credentials: { accessToken: 't5' } });
    accountRepo.update('workbuddy-intl', aManual.id, { enabled: false, lastError: null });

    const aLocal = accountRepo.create('custom-api', { name: 'Local-Engine', credentials: { apiKey: 'k' } });
    accountRepo.update('custom-api', aLocal.id, { enabled: false, lastError: '127.0.0.1:18080 本地服务不可达' });

    const res = qm.adoptExistingDisabledAccounts(1_700_000_000_000);
    expect(res.adopted).toBe(2);
    const status = qm.getStatus(1_700_000_000_000);
    const ids = status.items.map((i: any) => i.accountId).sort();
    expect(ids).toEqual([a401.id, aRisk.id].sort());
    expect(status.summary.auth401).toBe(1);
    expect(status.summary.riskBlocked).toBe(1);

    db.close();
  });

  it('probes due quarantined accounts silently (0 request/activity logs), retries transient errors in 6h, verifies risk via inference, and returns recovered accounts to pool', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const notifier = { notify: vi.fn() };
    const responseCache = { clear: vi.fn() };

    let authMode: 'still_401' | 'transient' | 'recovered' = 'still_401';
    let doubaoInferenceOk = false;

    const registry: any = {
      'workbuddy-intl': {
        meta: { id: 'workbuddy-intl', activities: [{ id: 'get_quota', category: 'quota' }] },
        refreshCredentials: vi.fn(async () => {
          if (authMode === 'still_401') throw new Error('12153 invalid_grant');
          if (authMode === 'transient') throw new Error('connect ETIMEDOUT 1.2.3.4:443');
          return { credentials: { accessToken: 'fresh-tok', refreshToken: 'fresh-ref' } };
        }),
        executeActivity: vi.fn(async (_actId: string, acc: any) => {
          if (authMode === 'recovered' && acc.credentials.accessToken === 'fresh-tok') {
            return { success: true, message: 'ok', quotaUpdate: { remainCredits: 500 } };
          }
          if (authMode === 'transient') return { success: false, message: 'proxy connection timed out' };
          return { success: false, message: 'HTTP 401 Unauthorized' };
        }),
      },
      doubao: {
        meta: { id: 'doubao', activities: [{ id: 'get_balance', category: 'quota' }] },
        // Quota API returns 200 even while inference is risk-blocked!
        executeActivity: vi.fn(async () => ({ success: true, message: 'quota 200' })),
      },
    };

    const probeInferenceFn = vi.fn(async (cid: string) => {
      if (cid === 'doubao') {
        return doubaoInferenceOk
          ? { supported: true, ok: true, method: 'inference_probe', message: '推理探活通过' }
          : { supported: true, ok: false, status: 200, method: 'inference_probe', message: '710022004 verify_decision' };
      }
      return { supported: false, ok: false, message: 'not needed' };
    });

    const qm = new AccountQuarantineManager({
      db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, notifier, responseCache, probeInferenceFn,
    });

    const t0 = 1_700_000_000_000;
    const acc401 = accountRepo.create('workbuddy-intl', { name: 'WB-1', credentials: { accessToken: 'old', refreshToken: 'old-ref' } });
    const accRisk = accountRepo.create('doubao', { name: 'DB-1', credentials: { cookieHeader: 'sessionid=db1' } });
    qm.quarantineAccount('workbuddy-intl', acc401, { category: 'auth_401', reason: '401', now: t0 });
    qm.quarantineAccount('doubao', accRisk, { category: 'risk_blocked', reason: '710022004', now: t0 });

    // Before 7 days: dueOnly sweep probes nothing
    const earlySweep = await qm.runDueProbes({ dueOnly: true, now: t0 + 3 * 86400_000 });
    expect(earlySweep.probed).toBe(0);

    // Day 7: still 401 & still risk-blocked (even though doubao quota returned 200!)
    const day7 = t0 + 7 * 86400_000;
    const p1 = await qm.probeAccount('workbuddy-intl', acc401.id, { now: day7 });
    expect(p1.ok).toBe(false);
    expect(p1.outcome).toBe('still_blocked');
    expect(qm.getEntry(acc401.id)?.nextProbeAt).toBe(day7 + 7 * 86400_000);

    const pRiskFail = await qm.probeAccount('doubao', accRisk.id, { now: day7 });
    expect(pRiskFail.ok).toBe(false);
    expect(pRiskFail.outcome).toBe('still_blocked');
    expect(accountRepo.getById('doubao', accRisk.id)?.enabled).toBe(false);

    // Transient network outage schedules 6h retry instead of 7d
    authMode = 'transient';
    const day14 = day7 + 7 * 86400_000;
    const pTrans = await qm.probeAccount('workbuddy-intl', acc401.id, { now: day14 });
    expect(pTrans.outcome).toBe('transient_error');
    expect(qm.getEntry(acc401.id)?.nextProbeAt).toBe(day14 + 6 * 3600_000);

    // 6h later: account recovers via refresh + quota activity -> auto re-enabled into pool!
    authMode = 'recovered';
    const pRec = await qm.probeAccount('workbuddy-intl', acc401.id, { now: day14 + 6 * 3600_000 });
    expect(pRec.ok).toBe(true);
    expect(pRec.outcome).toBe('recovered');
    const restored401 = accountRepo.getById('workbuddy-intl', acc401.id)!;
    expect(restored401.enabled).toBe(true);
    expect(restored401.credentials.accessToken).toBe('fresh-tok');
    expect(restored401.remainCredits).toBe(500);
    expect(restored401.lastError).toBeNull();
    expect(qm.getEntry(acc401.id)).toBeNull();

    // Risk account inference now succeeds -> auto re-enabled into pool!
    doubaoInferenceOk = true;
    const pRiskOk = await qm.probeAccount('doubao', accRisk.id, { force: true, now: day14 + 6 * 3600_000 });
    expect(pRiskOk.ok).toBe(true);
    expect(pRiskOk.outcome).toBe('recovered');
    expect(accountRepo.getById('doubao', accRisk.id)?.enabled).toBe(true);
    expect(qm.getStatus().summary.total).toBe(0);
    expect(qm.getStatus().summary.recoveredCount).toBe(2);
    expect(responseCache.clear).toHaveBeenCalled();

    // Zero request/activity log pollution -> ProtocolWatch produces 0 false alerts
    const reqCnt = (db.prepare('SELECT count(*) AS c FROM channel_request_logs').get() as any).c;
    const actCnt = (db.prepare('SELECT count(*) AS c FROM channel_activity_logs').get() as any).c;
    expect(reqCnt).toBe(0);
    expect(actCnt).toBe(0);

    db.close();
  });

  it('integrates end-to-end with gateway failover, risk circuit-breaking, and admin quarantine/probe HTTP APIs', async () => {
    let acc1Unbanned = false;
    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestJson: vi.fn(async (acc: any) => {
        if (acc.name === 'Acc-Risk-1' && !acc1Unbanned) {
          return {
            status: 403,
            headers: {},
            rawText: JSON.stringify({ error: { message: 'Your account has been suspended due to risk control' } }),
            data: { error: { message: 'Your account has been suspended due to risk control' } },
          };
        }
        return {
          status: 200,
          headers: {},
          rawText: JSON.stringify({
            id: 'cmpl-ok',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
          data: {
            id: 'cmpl-ok',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          },
        };
      }),
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
      const a1Res = await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/accounts',
        payload: {
          name: 'Acc-Risk-1',
          priority: 1,
          credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-risk-1', supportedModels: 'gpt-4o' },
        },
      });
      expect(a1Res.statusCode).toBe(200);
      const acc1Id = a1Res.json().account.id;

      const a2Res = await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/accounts',
        payload: {
          name: 'Acc-Healthy-2',
          priority: 10,
          credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ok-2', supportedModels: 'gpt-4o' },
        },
      });
      expect(a2Res.statusCode).toBe(200);

      // Update channel strategy to priority so Acc-Risk-1 is selected first
      await app.inject({
        method: 'PATCH',
        url: '/api/channels/custom-api/config',
        payload: { loadBalanceStrategy: 'priority' },
      });

      // Live gateway request hits Acc-Risk-1 (403 suspended) -> circuit-breaks Acc-Risk-1 immediately AND fails over to Acc-Healthy-2!
      const chatRes = await app.inject({
        method: 'POST',
        url: '/custom-api/v1/chat/completions',
        payload: { model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hello' }] },
      });
      expect(chatRes.statusCode).toBe(200);
      expect(chatRes.json().choices[0].message.content).toBe('ok');

      // Verify Acc-Risk-1 is quarantined & disabled, visible in both /api/global/quarantine and /api/channels/custom-api/accounts
      const qStatus = (await app.inject({ method: 'GET', url: '/api/global/quarantine' })).json();
      expect(qStatus.summary.total).toBe(1);
      expect(qStatus.summary.riskBlocked).toBe(1);
      expect(qStatus.items[0].accountId).toBe(acc1Id);

      const accList = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts;
      const listed1 = accList.find((a: any) => a.id === acc1Id);
      expect(listed1.enabled).toBe(false);
      expect(listed1.quarantine?.category).toBe('risk_blocked');

      // Update weekly interval config via PUT /api/global/quarantine/config
      const cfgRes = (await app.inject({
        method: 'PUT',
        url: '/api/global/quarantine/config',
        payload: { probeIntervalDays: 14 },
      })).json();
      expect(cfgRes.ok).toBe(true);
      expect(cfgRes.config.probeIntervalDays).toBe(14);

      // Probe while still banned -> stays quarantined
      const probeFail = (await app.inject({
        method: 'POST',
        url: `/api/channels/custom-api/accounts/${acc1Id}/probe-recovery`,
        payload: {},
      })).json();
      expect(probeFail.ok).toBe(false);
      expect(probeFail.outcome).toBe('still_blocked');

      // Upstream unbans Acc-Risk-1 -> manual or scheduled probe automatically re-enables and returns it to pool!
      acc1Unbanned = true;
      const probeOk = (await app.inject({
        method: 'POST',
        url: '/api/global/quarantine/probe',
        payload: { forceAll: true },
      })).json();
      expect(probeOk.recovered).toBe(1);
      expect(probeOk.status.summary.total).toBe(0);
      expect(probeOk.status.summary.recoveredCount).toBe(1);

      const accListAfter = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts;
      const restored1 = accListAfter.find((a: any) => a.id === acc1Id);
      expect(restored1.enabled).toBe(true);
      expect(restored1.quarantine).toBeNull();
    } finally {
      await app.close();
    }
  });
});
