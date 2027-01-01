import { describe, it, expect, vi } from 'vitest';
import { createRaccoonChannel } from '../../src/channels/raccoon/index.js';
import {
    bootstrapDoubaoSession,
    extractDoubaoCampaignTasks,
    previewDoubaoWorkCampaigns,
    runDoubaoWorkCheckin,
    DOUBAO_WORK_AID,
} from '../../src/channels/doubao-shared/index.js';
import { createWorkBuddyCnChannel } from '../../src/channels/workbuddy-cn/index.js';
import { createWorkBuddyIntlChannel } from '../../src/channels/workbuddy-intl/index.js';
import { createPhanthyWorkChannel } from '../../src/channels/phanthy-work/index.js';
import { createQoderChannel, refreshQoderToken } from '../../src/channels/qoder-shared/core.js';
import { createTraeChannel } from '../../src/channels/trae/index.js';
import { createModelScopeChannel } from '../../src/channels/modelscope-shared/core.js';
import { createMuseChannel, quotaUpdateFromMuseMint } from '../../src/channels/muse/index.js';
import { createMuseAiChannel } from '../../src/channels/muse-ai/index.js';
import { createCodexChannel, quotaUpdateFromUsage } from '../../src/channels/codex/index.js';
import { createAwsQuickChannel } from '../../src/channels/aws-quick/index.js';
import { classifyActivity, isSkippedActivity } from '../../src/core/scheduler/activity-catalog.js';
import { ChannelScheduler } from '../../src/core/scheduler/channel-scheduler.js';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ConfigRepo } from '../../src/db/repos/config-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { StatsRepo } from '../../src/db/repos/stats-repo.js';

