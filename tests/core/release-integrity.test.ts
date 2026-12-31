import { afterEach, expect, it, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { ProtocolSyncManager } from '../../src/core/disguise/protocol-sync-manager.js';
import { ProtocolWatchManager } from '../../src/core/disguise/protocol-watch-manager.js';
import { verifyDeployedClient } from '../../src/core/disguise/canary-verifier.js';
import { verifyRelease } from '../../src/core/disguise/release-verification.js';
import { getDynamicClientVersion, resetDynamicClientVersions } from '../../src/core/disguise/version-sync.js';

const databases = [];
function database() {
  const db = createDatabase(':memory:');
  databases.push(db);
  return db;
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  resetDynamicClientVersions();
  vi.useRealTimers();
});
const opts = { aiAnalyzeEnabled: false, downloadEnabled: false, autoPush: true };
function setup(extra = {}) {
  const db = database();
  const mgr = new DisguiseWatchManager({ db, downloadsRoot: '/dev/null', ...extra });
  mgr.saveConfig({ enabled: true, autoDeploy: true, ...opts });
  mgr.stopSchedule();
  mgr._saveState({ ...mgr._readState(), pendingUpdates: [{ key: 'raccoon', from: '1.3.6', to: '1.3.99' }] });
  return { db, mgr };
}
async function run(mgr) {
  mgr._scheduleBackgroundAutoDeploy('raccoon', '1.3.99', opts);
  await Promise.all(mgr._bgAutoDeployPromises.values());
  return mgr.getStatus();
}

it.each(['inconclusive', 'offline_verified', undefined, 'throw'])('holds unconfirmed releases: %s', async status => {
  const push = vi.fn();
  const { mgr } = setup({ onPushUpdate: push, onVerifyDeploy: async () => {
    if (status === 'throw') throw Error('timeout');
    return { status };
  } });
  const s = await run(mgr);
  expect(s.state.pendingUpdates[0].iteration.phase).toBe('verification_pending');
  expect(s.experience.metrics.totalConverged).toBe(0);
  expect(push).not.toHaveBeenCalled();
  expect(mgr.recoverPendingRetries({ force: true })).toEqual([]);
});

it.each([false, undefined, true])('requires explicit rollback and verified runtime, not just receipt %s', async rolledBack => {
  const { mgr } = setup({ onVerifyDeploy: async () => ({ status: 'failed' }), onRollbackDeploy: async () => ({ rolledBack }) });
  const s = await run(mgr);
  expect(s.state.pendingUpdates[0].deploy).toMatchObject({ status: 'rollback_failed', rolledBack: false });
  expect(s.experience.metrics).toMatchObject({ totalRollbacks: 0, totalConverged: 0, totalFailures: 1 });
  expect(s.state.history[0].type).toBe('rollback_failed');
});

it.each([undefined, { ok: true, totalTargets: 2, pushedCount: 1 }, { ok: true, totalTargets: 1, pushedCount: 1, pendingCount: 1 }])('does not accept missing or partial receipts %j', async receipt => {
  const { mgr } = setup({ onVerifyDeploy: async () => ({ status: 'passed' }), onPushUpdate: async () => receipt });
  const s = await run(mgr);
  expect(s.state.pendingUpdates[0].iteration.phase).toBe('push_failed');
  expect(s.experience.metrics.totalConverged).toBe(0);
});

it('persists thrown attempts across worker restarts and caps the budget', async () => {
  const { db } = setup();
  const fail = vi.fn(async () => { throw Error('fixture'); });
  for (let i = 1; i <= 5; i++) {
    const mgr = new DisguiseWatchManager({ db, onDeployUpdate: fail });
    const s = await run(mgr);
    expect(s.state.pendingUpdates[0].iteration).toMatchObject({ attempts: Math.min(i, 4), phase: i < 4 ? 'retrying' : 'exhausted' });
    if (i >= 4) expect(mgr.recoverPendingRetries()).toEqual([]);
  }
  expect(fail).toHaveBeenCalledTimes(4);
});

