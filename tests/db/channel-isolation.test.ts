import { describe, it, expect } from 'vitest';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { ModelRepo } from '../../src/db/repos/model-repo.js';
import { RouterRepo } from '../../src/db/repos/router-repo.js';
import { StatsRepo } from '../../src/db/repos/stats-repo.js';

describe('Task 1: 8-Channel Storage Isolation & Repositories', () => {
  it('isolates accounts, proxies, models, and stats strictly by channelId and parses socks5h', () => {
    const db = createDatabase(':memory:');
    const proxyRepo = new ProxyRepo(db);
    const accountRepo = new AccountRepo(db);
    const modelRepo = new ModelRepo(db);
    const routerRepo = new RouterRepo(db);
    const statsRepo = new StatsRepo(db);

    const pCn = proxyRepo.create({
      label: 'CN-Socks5h',
      url: 'socks5h://user:pass@127.0.0.1:1080',
    });
    expect(pCn.protocol).toBe('socks5h');
    expect(pCn.host).toBe('127.0.0.1');
    expect(pCn.port).toBe(1080);
    expect(pCn.username).toBe('user');
    // Shared global proxy pool deduplicates identical URLs and is visible to all 8 pods
    const dup = proxyRepo.createOrReuse({ url: 'socks5h://user:pass@127.0.0.1:1080' });
    expect(dup.reused).toBe(true);
    expect(dup.proxy.id).toBe(pCn.id);
    expect(proxyRepo.listAll()).toHaveLength(1);

    const accCn = accountRepo.create('workbuddy-cn', {
      name: 'wb-user-1',
      proxyMode: 'bound',
      proxyId: pCn.id,
      maxConcurrency: 2,
      remainCredits: 120,
      nearestExpiryAt: Date.now() + 3600_000,
      credentials: { accessToken: 'tok-cn', uid: 'same-uid-100' },
    });
    const accIntl = accountRepo.create('workbuddy-intl', {
      name: 'wb-user-1-intl',
      proxyMode: 'direct',
      proxyId: null,
      credentials: { accessToken: 'tok-intl', uid: 'same-uid-100' },
    });

    expect(accCn.id.startsWith('workbuddy-cn-')).toBe(true);
    expect(accIntl.id.startsWith('workbuddy-intl-')).toBe(true);
    expect(accountRepo.listByChannel('workbuddy-cn')).toHaveLength(1);
    expect(accountRepo.listByChannel('workbuddy-intl')).toHaveLength(1);
    expect(accountRepo.getById('workbuddy-intl', accCn.id)).toBeNull();

    modelRepo.upsert('workbuddy-cn', {
      modelId: 'deepseek-v4.1-flash',
      upstreamId: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash',
      aliases: ['deepseek-flash'],
      enabled: true,
      capabilities: { chat: true },
    });
    expect(modelRepo.listByChannel('workbuddy-cn')).toHaveLength(1);
    expect(modelRepo.listByChannel('raccoon')).toHaveLength(0);

    const route = routerRepo.upsert({
      unifiedModel: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash (统一路由)',
      aliases: ['deepseek-flash', 'deepseek-v4-flash'],
      strategy: 'channel-then-expiry',
      stickyTtlSec: 1800,
      queueTimeoutMs: 3000,
      enabled: true,
      targets: [
        { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
        { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
      ],
    });
    expect(route.targets).toHaveLength(2);
    expect(routerRepo.findByModelOrAlias('deepseek-flash')?.unifiedModel).toBe('deepseek-v4.1-flash');

    statsRepo.recordRequest({
      channelId: 'workbuddy-cn',
      accountId: accCn.id,
      proxyId: pCn.id,
      model: 'deepseek-v4.1-flash',
      statusCode: 200,
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 800,
      latencyMs: 320,
      disguiseReport: 'developer->system 1条',
      errorMsg: null,
    });
    statsRepo.recordActivity({
      channelId: 'workbuddy-cn',
      accountId: accCn.id,
      accountName: accCn.name,
      proxyId: pCn.id,
      activityId: 'checkin',
      activityName: '每日积分签到',
      success: true,
      rewardSummary: '+100 积分',
      message: '签到成功',
    });

    const cnReport = statsRepo.getChannelReport('workbuddy-cn');
    const intlReport = statsRepo.getChannelReport('workbuddy-intl');
    expect(cnReport.overview.totalRequests).toBe(1);
    expect(cnReport.overview.cacheHitRate).toBeCloseTo(0.8);
    expect(cnReport.overview.checkinSuccessToday).toBe(1);
    expect(cnReport.topAccounts[0].accountId).toBe(accCn.id);
    expect(intlReport.overview.totalRequests).toBe(0);
    db.close();
  });
});
