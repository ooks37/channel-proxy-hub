import { it, expect, vi } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { StatsRepo } from '../../src/db/repos/stats-repo.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ConfigRepo } from '../../src/db/repos/config-repo.js';
import { buildGlobalActivityCatalog } from '../../src/core/scheduler/activity-catalog.js';
import { ProtocolWatchManager } from '../../src/core/disguise/protocol-watch-manager.js';
import { registerAdminGlobalResourceRoutes } from '../../src/routes/admin-global-resources.js';

it.each([
  {success:true,rewardSummary:'无活动'},
  {success:false,rawDetail:{skipped:true}},
  {success:true,message:'登录活跃检测（今日暂无新入账福利）'},
  {success:true,message:'当前账号暂无可领取的签到活动'},
])('excludes skipped receipts from both success and failure across all views: %j', async receipt => {
  const db = createDatabase(':memory:');
  try {
    const channelId = 'doubao-work';
    const accountRepo = new AccountRepo(db), configRepo = new ConfigRepo(db), statsRepo = new StatsRepo(db);
    const registry = {[channelId]:{meta:{id:channelId,activities:[{id:'daily_checkin',category:'checkin'}]}}};
    const scheduler = {runBatchActivity:vi.fn()};
    const deps = {db,accountRepo,configRepo,statsRepo,registry,scheduler};
    for (const [name,result] of [['skipped',receipt],['signed',{success:true,message:'今日已签'}]] as const) {
      const account = accountRepo.create(channelId,{name,credentials:{}});
      statsRepo.recordActivity({channelId,accountId:account.id,activityId:'daily_checkin',activityName:'签到',alreadyCompleted:true,...result});
    }
    expect(buildGlobalActivityCatalog(deps).summary.dailyCheckin).toMatchObject({doneAccountRuns:1,skippedAccountRuns:1,pendingAccountRuns:0});
    expect(statsRepo.listActivityLogs(channelId).filter(x=>x.skipped)).toHaveLength(1);
    const watch = new ProtocolWatchManager({db});
    await watch.runCheck();
    expect(watch.getStatus().state.activitySummary).toMatchObject({readFailed:false,total:1});
    const routes = new Map();
    registerAdminGlobalResourceRoutes(new Proxy({}, {get:()=> (url,fn)=>routes.set(url,fn)}),deps);
    const run = routes.get('/api/global/run-checkins');
    expect(await run({body:{channelIds:[channelId]}})).toMatchObject({totalSkipped:1,skippedAlreadyDone:1,totalFailed:0,triggeredChannels:0});
    expect(scheduler.runBatchActivity).not.toHaveBeenCalled();
    scheduler.runBatchActivity.mockResolvedValue([{success:false,skipped:true}]);
    expect(await run({body:{channelIds:[channelId],force:true}})).toMatchObject({totalSkipped:1,totalDeferred:1,totalSucceeded:0,totalFailed:0});
  } finally {db.close();}
});
