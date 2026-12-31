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
import { resolveArtifactUrl } from '../../src/core/disguise/disguise-audit.js';
import { buildMuseHeaders, createMuseChannel } from '../../src/channels/muse/index.js';

const tmpDirs: string[] = [];
afterEach(() => {
  resetDynamicClientVersions();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('v1.27.0 protocol hot-patch, extractor accuracy, multi-account canary & incident healing', () => {
  it('skips VS Code built-in grammar extensions (bat/cpp/...) and extracts Trae root product.json + extension bundle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-trae-tar-'));
    tmpDirs.push(dir);
    const root = path.join(dir, 'Trae', 'resources', 'app');
    // Generate 160 built-in language grammar extensions that previously starved the 140-entry tar quota
    for (const ext of ['bat', 'clojure', 'cpp', 'csharp', 'css', 'dart', 'diff', 'docker', 'fsharp', 'go', 'groovy', 'html', 'ini', 'java', 'json', 'less', 'lua', 'make', 'perl', 'php', 'pug', 'python', 'r', 'ruby', 'rust', 'scss', 'sql', 'swift', 'vb', 'xml', 'yaml']) {
      for (let i = 0; i < 6; i++) {
        const sub = path.join(root, 'extensions', ext, i === 0 ? '' : `sub${i}`);
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, i === 0 ? 'package.json' : `file${i}.json`), JSON.stringify({ name: ext, version: '10.0.0' }));
      }
    }
    fs.writeFileSync(path.join(root, 'product.json'), JSON.stringify({ applicationName: 'trae', version: '3.6.46', electronVersion: '37.4.0' }));
    fs.mkdirSync(path.join(root, 'extensions', 'trae.marscode-agent', 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'extensions', 'trae.marscode-agent', 'dist', 'extension.js'),
      `const ua="Trae/3.6.46";const h={"x-ide-version":"3.6.46","x-app-version":"3.6.46"};const u="https://api.trae.ai/v1/chat/completions";const doc="https://trae.ai/docs/privacy/";`,
    );
    const tarFile = path.join(dir, 'trae-3.6.46-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', tarFile, '-C', dir, 'Trae']);

    const sig = await extractArtifactSignals(tarFile, { key: 'trae', version: '3.6.46' });
    expect(sig.packageMeta?.name).toBe('trae');
    expect(sig.packageMeta?.version).toBe('3.6.46');
    expect(sig.runtimeVersions).toContain('Electron/37.4.0');
    expect(sig.userAgents.some((u) => u.includes('Trae/3.6.46'))).toBe(true);
    expect(sig.headers.some((h) => h.includes('x-ide-version'))).toBe(true);
    expect(sig.endpoints.some((e) => e.includes('api.trae.ai'))).toBe(true);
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

  it('extracts ZCode marketing/gift endpoints & headers cleanly and classifies failure categories accurately', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-zcode-act-'));
    tmpDirs.push(dir);
    const appDir = path.join(dir, 'package');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'zcode', version: '4.2.5' }));
    fs.writeFileSync(
      path.join(appDir, 'gift.js'),
      `const h = { "X-Platform": "desktop" }; const p1 = "/api/v1/marketing/touch"; const p2 = "/api/v1/marketing/activities/receive";`,
    );
    const tgz = path.join(dir, 'zcode-4.2.5.tgz');
    execFileSync('tar', ['-czf', tgz, '-C', dir, 'package']);
    const sig = await extractArtifactSignals(tgz, { key: 'zcode', version: '4.2.5' });
    expect(sig.endpoints.some((e) => e.includes('/api/v1/marketing/touch'))).toBe(true);
    expect(sig.endpoints.some((e) => e.includes('/api/v1/marketing/activities/receive'))).toBe(true);
    expect(sig.headers.some((h) => h.includes('X-Platform'))).toBe(true);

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
      const s1 = scheduler._recordPermanentRefreshStrike('workbuddy-intl', accA, 'revoked', '12153 invalid refresh token');
      expect(s1.quarantined).toBe(false);
      expect(updates.length).toBe(0);
      const s2 = scheduler._recordPermanentRefreshStrike('workbuddy-intl', accA, 'revoked', '12153 invalid refresh token');
      expect(s2.quarantined).toBe(true);
      expect(updates.length).toBe(1);
      expect(updates[0].patch.enabled).toBe(false);
      expect(updates[0].patch.lastError).toContain('自动停用隔离');

      db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,created_at,is_test) VALUES ('workbuddy-intl','acc-active-chat','m',200,?,0)`).run(now - 60_000);
      const accB = { id: 'acc-active-chat', name: 'B', credentials: { refreshToken: 'r2' } };
      expect(scheduler._recordPermanentRefreshStrike('workbuddy-intl', accB, 'revoked', '12153').quarantined).toBe(false);
      expect(scheduler._recordPermanentRefreshStrike('workbuddy-intl', accB, 'revoked', '12153').quarantined).toBe(false);
      expect(updates.length).toBe(1);

      const accC1 = { id: 'acc-relogin', name: 'C', credentials: { refreshToken: 'old' } };
      const accC2 = { id: 'acc-relogin', name: 'C', credentials: { refreshToken: 'new' } };
      expect(scheduler._recordPermanentRefreshStrike('workbuddy-intl', accC1, 'revoked', '12153').count).toBe(1);
      expect(scheduler._recordPermanentRefreshStrike('workbuddy-intl', accC2, 'revoked', '12153').count).toBe(1);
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
      db.prepare(`INSERT INTO channel_accounts(id,channel_id,name,enabled,credentials_json,created_at,updated_at) VALUES ('ms-1','muse','M',0,'{}',?,?)`).run(now, now);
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
          id: 'release:deadbeef:2026-12-30T09:47:27.114Z', scope: 'release', channelId: 'muse',
          category: 'release', needsManual: true, status: 'open', evidence: { key: 'muse', to: '1.5.5', status: 'no-traffic' },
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
        key: 'muse',
        version: '1.5.5',
        registry: { muse: { meta: { activities: [] } } },
        accountRepo: { listByChannel: () => [{ id: 'ms-1', enabled: false }] },
      });
      expect(cRes.status).toBe('offline_verified');
      expect(cRes.noEnabledAccounts).toBe(true);
    } finally {
      db.close();
    }
  });

  it('supports Meta Muse Code in live probes, @muse-code/sdk artifact resolution, extractor & standard executeActivity', async () => {
    // 1. Official channel manifest strips -R build suffix to match @muse-code/sdk semver
    const v1 = await probeVersion('muse', async (url: string, init: any) => {
      expect(url).toContain('api.meta.ai/muse-code/channels/muse-stable');
      expect(init.headers['User-Agent']).toBe('muse-code/launcher-4');
      return { ok: true, json: async () => ({ version: '1.5.6-R12000.1' }) };
    });
    expect(v1).toBe('1.5.6');

    // 2. Fallback to @muse-code/sdk dual-registry when api.meta.ai is unreachable
    const v2 = await probeVersion('muse', async (url: string) => {
      if (url.includes('api.meta.ai')) throw new Error('network');
      if (url.includes('npmmirror.com')) throw new Error('mirror timeout');
      expect(url).toContain('registry.npmjs.org/@muse-code/sdk/latest');
      return { ok: true, json: async () => ({ version: '1.5.7' }) };
    });
    expect(v2).toBe('1.5.7');

    // 3. Extractor captures muse-build UA, x-tbh header, api.meta.ai endpoint and MSP schema fingerprint
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-muse-sdk-'));
    tmpDirs.push(dir);
    const pkgDir = path.join(dir, 'package');
    fs.mkdirSync(path.join(pkgDir, 'dist', 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@muse-code/sdk', version: '1.5.5' }));
    fs.writeFileSync(path.join(pkgDir, 'dist', 'src', 'fingerprint.stamped.js'),
      'export const STAMPED_SCHEMA_FINGERPRINT = "sha256:3021e84b1e324a9e5b68e24ad3434460aaee7c2c767f0bfe8fc862901f4b54d1";\n' +
      'const ua = "muse-build/1.5.5"; const ep = "https://api.meta.ai/v1/responses"; const h = { "x-tbh-contributor-mode": "1" };\n'
    );
    const tgzPath = path.join(dir, 'muse-sdk-1.5.5.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', dir, 'package']);
    const sig = await extractArtifactSignals(tgzPath, { key: 'muse', version: '1.5.5' });
    expect(sig.available).toBe(true);
    expect(sig.packageMeta).toMatchObject({ name: '@muse-code/sdk', version: '1.5.5' });
    expect(sig.userAgents.some((u: string) => u.includes('muse-build/1.5.5'))).toBe(true);
    expect(sig.endpoints.some((u: string) => u.includes('api.meta.ai/v1/responses'))).toBe(true);
    expect(sig.snippets.some((s: string) => s.includes('STAMPED_SCHEMA_FINGERPRINT'))).toBe(true);

    // 4. resolveArtifactUrl strips -R suffix cleanly for @muse-code/sdk lookup
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      const s = String(url);
      if (s.includes('@muse-code/sdk/1.5.5')) {
        return { ok: true, json: async () => ({ dist: { tarball: 'https://registry.npmmirror.com/@muse-code/sdk/-/sdk-1.5.5.tgz' } }) };
      }
      throw new Error('unexpected ' + s);
    }) as any;
    try {
      const art = await resolveArtifactUrl('muse', '1.5.5-R11585.1');
      expect(art.url).toBe('https://registry.npmmirror.com/@muse-code/sdk/-/sdk-1.5.5.tgz');
    } finally {
      globalThis.fetch = prevFetch;
    }

    // 5. Runtime hot-patch & atomic rollback + standard executeActivity(activityId, account) returning success & ok
    const db = createDatabase(':memory:');
    try {
      const ps = new ProtocolSyncManager({ db });
      const pw = new ProtocolWatchManager({
        db,
        withReleaseTransaction: (k: string, fn: any) => ps.withReleaseTransaction(k, fn),
        getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
        onRollbackOverrides: (snap: any, k: string) => ps.restoreClientOverridesSnapshot(snap, k),
      });
      expect(buildMuseHeaders('LLM|1|k')['User-Agent']).toBe('muse-build/1.5.5');
      ps.withReleaseTransaction('muse', () => {
        pw.recordDeploySnapshot('pre-deploy:muse');
        ps.upsertClientProtocol({ key: 'muse', version: '1.6.0', runtimeVersions: { api_version: '1.2.0' } }, { source: 'disguise-ai-upgrade' });
        pw.recordDeploySnapshot('post-deploy:muse@1.6.0');
      });
      expect(buildMuseHeaders('LLM|1|k')['User-Agent']).toBe('muse-build/1.6.0');
      expect(buildMuseHeaders('LLM|1|k')['x-api-version']).toBe('1.2.0');
      expect(pw.rollbackCanary('muse', '1.6.0').rolledBack).toBe(true);
      expect(buildMuseHeaders('LLM|1|k')['User-Agent']).toBe('muse-build/1.5.5');
      expect(buildMuseHeaders('LLM|1|k')['x-api-version']).toBe('1.0.0');

      const pod = createMuseChannel({ requestJson: async () => ({ status: 200, data: { data: [] } }) });
      const stdRes = await pod.executeActivity('get_balance', { id: 'm1', credentials: { apiKey: 'LLM|1|k' } });
      expect(stdRes.success).toBe(true);
      expect(stdRes.ok).toBe(true);
      const legacyRes = await pod.executeActivity({ id: 'm1', credentials: { apiKey: 'LLM|1|k' } }, 'get_balance');
      expect(legacyRes.success).toBe(true);
      expect(legacyRes.ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
