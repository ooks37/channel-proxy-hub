import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createDatabase } from '../../src/db/index.js';
import { SystemUpdateManager } from '../../src/core/system/update-manager.js';
import { ProtocolSyncManager } from '../../src/core/disguise/protocol-sync-manager.js';
import { readDoubaoWebContext, getDoubaoPcVersion, runDoubaoWorkCheckin } from '../../src/channels/doubao-shared/index.js';

it('one shared Doubao release, legacy work keys cannot create a second version or change it during login', async () => {
  const db = createDatabase(':memory:');
  try {
    const mgr = new ProtocolSyncManager({ db });
    const clients = mgr.listEffectiveClients().filter(c => c.key.startsWith('doubao'));
    expect(clients).toHaveLength(1);
    expect(clients[0].channelIds).toEqual(['doubao', 'doubao-work']);
    expect(() => mgr.upsertClientProtocol({ key: 'doubaoWork', version: '9.0.1' })).toThrow(/共用/);
    const before = getDoubaoPcVersion();
    await readDoubaoWebContext(async () => ({status:200, rawText:'<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"99.9.9"}}}};</script>'}), {});
    expect(getDoubaoPcVersion()).toBe(before);
    const request = vi.fn();
    const res = await runDoubaoWorkCheckin(request, {clientProfile:'web', appId:'497858'});
    expect(res.data?.skipped).toBe(true);
    expect(request).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('scheduled release survives transient fetch failure and performs a real isolated fast-forward, backup and smoke gate', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'release-sandbox-'));
  const author = path.join(base,'author'), prod = path.join(base,'prod');
  const git = (cwd, ...args) => execFileSync('git',args,{cwd, encoding:'utf8', env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  let mgr,db;
  try {
    git(base,'init','-q','-b','main','author');
    for (const dir of ['scripts','dist']) fs.mkdirSync(path.join(author,dir));
    for (const file of ['scripts/build-server.mjs','scripts/update-restart-watchdog.mjs','scripts/smoke-test.mjs']) fs.writeFileSync(path.join(author,file),'export {};');
    fs.writeFileSync(path.join(author,'dist/app.js'),'export const buildApp = () => ({close(){}});');
    const release = version => {
      for (const file of ['package.json','package-lock.json']) fs.writeFileSync(path.join(author,file),JSON.stringify({type:'module',version}));
      git(author,'add','.');git(author,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm',version);
      return git(author,'rev-parse','HEAD');
    };
    const old = release('1.0.0');git(base,'clone','-q',author,prod);
    const sha = release('1.0.1');
    fs.mkdirSync(path.join(prod,'data'));
    const dbPath = path.join(prod,'data','hub.db');db = createDatabase(dbPath);
    mgr = new SystemUpdateManager({db,dbPath,rootDir:prod});
    mgr._gitEnv = { ...mgr._gitEnv, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file' };
    const exec = mgr._execGit.bind(mgr);let tries=0;
    vi.spyOn(mgr,'_execGit').mockImplementation((args:any,options) => {
      if (args[0] === 'fetch' && args[2].startsWith('https:')) {
        if (++tries === 1) return Promise.reject(Error('connection timed out'));
        args = ['fetch','--quiet',author,'main'];
      }
      return exec(args,options);
    });
    vi.spyOn(mgr,'_fetchGitHubJson').mockRejectedValue(Error('offline fixture'));
    vi.spyOn(mgr,'_getDiskFreeBytes').mockReturnValue(5 * 1024 ** 3);
    const verify = vi.spyOn(mgr,'_verifyUpdatedCode');
    const start = mgr.startUpdate.bind(mgr);
    vi.spyOn(mgr,'startUpdate').mockImplementation((opts:any) => start({...opts,_dryRunNoRestart:true}));
    vi.stubEnv('pm_id','0');
    // Capture only the updater's long schedule, keeping process and SQLite timers real.
    const native = globalThis.setTimeout;
    let fire;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, delay, ...args) => {
      if (delay === 25000 || delay === 300000 || delay === 21600000) fire = fn;
      return native(fn, delay, ...args);
    }) as typeof setTimeout);
    mgr.startAutoCheck();
    const runTimer = async () => { clearTimeout(mgr._autoCheckTimer); await fire(); };
    await runTimer();
    expect(mgr.autoDecision.code).toBe('fetch-retry');
    expect(git(prod,'rev-parse','HEAD')).toBe(old);
    expect(mgr._autoCheckNextAt-Date.now()).toBeLessThanOrEqual(300000);
    await runTimer();
    expect(git(prod,'rev-parse','HEAD')).toBe(sha);
    expect(mgr.getLocalVersion()).toBe('1.0.1');
    expect(mgr._readPersistedState().status).toBe('succeeded');
    expect(fs.existsSync(path.join(prod,'data/backups',mgr._readPersistedState().backupFile))).toBe(true);
    expect(verify).toHaveBeenCalledWith(expect.any(Array),true);
    await runTimer();expect(tries).toBe(2);
  } finally {
    mgr?.stopAutoCheck(); vi.restoreAllMocks();vi.unstubAllEnvs();db?.close();fs.rmSync(base,{recursive:true,force:true});
  }
},30000);
