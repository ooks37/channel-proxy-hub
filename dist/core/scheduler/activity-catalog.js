import { CHANNEL_IDS } from '../../types/channel.js';

export const SCHEDULE_KIND_META = {
    daily_checkin: {
        id: 'daily_checkin',
        label: '每日签到',
        shortLabel: '每日签到',
        color: 'green',
        description: '每日 00:00（北京时间）重置的日常签到与日活打卡，适合开启每日定时自动补签。',
    },
    scheduled_recurring: {
        id: 'scheduled_recurring',
        label: '长期固定时段活动',
        shortLabel: '周期/时段',
        color: 'amber',
        description: '每周、每日固定窗口或长期运营期的周期活动，支持独立 Cron 与生效起止时间段。',
    },
    one_time: {
        id: 'one_time',
        label: '一次性活动',
        shortLabel: '一次性',
        color: 'purple',
        description: '单账号仅可领取一次的新手/首登/补偿礼包，领取成功后自动标记永久完成并在后续任务中跳过。',
    },
    query: {
        id: 'query',
        label: '余额与探测',
        shortLabel: '探测/查询',
        color: 'blue',
        description: '只读积分查询、套餐探测、身份校验与配置拉取，不参与定时领奖。',
    },
};

const ACTIVITY_CLASSIFICATION = {
    'workbuddy-cn': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日 00:00 重置，建议 09:05 自动签到',
            recommendedCron: '5 9 * * *',
            isPrimaryCheckin: true,
        },
        growth_daily: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日活跃',
            windowHint: '每日成长中心活跃上报，建议 09:08 执行',
            recommendedCron: '8 9 * * *',
        },
        claim_rewards: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '一次性礼包',
            windowHint: '新手礼包与一次性补偿，单号领完即永久跳过',
            recommendedCron: '',
        },
        growth_tasks: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '每日周期任务',
            windowHint: '长期成长任务树巡检，建议每日 09:15 自动巡检',
            recommendedCron: '15 9 * * *',
        },
        cat_travel: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '周期轮转活动',
            windowHint: '猫猫旅行 2 小时周期领养/出发/领奖，建议每日多时段（09:15/12:15/16:15/20:15）自动轮转领奖',
            recommendedCron: '15 9,12,16,20 * * *',
        },
        streak_manager: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '每日连登/抽奖',
            windowHint: '每日检测昨日漏签自动补签、兑换 7d/14d/28d 连登档位与抽完抽奖次数，已纳入每日日常套件',
            recommendedCron: '25 9 * * *',
        },
        school_activity: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'event',
            frequencyLabel: '限时/时段活动',
            windowHint: '开学季/阶段性转盘活动，建议配置起止生效时段',
            recommendedCron: '30 9 * * *',
        },
        get_user_resource_summary: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '余额查询',
            windowHint: '随时手动或领奖后自动刷新积分明细',
            recommendedCron: '',
        },
    },
    'workbuddy-intl': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日 00:00 重置，含双重日活保活，建议 09:10 自动执行',
            recommendedCron: '10 9 * * *',
            isPrimaryCheckin: true,
        },
        keepalive: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日保活',
            windowHint: '国际版日活保活（30点/日，主签到已包含）',
            recommendedCron: '15 9 * * *',
            includedInPrimaryCheckin: true,
        },
        get_activity_status: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '状态探测',
            windowHint: '探测当前签到活动状态（只读）',
            recommendedCron: '',
        },
        get_user_resource_summary: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '余额查询',
            windowHint: '刷新国际版配额与到期明细',
            recommendedCron: '',
        },
    },
    'zcode-cn': {
        daily_claim: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到领礼包',
            windowHint: '已合入设备日活 + 每日 Start Plan / 营销弹窗 / 周末礼包多窗口自动探测领取（默认 10:01/10:31 & 19:01/19:31/20:01/20:31；未开窗不锁当天后续窗口，遇 3007 自动落盘待领队列）',
            recommendedCron: '1,31 10,19,20 * * *',
            isPrimaryCheckin: true,
        },
        report_activation: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '设备日活（已合一）',
            windowHint: '已自动合入「每日签到领礼包」前置执行，无需单独拆分定时',
            recommendedCron: '1 19 * * *',
            includedInPrimaryCheckin: true,
        },
        weekly_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '每周加频探测',
            windowHint: '周末构建/限时活动礼包加频探测（每日签到领礼包本身也会顺带领取已开窗周礼包；建议周五与周一 19:03 额外加测一次）',
            recommendedCron: '3 19 * * 5,1',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询套餐额度与到期时间', recommendedCron: '' },
        preview_plans: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '活动探测', windowHint: '探测国内版当前开放的可领套餐', recommendedCron: '' },
        rewards_summary: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '奖励中心', windowHint: '查询 ZCode 奖励中心邀请任务与奖励记录', recommendedCron: '' },
        get_captcha_config: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '运维配置', windowHint: '获取验证码配置参数', recommendedCron: '' },
    },
    'zcode-intl': {
        daily_claim: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到领礼包',
            windowHint: '已合入国际站设备日活 + 免费体验/营销弹窗/周末礼包多窗口自动探测领取（默认 10:05/10:35 & 19:05/19:35/20:05/20:35；未开窗不锁当天后续窗口，遇 3007 自动落盘待领队列）',
            recommendedCron: '5,35 10,19,20 * * *',
            isPrimaryCheckin: true,
        },
        report_activation: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '设备日活（已合一）',
            windowHint: '已自动合入国际站「每日签到领礼包」前置执行，无需单独拆分定时',
            recommendedCron: '3 19 * * *',
            includedInPrimaryCheckin: true,
        },
        weekly_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '每周加频探测',
            windowHint: '国际站周末/周活动礼包加频探测（每日签到领礼包本身也会顺带领取已开窗周礼包；建议周五与周一 19:12 额外加测一次）',
            recommendedCron: '12 19 * * 5,1',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询国际站额度与到期时间', recommendedCron: '' },
        preview_plans: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '活动探测', windowHint: '探测国际站当前开放的可领套餐', recommendedCron: '' },
        rewards_summary: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '奖励中心', windowHint: '查询国际站奖励中心邀请任务与奖励记录', recommendedCron: '' },
        get_captcha_config: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '运维配置', windowHint: '获取国际站验证码配置', recommendedCron: '' },
    },
    raccoon: {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日积分签到（+500/+300 积分）；点击签到自动内联拉起官方阿里云滑块核验并核对账单余额，定时任务每日自动探活余额并标记待签',
            recommendedCron: '15 9 * * *',
            isPrimaryCheckin: true,
        },
        first_login_grant: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '一次性首登礼包',
            windowHint: '双端首登 3000+3000 积分礼包，单号仅需领一次，领完永久跳过',
            recommendedCron: '',
        },
        get_quota: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询四钱包积分明细', recommendedCron: '' },
        get_bills: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '账单流水', windowHint: '查看积分账单流水', recommendedCron: '' },
    },
    trae: {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: 'SOLO 每日赠送点数签到，建议 09:20 自动执行',
            recommendedCron: '20 9 * * *',
            isPrimaryCheckin: true,
        },
        usage: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '双接口额度与积分包到期查询', recommendedCron: '' },
    },
    'modelscope-cn': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日魔粒签到与余额同步，建议 09:25 自动执行',
            recommendedCron: '25 9 * * *',
            isPrimaryCheckin: true,
        },
        probe_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '令牌探活与魔粒余额查询', recommendedCron: '' },
    },
    doubao: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '会话与额度', windowHint: '校验豆包 Cookie 活性并查询订阅额度', recommendedCron: '' },
    },
    'doubao-work': {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '豆包工作桌面模式每日签到领积分，建议 09:12 自动执行',
            recommendedCron: '12 9 * * *',
            isPrimaryCheckin: true,
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度监控', windowHint: '查询 5h/7d/月度/奖励窗口与实时工作模式模型目录', recommendedCron: '' },
    },
    codex: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 ChatGPT 订阅 Codex 使用窗口与 credits 余额', recommendedCron: '' },
    },
    'aws-quick': {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Amazon Quick 月度/会话额度与账户可用模型档位', recommendedCron: '' },
    },
    'phanthy-work': {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日开工签到',
            windowHint: '北京时间每日 00:00 重置，固定领取 300 积分（30 天有效）并顺带续签桌面推理证明，建议 09:06 执行',
            recommendedCron: '6 9 * * *',
            isPrimaryCheckin: true,
        },
        desktop_register: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '桌面核验礼包',
            windowHint: 'Ed25519 桌面设备注册以激活免费体验版每月 3,000 积分资格，新号入库自动执行一次',
            recommendedCron: '',
        },
        onboarding_tasks: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '新手成长礼包',
            windowHint: 'Phanthy Power 新手任务启动/完成与积分结算，全部领完后自动跳过',
            recommendedCron: '',
        },
        token_factory_activate: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '挑战赛周期活动',
            windowHint: 'Token Factory 挑战赛每期轮换活动激活，建议每周定时巡检',
            recommendedCron: '12 9 * * 1,4',
        },
        get_referral_code: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '邀请码获取',
            windowHint: '生成或获取专属开工搭子邀请码与 /r/ 链接（双方各得 3,000 积分），支持批量提取并缓存在账号卡片',
            recommendedCron: '',
        },
        query_rewards: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '钱包与奖励查询',
            windowHint: '聚合查询 PhanthyWork 各来源积分余额、签到记录、套餐重置与邀请状态',
            recommendedCron: '',
        },
    },
    muse: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Muse 订阅额度', windowHint: '查询 5h/7d 窗口用量与套餐信息', recommendedCron: '' },
    },
    'muse-ai': {
        keepalive: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日保活', windowHint: '轮换 muse.ai Cookie、触发 One-Tap 续签并唤醒云端 VM，建议每日两次', recommendedCron: '25 4,16 * * *', isPrimaryCheckin: true },
        check_session: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '会话与 VM 状态', windowHint: '只读探测 muse.ai 登录态与云端工作区运行状态', recommendedCron: '' },
    },
};

