import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { classifyProtocolUpgrade } from '../../src/core/disguise/disguise-ai-analyzer.js';
import { resetDynamicClientVersions } from '../../src/core/disguise/version-sync.js';
import {
    applyEditsToSources,
    listCodePatchBackups,
    resolveTargetChannelFiles,
    rollbackCodePatch,
    runAiCodePatch,
    validatePatchPath,
} from '../../src/core/disguise/ai-code-patcher.js';

function createTempChannelWorkspace() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-patch-test-'));
    const srcRel = 'src/channels/raccoon/index.js';
    const distRel = 'dist/channels/raccoon/index.js';
    const initial = [
        'export const RACCOON_SIGN_SALT = "old-salt-v1";',
        'export function signAuthPayload(token, ts) {',
        '    return `${token}:${ts}:${RACCOON_SIGN_SALT}`;',
        '}',
        '',
    ].join('\n');
    fs.mkdirSync(path.dirname(path.join(dir, srcRel)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(dir, distRel)), { recursive: true });
    fs.writeFileSync(path.join(dir, srcRel), initial, 'utf8');
    fs.writeFileSync(path.join(dir, distRel), initial, 'utf8');
    return { dir, srcRel, distRel, initial };
}

describe('v1.36.0 Built-in Client Lightweight Mode & Unrestricted AI Crypto/Auth Code Patcher', () => {
    it('resolves channel source files and enforces strict path boundary while allowing crypto/auth edits', () => {
        const ws = createTempChannelWorkspace();
        try {
            const target = resolveTargetChannelFiles(ws.dir, 'raccoon');
            expect(target.channelId).toBe('raccoon');
            expect(target.files.map((f) => f.relPath)).toContain(ws.srcRel);

            const allowed = new Set(target.files.map((f) => f.relPath));
            expect(() => validatePatchPath(ws.dir, '../etc/passwd', allowed)).toThrow();
            expect(() => validatePatchPath(ws.dir, 'src/core/auth/admin-auth.js', allowed)).toThrow();
            expect(validatePatchPath(ws.dir, ws.srcRel, allowed).relPath).toBe(ws.srcRel);
        } finally {
            fs.rmSync(ws.dir, { recursive: true, force: true });
        }
    });

    it('patches crypto & auth code, self-corrects syntax error, syncs src/dist, backs up and rolls back cleanly', async () => {
        const ws = createTempChannelWorkspace();
        const backupsDir = path.join(ws.dir, 'data', 'ai-patch-backups');
        try {
            let calls = 0;
            const invokeAi = async () => {
                calls++;
                if (calls === 1) {
                    // Attempt 1: intentional syntax error to prove sandbox catches it & self-corrects
                    return {
                        ok: true,
                        modelUsed: 'mock-coder',
                        content: JSON.stringify({
                            summary: '更新小浣熊签名盐与鉴权格式',
                            changedDomains: ['crypto', 'auth'],
                            edits: [{
                                file: ws.srcRel,
                                target: 'export const RACCOON_SIGN_SALT = "old-salt-v1";',
                                replacement: 'export const RACCOON_SIGN_SALT = "broken-syntax;',
                            }],
                        }),
                    };
                }
                return {
                    ok: true,
                    modelUsed: 'mock-coder',
                    content: JSON.stringify({
                        summary: '更新小浣熊加密盐值并加入 Bearer v2 鉴权前缀',
                        rationale: '适配新版签名与鉴权协议',
                        changedDomains: ['crypto', 'auth'],
                        edits: [
                            {
                                file: ws.srcRel,
                                target: 'export const RACCOON_SIGN_SALT = "old-salt-v1";',
                                replacement: 'export const RACCOON_SIGN_SALT = "new-salt-v2";',
                            },
                            {
                                file: ws.srcRel,
                                target: 'return `${token}:${ts}:${RACCOON_SIGN_SALT}`;',
                                replacement: 'return `v2:${token}:${ts}:${RACCOON_SIGN_SALT}`;',
                            },
                        ],
                    }),
                };
            };

            const res = await runAiCodePatch({
                rootDir: ws.dir,
                key: 'raccoon',
                from: '1.3.9',
                to: '1.4.0',
                invokeAi,
                backupsDir,
                verifyCanary: async () => ({ status: 'passed', summary: 'canary ok' }),
            });

            expect(calls).toBe(2);
            expect(res.ok).toBe(true);
            expect(res.status).toBe('patched');
            expect(res.files).toEqual([ws.srcRel]);

            const srcAfter = fs.readFileSync(path.join(ws.dir, ws.srcRel), 'utf8');
            const distAfter = fs.readFileSync(path.join(ws.dir, ws.distRel), 'utf8');
            expect(srcAfter).toContain('new-salt-v2');
            expect(srcAfter).toContain('v2:${token}');
            expect(distAfter).toBe(srcAfter);

            const list = listCodePatchBackups(backupsDir);
            expect(list.length).toBe(1);
            expect(list[0].patchId).toBe(res.patchId);
            expect(list[0].rolledBackAt).toBeNull();

            const rb = rollbackCodePatch({ rootDir: ws.dir, patchId: res.patchId, backupsDir });
            expect(rb.ok).toBe(true);
            expect(fs.readFileSync(path.join(ws.dir, ws.srcRel), 'utf8')).toBe(ws.initial);
            expect(fs.readFileSync(path.join(ws.dir, ws.distRel), 'utf8')).toBe(ws.initial);
        } finally {
            fs.rmSync(ws.dir, { recursive: true, force: true });
        }
    });

    it('auto-rolls back AI crypto/auth patch immediately when live canary fails', async () => {
        const ws = createTempChannelWorkspace();
        const backupsDir = path.join(ws.dir, 'data', 'ai-patch-backups');
        try {
            const res = await runAiCodePatch({
                rootDir: ws.dir,
                key: 'raccoon',
                from: '1.3.9',
                to: '1.4.0',
                backupsDir,
                invokeAi: async () => ({
                    ok: true,
                    modelUsed: 'mock-coder',
                    content: JSON.stringify({
                        summary: '尝试改写签名算法',
                        changedDomains: ['crypto'],
                        edits: [{
                            file: ws.srcRel,
                            target: 'export const RACCOON_SIGN_SALT = "old-salt-v1";',
                            replacement: 'export const RACCOON_SIGN_SALT = "bad-salt";',
                        }],
                    }),
                }),
                verifyCanary: async () => ({ status: 'failed', summary: 'HTTP 400 invalid signature' }),
            });

            expect(res.ok).toBe(false);
            expect(res.status).toBe('rolled_back');
            expect(res.rolledBack).toBe(true);
            expect(fs.readFileSync(path.join(ws.dir, ws.srcRel), 'utf8')).toBe(ws.initial);
            expect(fs.readFileSync(path.join(ws.dir, ws.distRel), 'utf8')).toBe(ws.initial);
        } finally {
            fs.rmSync(ws.dir, { recursive: true, force: true });
        }
    });

    it('DisguiseWatch defaults to built-in lightweight mode, filters watchedClients & auto-escalates Tier 3 Crypto/Auth to aiCodePatcher', async () => {
        const db = createDatabase(':memory:');
        try {
            let patchCalled = 0;
            let deployedKey = '';
            const mgr = new DisguiseWatchManager({
                db,
                onDeployUpdate: async (k) => { deployedKey = k; },
                onVerifyDeploy: async () => ({ status: 'passed', summary: 'ok' }),
                onRollbackDeploy: async () => ({ rolledBack: true }),
                aiAnalyzer: async (_p) => ({
                    status: 'analyzed',
                    analyzerVersion: 2,
                    aiUsed: true,
                    modelUsed: 'mock',
                    diff: {
                        summary: '上游更换了签名算法和鉴权头',
                        changed: true,
                        breakingRisk: 'high',
                        changes: [
                            { field: 'Crypto', before: 'sha256-v1', after: 'sha256-v2', reason: '签名升级', impact: 'breaking' },
                            { field: 'Auth', before: 'Bearer', after: 'BearerV2', reason: '鉴权头升级', impact: 'breaking' },
                        ],
                        recommendedOverride: { version: '9.9.9', userAgent: '', headers: {} },
                    },
                }),
                aiCodePatcher: async (opts) => {
                    patchCalled++;
                    return { ok: true, status: 'patched', patchId: 'aipatch-unit-1', files: ['src/channels/raccoon/index.js'], summary: `patched ${opts.key}` };
                },
            });

            const defCfg = mgr.getConfig();
            expect(defCfg.downloadEnabled).toBe(false);
            expect(defCfg.allowAiCodePatch).toBe(true);
            expect(defCfg.watchedClients).toEqual([]);

            // Classify with allowAiCodePatch=true unlocks auth/sign pathRewrites & marks Tier 3 patch-eligible
            const cAuth = classifyProtocolUpgrade({
                breakingRisk: 'low',
                changes: [{ field: 'Endpoint', before: '/auth/v1/token', after: '/auth/v2/token', impact: 'breaking' }],
                recommendedOverride: { pathRewrites: [{ from: '/auth/v1/token', to: '/auth/v2/token' }] },
            }, { allowAiCodePatch: true });
            expect(cAuth.tier).toBe(2);

            const cCrypto = classifyProtocolUpgrade({
                breakingRisk: 'high',
                changes: [{ field: 'Crypto', before: 'v1', after: 'v2', impact: 'breaking' }],
            }, { allowAiCodePatch: true });
            expect(cCrypto.tier).toBe(3);
            expect(cCrypto.aiCodePatchEligible).toBe(true);

            // watchedClients restricts probing/pending strictly to selected built-in clients
            mgr.saveConfig({ watchedClients: ['raccoon'] });
            await mgr.runCheck({
                trigger: 'manual',
                syncAutoDeploy: true,
                skipAudit: true,
                downloadWithMock: true,
                fetcher: async (url) => ({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        version: url.includes('qodercli') ? '9.9.8' : '0.0.1',
                        data: url.includes('xiaohuanxiong') ? { desktop: { windows: { version: '9.9.9' } } } : {},
                    }),
                    text: async () => JSON.stringify({ data: { desktop: { windows: { version: '9.9.9' } } } }),
                    headers: { get: () => '' },
                }),
            });

            expect(patchCalled).toBe(1);
            expect(deployedKey).toBe('raccoon');
            const st = mgr.getStatus();
            expect(st.state.latest.qoder?.skipped).toBe('unselected_builtin_client');
            expect(st.state.pendingUpdates.some((p) => p.key === 'qoder')).toBe(false);

            // Manual ai-code-patch action works even with zero pending updates
            const manualRes = await mgr.performUpdateAction({ action: 'ai-code-patch', key: 'zcode', instructions: '优化签名逻辑' });
            expect(manualRes.ok).toBe(true);
            expect(patchCalled).toBe(2);
        } finally {
            resetDynamicClientVersions();
            db.close();
        }
    });

    it('rejects ambiguous target snippets in applyEditsToSources', () => {
        const ws = createTempChannelWorkspace();
        try {
            const orig = new Map([[ws.srcRel, 'const a = 1;\nconst a = 1;\n']]);
            expect(() => applyEditsToSources(ws.dir, orig, [{ file: ws.srcRel, target: 'const a = 1;', replacement: 'const a = 2;' }], new Set([ws.srcRel]))).toThrow(/多处匹配/);
        } finally {
            fs.rmSync(ws.dir, { recursive: true, force: true });
        }
    });
});