describe('v1.39.0 All-17-Channel Deep Audit & Fixes', () => {
    it('Raccoon: surfaces captchaRequired when daily_point_claim is claimable without captcha, and claims +500 with prepare + daily-claim when captcha provided', async () => {
        const calls: string[] = [];
        const transport = {
            async requestJson(_acc: any, opts: any) {
                calls.push(`${opts.method} ${opts.url}`);
                if (opts.url.includes('/office/v3/setting_info')) {
                    return {
                        status: 200,
                        data: {
                            code: 0,
                            data: {
                                daily_point_claim: { enabled: true, status: 'claimable', points: 500, business_date_timestamp: Date.now() },
                            },
                        },
                    };
                }
                if (opts.url.includes('/points/v2/daily-claim/prepare')) {
                    return { status: 200, data: { code: 0, data: { claim_token: 'ct-123', points: 500 } } };
                }
                if (opts.url.includes('/points/v2/daily-claim')) {
                    expect(opts.body).toEqual({ claim_token: 'ct-123', captcha_param: 'aliyun-solved-param' });
                    return {
                        status: 200,
                        data: {
                            code: 0,
                            data: { status: 'claimed', granted_points: 500, available_points: 18500 },
                        },
                    };
                }
                if (opts.url.includes('/points/v1/balance')) {
                    return { status: 200, data: { code: 0, data: { available_points: 18000, daily_points: 0, monthly_points: 0, reward_points: 18000, topup_points: 0 } } };
                }
                return { status: 200, data: { code: 0, data: { items: [] } } };
            },
        };
        const pod = createRaccoonChannel(transport as any);
        const acc = { id: 'rc-1', name: 'Raccoon1', credentials: { accessToken: 'tok-1' }, fingerprint: {} };

        // 1. Preview detects daily_point_claim directly
        const prev = await pod.previewActivities!(acc as any);
        expect(prev.checkin?.status).toBe('claimable');
        expect(prev.checkin?.label).toContain('+500');

        // 2. Without captchaVerifyParam: refuses to fake success, returns captchaRequired + captchaConfig
        const noCap = await pod.executeActivity('checkin', acc as any, {});
        expect(noCap.success).toBe(false);
        expect(noCap.data?.captchaRequired).toBe(true);
        expect(noCap.data?.captchaConfig?.prefix).toBe('hk1r5l');
        expect(noCap.data?.captchaConfig?.sceneId).toBe('1pkmy0x3');
        expect(noCap.quotaUpdate?.remainCredits).toBe(18000);

        // 3. With captchaVerifyParam: prepare -> daily-claim -> +500 points!
        const withCap = await pod.executeActivity('checkin', acc as any, { captchaVerifyParam: 'aliyun-solved-param' });
        expect(withCap.success).toBe(true);
        expect(withCap.rewardSummary).toBe('+500 积分');
        expect(withCap.quotaUpdate?.remainCredits).toBe(18500);
        expect(calls.some((c) => c.includes('/points/v2/daily-claim/prepare'))).toBe(true);
    });

    it('Doubao Work: bootstrapDoubaoSession preserves desktop aid=1044603, runDoubaoWorkCheckin uses campaignList & claims daily_signin + unlocked milestones', async () => {
        const seenUrls: string[] = [];
        const claimedBodies: any[] = [];
        const doReq = async (opts: any) => {
            seenUrls.push(opts.url);
            if (opts.url.includes('/chat/')) {
                return {
                    status: 200,
                    headers: {},
                    rawText: '<script>window._ROUTER_DATA={"loaderData":{"chat_layout":{"chat_layout":{"aid":"497858","pc_version":"3.52.0","launchCore":{"web_id":"7717164372829349999"}}}}};</script>',
                };
            }
            if (opts.url.includes('/alice/user/launch')) {
                return { status: 200, data: { code: 0, data: { assistant_bot_id: 'bot-1', ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } } };
            }
            if (opts.url.includes('/landing/checkin')) {
                return { status: 200, data: { code: 710010702, message: 'no campaign' } };
            }
            if (opts.url.includes('/ug/campaign/list/')) {
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            campaign_group_code: 'pc_incentive_task_mvp_v3',
                            campaigns: [
                                { campaign_code: 'daily_signin', reward_mode: 2, task_status: 1, title: '每日签到' },
                                { campaign_code: 'points_milestone_500', reward_mode: 2, task_status: 2, title: '累计获得 500 点额度', subtitle: '额外领 200 点额度' },
                                { campaign_code: 'points_milestone_5000', reward_mode: 2, task_status: 1, title: '累计获得 5000 点额度', subtitle: '额外领 1300 点额度' },
                            ],
                        },
                    },
                };
            }
            if (opts.url.includes('/ug/campaign/item/reward/claim/')) {
                claimedBodies.push(opts.body);
                return { status: 200, data: { code: 0, data: { reward_amount: opts.body.campaign_item_code === 'daily_signin' ? 100 : 200 } } };
            }
            return { status: 200, data: { code: 0, data: {} } };
        };

        // 1. bootstrapDoubaoSession preserves desktop when dedicated deviceId exists, while keeping pure web-logged (deviceId === webId) on safe web profile
        const boot = await bootstrapDoubaoSession(doReq, {
            cookieHeader: 'sessionid=s1',
            deviceId: '7612345678901234',
            clientProfile: 'web',
            appId: '497858',
        }, { isWork: true });
        expect(boot.credentials.clientProfile).toBe('desktop');
        expect(boot.credentials.appId).toBe(DOUBAO_WORK_AID);

        const webBoot = await bootstrapDoubaoSession(doReq, {
            cookieHeader: 'sessionid=s1',
            clientProfile: 'web',
            appId: '497858',
        }, { isWork: true });
        expect(webBoot.credentials.clientProfile).toBe('web');

        // 2. extractDoubaoCampaignTasks parses daily_signin (status 1) & claimable milestone (status 2) without requiring daily_checkin.checked_in_today
        const parsed = extractDoubaoCampaignTasks({
            campaigns: [
                { campaign_code: 'daily_signin', reward_mode: 2, task_status: 1, title: '每日签到' },
                { campaign_code: 'points_milestone_500', reward_mode: 2, task_status: 2, title: '累计获得 500 点额度' },
                { campaign_code: 'points_milestone_5000', reward_mode: 2, task_status: 1, title: '累计获得 5000 点额度' },
            ],
        });
        expect(parsed.find((t) => t.code === 'daily_signin')?.claimable).toBe(true);
        expect(parsed.find((t) => t.code === 'points_milestone_500')?.claimable).toBe(true);
        expect(parsed.find((t) => t.code === 'points_milestone_5000')?.claimable).toBe(false);

        // 3. runDoubaoWorkCheckin heals web->desktop, falls through 710010702 to campaignList, and claims both daily_signin + unlocked milestone!
        const res = await runDoubaoWorkCheckin(doReq, {
            cookieHeader: 'sessionid=s1',
            deviceId: '7612345678901234',
            clientProfile: 'web',
            appId: '497858',
        });
        expect(res.success).toBe(true);
        expect(res.rewardSummary).toBe('+300 积分');
        expect(res.updatedCredentials?.clientProfile).toBe('desktop');
        expect(res.updatedCredentials?.appId).toBe(DOUBAO_WORK_AID);
        expect(claimedBodies.map((b) => b.campaign_item_code)).toEqual(['daily_signin', 'points_milestone_500']);

        // 4. previewDoubaoWorkCampaigns works read-only
        const prev = await previewDoubaoWorkCampaigns(doReq, { cookieHeader: 'sessionid=s1', deviceId: '7612345678901234' });
        expect(prev.daily_checkin?.status).toBe('claimable');
        expect(prev.daily_checkin?.label).toContain('里程碑');
    });

    it('WorkBuddy CN & Intl: streak_manager is daily, cat_travel traveling sets inProgress+nextCheckAt, Intl surfaces exact +25 rewardSummary', async () => {
        const sm = classifyActivity('workbuddy-cn', { id: 'streak_manager', category: 'growth' });
        expect(sm.frequency).toBe('daily');

        const arriveSec = Math.floor(Date.now() / 1000) + 3600;
        const wbCn = createWorkBuddyCnChannel({
            async requestJson(_acc: any, opts: any) {
                if (opts.url.includes('/buddy/info')) return { status: 200, data: { code: 0, data: { buddy: { id: 1, name: 'Mimi' } } } };
                if (opts.url.includes('/travel/status')) {
                    return { status: 200, data: { code: 0, data: { state: 'traveling', daily_limit_reached: false, arrive_at: arriveSec, server_now: Math.floor(Date.now() / 1000) } } };
                }
                return { status: 200, data: { code: 0, data: {} } };
            },
        } as any);
        const catRes = await wbCn.executeActivity('cat_travel', { id: 'wb-1', name: 'WB1', credentials: { accessToken: 't1', uid: 'u1' } } as any);
        expect(catRes.success).toBe(true);
        expect(catRes.alreadyCompleted).toBe(false);
        expect(catRes.data?.inProgress).toBe(true);
        expect(catRes.data?.nextCheckAt).toBe(arriveSec * 1000);

        const wbIntl = createWorkBuddyIntlChannel({
            async requestJson(_acc: any, opts: any) {
                if (opts.url.includes('checkin-activity-status')) {
                    return { status: 200, data: { code: 0, data: { active: true, today_checked_in: false, daily_credit: 25, cumulative_days: 1, milestones: [{ days: 3, credit: 50, claimed: false }] } } };
                }
                if (opts.url.includes('daily-checkin')) return { status: 200, data: { code: 0, data: { credit: 25 } } };
                return { status: 200, data: { code: 0, data: {} } };
            },
            async requestRaw() { return { status: 500 }; },
        } as any);
        const intlRes = await wbIntl.executeActivity('checkin', { id: 'wbi-1', name: 'WBI1', credentials: { accessToken: 't2', uid: 'u2' } } as any);
        expect(intlRes.success).toBe(true);
        expect(intlRes.rewardSummary).toContain('+25 积分');
    });

    it('PhanthyWork: returns alreadyCompleted & rewardSummary, filters zero-balance packages, skips 409 queue error, and exposes previewActivities', async () => {
        const transport = {
            async requestJson(_acc: any, opts: any) {
                if (opts.url.includes('/desktop-installations/register')) return { status: 200, data: { reward_status: 'granted' } };
                if (opts.url.includes('/activities/summary')) {
                    return {
                        status: 200,
                        data: {
                            feature_flags: { daily_enabled: true },
                            daily: { status: 'eligible_today', server_date: '2027-01-01', streak_day: 4 },
                            onboarding: { completed_count: 1, total_count: 3, earned_points: 100, max_points: 900, tasks: [] },
                        },
                    };
                }
                if (opts.url.includes('/daily-login/claim')) return { status: 200, data: { status: 'granted', points: 300, streak_day: 4 } };
                if (opts.url.includes('/token-factory/current/activate')) return { status: 409, data: { error: { message: 'Link the web queue record before app activation.' } }, rawText: 'Link the web queue record before app activation.' };
                if (opts.url.includes('/api/work/rewards')) {
                    return {
                        status: 200,
                        data: {
                            wallet: {
                                availableBySource: { daily_login: 1200, compensation: 0, refund: 0, adjustment: 0 },
                                availablePoints: 1200,
                            },
                        },
                    };
                }
                return { status: 200, data: {} };
            },
        };
        const pod = createPhanthyWorkChannel(transport as any);
        const acc = { id: 'pw-1', name: 'PW1', credentials: { accessToken: 'tok-pw', desktopRegisteredAt: Date.now(), accountUuid: 'u-1' } };

        const prev = await pod.previewActivities!(acc as any);
        expect(prev.daily_checkin?.status).toBe('claimable');
        expect(prev.daily_checkin?.rewardHint).toBe('+300 积分');

        const chk = await pod.executeActivity('daily_checkin', acc as any);
        expect(chk.success).toBe(true);
        expect(chk.rewardSummary).toBe('+300 积分');
        expect(chk.quotaUpdate?.packages?.length).toBe(1);
        expect(chk.quotaUpdate?.packages?.[0]?.remain).toBe(1200);

        const tf = await pod.executeActivity('token_factory_activate', acc as any);
        expect(tf.success).toBe(true);
        expect(tf.alreadyCompleted).toBe(true);
        expect(tf.data?.skipped).toBe(true);
        expect(isSkippedActivity(tf)).toBe(true);
    });

    it('Qoder & Trae: transient 5xx during token refresh throws retryable error instead of null (no false quarantine), Qoder previewActivities & honest modelsCount work', async () => {
        await expect(
            refreshQoderToken(async () => ({ status: 503, data: null, rawText: 'upstream unavailable' }), 'cn', { refreshToken: 'drt-abc' })
        ).rejects.toThrow(/上游波动|HTTP 503/);

        const qPod = createQoderChannel({
            async requestJson(_acc: any, opts: any) {
                if (opts.url.includes('/sash/api/v1/me/campaigns')) {
                    return { status: 200, data: { campaigns: [{ actionType: 'VIEW_DETAILS', title: 'Promo' }] } };
                }
                if (opts.url.includes('/api/v3/model/list')) {
                    return { status: 200, data: { qcode: [{ key: 'qmodel_latest', display_name: 'Qwen4-Max', enable: false }] } };
                }
                return { status: 200, data: {} };
            },
        } as any, 'cn');
        const qAcc = { id: 'q-1', name: 'Q1', credentials: { accessToken: 'qt-1' } };
        const qPrev = await qPod.previewActivities!(qAcc as any);
        expect(qPrev.checkin?.status).toBe('ineligible');
        const qBal = await qPod.executeActivity('get_balance', qAcc as any);
        expect(qBal.data?.modelsCount).toBe(0);
        expect(qBal.data?.discoveredModelsCount).toBe(1);
        expect(qBal.message).toContain('均未启用');

        const traePod = createTraeChannel({
            async requestJson() { return { status: 502, data: null, rawText: 'bad gateway' }; },
        } as any);
        await expect(
            traePod.refreshCredentials!({ id: 'tr-1', credentials: { refreshToken: 'rt-1' } } as any)
        ).rejects.toThrow(/上游波动|HTTP 502/);
    });

    it('ModelScope, Muse, Muse.ai, Codex & AWS Quick: quota categories, remainCredits, refreshedAt, supportsBatch, clean window labels & transactions', async () => {
        // ModelScope transactions + previewActivities
        const msPod = createModelScopeChannel({
            async requestJson(_acc: any, opts: any) {
                const bjToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
                if (opts.url.includes('/users/login/info')) return { status: 200, data: { Code: 200, Data: { Name: 'alice', HavanaId: 'h1' } } };
                if (opts.url.includes('/magicubes/balance')) return { status: 200, data: { success: true, data: { available_balance: 250, frozen_amount: 0 } } };
                if (opts.url.includes('/magicubes/transactions')) {
                    return {
                        status: 200,
                        data: {
                            success: true,
                            data: {
                                records: [
                                    { gmt_created: bjToday, type: 'EXPIRE', total_amount: 200 },
                                    { gmt_created: bjToday, type: 'EARN', rule_key: 'daily_active', total_amount: 50 },
                                ],
                            },
                        },
                    };
                }
                return { status: 200, data: {} };
            },
        } as any, 'cn');
        const msAcc = { id: 'ms-1', name: 'MS1', credentials: { accessToken: 'ms-tok' } };
        const msChk = await msPod.executeActivity('checkin', msAcc as any);
        expect(msChk.rewardSummary).toBe('+50 魔粒');
        expect(msChk.message).toContain('到期回收 -200');
        const msPrev = await msPod.previewActivities!(msAcc as any);
        expect(msPrev.checkin?.status).toBe('completed');
        expect(isSkippedActivity({ rewardSummary: 'API 令牌跳过签到' })).toBe(true);

        // Muse: category='quota' & remainCredits populated
        const musePod = createMuseChannel({} as any);
        expect(musePod.meta.activities.find((a) => a.id === 'get_balance')?.category).toBe('quota');
        const museQ = quotaUpdateFromMuseMint({ tierName: 'Pro', subsUsage: { window: { used_percent: 20, window_duration_mins: 300 } } });
        expect(museQ.quotaUpdate.remainCredits).toBe(80);
        expect(museQ.quotaUpdate.remain).toBe(80);

        // Codex & AWS Quick: supportsBatch=true + readable 7 天窗口 / 5 小时窗口
        const codexPod = createCodexChannel({} as any);
        expect(codexPod.meta.activities.find((a) => a.id === 'get_balance')?.supportsBatch).toBe(true);
        const codexQ = quotaUpdateFromUsage({
            plan_type: 'plus',
            rate_limit: {
                primary_window: { used_percent: 10, limit_window_seconds: 18000 },
                secondary_window: { used_percent: 5, limit_window_seconds: 604800 },
            },
        });
        expect(codexQ.message).toContain('5 小时窗口');
        expect(codexQ.message).toContain('7 天窗口');

        const awsPod = createAwsQuickChannel({} as any);
        expect(awsPod.meta.activities.find((a) => a.id === 'get_balance')?.supportsBatch).toBe(true);

        // Muse.ai meta sanity
        const museAiPod = createMuseAiChannel({} as any);
        expect(museAiPod.meta.id).toBe('muse-ai');
    });

    it('ChannelScheduler: runDailyCatchupSweep does NOT hammer windowNotOpen / skipped / inProgress activities, and quota fallback reads remain', async () => {
        const db = createDatabase(':memory:');
        const accountRepo = new AccountRepo(db);
        const configRepo = new ConfigRepo(db);
        const proxyRepo = new ProxyRepo(db);
        const statsRepo = new StatsRepo(db);

        let zcCalls = 0;
        let qCalls = 0;
        let wbCalls = 0;
        const registry: any = {
            'zcode-intl': {
                meta: {
                    id: 'zcode-intl',
                    name: 'ZCode Intl',
                    defaultCheckinCron: '5,35 10,19,20 * * *',
                    activities: [{ id: 'daily_claim', name: '每日签到领礼包', category: 'checkin', supportsBatch: true }],
                },
                async executeActivity() {
                    zcCalls++;
                    return { success: false, message: '上游未开窗', data: { windowNotOpen: true } };
                },
            },
            'qoder-cn': {
                meta: {
                    id: 'qoder-cn',
                    name: 'Qoder CN',
                    defaultCheckinCron: '10 9 * * *',
                    activities: [{ id: 'checkin', name: '每日签到', category: 'checkin', supportsBatch: true }],
                },
                async executeActivity() {
                    qCalls++;
                    return { success: false, message: '当前账号暂无可领取的签到活动', data: { skipped: true } };
                },
            },
            'workbuddy-cn': {
                meta: {
                    id: 'workbuddy-cn',
                    name: 'WorkBuddy CN',
                    defaultCheckinCron: '5 9 * * *',
                    defaultClaimCron: '15 9,12,16,20 * * *',
                    activities: [
                        { id: 'cat_travel', name: '猫猫旅行', category: 'growth', supportsBatch: true },
                    ],
                },
                async executeActivity() {
                    wbCalls++;
                    return { success: true, message: '猫猫正在旅行途中', data: { inProgress: true, nextCheckAt: Date.now() + 3600_000 } };
                },
            },
        };

        const zcAcc = accountRepo.create('zcode-intl', { name: 'ZI1', proxyMode: 'direct', credentials: { jwt: 'j1' } });
        const qAcc = accountRepo.create('qoder-cn', { name: 'Q1', proxyMode: 'direct', credentials: { accessToken: 't1' } });
        const wbAcc = accountRepo.create('workbuddy-cn', { name: 'WB1', proxyMode: 'direct', credentials: { accessToken: 't2' } });
        configRepo.update('zcode-intl', { autoCheckinEnabled: true, checkinCron: '5,35 10,19,20 * * *' });
        configRepo.update('qoder-cn', { autoCheckinEnabled: true, checkinCron: '10 9 * * *' });
        configRepo.update('workbuddy-cn', { autoClaimEnabled: true, claimCron: '15 9,12,16,20 * * *' });

        const scheduler = new ChannelScheduler(registry, accountRepo, configRepo, proxyRepo, statsRepo);
        // Register scheduleSpecs via mountChannel without starting live timers
        scheduler.scheduleSpecs.set('zcode-intl:checkin', { channelId: 'zcode-intl', expr: '5,35 10,19,20 * * *', activityIds: ['daily_claim'] });
        scheduler.scheduleSpecs.set('qoder-cn:checkin', { channelId: 'qoder-cn', expr: '10 9 * * *', activityIds: ['checkin'] });
        scheduler.scheduleSpecs.set('workbuddy-cn:claim-suite', { channelId: 'workbuddy-cn', expr: '15 9,12,16,20 * * *', activityIds: ['cat_travel'] });

        // First forced sweep runs each once
        await scheduler.runDailyCatchupSweep({ force: true });
        expect(zcCalls).toBe(1);
        expect(qCalls).toBe(1);
        expect(wbCalls).toBe(1);

        // checkinState must stay neutral (NOT false) for windowNotOpen / skipped
        expect(accountRepo.getById('zcode-intl', zcAcc.id)?.checkinState?.lastState).toBe('window_closed');
        expect(accountRepo.getById('zcode-intl', zcAcc.id)?.checkinState?.lastSuccess).toBe(true);
        expect(accountRepo.getById('qoder-cn', qAcc.id)?.checkinState?.lastState).toBe('skipped');
        expect(accountRepo.getById('qoder-cn', qAcc.id)?.checkinState?.lastSuccess).toBe(true);

        // Second sweep (10 minutes later): NONE of the 3 should be hammered!
        await scheduler.runDailyCatchupSweep({ force: true });
        expect(zcCalls).toBe(1);
        expect(qCalls).toBe(1);
        expect(wbCalls).toBe(1);

        // But once cat_travel's nextCheckAt passes (2 hours later), catchup/scheduled run DOES re-run cat_travel!
        await scheduler.runDailyCatchupSweep({ force: true, now: Date.now() + 2 * 3600_000 });
        expect(wbCalls).toBe(2);
        expect(zcCalls).toBe(1);
        expect(qCalls).toBe(1);

        // Manual user run (isScheduled: false, onlyPending: true) MUST resume captcha_required accounts so user can complete official slider
        let rcCalls = 0;
        registry.raccoon = {
            meta: {
                id: 'raccoon',
                name: 'Raccoon',
                defaultCheckinCron: '15 9 * * *',
                activities: [{ id: 'checkin', name: '每日签到', category: 'checkin', supportsBatch: true }],
            },
            async executeActivity() {
                rcCalls++;
                return { success: false, message: '需要滑块', data: { captchaRequired: true } };
            },
        };
        accountRepo.create('raccoon', { name: 'RC1', proxyMode: 'direct', credentials: { accessToken: 't-rc' } });
        // Scheduled run marks captcha_required; second scheduled run skips it
        await scheduler.runBatchActivity('raccoon', 'checkin', {}, { isScheduled: true, onlyPending: true });
        expect(rcCalls).toBe(1);
        await scheduler.runBatchActivity('raccoon', 'checkin', {}, { isScheduled: true, onlyPending: true });
        expect(rcCalls).toBe(1);
        // Manual user click with onlyPending: true MUST NOT skip captcha_required
        await scheduler.runBatchActivity('raccoon', 'checkin', {}, { isScheduled: false, onlyPending: true });
        expect(rcCalls).toBe(2);

        scheduler.stopAll();
        db.close();
    });
});