export function classifyActivity(channelId, act) {
    if (!act || !act.id) {
        return {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '查询',
            windowHint: '',
            recommendedCron: '',
            isPrimaryCheckin: false,
            includedInPrimaryCheckin: false,
        };
    }
    const explicit = ACTIVITY_CLASSIFICATION[channelId]?.[act.id];
    if (explicit) {
        return {
            isPrimaryCheckin: false,
            includedInPrimaryCheckin: false,
            ...explicit,
        };
    }
    if (act.scheduleKind && SCHEDULE_KIND_META[act.scheduleKind]) {
        return {
            scheduleKind: act.scheduleKind,
            frequency: act.frequency || (act.scheduleKind === 'one_time' ? 'once' : act.scheduleKind === 'daily_checkin' ? 'daily' : 'event'),
            frequencyLabel: act.frequencyLabel || SCHEDULE_KIND_META[act.scheduleKind].shortLabel,
            windowHint: act.windowHint || '',
            recommendedCron: act.recommendedCron || '',
            isPrimaryCheckin: Boolean(act.isPrimaryCheckin),
            includedInPrimaryCheckin: Boolean(act.includedInPrimaryCheckin),
        };
    }
    if (act.category === 'quota' || act.category === 'maintenance' || /get_activity_status|preview_plans|probe_balance|user_profile|caller_identity|get_captcha_config/.test(act.id)) {
        return {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '探测/查询',
            windowHint: '',
            recommendedCron: '',
            isPrimaryCheckin: false,
            includedInPrimaryCheckin: false,
        };
    }
    if (act.category === 'checkin') {
        return {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日重置的常规签到任务',
            recommendedCron: '5 9 * * *',
            isPrimaryCheckin: true,
            includedInPrimaryCheckin: false,
        };
    }
    if (/first_login|newbie|claim_rewards|one_time|onetime/i.test(act.id)) {
        return {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '一次性活动',
            windowHint: '单号领完后自动跳过',
            recommendedCron: '',
            isPrimaryCheckin: false,
            includedInPrimaryCheckin: false,
        };
    }
    return {
        scheduleKind: 'scheduled_recurring',
        frequency: /weekly/i.test(act.id) ? 'weekly' : 'daily',
        frequencyLabel: /weekly/i.test(act.id) ? '每周固定时段' : '长期周期活动',
        windowHint: '',
        recommendedCron: /weekly/i.test(act.id) ? '10 19 * * 1' : '15 9 * * *',
        isPrimaryCheckin: false,
        includedInPrimaryCheckin: false,
    };
}

