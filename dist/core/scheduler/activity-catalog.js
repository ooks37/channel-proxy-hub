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
            windowHint: '猫猫旅行周期领养/出发/领奖，建议每日固定时段执行',
            recommendedCron: '20 9 * * *',
        },
        streak_manager: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '连登/周期档位',
            windowHint: '连登档位兑换与抽奖，建议每周或每日定时巡检',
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
        report_activation: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日日活',
            windowHint: '每日上报设备日活，建议 19:01 自动执行',
            recommendedCron: '1 19 * * *',
            isPrimaryCheckin: true,
        },
        daily_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '每日多窗口探测',
            windowHint: 'Start Plan / 免费体验与营销礼包双窗口探测，建议 10:05 与 19:05（遇 3007 滑块自动告警）',
            recommendedCron: '5 10,19 * * *',
        },
        weekly_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '每周固定时段',
            windowHint: '周末构建/限时活动礼包通常周五晚开窗，建议每周五与周一 19:10 定时探测领取',
            recommendedCron: '10 19 * * 5,1',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询套餐额度与到期时间', recommendedCron: '' },
        preview_plans: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '活动探测', windowHint: '探测国内版当前开放的可领套餐', recommendedCron: '' },
        rewards_summary: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '奖励中心', windowHint: '查询 ZCode 奖励中心邀请任务与奖励记录', recommendedCron: '' },
        get_captcha_config: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '运维配置', windowHint: '获取验证码配置参数', recommendedCron: '' },
    },
    'zcode-intl': {
        report_activation: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日日活',
            windowHint: '国际站每日设备日活上报，建议 19:03 自动执行',
            recommendedCron: '3 19 * * *',
            isPrimaryCheckin: true,
        },
        daily_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '每日多窗口探测',
            windowHint: '国际站免费体验与营销礼包多窗口探测，建议 10:05/10:35 与 19:05/19:35（未开窗不锁当天后续窗口，遇 3007 滑块自动告警）',
            recommendedCron: '5,35 10,19 * * *',
        },
        weekly_claim: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'weekly',
            frequencyLabel: '每周固定时段',
            windowHint: '国际站周末/周活动礼包，建议每周五与周一 19:12 定时探测领取',
            recommendedCron: '12 19 * * 5,1',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询国际站额度与到期时间', recommendedCron: '' },
        preview_plans: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '活动探测', windowHint: '探测国际站当前开放的可领套餐', recommendedCron: '' },
        rewards_summary: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '奖励中心', windowHint: '查询国际站奖励中心邀请任务与奖励记录', recommendedCron: '' },
        get_captcha_config: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '运维配置', windowHint: '获取国际站验证码配置', recommendedCron: '' },
    },
    'autoclaw-cn': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日积分签到，建议 09:12 自动执行',
            recommendedCron: '12 9 * * *',
            isPrimaryCheckin: true,
        },
        promotion_probe: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '长期活动福利',
            windowHint: '每日/每周登录活跃福利探测与触发，建议 09:16',
            recommendedCron: '16 9 * * *',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '探测积分钱包与过期时间', recommendedCron: '' },
        user_profile: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '状态校验', windowHint: '探测登录态与用户资料', recommendedCron: '' },
    },
    'autoclaw-intl': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '国际版每日积分签到，建议 09:14 自动执行',
            recommendedCron: '14 9 * * *',
            isPrimaryCheckin: true,
        },
        promotion_probe: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '长期活动福利',
            windowHint: '国际版登录活跃福利探测与触发，建议 09:18',
            recommendedCron: '18 9 * * *',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '探测国际版积分钱包与过期时间', recommendedCron: '' },
        user_profile: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '状态校验', windowHint: '探测国际版登录态与用户资料', recommendedCron: '' },
    },
    raccoon: {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日桌面隐形日活签到与流水核验，建议 09:15 自动执行',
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
    'modelscope-intl': {
        checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '国际版每日魔粒签到与余额同步，建议 09:30 自动执行',
            recommendedCron: '30 9 * * *',
            isPrimaryCheckin: true,
        },
        probe_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '令牌探活与魔粒余额查询', recommendedCron: '' },
    },
    codearts: {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '华为码道每日签到领积分，建议 09:18 自动执行',
            recommendedCron: '18 9 * * *',
            isPrimaryCheckin: true,
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '余额查询', windowHint: '查询积分套餐余额与模型目录', recommendedCron: '' },
        caller_identity: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '身份校验', windowHint: '校验华为云账号身份', recommendedCron: '' },
    },
    loomy: {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '每日 00:00（北京时间）重置，签到领取 5000 每日积分（当日有效），建议 09:10 自动执行',
            recommendedCron: '10 9 * * *',
            isPrimaryCheckin: true,
        },
        onboarding_tasks: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '一次性任务',
            windowHint: '新手引导任务自动领取可直领奖励，单号领完即永久跳过',
            recommendedCron: '',
        },
        first_login_grant: { scheduleKind: 'one_time', frequency: 'once', frequencyLabel: '一次性活动', windowHint: '新账号首次登录积分初始化，单号仅触发一次', recommendedCron: '' },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '积分余额', windowHint: '查询个人永久/每日积分、团队积分、签到状态及桌宠打工进度', recommendedCron: '' },
    },
    opencode: {
        probe_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '连通性校验', windowHint: '校验官方 OpenCode Zen API Key 与可用模型目录', recommendedCron: '' },
    },
    officeace: {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日签到',
            windowHint: '果办每日签到领活动积分（V11-HMAC-SHA256 幂等领取），建议 09:18 自动执行',
            recommendedCron: '18 9 * * *',
            isPrimaryCheckin: true,
        },
        claim_trial: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '一次性活动',
            windowHint: '免费开通 30 天个人体验版（500 积分 + 200 次搜索），已开通自动跳过',
            recommendedCron: '',
        },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '积分查询', windowHint: '查询套餐桶+活动桶积分与到期时间，同步 FEFO 路由', recommendedCron: '' },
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
    stepcode: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Step Plan 5h/7d 窗口、按量余额及活动赠送积分', recommendedCron: '' },
    },
    kiro: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Kiro / Amazon Q Developer 账户额度与可用模型', recommendedCron: '' },
    },
    codex: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 ChatGPT 订阅 Codex 使用窗口与 credits 余额', recommendedCron: '' },
    },
    gemini: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '校验 Gemini Web 会话 Cookie、同步模型目录并查询 5 小时/每周用量与模型配额', recommendedCron: '' },
    },
    antigravity: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Antigravity / Google Cloud Code Assist 配额桶与重置时间', recommendedCron: '' },
    },
    'aws-quick': {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Amazon Quick 月度/会话额度与账户可用模型档位', recommendedCron: '' },
    },
    'kimi-work': {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '额度查询', windowHint: '查询 Kimi 月度共享额度使用率并探活 agent-gw 通道', recommendedCron: '' },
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
    bohrium: {
        daily_checkin: {
            scheduleKind: 'daily_checkin',
            frequency: 'daily',
            frequencyLabel: '每日 5 项任务',
            windowHint: '北京时间每日 00:00 重置，自动领取并点亮 Web/客户端/文献阅读/学术写作/App 五项社区任务，建议 09:08 执行',
            recommendedCron: '8 9 * * *',
            isPrimaryCheckin: true,
        },
        academic_writing_reward: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '学术写作 2万光子',
            windowHint: '学术写作升级赠送 20,000 光子一次性礼包，新号入库自动领取，领完永久跳过',
            recommendedCron: '',
        },
        desktop_register_gift: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '桌面首登 1万光子',
            windowHint: 'scix-desktop 桌面端首登注册赠送 10,000 光子一次性礼包，单号领完即跳过',
            recommendedCron: '',
        },
        novice_tasks: {
            scheduleKind: 'one_time',
            frequency: 'once',
            frequencyLabel: '新手 7 项礼包',
            windowHint: '会员场景 7 项新手成长任务（200 光子 + 7 天 Plus 体验会员），动作上报 + 真实业务回退，完成后跳过',
            recommendedCron: '',
        },
        invite_activity: {
            scheduleKind: 'scheduled_recurring',
            frequency: 'daily',
            frequencyLabel: '邀请活跃档补齐',
            windowHint: '受邀账号（status=bound）在 7×24h 窗口内自动补齐 1 次/6 次有效对话里程碑（5,000 + 5,000 光子）',
            recommendedCron: '14 9 * * *',
        },
        get_invite_info: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '专属邀请码',
            windowHint: '获取当前账号的玻尔邀请码与 /bohrscience/invite 链接（双向最高 10,000 光子），缓存至账号卡片一键复制',
            recommendedCron: '',
        },
        get_balance: {
            scheduleKind: 'query',
            frequency: 'on_demand',
            frequencyLabel: '光子余额明细',
            windowHint: '查询本月套餐光子、额外光子、光子包到期日、会员等级与邀请进度',
            recommendedCron: '',
        },
    },
    muse: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Muse 订阅额度', windowHint: '查询 5h/7d 窗口用量与套餐信息', recommendedCron: '' },
    },
    'github-copilot': {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Copilot 配额', windowHint: '查询月度 Premium 请求/积分余量与重置日期', recommendedCron: '' },
    },
    'minimax-code-cn': {
        checkin: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日签到', windowHint: '每日领取 MiniMax Code 免费签到积分，建议 09:06 自动执行', recommendedCron: '6 9 * * *', isPrimaryCheckin: true },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '积分与 M Plan', windowHint: '查询积分余额与 M Plan 周期余量', recommendedCron: '' },
    },
    'minimax-code-intl': {
        checkin: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日签到', windowHint: '每日领取 MiniMax Code 国际版签到积分（需满足活动资格）', recommendedCron: '8 9 * * *', isPrimaryCheckin: true },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Credits & M Plan', windowHint: '查询国际版积分余额与 M Plan 周期余量', recommendedCron: '' },
    },
    mobook: {
        checkin: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日签到', windowHint: '每日领取书灵墨宝签到墨滴，建议 09:10 自动执行', recommendedCron: '10 9 * * *', isPrimaryCheckin: true },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '墨滴余额', windowHint: '查询书灵墨宝可用墨滴余额', recommendedCron: '' },
    },
    meoo: {
        checkin: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日登录积分', windowHint: '每日领取秒悟 Meoo 登录赠送积分（需网页 Cookie）', recommendedCron: '12 9 * * *', isPrimaryCheckin: true },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '积分与批次', windowHint: '查询秒悟可用积分与 7 天/周期过期批次', recommendedCron: '' },
    },
    bailucode: {
        checkin: { scheduleKind: 'daily_checkin', frequency: 'daily', frequencyLabel: '每日签到', windowHint: '使用白鹿通行证 Cookie 领取每日编码签到额度', recommendedCron: '14 9 * * *', isPrimaryCheckin: true },
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: '通行证额度', windowHint: '查询白鹿 API 平台 Token 额度与定向包余额', recommendedCron: '' },
    },
    opendesign: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Design Plan 额度', windowHint: '查询 5h/7d 信用窗口与美元钱包余额', recommendedCron: '' },
    },
    cline: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Cline 余额/限额', windowHint: '查询 Cline USD 余额及 ClinePass 周期限额', recommendedCron: '' },
    },
    factory: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Factory 订阅限额', windowHint: '查询 Standard/Core 5h/7d/30d 窗口与 Extra Usage', recommendedCron: '' },
    },
    nous: {
        get_balance: { scheduleKind: 'query', frequency: 'on_demand', frequencyLabel: 'Nous 连通探测', windowHint: '探活推理 JWT 与实时模型数', recommendedCron: '' },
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
        ['网页态跳过', '无活动'].includes(last?.rewardSummary) ||
        /今日暂无新入账福利|(?:未检测到|暂无)可领取的签到活动/.test(last?.message || '');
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
