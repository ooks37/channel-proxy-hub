import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDatabase } from '../../src/db/index.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { ProtocolWatchManager } from '../../src/core/disguise/protocol-watch-manager.js';
import { ProtocolSyncManager } from '../../src/core/disguise/protocol-sync-manager.js';
import { UpgradeExperienceStore } from '../../src/core/disguise/upgrade-experience.js';
import { verifyDeployedClient } from '../../src/core/disguise/canary-verifier.js';
import {
  analyzeAndPlanDisguiseUpgrade,
  extractArtifactSignals,
  isMaterialEndpointChange,
  isMaterialSchemaChange,
} from '../../src/core/disguise/disguise-ai-analyzer.js';
import {
  getDynamicClientVersion,
  resetDynamicClientVersions,
  setDynamicClientVersion,
} from '../../src/core/disguise/version-sync.js';

const tmpDirs: string[] = [];
afterEach(() => {
  resetDynamicClientVersions();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Autonomous self-iterating upgrade engine', () => {
  it('filters out informational unchanged Endpoint/Schema notes while strictly blocking real changes', () => {
    // Real production false-positive shapes from ZCode 4.2.4, OpenCode 2.7.0, Raccoon 1.3.9
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: 'https://zcode.z.ai',
      after: 'https://cdn-zcode.z.ai/zcode/electron/releases',
      reason: '新增 CDN 发布地址，属发布分发域名，不影响推理接口路径。',
    })).toBe(false);
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: '/api/web/llm/v2',
      after: 'https://xiaohuanxiong.com（仅域名，未见新 API 路径）',
      reason: '未发现接口路径变更，RACCOON_CHAT_ENDPOINT 保持不变。',
    })).toBe(false);
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: 'https://opencode.ai/zen/v1',
      after: '第三方供应商列表',
      reason: '无证据表明 Zen 端点或引擎端点变化。',
    })).toBe(false);
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: '/v1/a',
      after: '/v1/b',
      reason: '新增可选扩展路径',
      impact: 'compatible',
    })).toBe(false);

    // Real breaking endpoint / schema changes MUST still block!
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: '/v1/old',
      after: '/v2/new',
      reason: '上游改路径',
    })).toBe(true);
    expect(isMaterialEndpointChange({
      field: 'Endpoint',
      before: '/v1/old',
      after: '/v2/new',
      reason: '未发现变更但强制标记破坏',
      impact: 'breaking',
    })).toBe(true);
    expect(isMaterialSchemaChange({
      field: 'Schema',
      before: 'messages[]',
      after: 'input[]',
      reason: '请求体必填字段结构变更',
      impact: 'breaking',
    })).toBe(true);
    expect(isMaterialSchemaChange({
      field: 'Schema',
      before: 'same',
      after: 'same',
      reason: '未发现协议字段变更',
      impact: 'none',
    })).toBe(false);
  });

  it('selectively extracts priority client/product files from large >300-entry Electron .tar.gz archives', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-bigtar-'));
    tmpDirs.push(dir);
    const pkgRoot = path.join(dir, 'kiro-ide');
    fs.mkdirSync(path.join(pkgRoot, 'locales'), { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, 'resources', 'app', 'out'), { recursive: true });
    // Create 280 noisy locale files that would otherwise starve a naive 350-file walk
    for (let i = 0; i < 280; i++) {
      fs.writeFileSync(path.join(pkgRoot, 'locales', `loc-${String(i).padStart(3, '0')}.pak`), 'noise');
    }
    fs.writeFileSync(
      path.join(pkgRoot, 'resources', 'app', 'product.json'),
      JSON.stringify({ applicationName: 'kiro', version: '1.7.115', electronVersion: '37.2.0' }),
    );
    fs.writeFileSync(
      path.join(pkgRoot, 'resources', 'app', 'out', 'client.js'),
      `const headers = { "User-Agent": "KiroIDE-1.7.115-abc", "X-Kiro-Client": "desktop" }; const api = "https://runtime.us-east-1.kiro.dev/v1/chat";`,
    );
    const tarFile = path.join(dir, 'kiro-ide-1.7.115-stable-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', tarFile, '-C', dir, 'kiro-ide']);

    const extracted = await extractArtifactSignals(tarFile, { key: 'kiro', version: '1.7.115' });
    expect(extracted.available).toBe(true);
    expect(extracted.fileType).toBe('tar.gz');
    expect(extracted.packageMeta?.version).toBe('1.7.115');
    expect(extracted.runtimeVersions).toContain('Electron/37.2.0');
    expect(extracted.userAgents.some((u) => u.includes('KiroIDE-1.7.115'))).toBe(true);
    expect(extracted.headers.some((h) => h.includes('X-Kiro-Client'))).toBe(true);
    expect(extracted.endpoints.some((e) => e.includes('kiro.dev'))).toBe(true);
  });

  it('self-corrects malformed AI JSON on a second pass and injects historical experience', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-ai-retry-'));
    tmpDirs.push(dir);
    const sample = path.join(dir, 'client.js');
    fs.writeFileSync(sample, 'const ua = "Qoder/1.2.7"; const h = { "X-Qoder-Ver": "1.2.7" };');

    const calls: any[] = [];
    const invokeAi = async ({ messages }: any) => {
      calls.push(messages);
      if (calls.length === 1) {
        return { ok: true, modelUsed: 'test-llm', content: '{"summary":"bad","changed":true,"breakingRisk":"low","changes":[]}' };
      }
      return {
        ok: true,
        modelUsed: 'test-llm',
        content: JSON.stringify({
          summary: '仅版本号更新',
          changed: true,
          breakingRisk: 'low',
          changes: [{ field: 'Version', before: '1.2.6', after: '1.2.7', reason: '官方发布补丁版本', impact: 'compatible' }],
          recommendedOverride: { version: '1.2.7', userAgent: '', headers: {} },
          notes: '安全升级',
        }),
      };
    };

    const report = await analyzeAndPlanDisguiseUpgrade({
      key: 'qoder',
      from: '1.2.6',
      to: '1.2.7',
      artifactFile: sample,
      invokeAi,
      experienceContext: { hints: ['上次附加 X-Bad 头导致回滚'] },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0][1].content).toContain('上次附加 X-Bad 头导致回滚');
    expect(report.aiUsed).toBe(true);
    expect(report.analyzerVersion).toBe(2);
    expect(report.diff.hasEndpointChanges).toBe(false);
    expect(report.diff.requiresManualReview).toBe(false);
  });

  it.each(['incompatible', 'disputed', 'insufficient', 'unavailable'])('automatically reviews Tier 3 (%s) without a human ticket or release', async verdict => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier3-review-'));
    tmpDirs.push(dir);
    const sample = path.join(dir, 'client.js');
    fs.writeFileSync(sample, 'const h = { "X-Qoder-Ver": "1.2.7" };');
    const invokeAi = vi.fn().mockResolvedValueOnce({ ok: true, content: JSON.stringify({
      summary: '鉴权变化', changed: true, breakingRisk: 'low',
      changes: [{ field: 'Auth', before: 'old', after: 'new', reason: 'change' }],
      recommendedOverride: { version: '1.2.7', userAgent: '', headers: {} },
    }) }).mockResolvedValue({ ok: true, modelUsed: 'reviewer', content: verdict === 'unavailable' ? 'bad json' :
      JSON.stringify({ verdict, summary: '复审结论', recommendedOverride: { version: '9.9.9' } }) });
    const db = createDatabase(':memory:');
    try {
      const onBreakingChangeDetected = vi.fn(), onDeployUpdate = vi.fn();
      const mgr = new DisguiseWatchManager({ db, onBreakingChangeDetected, onDeployUpdate,
        aiAnalyzer: () => analyzeAndPlanDisguiseUpgrade({ key: 'qoder', from: '1.2.6', to: '1.2.7', artifactFile: sample, invokeAi }),
      });
      const item: any = { key: 'qoder', from: '1.2.6', to: '1.2.7' };
      await mgr._executeAutonomousItem(item, { aiAnalyzeEnabled: true, manualOverride: true });
      expect(invokeAi).toHaveBeenCalledTimes(verdict === 'unavailable' ? 3 : 2);
      expect(invokeAi.mock.calls[1][0].messages[1].content).toContain('newArtifactExtraction');
      expect(item.analysis.aiReview.verdict).toBe(verdict);
      expect(item.analysis.diff.recommendedOverride.version).toBe(item.to);
      expect(item.analysis.diff.requiresManualReview).toBe(false);
      expect(item.deploy.status).toBe('ai_review_hold');
      expect(Boolean(item.iteration.nextRetryAt)).toBe(verdict === 'unavailable');
      expect(onBreakingChangeDetected).not.toHaveBeenCalled();
      expect(onDeployUpdate).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('supersedes stale pending versions for the same client while keeping earliest detectedAt', () => {
    const db = createDatabase(':memory:');
    try {
      const mgr = new DisguiseWatchManager({ db });
      const state = mgr._readState();
      state.pendingUpdates = [
        { key: 'zcode', from: '4.2.1', to: '4.2.3', detectedAt: '2026-12-29T08:00:00.000Z' },
        { key: 'zcode', from: '4.2.1', to: '4.2.4', detectedAt: '2026-12-30T03:00:00.000Z' },
      ];
      const changed = mgr._supersedeStalePending(state);
      expect(changed).toBe(true);
      expect(state.pendingUpdates).toHaveLength(1);
      expect(state.pendingUpdates[0].to).toBe('4.2.4');
      expect(state.pendingUpdates[0].detectedAt).toBe('2026-12-29T08:00:00.000Z');
      expect(state.history.some((h) => h.type === 'update-superseded' && h.to === '4.2.3' && h.supersededBy === '4.2.4')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('self-heals across iterations: canary fails bad AI override -> auto-rollbacks -> retries safe version-only -> converges', async () => {
    const db = createDatabase(':memory:');
    try {
      const exp = new UpgradeExperienceStore({ db });
      const ps = new ProtocolSyncManager({ db });
      const pw = new ProtocolWatchManager({
        db,
        getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
        onRollbackVersion: (k, v) => ps.upsertClientProtocol({ key: k, version: v, allowDowngrade: true }, { source: 'protocol-watch-rollback' }),
        onRollbackOverrides: (snap) => ps.restoreClientOverridesSnapshot(snap),
      });

      const canaryCalls: any[] = [];
      const mgr = new DisguiseWatchManager({
        db,
        experienceStore: exp,
        reviewFor: (k) => pw.reviewFor(k),
        isAlertOnly: () => pw.isAlertOnly(),
        onDeployUpdate: async (key, version, overridePayload) => {
          pw.recordDeploySnapshot(`pre-deploy:${key}`);
          ps.upsertClientProtocol({
            key,
            version,
            ...(overridePayload?.userAgent ? { userAgent: overridePayload.userAgent } : {}),
            ...(overridePayload?.headers ? { headers: overridePayload.headers } : {}),
          }, { source: overridePayload ? 'disguise-ai-upgrade' : 'disguise-deploy' });
          pw.recordDeploySnapshot(`post-deploy:${key}@${version}`);
        },
        onVerifyDeploy: async (key, version, meta) => {
          canaryCalls.push({ key, version, meta });
          // First attempt carries speculative AI header override -> upstream rejects with 400!
          if (meta.appliedAiOverrides) {
            return { status: 'failed', summary: 'HTTP 400 upstream rejected X-Speculative-Hdr', channels: [] };
          }
          // Second attempt drops speculative header -> upstream accepts!
          return { status: 'passed', summary: '实网金丝雀探活通过', channels: [] };
        },
        onRecordCanary: (key, version, canary) => pw.recordReleaseCanary(key, version, canary),
        onRollbackDeploy: async (key) => {
          if (pw._readState().previousConfigPackage?.label !== `pre-deploy:${key}`) return { rolledBack: false };
          pw.performAction({ action: 'rollback' });
          return { rolledBack: true };
        },
        aiAnalyzer: async () => ({
          status: 'analyzed',
          analyzerVersion: 2,
          aiUsed: true,
          existing: { channelId: 'zcode-cn' },
          diff: {
            summary: '升级到 4.2.9',
            breakingRisk: 'low',
            hasEndpointChanges: false,
            requiresManualReview: false,
            changes: [{ field: 'Version', before: '4.2.1', after: '4.2.9', reason: '新版本', impact: 'compatible' }],
            recommendedOverride: { version: '4.2.9', userAgent: '', headers: { 'X-Speculative-Hdr': 'bad' } },
          },
        }),
      });
      mgr.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      mgr.stopSchedule();

      const st0 = mgr._readState();
      st0.pendingUpdates = [{ key: 'zcode', label: 'ZCode', from: '4.2.1', to: '4.2.9', detectedAt: new Date().toISOString() }];
      mgr._saveState(st0);

      // Iteration 1: deploys with AI override -> canary fails -> auto-rollback -> schedules version-only-safe retry
      mgr._scheduleBackgroundAutoDeploy('zcode', '4.2.9', { downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      await Promise.all(mgr._bgAutoDeployPromises.values());

      expect(canaryCalls).toHaveLength(1);
      expect(canaryCalls[0].meta.appliedAiOverrides).toBe(true);
      expect(getDynamicClientVersion('zcode')).toBe('4.2.1'); // Rolled back cleanly!
      const midPending = mgr.getStatus().state.pendingUpdates[0];
      expect(midPending.deploy.status).toBe('rolled_back_retrying');
      expect(midPending.iteration.strategy).toBe('version-only-safe');
      expect(exp.getSummary().metrics.totalRollbacks).toBe(1);

      // Wait short test backoff (20ms) and trigger autonomous recovery sweep -> Iteration 2 converges!
      await new Promise((r) => setTimeout(r, 35));
      const queued = mgr.recoverPendingRetries({ trigger: 'recovery' });
      expect(queued).toEqual([{ key: 'zcode', to: '4.2.9' }]);
      await Promise.all(mgr._bgAutoDeployPromises.values());

      expect(canaryCalls).toHaveLength(2);
      expect(canaryCalls[1].meta.appliedAiOverrides).toBe(false);
      expect(getDynamicClientVersion('zcode')).toBe('4.2.9'); // Converged!
      expect(mgr.getStatus().state.pendingUpdates).toHaveLength(0);
      expect(exp.getSummary().metrics).toMatchObject({
        totalConverged: 1,
        totalAutoHealed: 1,
        totalRollbacks: 1,
      });
    } finally {
      db.close();
    }
  });

  it('quarantines a broken version when safe fallback also fails canary, then allows a newer upstream version', async () => {
    const db = createDatabase(':memory:');
    try {
      const exp = new UpgradeExperienceStore({ db });
      const ps = new ProtocolSyncManager({ db });
      const pw = new ProtocolWatchManager({
        db,
        getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
        onRollbackVersion: (k, v) => ps.upsertClientProtocol({ key: k, version: v, allowDowngrade: true }, { source: 'protocol-watch-rollback' }),
        onRollbackOverrides: (snap) => ps.restoreClientOverridesSnapshot(snap),
      });
      const mgr = new DisguiseWatchManager({
        db,
        experienceStore: exp,
        reviewFor: (k) => pw.reviewFor(k),
        onBreakingChangeDetected: (info) => pw.reportExternalIncident({
          id: `disguise-breaking:${info.key}@${info.to}`,
          channelId: info.channelId,
          evidence: { key: info.key, to: info.to },
        }),
        onDeployUpdate: async (key, version) => {
          pw.recordDeploySnapshot(`pre-deploy:${key}`);
          ps.upsertClientProtocol({ key, version }, { source: 'disguise-deploy' });
          pw.recordDeploySnapshot(`post-deploy:${key}@${version}`);
        },
        onVerifyDeploy: async () => ({ status: 'failed', summary: 'HTTP 426 version unsupported', channels: [] }),
        onRollbackDeploy: async () => { pw.performAction({ action: 'rollback' }); return { rolledBack: true }; },
        aiAnalyzer: async (_p) => ({
          status: 'analyzed',
          analyzerVersion: 2,
          aiUsed: true,
          existing: { channelId: 'raccoon' },
          diff: {
            summary: '新版本',
            breakingRisk: 'low',
            hasEndpointChanges: false,
            requiresManualReview: false,
            changes: [{ field: 'Version', before: '1.3.6', after: '1.3.99', reason: 'update', impact: 'compatible' }],
            recommendedOverride: { version: '1.3.99', userAgent: '', headers: {} },
          },
        }),
      });
      mgr.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      mgr.stopSchedule();

      const st = mgr._readState();
      st.pendingUpdates = [{ key: 'raccoon', from: '1.3.6', to: '1.3.99', detectedAt: new Date().toISOString() }];
      mgr._saveState(st);

      mgr._scheduleBackgroundAutoDeploy('raccoon', '1.3.99', { downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      await Promise.all(mgr._bgAutoDeployPromises.values());

      expect(getDynamicClientVersion('raccoon')).toBe('1.3.6');
      expect(exp.isQuarantined('raccoon', '1.3.99')).toBeTruthy();
      expect(exp.isQuarantined('raccoon', '1.3.100')).toBeNull();
      expect(mgr.recoverPendingRetries()).toEqual([]); // Must NOT infinite-loop on quarantined version
    } finally {
      db.close();
    }
  });

  it('allows version-only clients (doubao) to converge via live canary without calling LLM', async () => {
    const db = createDatabase(':memory:');
    try {
      let canaryRan = 0;
      const mgr = new DisguiseWatchManager({
        db,
        onDeployUpdate: async () => {},
        onVerifyDeploy: async (key, version) => {
          canaryRan++;
          return { status: 'passed', summary: `${key}@${version} balance ok`, channels: [] };
        },
        aiAnalyzer: async () => ({
          status: 'unverified',
          analyzerVersion: 2,
          aiUsed: false,
          skippedReason: 'no_artifact',
          diff: { breakingRisk: 'unknown', hasEndpointChanges: false, requiresManualReview: true, changes: [] },
        }),
      });
      mgr.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      mgr.stopSchedule();

      const st = mgr._readState();
      st.pendingUpdates = [{
        key: 'doubao',
        from: '3.51.4',
        to: '3.52.0',
        detectedAt: new Date().toISOString(),
        download: { status: 'skipped', reason: 'no public installer URL' },
      }];
      mgr._saveState(st);

      mgr._scheduleBackgroundAutoDeploy('doubao', '3.52.0', { downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      await Promise.all(mgr._bgAutoDeployPromises.values());

      expect(canaryRan).toBe(1);
      expect(getDynamicClientVersion('doubao')).toBe('3.52.0');
      expect(mgr.getStatus().state.pendingUpdates).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('closes canary-verified ProtocolWatch releases after 6h no-traffic window without deadlocking future upgrades', async () => {
    const db = createDatabase(':memory:');
    try {
      const pw = new ProtocolWatchManager({ db });
      const oldAt = new Date(Date.now() - 7 * 3600_000).toISOString();
      pw.recordDeploySnapshot('pre-deploy:qoder');
      setDynamicClientVersion('qoder', '1.2.7');
      pw.recordDeploySnapshot('post-deploy:qoder@1.2.7');
      pw.recordReleaseCanary('qoder', '1.2.7', { status: 'passed', summary: 'qoder-cn/get_balance ok' });
      // Age the release past 6h window with 0 live requests
      const st = pw._readState();
      st.configPackage.at = oldAt;
      st.releases[0].at = oldAt;
      pw._save(st);

      await pw.runCheck();
      expect(pw.reviewFor('qoder')).toBeNull();
      expect(pw.getStatus().state.verification.status).toBe('canary-verified');
    } finally {
      db.close();
    }
  });

  it('canary verifier skips expired 401 account to test 2nd healthy account and catches real HTTP 400 regressions', async () => {
    setDynamicClientVersion('qoder', '1.2.7');
    const accountRepo = {
      listByChannel: (cid: string) => cid === 'qoder-cn'
        ? [
            { id: 'a1', name: 'expired-acc', enabled: true },
            { id: 'a2', name: 'healthy-acc', enabled: true },
          ]
        : [],
    };
    const registry = {
      'qoder-cn': {
        meta: { activities: [{ id: 'get_balance', category: 'quota' }] },
        executeActivity: async (_id: string, acc: any) => (
          acc.id === 'a1'
            ? { success: false, message: 'HTTP 401 token expired' }
            : { success: true, message: 'credits=100' }
        ),
      },
      'qoder-intl': { meta: { activities: [] } },
    };

    const okRes = await verifyDeployedClient({ key: 'qoder', version: '1.2.7', registry, accountRepo });
    expect(okRes.status).toBe('passed');

    // Now simulate a genuine protocol version rejection (HTTP 400 version unsupported)
    registry['qoder-cn'].executeActivity = async () => ({ success: false, message: 'HTTP 400 client version unsupported' });
    const badRes = await verifyDeployedClient({ key: 'qoder', version: '1.2.7', registry, accountRepo });
    expect(badRes.status).toBe('failed');
  });
});
