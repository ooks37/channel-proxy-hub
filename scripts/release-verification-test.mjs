import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDatabase } from '../dist/db/index.js';
import { ProtocolWatchManager } from '../dist/core/disguise/protocol-watch-manager.js';
import { DisguiseWatchManager } from '../dist/core/disguise/disguise-watch-manager.js';
import { ProtocolSyncManager } from '../dist/core/disguise/protocol-sync-manager.js';
import { parseUpgradeReport } from '../dist/core/disguise/disguise-ai-analyzer.js';
import { getDynamicClientVersion, resetDynamicClientVersions, setDynamicClientVersion } from '../dist/core/disguise/version-sync.js';
import { probeEndpoint, clearActivityEndpointCache } from '../dist/core/disguise/activity-endpoints.js';
import { verifyRelease } from '../dist/core/disguise/release-verification.js';

function setup(t) {
    const db = createDatabase(':memory:');
    const watch = new ProtocolWatchManager({ db });
    t.after(() => { watch.stopSchedule(); db.close(); resetDynamicClientVersions(); clearActivityEndpointCache(); });
    const at = Date.now() - 60000;
    const pkg = { label: 'post-deploy:qoder@9.9.9', at: new Date(at).toISOString() };
    const add = (status, offset, count = 1, channel = 'qoder-cn', isTest = 0) => {
        const stmt = db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,created_at,is_test) VALUES (?,'fixture','sample',?,?,?)`);
        for (let n = 0; n < count; n++) stmt.run(channel, status, at + offset, isTest);
    };
    return { db, watch, at, pkg, add };
}

test('release gate: malformed AI results, missing fields, invalid risk and wrong version fail closed', () => {
    const report = { summary: 'contract', changed: false, breakingRisk: 'low', changes: [], recommendedOverride: { version: '2.0.0', userAgent: '', headers: {} } };
    for (const raw of ['not JSON', '{}', '[]', JSON.stringify({ ...report, breakingRisk: 'maybe' }), JSON.stringify({ ...report, changed: true })]) {
        assert.throws(() => parseUpgradeReport(raw, '2.0.0'));
    }
    assert.throws(() => parseUpgradeReport(JSON.stringify(report), '3.0.0'));
    assert.deepEqual(parseUpgradeReport(JSON.stringify(report), '2.0.0'), report);
});

test('release gate: prior review survives restart, dismissal and newer incoming versions', async t => {
    const { db, watch } = setup(t);
    const id = 'disguise-breaking:qoder@1.2.5';
    watch.reportExternalIncident({ id, channelId: 'qoder-cn', evidence: { key: 'qoder', to: '1.2.5' } });
    const reloaded = new ProtocolWatchManager({ db });
    const reviewFor = key => reloaded.reviewFor(key);
    const sync = new ProtocolSyncManager({ db, reviewFor });
    const mgr = new DisguiseWatchManager({ db, reviewFor });
    const item = { key: 'qoder', to: '9.9.9' };
    assert.equal(mgr._autoBlock(item, false).inherited, true);
    assert.throws(() => watch.performAction({ action: 'dismiss', id }));
    await assert.rejects(mgr._deployOne(item), /待审核/);
    assert.throws(() => sync.upsertClientProtocol({ key: item.key, version: item.to }), /兼容性审核/);
    const incoming = sync._applyIncomingClients([{ key: item.key, version: item.to }]);
    assert.equal(incoming.applied.length, 0);
    assert.equal(incoming.skipped[0].reason, 'pending_manual_apply');
    watch.performAction({ action: 'resolve', id });
    assert.equal(reviewFor(item.key), null);
    assert.equal(mgr._autoBlock(item, false), null);
    assert.equal(mgr._autoBlock(item, true).unverified, true);
});

test('release gate: AI fallback cannot deploy via manual AI upgrade or background pipeline', async t => {
    const { db } = setup(t);
    let calls = 0;
    const mgr = new DisguiseWatchManager({ db, aiAnalyzer: async () => ({ status: 'unverified', aiUsed: false, diff: {} }), onDeployUpdate: () => calls++ });
    mgr.saveConfig({ enabled: true, autoDeploy: true, aiAnalyzeEnabled: true });
    t.after(() => mgr.stopSchedule());
    const item = { key: 'qoder', to: '9.9.9', download: { status: 'skipped' } };
    mgr._saveState({ ...mgr._readState(), pendingUpdates: [item] });
    const res = await mgr.performUpdateAction({ action: 'ai-upgrade', ...item });
    assert.equal(res.ok, false);
    mgr._scheduleBackgroundAutoDeploy(item.key, item.to, { aiAnalyzeEnabled: true });
    await Promise.all(mgr._bgAutoDeployPromises.values());
    assert.equal(mgr.getStatus().state.pendingUpdates[0].deploy.status, 'unverified');
    assert.equal(calls, 0);
});

test('release gate: no traffic, small samples, denied requests and unrelated channels are not regression evidence', t => {
    const { db, at, pkg, add } = setup(t);
    add(200, -1000, 10); add(502, 1000, 20, 'qoder-cn', 1); add(500, 1000, 30, 'unrelated');
    assert.equal(verifyRelease(db, pkg).status, 'no-traffic');
    add(502, 1000);
    assert.equal(verifyRelease(db, pkg).status, 'insufficient');
    add(401, 1000, 10);
    assert.equal(verifyRelease(db, pkg).status, 'degraded');
    assert.equal(verifyRelease(db, pkg, at + 7 * 3600000).expired, true);
});

test('release gate: isolated regression restores verified versions and opens a review despite other traffic', async t => {
    const { watch, pkg, add } = setup(t);
    const old = getDynamicClientVersion('qoder');
    watch.recordDeploySnapshot('pre-deploy:qoder');
    setDynamicClientVersion('qoder', '9.9.9');
    watch.recordDeploySnapshot(pkg.label);
    const state = watch._readState(); state.configPackage.at = pkg.at; state.releases[0].at = pkg.at; watch._save(state);
    add(200, -1000, 12); add(502, 1000, 10); add(200, 1000, 100, 'unrelated');
    await watch.runCheck();
    assert.equal(getDynamicClientVersion('qoder'), old);
    assert.equal(watch.getStatus().state.verification.status, 'rolled-back');
    assert.ok(watch.reviewFor('qoder'));
});

test('release gate: failed override persistence leaves live version unchanged', t => {
    const { db, watch } = setup(t);
    const sync = new ProtocolSyncManager({ db });
    const old = getDynamicClientVersion('qoder');
    sync._saveState = () => false;
    assert.throws(() => sync.upsertClientProtocol({ key: 'qoder', version: '9.9.9' }), /写入失败/);
    assert.equal(getDynamicClientVersion('qoder'), old);
    watch.onRollbackOverrides = () => { throw Error('write failed'); };
    assert.throws(() => watch.rollbackConfigPackage({ previousConfigPackage: { versions: {}, overrides: {} } }), /write failed/);
});

test('release gate: candidate requires bounded JSON readiness and never follows redirects', async t => {
    const prev = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';
    const server = http.createServer((req, res) => {
        const code = Number(req.url.slice(1));
        res.writeHead(code || 200, { 'Content-Type': req.url === '/html' ? 'text/html' : 'application/json', Location: '/ok' });
        res.end(req.url === '/large' ? ' '.repeat(17000) + '{"ready":true}' : req.url === '/no' ? '{"ok":true}' : '{"ready":true}');
    });
    t.after(() => { server.closeAllConnections(); server.close(); if (prev === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prev; });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    for (const path of ['html', 'large', 'no', '302', '401', '403', '404', '500', '502']) {
        assert.equal((await probeEndpoint(`${url}/${path}`)).ok, false, path);
    }
    assert.equal((await probeEndpoint(`${url}/ok`)).ok, true);
});
