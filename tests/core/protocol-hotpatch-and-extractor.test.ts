import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDatabase } from '../../src/db/index.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { ProtocolWatchManager, classifyActivityFailure, classifyFailure } from '../../src/core/disguise/protocol-watch-manager.js';
import { ChannelScheduler } from '../../src/core/scheduler/channel-scheduler.js';
import { ProtocolSyncManager, applyRuntimeProtocolOverrides, getDynamicRuntimeVersion } from '../../src/core/disguise/protocol-sync-manager.js';
import { verifyDeployedClient } from '../../src/core/disguise/canary-verifier.js';
import { classifyProtocolUpgrade, extractArtifactSignals, parseUpgradeReport } from '../../src/core/disguise/disguise-ai-analyzer.js';
import { probeVersion, resetDynamicClientVersions, setDynamicClientVersion } from '../../src/core/disguise/version-sync.js';

const tmpDirs: string[] = [];
afterEach(() => {
  resetDynamicClientVersions();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('v1.27.0 protocol hot-patch, extractor accuracy, multi-account canary & incident healing', () => {
  it('skips VS Code built-in grammar extensions (bat/cpp/...) and extracts Kiro root product.json + kiro-agent bundle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-kiro-tar-'));
    tmpDirs.push(dir);
    const root = path.join(dir, 'Kiro', 'resources', 'app');
    // Generate 160 built-in language grammar extensions that previously starved the 140-entry tar quota
    for (const ext of ['bat', 'clojure', 'cpp', 'csharp', 'css', 'dart', 'diff', 'docker', 'fsharp', 'go', 'groovy', 'html', 'ini', 'java', 'json', 'less', 'lua', 'make', 'perl', 'php', 'pug', 'python', 'r', 'ruby', 'rust', 'scss', 'sql', 'swift', 'vb', 'xml', 'yaml']) {
      for (let i = 0; i < 6; i++) {
        const sub = path.join(root, 'extensions', ext, i === 0 ? '' : `sub${i}`);
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, i === 0 ? 'package.json' : `file${i}.json`), JSON.stringify({ name: ext, version: '10.0.0' }));
      }
    }
    fs.writeFileSync(path.join(root, 'product.json'), JSON.stringify({ applicationName: 'kiro', version: '1.7.124', electronVersion: '37.4.0' }));
    fs.mkdirSync(path.join(root, 'extensions', 'kiro.kiro-agent', 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'extensions', 'kiro.kiro-agent', 'dist', 'extension.js'),
      `const ua="KiroIDE-1.7.124-hash";const h={"x-amz-target":"AmazonQDeveloperStreamingService.SendMessage","x-amzn-kiro-agent-mode":"vibe"};const u="https://q.us-east-1.amazonaws.com/generateAssistantResponse";const doc="https://kiro.dev/docs/privacy/";`,
    );
    const tarFile = path.join(dir, 'kiro-ide-1.7.124-stable-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', tarFile, '-C', dir, 'Kiro']);

    const sig = await extractArtifactSignals(tarFile, { key: 'kiro', version: '1.7.124' });
    expect(sig.packageMeta?.name).toBe('kiro');
    expect(sig.packageMeta?.version).toBe('1.7.124');
    expect(sig.runtimeVersions).toContain('Electron/37.4.0');
    expect(sig.userAgents.some((u) => u.includes('KiroIDE-1.7.124'))).toBe(true);
    expect(sig.headers.some((h) => h.includes('x-amz-target'))).toBe(true);
    expect(sig.endpoints.some((e) => e.includes('amazonaws.com'))).toBe(true);
    expect(sig.endpoints.some((e) => e.includes('/docs/'))).toBe(false);
  });

  const migration = {
    breakingRisk: 'medium', changes: [{ field: 'Endpoint', before: '/v1/chat', after: '/v2/chat', reason: 'move' }],
    recommendedOverride: { version: '1.2.9', headers: {}, userAgent: '', pathRewrites: [{ from: '/v1/chat', to: '/v2/chat' }] },
  };
  it('distinguishes declarative updates from exact path migrations and rejects incomplete evidence', () => {
    expect(classifyProtocolUpgrade({ breakingRisk: 'low', changes: [{ field: 'Version' }] }).tier).toBe(1);
    expect(classifyProtocolUpgrade(migration).tier).toBe(2);
    for (const changes of [[], [...migration.changes, { field: 'Endpoint' }], [{ ...migration.changes[0], after: '/v3/chat' }]]) {
      expect(classifyProtocolUpgrade({ ...migration, changes }).tier).toBe(3);
    }
    expect(classifyProtocolUpgrade({ ...migration, breakingRisk: 'high' }).tier).toBe(3);
    expect(classifyProtocolUpgrade({ ...migration, changes: [{ ...migration.changes[0], after: '/oauth/token' }],
      recommendedOverride: { pathRewrites: [{ from: '/v1/chat', to: '/oauth/token' }] } }).tier).toBe(3);
  });

  it.each(['Protocol', 'Crypto', 'Auth', 'Schema'])('keeps %s changes manual even alongside a valid migration', field => {
    const report = parseUpgradeReport(JSON.stringify({ ...migration, summary: 'change', changed: true,
      changes: [...migration.changes, { field, before: 'a', after: 'b', reason: 'changed', impact: 'breaking' }] }), '1.2.9');
    expect(classifyProtocolUpgrade(report).tier).toBe(3);
  });

  it.each(['failed', 'inconclusive'])('rolls back %s path migrations without version-only fallback', async status => {
    const db = createDatabase(':memory:');
    try {
      const ps = new ProtocolSyncManager({ db });
      const pw = new ProtocolWatchManager({
        db,
        withReleaseTransaction: (k, fn) => ps.withReleaseTransaction(k, fn),
        getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
        onRollbackOverrides: (snap, k) => ps.restoreClientOverridesSnapshot(snap, k),
      });
      let phase = 0;
      const mgr = new DisguiseWatchManager({
        db,
        reviewFor: (k) => pw.reviewFor(k),
        onDeployUpdate: async (key, version, overridePayload) => {
          ps.withReleaseTransaction(key, () => {
            pw.recordDeploySnapshot(`pre-deploy:${key}`);
            ps.upsertClientProtocol({ key, version, ...(overridePayload || {}) }, { source: 'disguise-ai-upgrade' });
            pw.recordDeploySnapshot(`post-deploy:${key}@${version}`);
          });
        },
        onVerifyDeploy: async (_key, _version, meta) => {
          phase++;
          if (phase === 1 && meta.appliedAiOverrides) {
            return { status, summary: 'not verified', channels: [] };
          }
          return { status: 'passed', summary: 'canary ok', channels: [] };
        },
        onRecordCanary: (k, v, c) => pw.recordReleaseCanary(k, v, c),
        onRollbackDeploy: async (k, v) => pw.rollbackCanary(k, v),
        aiAnalyzer: async () => ({
          status: 'analyzed',
          analyzerVersion: 2,
          aiUsed: true,
          existing: { channelId: 'qoder-cn' },
          diff: {
            summary: '上游接口路径迁移至 /v2/chat',
            breakingRisk: 'medium',
            hasEndpointChanges: true,
            hasSchemaChanges: false,
            requiresManualReview: true,
            changes: [{ field: 'Endpoint', before: '/v1/chat', after: '/v2/chat', reason: '新版本切换接口路径', impact: 'breaking' }],
            recommendedOverride: {
              version: '1.2.9',
              userAgent: '',
              headers: {},
              pathRewrites: [{ from: '/v1/chat', to: '/v2/chat' }],
              runtimeVersions: { cli: '1.2.9' },
            },
            notes: '路径热重写尝试',
          },
        }),
      });
      mgr.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      mgr.stopSchedule();
      const st = mgr._readState();
      st.pendingUpdates = [{ key: 'qoder', from: '1.2.6', to: '1.2.9', detectedAt: new Date().toISOString() }];
      mgr._saveState(st);

      if (status === 'inconclusive') {
        st.pendingUpdates[0].download = { status: 'skipped' };
        mgr._saveState(st);
        await mgr.performUpdateAction({ action: 'ai-upgrade', key: 'qoder', pushAfterDeploy: true });
      } else {
        mgr._scheduleBackgroundAutoDeploy('qoder', '1.2.9', { downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
        await Promise.all(mgr._bgAutoDeployPromises.values());
      }
      expect(phase).toBe(1);

      // Canary failed bad pathRewrite -> rolled back completely (pathRewrites + runtimeVersions cleared!)
      expect(getDynamicRuntimeVersion('qoder', 'cli', '')).toBe('');
      const probe = { url: 'https://gateway.qoder.com.cn/v1/chat/completions', headers: {} };
      applyRuntimeProtocolOverrides('qoder-cn', probe);
      expect(probe.url).toBe('https://gateway.qoder.com.cn/v1/chat/completions');
      expect(mgr.getStatus().state.pendingUpdates[0].deploy).toMatchObject({ status: 'blocked_manual_review', rolledBack: true });
    } finally {
      db.close();
    }
  });

  it('multi-account canary prioritizes healthy accounts over expired 401 accounts even past index 2', async () => {
    setDynamicClientVersion('raccoon', '1.3.9');
    const accountRepo = {
      listByChannel: () => [
        { id: 'a1', name: 'exp1', enabled: true, lastError: 'HTTP 401 authorization verify failed', remainCredits: 0 },
        { id: 'a2', name: 'exp2', enabled: true, lastError: 'HTTP 401 authorization verify failed', remainCredits: 0 },
        { id: 'a3', name: 'exp3', enabled: true, cooldownUntil: Date.now() + 60000, remainCredits: 10 },
        { id: 'a4', name: 'healthy', enabled: true, remainCredits: 500 },
      ],
    };
    const tried: string[] = [];
    const registry = {
      raccoon: {
        meta: { activities: [{ id: 'get_quota', category: 'quota' }] },
        executeActivity: async (_id: string, acc: any) => {
          tried.push(acc.id);
          return acc.id === 'a4' ? { success: true, message: 'credits=500' } : { success: false, message: 'HTTP 401' };
        },
      },
    };
    const res = await verifyDeployedClient({ key: 'raccoon', version: '1.3.9', registry, accountRepo });
    expect(res.status).toBe('passed');
    expect(tried[0]).toBe('a4'); // Healthy account tried FIRST!
  });

  it('auto-heals stale custom-api channel incidents, superseded activity categories, and no-traffic release locks on live canary pass', async () => {
    const db = createDatabase(':memory:');
    try {
      setDynamicClientVersion('raccoon', '1.3.9');
      const pw = new ProtocolWatchManager({
        db,
        onReverifyRelease: async (key, version) => key === 'raccoon' && version === '1.3.9'
          ? { status: 'passed', summary: 'raccoon/get_quota ok' }
          : { status: 'inconclusive' },
      });
      const oldTs = new Date(Date.now() - 30 * 3600_000).toISOString();
      const st = pw._readState();
      st.incidents = [
        { id: 'custom-api:endpoint_gone', channelId: 'custom-api', category: 'endpoint_gone', needsManual: false, status: 'open', firstSeenAt: oldTs, lastSeenAt: oldTs },
        { id: 'release:abc:old', scope: 'release', channelId: 'raccoon', category: 'release', needsManual: true, status: 'open', firstSeenAt: oldTs, lastSeenAt: oldTs, evidence: { key: 'raccoon', to: '1.3.9', status: 'no-traffic' } },
      ];
      pw._save(st);

      await pw.runCheck();
      const open = pw.getStatus().layers.needsHuman;
      expect(open).toHaveLength(0);
      expect(pw.reviewFor('raccoon')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('fixes kimiCodeCli Aliyun mirror regex and retries flaky loomy probe once', async () => {
    const kimiVer = await probeVersion('kimiCodeCli', async (url: string) => {
      if (url.includes('pypi.org')) throw new Error('network');
      return { ok: true, text: async () => '<a href="kimi_cli-1.54.0.tar.gz">kimi_cli-1.54.0.tar.gz</a>' };
    });
    expect(kimiVer).toBe('1.54.0');

    let loomyTries = 0;
    const loomyVer = await probeVersion('loomy', async () => {
      loomyTries++;
      if (loomyTries === 1) throw new Error('fetch failed');
      return { ok: true, json: async () => ({ data: { version: '2.0.3' } }) };
    });
    expect(loomyTries).toBe(2);
    expect(loomyVer).toBe('2.0.3');

    expect(classifyFailure(404, '{"error":{"type":"not_found_error","message":"model is not found"}}')).toBe('unknown');
    expect(classifyActivityFailure('旧版签到接口已下线(404)，活动流水查询失败: 登录态已过期 (401)')).toBe('auth_expired');
  });

  it('auto-quarantines permanently revoked 0-traffic accounts while protecting active chat accounts', () => {
    const db = createDatabase(':memory:');
    try {
      const now = Date.now();
      const updates: Array<{ ch: string; id: string; patch: any }> = [];
      const fakeAccountRepo = {
        update: (ch: string, id: string, patch: any) => { updates.push({ ch, id, patch }); },
      };
      const scheduler = new ChannelScheduler({}, fakeAccountRepo, {}, {}, { db }, null, null, null, null);

      const accA = { id: 'acc-revoked-0chat', name: 'A', credentials: { refreshToken: 'r1' } };
      const s1 = scheduler._recordPermanentRefreshStrike('codearts', accA, 'revoked', 'STS5.1806 invalid refresh token');
      expect(s1.quarantined).toBe(false);
      expect(updates.length).toBe(0);
      const s2 = scheduler._recordPermanentRefreshStrike('codearts', accA, 'revoked', 'STS5.1806 invalid refresh token');
      expect(s2.quarantined).toBe(true);
      expect(updates.length).toBe(1);
      expect(updates[0].patch.enabled).toBe(false);
      expect(updates[0].patch.lastError).toContain('自动停用隔离');

      db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,created_at,is_test) VALUES ('codearts','acc-active-chat','m',200,?,0)`).run(now - 60_000);
      const accB = { id: 'acc-active-chat', name: 'B', credentials: { refreshToken: 'r2' } };
      expect(scheduler._recordPermanentRefreshStrike('codearts', accB, 'revoked', 'STS5.1806').quarantined).toBe(false);
      expect(scheduler._recordPermanentRefreshStrike('codearts', accB, 'revoked', 'STS5.1806').quarantined).toBe(false);
      expect(updates.length).toBe(1);

      const accC1 = { id: 'acc-relogin', name: 'C', credentials: { refreshToken: 'old' } };
      const accC2 = { id: 'acc-relogin', name: 'C', credentials: { refreshToken: 'new' } };
      expect(scheduler._recordPermanentRefreshStrike('codearts', accC1, 'revoked', 'STS5.1806').count).toBe(1);
      expect(scheduler._recordPermanentRefreshStrike('codearts', accC2, 'revoked', 'STS5.1806').count).toBe(1);
      expect(updates.length).toBe(1);
    } finally {
      db.close();
    }
  });

  it('suppresses false webhookWarning, resolves stale >24h upstream_down, and unlocks no-traffic releases with 0 enabled accounts', async () => {
    const db = createDatabase(':memory:');
    try {
      let webhookEnabled = false;
      const pw = new ProtocolWatchManager({
        db,
        getSettings: () => ({ alertWebhookEnabled: webhookEnabled, alertWebhookUrl: '' }),
      });

      expect(pw.getStatus().webhookWarning).toBeNull();
      webhookEnabled = true;
      expect(pw.getStatus().webhookWarning).toContain('未填写有效地址');
      webhookEnabled = false;

      const now = Date.now();
      db.prepare(`INSERT INTO channel_accounts(id,channel_id,name,enabled,credentials_json,created_at,updated_at) VALUES ('ac-1','autoclaw-intl','A',0,'{}',?,?)`).run(now, now);
      db.prepare(`INSERT INTO channel_accounts(id,channel_id,name,enabled,credentials_json,created_at,updated_at) VALUES ('rc-1','raccoon','R',1,'{}',?,?)`).run(now, now);
      const insAct = db.prepare(`INSERT INTO channel_activity_logs(channel_id,account_id,activity_id,activity_name,success,already_completed,message,created_at) VALUES (?,?,?,?,?,?,?,?)`);
      insAct.run('raccoon', 'rc-1', 'checkin', '签到', 0, 0, '请求超时 (20000ms)', now - 3 * 86400_000);
      insAct.run('raccoon', 'rc-1', 'checkin', '签到', 0, 0, '请求超时 (20000ms)', now - 3 * 86400_000 + 1000);
      insAct.run('raccoon', 'rc-1', 'checkin', '签到', 0, 0, '请求超时 (20000ms)', now - 3 * 86400_000 + 2000);
      insAct.run('raccoon', 'rc-1', 'checkin', '签到', 1, 0, '签到成功', now - 3600_000);

      const st = pw._readState();
      st.incidents.push(
        {
          id: 'activity:raccoon:checkin:upstream_down', scope: 'activity', channelId: 'raccoon', activityId: 'checkin',
          category: 'upstream_down', needsManual: false, status: 'open', firstSeenAt: new Date(now - 3 * 86400_000).toISOString(), lastSeenAt: new Date(now - 3 * 86400_000).toISOString(),
        },
        {
          id: 'release:deadbeef:2026-12-30T09:47:27.114Z', scope: 'release', channelId: 'autoclawIntl',
          category: 'release', needsManual: true, status: 'open', evidence: { key: 'autoclawIntl', to: '2.9.2', status: 'no-traffic' },
        },
        {
          id: 'release:regressed:2026-12-30T09:47:27.114Z', scope: 'release', channelId: 'qoder',
          category: 'release', needsManual: true, status: 'open', evidence: { key: 'qoder', to: '1.2.8', status: 'regression' },
        },
      );
      pw._save(st);

      await pw.runCheck({ trigger: 'manual' });
      const after = pw.getStatus();
      const openIds = after.layers.needsHuman.map((i: any) => i.id);
      expect(openIds).not.toContain('activity:raccoon:checkin:upstream_down');
      expect(openIds).not.toContain('release:deadbeef:2026-12-30T09:47:27.114Z');
      expect(openIds).toContain('release:regressed:2026-12-30T09:47:27.114Z');

      pw.performAction({ action: 'resolve', id: 'release:regressed:2026-12-30T09:47:27.114Z' });
      expect(pw.getStatus().layers.usable.health).toBe('green');
      expect(pw.getStatus().layers.needsHuman).toEqual([]);

      const cRes = await verifyDeployedClient({
        key: 'autoclawIntl',
        version: '2.9.1',
        registry: { 'autoclaw-intl': { meta: { activities: [] } } },
        accountRepo: { listByChannel: () => [{ id: 'ac-1', enabled: false }] },
      });
      expect(cRes.status).toBe('offline_verified');
      expect(cRes.noEnabledAccounts).toBe(true);
    } finally {
      db.close();
    }
  });
});
