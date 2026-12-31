import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDatabase } from '../../src/db/index.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { ProtocolWatchManager, classifyActivityFailure, classifyFailure } from '../../src/core/disguise/protocol-watch-manager.js';
import { ProtocolSyncManager, applyRuntimeProtocolOverrides, getDynamicRuntimeVersion } from '../../src/core/disguise/protocol-sync-manager.js';
import { verifyDeployedClient } from '../../src/core/disguise/canary-verifier.js';
import { extractArtifactSignals } from '../../src/core/disguise/disguise-ai-analyzer.js';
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

  it('allows canary-verified same-origin pathRewrites on non-high Endpoint changes and rolls back atomically on canary failure', async () => {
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
            return { status: 'failed', summary: 'HTTP 404 /v2/chat rejected', channels: [] };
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

      mgr._scheduleBackgroundAutoDeploy('qoder', '1.2.9', { downloadEnabled: false, aiAnalyzeEnabled: true, autoPush: false });
      await Promise.all(mgr._bgAutoDeployPromises.values());

      // Canary failed bad pathRewrite -> rolled back completely (pathRewrites + runtimeVersions cleared!)
      expect(getDynamicRuntimeVersion('qoder', 'cli', '')).toBe('');
      const probe = { url: 'https://gateway.qoder.com.cn/v1/chat/completions', headers: {} };
      applyRuntimeProtocolOverrides('qoder-cn', probe);
      expect(probe.url).toBe('https://gateway.qoder.com.cn/v1/chat/completions');
      expect(mgr.getStatus().state.pendingUpdates[0].deploy.status).toBe('rolled_back_retrying');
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
});
