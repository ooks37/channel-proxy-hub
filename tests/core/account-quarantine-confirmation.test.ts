import { describe, it, expect, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { ModelRepo } from '../../src/db/repos/model-repo.js';
import { CooldownRepo } from '../../src/db/repos/cooldown-repo.js';
import {
  AccountQuarantineManager,
  classifyQuarantineReason,
} from '../../src/core/scheduler/account-quarantine.js';
import {
  diagnoseAccountStatus,
  isDefinitiveAuthRejection,
} from '../../src/core/scheduler/account-diagnosis.js';
import { isActivityAuthFailure } from '../../src/core/scheduler/channel-scheduler.js';
import { buildApp } from '../../src/app.js';

describe('Mandatory 401 Quarantine Confirmation Gate & Anti-Indiscriminate Isolation (v1.39.4)', () => {
  it('never misclassifies HTTP 403/WAF/Cloudflare, bare 401 digits, or Qoder UMID wind-control hint as 401/risk quarantine', () => {
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'token_expired', message: 'Forbidden' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'token_expired', message: '<html>Just a moment... Cloudflare</html>' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'fatal', message: 'model not allowed for user' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 400, errKind: 'token_expired', message: 'bad parameter' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 500, errKind: 'upstream_error', message: 'upstream returned 401 internally' })).toBeNull();
    expect(classifyQuarantineReason({ statusCode: 0, errKind: '', message: 'request_id=req-401-111409 failed' })).toBeNull();
    expect(
      classifyQuarantineReason({
        statusCode: 0,
        errKind: '',
        message: '国际版 Free 套餐或缺少 UMID 设备风控组件时上游不下发 CLAIM_BENEFIT 活动',
        source: 'activity_failure',
      }),
    ).toBeNull();

    // Diagnosis must also NOT tag Qoder UMID hint or bare 401 digits or generic 403 as auth/risk!
    const dUmid = diagnoseAccountStatus({
      id: 'q1',
      enabled: true,
      lastError: '国际版 Free 套餐或缺少 UMID 设备风控组件时上游不下发活动',
    });
    expect(dUmid.code).not.toBe('risk_blocked');
    expect(dUmid.isAuthOrRisk).toBe(false);

    const dReqId = diagnoseAccountStatus({
      id: 'q2',
      enabled: true,
      lastError: '请求超时 request_id=req-401-abc',
    });
    expect(dReqId.code).not.toBe('auth_401');
    expect(dReqId.isAuthOrRisk).toBe(false);

    // isActivityAuthFailure must not match 403 or "活动已过期"/"礼包已失效"
    expect(isActivityAuthFailure('HTTP 403 Forbidden')).toBe(false);
    expect(isActivityAuthFailure('活动已过期，无法领取')).toBe(false);
    expect(isActivityAuthFailure('礼包已失效')).toBe(false);
    expect(isActivityAuthFailure('HTTP 401 Unauthorized')).toBe(true);
    expect(isActivityAuthFailure('APIG.0301 Incorrect IAM authentication information')).toBe(true);

    // Definitive verifier rejects 403/429/5xx/Cloudflare/openresty-HTML-alone while accepting explicit 401/revocation codes
    expect(isDefinitiveAuthRejection({ statusCode: 403, errKind: 'token_expired', message: 'Forbidden' })).toBe(false);
    expect(isDefinitiveAuthRejection({ statusCode: 401, message: '<html><title>401 Authorization Required</title><center>openresty</center></html>' })).toBe(false);
    expect(isDefinitiveAuthRejection({ statusCode: 401, message: '<html><title>401 Authorization Required</title><center>openresty</center></html>', allowGatewayHtml401: true })).toBe(true);
    expect(isDefinitiveAuthRejection({ statusCode: 400, message: 'APIG.0602 invalid security token' })).toBe(true);
    expect(isDefinitiveAuthRejection({ statusCode: 401, message: '{"error":"invalid_api_key"}' })).toBe(true);
  });

  it('refuses to quarantine on burst 401s, stale credentials, refresh-recovered 401, inconclusive probes, or chat-alive activity 401', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);

    let refreshMode: 'ok' | 'transient' | 'revoked' = 'ok';
    let inferenceMode: 'ok' | 'transient' | 'forbidden_403' | 'dead_401' = 'ok';

    const registry: any = {
      'workbuddy-intl': {
        meta: { id: 'workbuddy-intl', activities: [{ id: 'get_quota', category: 'quota' }] },
        refreshCredentials: vi.fn(async () => {
          if (refreshMode === 'ok') return { credentials: { accessToken: 'renewed-token', refreshToken: 'renewed-rt' } };
          if (refreshMode === 'transient') throw new Error('connect ETIMEDOUT 1.2.3.4:443');
          throw new Error('STS5.1806 invalid_grant');
        }),
        executeActivity: vi.fn(async () => ({ success: false, message: 'HTTP 401 Unauthorized', raw: { statusCode: 401 } })),
      },
    };
    const probeInferenceFn = vi.fn(async () => {
      if (inferenceMode === 'ok') return { supported: true, ok: true, status: 200, message: 'ok' };
      if (inferenceMode === 'transient') return { supported: true, ok: false, status: 503, message: 'Service Unavailable' };
      if (inferenceMode === 'forbidden_403') return { supported: true, ok: false, status: 403, errKind: 'token_expired', message: 'HTTP 403 Cloudflare' };
      return { supported: true, ok: false, status: 401, errKind: 'token_expired', message: '{"error":{"message":"invalid token"}}' };
    });

    const qm = new AccountQuarantineManager({
      db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, probeInferenceFn,
    });

    const acc = accountRepo.create('workbuddy-intl', {
      name: 'Guarded-Acc',
      credentials: { accessToken: 'old-tok', refreshToken: 'old-rt' },
    });

    // 1. 3 concurrent requests within 15s = 1 burst strike only
    const t0 = 1_700_000_000_000;
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: t0 }).count).toBe(1);
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: t0 + 500 }).dedupedBurst).toBe(true);
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: t0 + 1000 }).dedupedBurst).toBe(true);
    expect(accountRepo.getById('workbuddy-intl', acc.id)?.enabled).toBe(true);

    // 2. Stale lease snapshot after credentials rotated must be ignored
    const refreshedAcc = accountRepo.update('workbuddy-intl', acc.id, {
      credentials: { accessToken: 'fresh-tok', refreshToken: 'fresh-rt' },
    })!;
    expect(qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: t0 + 60_000 }).staleCredentials).toBe(true);

    // 3. Refresh recovers account -> confirmation cancels quarantine and persists new token!
    refreshMode = 'ok';
    const rRec = await qm.confirmAndQuarantine('workbuddy-intl', refreshedAcc.id, { source: 'live_gateway', now: t0 + 120_000 });
    expect(rRec.quarantined).toBe(false);
    expect(rRec.outcome).toBe('refreshed_recovered');
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.enabled).toBe(true);
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.credentials.accessToken).toBe('renewed-token');

    // 4. Refresh fails transiently (timeout) -> inconclusive, stays enabled!
    refreshMode = 'transient';
    const rTrans = await qm.confirmAndQuarantine('workbuddy-intl', refreshedAcc.id, { source: 'live_gateway', now: t0 + 180_000 });
    expect(rTrans.quarantined).toBe(false);
    expect(rTrans.outcome).toBe('inconclusive_transient');
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.enabled).toBe(true);

    // 5. Refresh revoked, quota 401, BUT live inference still returns 200 -> stays enabled with warning!
    refreshMode = 'revoked';
    inferenceMode = 'ok';
    const rAlive = await qm.confirmAndQuarantine('workbuddy-intl', refreshedAcc.id, { source: 'proactive_refresh', skipRefresh: true, now: t0 + 240_000 });
    expect(rAlive.quarantined).toBe(false);
    expect(rAlive.outcome).toBe('inference_alive');
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.enabled).toBe(true);
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.lastError).toContain('仍正常');

    // 6. Refresh revoked, quota 401, inference returns 403/Cloudflare -> inconclusive, stays enabled!
    inferenceMode = 'forbidden_403';
    const r403 = await qm.confirmAndQuarantine('workbuddy-intl', refreshedAcc.id, { source: 'live_gateway', now: t0 + 300_000 });
    expect(r403.quarantined).toBe(false);
    expect(r403.outcome).toBe('inconclusive_non_auth');
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.enabled).toBe(true);

    // 7. Secondary marketing activity 401 is completely ignored!
    const rSec = qm.recordActivityFailure('workbuddy-intl', refreshedAcc, {
      statusCode: 401,
      message: 'HTTP 401 Unauthorized',
      activityId: 'promotion_probe',
      now: t0 + 360_000,
    });
    expect(rSec.ignoredActivity).toBe(true);
    expect(rSec.quarantined).toBe(false);

    // 8. Refresh revoked AND inference confirms genuine HTTP 401 -> NOW quarantined with confirmed=true!
    inferenceMode = 'dead_401';
    const rConfirmed = await qm.confirmAndQuarantine('workbuddy-intl', refreshedAcc.id, { source: 'live_gateway', now: t0 + 420_000 });
    expect(rConfirmed.confirmed).toBe(true);
    expect(rConfirmed.quarantined).toBe(true);
    expect(accountRepo.getById('workbuddy-intl', refreshedAcc.id)?.enabled).toBe(false);
    const entry = qm.getEntry(refreshedAcc.id)!;
    expect(entry.confirmed).toBe(true);
    expect(entry.confirmationMethod).toBe('refresh+inference_401');

    // 9. Multi-key custom-api account with 1 bad key and 1 healthy sibling key is NOT quarantined as a whole account!
    const multiAcc = accountRepo.create('custom-api', {
      name: 'Multi-Key',
      credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key-1\nsk-key-2', supportedModels: 'gpt-4o' },
    });
    const rMulti = qm.recordLiveGatewayFailure('custom-api', multiAcc, { statusCode: 401, errKind: 'token_expired', message: 'HTTP 401', now: t0 + 480_000 });
    expect(rMulti.multiKeyProtected).toBe(true);
    expect(rMulti.quarantined).toBe(false);

    db.close();
  });

  it('probeAccount runs inference fallback when quota activity returns non-definitive error even without refresh', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const registry: any = {
      'custom-api': {
        meta: { id: 'custom-api', activities: [{ id: 'get_balance', category: 'quota' }] },
        executeActivity: vi.fn(async () => ({ success: false, message: 'HTTP 404 endpoint removed', raw: { statusCode: 404 } })),
      },
    };
    const probeInferenceFn = vi.fn(async () => ({ supported: true, ok: true, status: 200, message: 'inference ok' }));
    const qm = new AccountQuarantineManager({ db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, probeInferenceFn });

    const acc = accountRepo.create('custom-api', { name: 'Recoverable', credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ok' } });
    qm.quarantineAccount('custom-api', acc, { category: 'auth_401', reason: 'HTTP 401', now: 1_700_000_000_000 });
    const res = await qm.probeAccount('custom-api', acc.id, { force: true, now: 1_700_000_100_000 });
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe('recovered');
    expect(accountRepo.getById('custom-api', acc.id)?.enabled).toBe(true);
    db.close();
  });

  it('gateway HTTP 403 does not trigger 401 quarantine or authFailure poisoning end-to-end', async () => {
    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestJson: vi.fn(async () => ({
        status: 403,
        headers: {},
        rawText: '{"error":{"message":"Cloudflare WAF blocked request"}}',
        data: { error: { message: 'Cloudflare WAF blocked request' } },
      })),
    };
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
      const a1 = (await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/accounts',
        payload: { name: 'CF-403-Acc', credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-cf-1', supportedModels: 'gpt-4o' } },
      })).json().account;

      for (let i = 0; i < 4; i++) {
        await app.inject({
          method: 'POST',
          url: '/custom-api/v1/chat/completions',
          payload: { model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
      }
      const qJson = (await app.inject({ method: 'GET', url: '/api/global/quarantine' })).json();
      expect(qJson.summary.total).toBe(0);
      const list = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts;
      const row = list.find((x: any) => x.id === a1.id);
      expect(row.enabled).toBe(true);
      expect(row.lastError || '').not.toContain('令牌失效');
    } finally {
      await app.close();
    }
  });

  it('allows manually toggling auth401Enabled and global enabled on/off via config API and honors them across all paths', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const registry: any = {
      'workbuddy-intl': {
        meta: { id: 'workbuddy-intl', activities: [{ id: 'get_quota', category: 'quota' }] },
        refreshCredentials: vi.fn(async () => { throw new Error('STS5.1806 invalid_grant'); }),
        executeActivity: vi.fn(async () => ({ success: false, message: 'HTTP 401 Unauthorized', raw: { statusCode: 401 } })),
      },
    };
    const probeInferenceFn = vi.fn(async () => ({
      supported: true, ok: false, status: 401, errKind: 'token_expired', message: 'HTTP 401 Unauthorized',
    }));
    const qm = new AccountQuarantineManager({
      db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo, probeInferenceFn,
    });

    const acc = accountRepo.create('workbuddy-intl', { name: 'Manual-Toggle-Acc', credentials: { accessToken: 't1', refreshToken: 'r1' } });
    // Accumulate 1 strike, then manually disable 401 quarantine -> clears strike and skips all 401 quarantine paths
    qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_000_000 });
    expect(qm.getLiveStrike(acc.id)?.count).toBe(1);
    const cfgOff = qm.updateConfig({ auth401Enabled: false });
    expect(cfgOff.enabled).toBe(true);
    expect(cfgOff.auth401Enabled).toBe(false);
    expect(qm.getLiveStrike(acc.id)).toBeNull();

    expect(qm.recordLiveGatewayFailure('workbuddy-intl', acc, { statusCode: 401, errKind: 'token_expired', message: '401', now: 1_700_000_020_000 }).disabledByConfig).toBe(true);
    expect(qm.recordActivityFailure('workbuddy-intl', acc, { statusCode: 401, message: 'HTTP 401 Unauthorized', activityId: 'checkin', now: 1_700_000_040_000 }).disabledByConfig).toBe(true);
    const confOff = await qm.confirmAndQuarantine('workbuddy-intl', acc.id, { source: 'proactive_refresh', skipRefresh: true, now: 1_700_000_060_000 });
    expect(confOff.quarantined).toBe(false);
    expect(confOff.outcome).toBe('disabled');
    expect(accountRepo.getById('workbuddy-intl', acc.id)?.enabled).toBe(true);

    // Risk-blocked remains active when only auth401Enabled is turned off
    const rAcc = accountRepo.create('doubao', { name: 'Risk-Still-On', credentials: { cookieHeader: 's=1' } });
    expect(qm.recordLiveGatewayFailure('doubao', rAcc, { statusCode: 200, errKind: 'quota_limited', message: '710022004 verify_decision', now: 1_700_000_080_000 }).quarantined).toBe(true);

    // Disabled 401 account is NOT adopted while auth401Enabled is false
    const dis401 = accountRepo.create('workbuddy-cn', { name: 'Dis-401', credentials: { accessToken: 'dead' } });
    accountRepo.update('workbuddy-cn', dis401.id, { enabled: false, lastError: 'HTTP 401 Unauthorized' });
    expect(qm.adoptExistingDisabledAccounts(1_700_000_090_000).adopted).toBe(0);
    expect(qm.getEntry(dis401.id)).toBeNull();

    // Master switch off disables even risk-blocked quarantine
    qm.updateConfig({ enabled: false });
    const rAcc2 = accountRepo.create('doubao', { name: 'Risk-Master-Off', credentials: { cookieHeader: 's=2' } });
    expect(qm.recordLiveGatewayFailure('doubao', rAcc2, { statusCode: 200, errKind: 'quota_limited', message: '710022004 verify_decision', now: 1_700_000_100_000 }).quarantined).toBe(false);

    // Re-enabling restores mandatory confirmed 401 quarantine
    qm.updateConfig({ enabled: true, auth401Enabled: true });
    const confOn = await qm.confirmAndQuarantine('workbuddy-intl', acc.id, { source: 'live_gateway', now: 1_700_000_120_000 });
    expect(confOn.confirmed).toBe(true);
    expect(confOn.quarantined).toBe(true);
    expect(accountRepo.getById('workbuddy-intl', acc.id)?.enabled).toBe(false);

    db.close();

    // Verify HTTP API persistence of auth401Enabled
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      const def = (await app.inject({ method: 'GET', url: '/api/global/quarantine' })).json();
      expect(def.config.enabled).toBe(true);
      expect(def.config.auth401Enabled).toBe(true);
      const putRes = (await app.inject({
        method: 'PUT',
        url: '/api/global/quarantine/config',
        payload: { auth401Enabled: false },
      })).json();
      expect(putRes.ok).toBe(true);
      expect(putRes.config.auth401Enabled).toBe(false);
      const after = (await app.inject({ method: 'GET', url: '/api/global/quarantine' })).json();
      expect(after.config.auth401Enabled).toBe(false);
    } finally {
      await app.close();
    }
  });
});
