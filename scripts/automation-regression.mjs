import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase} from '../dist/db/index.js';
import {AccountRepo} from '../dist/db/repos/account-repo.js';
import {ConfigRepo} from '../dist/db/repos/config-repo.js';
import {StatsRepo} from '../dist/db/repos/stats-repo.js';
import {ChannelScheduler} from '../dist/core/scheduler/channel-scheduler.js';
import {ActivityJournal,beijingDayStart} from '../dist/core/scheduler/activity-journal.js';
import {SystemUpdateManager} from '../dist/core/system/update-manager.js';
import {ProtocolWatchManager} from '../dist/core/disguise/protocol-watch-manager.js';
import {createChannelRegistry} from '../dist/channels/registry.js';
import {CHANNEL_IDS} from '../dist/types/channel.js';

const cid = 'workbuddy-cn';
const jobKey = `${cid}:checkin`;
function fixture(t) {
  const db = createDatabase(':memory:');
  const accounts = new AccountRepo(db), cfg = new ConfigRepo(db), stats = new StatsRepo(db);
  const a = accounts.create(cid,{name:'lab',credentials:{accessToken:'mock'}});
  cfg.update(cid,{autoCheckinEnabled:true,checkinCron:'0 9 * * *',autoClaimEnabled:true,claimCron:'5 9 * * *'});
  const calls=[];
  const pod={meta:{id:cid,activities:[{id:'checkin',category:'checkin',name:'签到'}, {id:'growth_tasks',category:'claim',name:'任务'}, {id:'get_user_resource_summary',category:'quota',name:'余额'}]},
    executeActivity:async id=>{calls.push(id);return id==='get_user_resource_summary'?{success:true,quotaUpdate:{remainCredits:25}}:{success:true,message:'ok'};}};
  const start=()=>{
    const s=new ChannelScheduler({[cid]:pod},accounts,cfg,{},stats);
    s.reloadChannel(cid);
    return s;
  };
  let s=start();
  t.after(()=>{s.stopAll();db.close()});
  return {db,accounts,cfg,stats,a,pod,calls,s,restart:()=>{s.stopAll();s=start();return s;}};
}

test('all registered channels mount declared schedules without running any upstream task', t=>{
  const db=createDatabase(':memory:');
  const registry=createChannelRegistry({});
  const s=new ChannelScheduler(registry,new AccountRepo(db),new ConfigRepo(db),{},new StatsRepo(db));
  t.after(()=>{s.stopAll();db.close()});
  for(const id of CHANNEL_IDS){
    s.applyRecommendedSchedules(id);
    const status=s.getChannelScheduleStatus(id);
    for(const job of status.jobs.filter(j=>j.enabled)) assert.ok(job.validCron && job.mounted,`${id}:${job.activityId}`);
    for(const spec of s.scheduleSpecs.values()) for(const act of spec.activityIds) assert.ok(registry[spec.channelId].meta.activities.some(a=>a.id===act));
  }
  assert.ok(s.jobs.size>0);
});

test('restart restores retry once and records post-checkin balance',async t=>{
  const f=fixture(t);
  f.s.scheduleDelayedRetry(cid,'checkin',[f.a.id],0,40,jobKey);
  const next=f.restart();
  assert.equal(next.getChannelScheduleStatus(cid).pendingRetries.length,1);
  await new Promise(r=>setTimeout(r,150));
  assert.deepEqual(f.calls,['checkin','get_user_resource_summary']);
  assert.equal(f.accounts.getById(cid,f.a.id).remainCredits,25);
  assert.equal(next.journal.entries(cid).length,0);
  assert.ok(f.stats.getLatestActivitiesByChannel(cid)[f.a.id].get_user_resource_summary.success);
});

test('changed or disabled schedules, disabled accounts and expired windows cannot replay a queued request',async t=>{
  const f=fixture(t);
  f.s.scheduleDelayedRetry(cid,'checkin',[f.a.id],0,40,jobKey);
  f.cfg.update(cid,{autoCheckinEnabled:false});
  const next=f.restart();
  assert.equal(next.retryPlans.size,0);
  f.cfg.update(cid,{autoCheckinEnabled:true}); next.reloadChannel(cid);
  next.scheduleDelayedRetry(cid,'checkin',[f.a.id],0,25,jobKey);
  f.accounts.update(cid,f.a.id,{enabled:false});
  await new Promise(r=>setTimeout(r,100));
  assert.equal(f.calls.length,0);
  next.scheduleSpecs.get(jobKey).windowMeta={windowEnd:'2001-01-01'};
  next.scheduleDelayedRetry(cid,'checkin',[f.a.id],0,25,jobKey);
  assert.equal(next.retryPlans.size,0);
});

test('unknown write result survives restart and is not blindly retried',async t=>{
  const f=fixture(t);
  f.pod.executeActivity=async id=>{f.calls.push(id);throw Error('read ECONNRESET')};
  await f.s.runBatchActivity(cid,'checkin',{}, {isScheduled:true,jobKey});
  const next=f.restart();
  await next.runBatchActivity(cid,'checkin',{}, {isScheduled:true,jobKey});
  assert.deepEqual(f.calls,['checkin']);
  assert.equal(next.getChannelScheduleStatus(cid).review[0].state,'uncertain');
});