function releases() {
  const db = database();
  const ps = new ProtocolSyncManager({ db });
  const create = () => new ProtocolWatchManager({ db, withReleaseTransaction: (k, fn) => ps.withReleaseTransaction(k, fn), getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
    onRollbackOverrides: (snapshot, key) => ps.restoreClientOverridesSnapshot(snapshot, key) });
  const pw = create();
  const deploy = (key, version) => {
    expect(pw.recordDeploySnapshot(`pre-deploy:${key}`)).toBeTruthy();
    ps.upsertClientProtocol({ key, version }, { source: 'disguise-deploy' });
    return pw.recordDeploySnapshot(`post-deploy:${key}@${version}`);
  };
  return { db, ps, pw, create, deploy };
}
it('restores an older release independently after restart without exposing its restore point', () => {
  const { deploy, create, ps } = releases();
  ps.upsertClientProtocol({ key: 'raccoon', version: '1.3.10', notes: 'old' });
  deploy('raccoon', '1.3.99');
  deploy('qoder', '1.2.99');
  const pw = create();
  expect(pw.getStatus().state.releases[1]).not.toHaveProperty('restorePoint');
  expect(pw.rollbackCanary('raccoon', '1.3.99').rolledBack).toBe(true);
  expect(getDynamicClientVersion('raccoon')).toBe('1.3.10');
  expect(getDynamicClientVersion('qoder')).toBe('1.2.99');
  expect(create().rollbackCanary('qoder', '1.2.99').rolledBack).toBe(true);
  expect(getDynamicClientVersion('raccoon')).toBe('1.3.10');
  expect(create().rollbackCanary('qoder', '1.2.99').rolledBack).toBe(false);
});
it('refuses stale restores after same-version manual changes', () => {
  const { pw, ps, deploy } = releases();
  deploy('raccoon', '1.3.99');
  ps.upsertClientProtocol({ key: 'raccoon', version: '1.3.99', notes: 'manual' });
  expect(pw.rollbackCanary('raccoon', '1.3.99').rolledBack).toBe(false);
  expect(ps.getClientOverridesSnapshot().raccoon.notes).toBe('manual');
});
it('handles delayed regression of an earlier release with a later unrelated release active', async () => {
  vi.useFakeTimers();
  const { db, deploy, create } = releases();
  const old = getDynamicClientVersion('raccoon');
  const pkg = deploy('raccoon', '1.3.99');
  const at = Date.now();
  vi.setSystemTime(at + 60000);
  deploy('qoder', '1.2.99');
  const insert = db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,created_at,error_msg,is_test) VALUES ('raccoon',?,'fixture',200,?,?,?)`);
  for (let i=0; i<10; i++) {
    insert.run('fixture', at-1000, null, 0);
    insert.run('fixture', at+1000, 'business failure', 0);
    insert.run('fixture', at+1500, null, 1);
    insert.run('router-blocked', at+1500, null, 0);
  }
  expect(verifyRelease(db, pkg).status).toBe('regression');
  const pw = create();
  await pw.runCheck();
  expect(getDynamicClientVersion('raccoon')).toBe(old);
  expect(getDynamicClientVersion('qoder')).toBe('1.2.99');
  expect(pw.getStatus().state.releases[1].result.status).toBe('rolled-back');
});

it('rolls back both SQLite and memory when post-write metadata cannot commit', () => {
  const { db, ps, deploy, pw } = releases();
  const old = getDynamicClientVersion('raccoon');
  expect(() => ps.withReleaseTransaction('raccoon', () => {
    deploy('raccoon', '1.3.99');
    throw Error('injected write failure');
  })).toThrow('injected write failure');
  expect(getDynamicClientVersion('raccoon')).toBe(old);
  expect(ps.getClientOverridesSnapshot()).toEqual({});
  expect(pw._readState().configPackage).toBeNull();
  expect(new ProtocolSyncManager({ db }).getClientOverridesSnapshot()).toEqual({});
});
it('does not claim recovery if the rollback receipt cannot persist', () => {
  const { db, ps, deploy, pw } = releases();
  deploy('raccoon', '1.3.99');
  vi.spyOn(pw, '_save').mockImplementation(() => { throw Error('disk full'); });
  expect(() => pw.rollbackCanary('raccoon', '1.3.99')).toThrow('disk full');
  expect(ps.getClientOverridesSnapshot().raccoon.version).toBe('1.3.99');
  expect(new ProtocolSyncManager({ db }).getClientOverridesSnapshot().raccoon.version).toBe('1.3.99');
  expect(getDynamicClientVersion('raccoon')).toBe('1.3.99');
  expect(pw._readState().releases[0].closedAt).toBeUndefined();
});
it('reconciles a crash after config commit without a second deployment', () => {
  const { db, mgr } = setup();
  const state = mgr._readState();
  state.pendingUpdates[0].iteration = { phase: 'running', attempts: 1, maxAttempts: 4 };
  mgr._saveState(state);
  new ProtocolSyncManager({ db }).upsertClientProtocol({ key: 'raccoon', version: '1.3.99' });
  const restarted = new DisguiseWatchManager({ db });
  expect(restarted.recoverPendingRetries()).toEqual([]);
  expect(restarted._readState().pendingUpdates[0].deploy.status).toBe('verification_pending');
});
it('does not accept partial channel coverage', async () => {
  const result = await verifyDeployedClient({ key: 'qoder', registry: {
    'qoder-cn': { syncModels: async () => ['fixture'] }, 'qoder-intl': { syncModels: async () => [] },
  }, accountRepo: { listByChannel: () => [{ enabled: true }] } });
  expect(result.status).toBe('inconclusive');
});
it('does not publish when writing verification evidence fails', async () => {
  const push = vi.fn();
  const { mgr } = setup({ onPushUpdate: push, onVerifyDeploy: async () => ({ status: 'passed' }), onRecordCanary: () => false });
  const status = await run(mgr);
  expect(push).not.toHaveBeenCalled();
  expect(status.state.pendingUpdates[0].deploy.status).toBe('verification_pending');
});

it('does not overwrite corrupt ledgers or enable actions on invalid policy', () => {
  const db = database();
  const pw = new ProtocolWatchManager({ db });
  const mgr = new DisguiseWatchManager({ db });
  const insert = db.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)');
  insert.run('protocol_watch_config_v1', '{"autoRollback":"false"}');
  insert.run('protocol_watch_state_v1', '{');
  insert.run('disguise_watch_state_v1', 'null');
  expect(pw.isAlertOnly()).toBe(true);
  expect(pw.recordDeploySnapshot('pre-deploy:raccoon')).toBeNull();
  expect(mgr._readState.bind(mgr)).toThrow(/不可读/);
  expect(db.prepare('SELECT value FROM app_meta WHERE key=?').get('protocol_watch_state_v1').value).toBe('{');
});
it('requires a completed healthy window and does not replay a deployment or push', async () => {
  vi.useFakeTimers();
  const { db, pw, deploy } = releases();
  const at = Date.now();
  deploy('raccoon', '1.3.99');
  const insert = db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,created_at,is_test) VALUES ('raccoon','fixture','test',200,?,0)`);
  for (let i=0; i<10; i++) insert.run(at + 1000 + i);
  const push = vi.fn();
  const mgr = new DisguiseWatchManager({ db, onPushUpdate: push, isAcceptedRelease: (key, version) => pw.isAcceptedRelease(key, version) });
  mgr._saveState({ ...mgr._readState(), pendingUpdates: [{ key: 'raccoon', to: '1.3.99', deploy: {status:'verification_pending'}, iteration: {phase:'verification_pending'} }] });
  vi.setSystemTime(at + 90000);
  await pw.runCheck();
  mgr.recoverPendingRetries();
  expect(mgr._readState().pendingUpdates).toHaveLength(1);
  vi.setSystemTime(at + 7 * 3600000);
  await pw.runCheck();
  expect(mgr.recoverPendingRetries()).toEqual([]);
  expect(mgr._readState().pendingUpdates).toHaveLength(0);
  expect(mgr._readState().history[0].type).toBe('traffic-verified');
  expect(push).not.toHaveBeenCalled();
});
it('keeps a pending rollback review out of scheduled and forced recovery', () => {
  const { mgr } = setup({ reviewFor: () => ({ version: '1.3.99' }) });
  mgr.handleLiveRollback({ key: 'raccoon', from: '1.3.6', to: '1.3.99', overrideSummary: { headerKeys: ['fixture'] } });
  expect(mgr.recoverPendingRetries({force:true})).toEqual([]);
  expect(mgr._readState().pendingUpdates[0].iteration).toMatchObject({ phase: 'needs_review', nextRetryAt: null });
});
it('respects disabling automatic actions while waiting for the release lock', async () => {
  const deploy = vi.fn();
  const { mgr } = setup({ onDeployUpdate: deploy });
  let unlock;
  mgr._deployLock = new Promise(resolve => { unlock = resolve; });
  const work = run(mgr);
  mgr.saveConfig({ enabled: false });
  unlock();
  const s = await work;
  expect(deploy).not.toHaveBeenCalled();
  expect(s.state.pendingUpdates[0].iteration).toMatchObject({ phase: 'paused', attempts: 0 });
});