export function enrichChannelActivities(pod) {
    if (!pod?.meta?.activities || !Array.isArray(pod.meta.activities))
        return pod;
    const channelId = pod.meta.id;
    pod.meta.activities = pod.meta.activities.map((act) => ({
        ...act,
        ...classifyActivity(channelId, act),
    }));
    return pod;
}

export function isOneTimeActivity(channelId, act) {
    return classifyActivity(channelId, act).scheduleKind === 'one_time';
}

export function isDailyCheckinActivity(channelId, act) {
    return classifyActivity(channelId, act).scheduleKind === 'daily_checkin';
}

export function getPrimaryCheckinActivity(pod) {
    const acts = pod?.meta?.activities || [];
    const primary = acts.find((a) => classifyActivity(pod.meta.id, a).isPrimaryCheckin);
    if (primary)
        return primary;
    return acts.find((a) => classifyActivity(pod.meta.id, a).scheduleKind === 'daily_checkin') || null;
}

/**
 * Parse Beijing date/datetime string (YYYY-MM-DD or YYYY-MM-DD HH:mm) into epoch ms.
 * endOfDay=true maps date-only strings to 23:59:59.999 +08:00.
 */
export function parseBeijingWindowBoundary(raw, endOfDay = false) {
    const s = String(raw || '').trim();
    if (!s)
        return null;
    const dateOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
        const suffix = endOfDay ? 'T23:59:59.999+08:00' : 'T00:00:00.000+08:00';
        const ms = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}${suffix}`);
        return Number.isFinite(ms) ? ms : null;
    }
    const dt = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (dt) {
        const sec = dt[6] || (endOfDay ? '59' : '00');
        const ms = Date.parse(`${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${sec}+08:00`);
        return Number.isFinite(ms) ? ms : null;
    }
    return null;
}

export function isWithinScheduleWindow(schedule, nowMs = Date.now()) {
    if (!schedule)
        return true;
    const startMs = parseBeijingWindowBoundary(schedule.windowStart, false);
    const endMs = parseBeijingWindowBoundary(schedule.windowEnd, true);
    if (startMs !== null && nowMs < startMs)
        return false;
    if (endMs !== null && nowMs > endMs)
        return false;
    return true;
}

export function isValidWindowBoundaryInput(raw) {
    const s = String(raw || '').trim();
    if (!s)
        return true;
    return parseBeijingWindowBoundary(s, false) !== null;
}

export function isSkippedActivity(last) {
    return last?.skipped === true || last?.rawDetail?.skipped === true || last?.data?.skipped === true ||
        ['网页态跳过', '无活动', 'API 令牌跳过签到'].includes(last?.rewardSummary) ||
        /今日暂无新入账福利|(?:未检测到|暂无)可领取的签到活动|API 令牌跳过签到|需先在网页端排队关联记录/.test(last?.message || '');
}

export function buildGlobalActivityCatalog({ registry, accountRepo, configRepo, statsRepo, filterChannelId = null, filterKind = null }) {
    const now = Date.now();
    const channels = [];
    const summary = {
        totalChannels: 0,
        dailyCheckin: { totalActs: 0, skippedAccountRuns: 0, pendingAccountRuns: 0, doneAccountRuns: 0 },
        scheduledRecurring: { totalActs: 0, activeSchedules: 0, pendingAccountRuns: 0 },
        oneTime: { totalActs: 0, unclaimedAccountRuns: 0, claimedAccountRuns: 0 },
        query: { totalActs: 0 },
    };

    for (const cid of CHANNEL_IDS) {
        if (filterChannelId && cid !== filterChannelId)
            continue;
        const pod = registry[cid];
        if (!pod)
            continue;
        const accounts = accountRepo.listByChannel(cid);
        const enabledAccounts = accounts.filter((a) => a.enabled);
        const config = configRepo.getOrCreate(cid, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const latestByAcc = statsRepo.getLatestActivitiesByChannel?.(cid) || {};
        const extraMap = new Map();
        for (const ex of (config.extraSchedules || [])) {
            if (!ex?.activityId)
                continue;
            const list = extraMap.get(ex.activityId) || [];
            list.push({
                ...ex,
                inWindowNow: isWithinScheduleWindow(ex, now),
            });
            extraMap.set(ex.activityId, list);
        }

        const activities = [];
        for (const rawAct of (pod.meta.activities || [])) {
            const meta = classifyActivity(cid, rawAct);
            if (filterKind && meta.scheduleKind !== filterKind)
                continue;
            const act = { ...rawAct, ...meta };
            let doneCount = 0;
            let skippedCount = 0;
            let pendingCount = 0;
            let failedCount = 0;
            const pendingAccounts = [];
            const doneAccounts = [];
            for (const acc of enabledAccounts) {
                const last = latestByAcc[acc.id]?.[act.id] || null;
                if (meta.scheduleKind === 'one_time') {
                    const claimed = Boolean(last && (last.everSucceeded || last.success));
                    if (claimed) {
                        doneCount++;
                        doneAccounts.push({ accountId: acc.id, accountName: acc.name, lastAt: last.lastSuccessAt || last.createdAt, rewardSummary: last.rewardSummary || null });
                    }
                    else {
                        pendingCount++;
                        if (last && !last.success)
                            failedCount++;
                        pendingAccounts.push({ accountId: acc.id, accountName: acc.name, lastError: last && !last.success ? last.message : null });
                    }
                }
                else if (meta.scheduleKind === 'daily_checkin' || meta.scheduleKind === 'scheduled_recurring') {
                    if (last?.isToday && isSkippedActivity(last)) { skippedCount++; continue; }
                    const doneToday = Boolean(last && (last.isTodaySuccess || (last.isToday && last.success)));
                    if (doneToday) {
                        doneCount++;
                        doneAccounts.push({ accountId: acc.id, accountName: acc.name, lastAt: last.createdAt, rewardSummary: last.rewardSummary || null });
                    }
                    else {
                        pendingCount++;
                        if (last && last.isToday && !last.success)
                            failedCount++;
                        pendingAccounts.push({ accountId: acc.id, accountName: acc.name, lastError: last && last.isToday && !last.success ? last.message : null });
                    }
                }
            }
            const customSchedules = extraMap.get(act.id) || [];
            const activeCustomCount = customSchedules.filter((s) => s.enabled && s.inWindowNow).length;
            if (meta.scheduleKind === 'daily_checkin') {
                summary.dailyCheckin.totalActs++;
                if (!meta.includedInPrimaryCheckin) {
                    summary.dailyCheckin.skippedAccountRuns += skippedCount;
                    summary.dailyCheckin.doneAccountRuns += doneCount;
                    summary.dailyCheckin.pendingAccountRuns += pendingCount;
                }
            }
            else if (meta.scheduleKind === 'scheduled_recurring') {
                summary.scheduledRecurring.totalActs++;
                summary.scheduledRecurring.activeSchedules += activeCustomCount + (config.autoClaimEnabled && meta.frequency === 'daily' ? 1 : 0);
                summary.scheduledRecurring.pendingAccountRuns += pendingCount;
            }
            else if (meta.scheduleKind === 'one_time') {
                summary.oneTime.totalActs++;
                summary.oneTime.claimedAccountRuns += doneCount;
                summary.oneTime.unclaimedAccountRuns += pendingCount;
            }
            else {
                summary.query.totalActs++;
            }
            activities.push({
                id: act.id,
                name: act.name,
                description: act.description,
                category: act.category,
                supportsBatch: Boolean(act.supportsBatch),
                scheduleKind: meta.scheduleKind,
                frequency: meta.frequency,
                frequencyLabel: meta.frequencyLabel,
                windowHint: meta.windowHint,
                recommendedCron: meta.recommendedCron,
                isPrimaryCheckin: Boolean(meta.isPrimaryCheckin),
                includedInPrimaryCheckin: Boolean(meta.includedInPrimaryCheckin),
                enabledAccountCount: enabledAccounts.length,
                doneCount,
                skippedCount,
                pendingCount,
                failedCount,
                pendingAccounts: pendingAccounts.slice(0, 20),
                doneAccounts: doneAccounts.slice(0, 20),
                schedules: customSchedules,
                autoScheduled: meta.scheduleKind === 'daily_checkin'
                    ? Boolean(config.autoCheckinEnabled && (meta.isPrimaryCheckin || activeCustomCount > 0))
                    : meta.scheduleKind === 'scheduled_recurring'
                        ? Boolean(activeCustomCount > 0 || (config.autoClaimEnabled && meta.frequency === 'daily'))
                        : false,
            });
        }
        summary.totalChannels++;
        channels.push({
            channelId: cid,
            name: pod.meta.name,
            region: pod.meta.region,
            supportsPreview: Boolean(pod.previewActivities),
            accountCount: accounts.length,
            enabledAccountCount: enabledAccounts.length,
            autoCheckinEnabled: Boolean(config.autoCheckinEnabled),
            checkinCron: config.checkinCron,
            autoClaimEnabled: Boolean(config.autoClaimEnabled),
            claimCron: config.claimCron,
            extraSchedules: config.extraSchedules || [],
            activities,
        });
    }
    return {
        generatedAt: now,
        kinds: SCHEDULE_KIND_META,
        summary,
        channels,
    };
}