test('bounded downtime compensation runs daily checkin only, never claims or repeats a success',async t=>{
  const f=fixture(t);
  const day=beijingDayStart(Date.now());
  const due=day+9*3600000;
  f.db.prepare('UPDATE channel_accounts SET created_at=?,updated_at=?').run(day,day);
  f.db.prepare('UPDATE channel_configs SET updated_at=?').run(day);
  f.cfg.cache.clear();f.accounts.invalidate();
  const journal=new ActivityJournal(f.db);
  assert.equal(journal.heartbeat(due-60000),null);
  const boot=due+600000;
  const since=journal.heartbeat(boot);
  await f.s.recoverMissed(since,boot);
  await f.s.recoverMissed(since,boot);
  assert.deepEqual(f.calls,['checkin','get_user_resource_summary']);
  assert.ok(journal.heartbeat(boot+8*3600000)>=boot+2*3600000);
});

test('manual credential changes win over a late activity result',async t=>{
  const f=fixture(t);
  f.pod.executeActivity=async()=>{
    f.accounts.update(cid,f.a.id,{credentials:{accessToken:'manual'}});
    return {success:true,updatedCredentials:{accessToken:'late'},quotaUpdate:{remainCredits:500}};
  };
  await f.s.runBatchActivity(cid,'checkin',{}, {isScheduled:true,jobKey});
  assert.equal(f.accounts.getById(cid,f.a.id).credentials.accessToken,'manual');
  assert.notEqual(f.accounts.getById(cid,f.a.id).remainCredits,500);
});

test('updater checks activity, backup, traffic and protocol jobs before and after preflight',async t=>{
  const f=fixture(t);
  let busy={},queued=0;
  const u=new SystemUpdateManager({db:f.db,getAutomation:()=>busy,router:{getRuntimeSnapshot:()=>({queuedRequests:queued})}});
  t.after(()=>u.stopAutoCheck());
  u.updateConfig({repo:'ooks37/channel-proxy-hub',branch:'main',autoInstall:true,autoCheckIntervalMin:360});u.startAutoCheck();
  const check={repo:'ooks37/channel-proxy-hub',branch:'main',source:'git',hasUpdate:true,localSha:'1'.repeat(40),remoteSha:'2'.repeat(40),localVersion:'1.21.0',remoteVersion:'1.22.0'};
  const run=()=>u.tryAutoInstall(check,u._autoCheckGen);
  const jobs=[];u.startUpdate=opts=>jobs.push(opts);
  u.getLocalGitInfo=()=>({branch:'main',commitSha:check.localSha,dirtyFiles:[]});
  for(const state of [{busy:true},{backupRunning:true},{protocolsRunning:true}]){busy=state;assert.equal(await run(),false)}
  busy={};queued=1;assert.equal(await run(),false);queued=0;
  const pre={ok:true,checks:[{id:'disk',status:'ok'}]};
  u.runPreflight=async()=>{busy={busy:true};return pre};
  assert.equal(await run(),false);assert.equal(jobs.length,0);
  busy={};u.runPreflight=async()=>pre;
  assert.equal(await run(),true);assert.equal(await run(),false);assert.equal(jobs.length,1);
});

test('an unrelated successful account does not hide persistent checkin failure',async t=>{
  const f=fixture(t);const b=f.accounts.create(cid,{name:'second'});
  const log=(accountId,success,offset)=>f.stats.recordActivity({channelId:cid,accountId,activityId:'checkin',activityName:'签到',success,proxyId:null,message:success?'ok':'HTTP 401',createdAt:Date.now()-offset});
  for(let i=0;i<5;i++)log(f.a.id,false,10000+i);
  log(b.id,true,2000);log(b.id,true,1000);
  const watch=new ProtocolWatchManager({db:f.db});
  await watch.runCheck();await watch.runCheck();
  assert.equal(watch.getStatus().layers.activity.activities[`${cid}:checkin`].pendingAccounts,1);
  assert.equal(watch.getStatus().layers.activity.incidents.length,1);
  log(f.a.id,true,0);await watch.runCheck();
  assert.equal(watch.getStatus().layers.activity.incidents.length,0);
});


test('release comparison uses equal windows, ignores disabled accounts and excludes raw messages',async t=>{
  const {activityMetrics}=await import('../dist/routes/update-health.js');
  const f=fixture(t), now=Date.now(), anchor=now-60000;
  const other=f.accounts.create(cid,{name:'disabled',enabled:false});
  for(const [acc,at] of [[f.a,anchor-60001],[f.a,anchor-1000],[f.a,anchor],[other,anchor+1]]){
    f.stats.recordActivity({channelId:cid,accountId:acc.id,activityId:'checkin',activityName:'签到',success:at<anchor,proxyId:null,message:'private-detail',createdAt:at});
  }
  const data=activityMetrics(f.db,now,anchor);
  assert.equal(data.span,60000);
  assert.deepEqual(data.rows[0].current,{calls:1,successes:0});
  assert.deepEqual(data.rows[0].previous,{calls:1,successes:1});
  assert.ok(!JSON.stringify(data).includes('private-detail'));
});

test('an interrupted checkin cannot be replayed by restart or pending-only batches',async t=>{
  const f=fixture(t);
  f.s.journal.set(cid,'checkin',[f.a.id],{state:'running'});
  const next=f.restart();
  await next.runBatchActivity(cid,'checkin',{}, {isScheduled:true,jobKey});
  await next.runBatchActivity(cid,'checkin',{}, {onlyPending:true});
  assert.equal(f.calls.length,0);
  assert.equal(next.getChannelScheduleStatus(cid).review.length,1);
});
