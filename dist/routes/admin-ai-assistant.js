import crypto from 'node:crypto';
import cron from 'node-cron';
import { CHANNEL_IDS, isChannelId } from '../types/channel.js';
import {
    SCHEDULE_KIND_META,
    buildGlobalActivityCatalog,
    classifyActivity,
    isValidWindowBoundaryInput,
} from '../core/scheduler/activity-catalog.js';

const ASSISTANT_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'list_all_activities',
            description: '列出项目内所有专区（或指定专区）的活动与签到清单，包含活动分类（daily_checkin 每日签到 / scheduled_recurring 长期固定时段 / one_time 一次性活动 / query 查询）、各专区启用账号数、已完成数、待领取数和当前定时 Cron 配置。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '可选，只查看指定专区 ID（如 workbuddy-cn, raccoon, zcode-cn）' },
                    scheduleKind: {
                        type: 'string',
                        enum: ['daily_checkin', 'scheduled_recurring', 'one_time', 'query'],
                        description: '可选，按活动分类过滤',
                    },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_channel_activity_detail',
            description: '查看指定专区的逐账号活动完成状态与最近日志，准确找出哪些账号尚未领取一次性活动、今日尚未签到或存在报错。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '必填，专区 ID' },
                },
                required: ['channelId'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'probe_channel_activities',
            description: '实时联网探测指定专区账号当前可领取的活动与奖励窗口（仅对支持 previewActivities 的专区生效，例如 workbuddy-cn、workbuddy-intl、zcode-cn、zcode-intl、raccoon）。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '必填，专区 ID' },
                    accountId: { type: 'string', description: '可选，只探测单个账号 ID' },
                },
                required: ['channelId'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_channel_activity',
            description: '执行或提议执行某个专区的签到/活动领取动作。默认仅对未完成/未领取的启用账号执行（onlyPending=true）；若未开启自动执行模式，会生成待用户确认的操作卡片。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '必填，专区 ID' },
                    activityId: { type: 'string', description: '必填，活动 ID（如 first_login_grant, claim_rewards, checkin, weekly_claim）' },
                    accountIds: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '可选，仅针对这些账号 ID 执行；留空表示该专区全部启用账号',
                    },
                    onlyPending: {
                        type: 'boolean',
                        description: '是否跳过已完成账号（一次性活动跳过已永久领过的号，每日活动跳过今日已完成的号），默认 true',
                    },
                    reason: { type: 'string', description: '简短说明本次领取原因或预期奖励' },
                },
                required: ['channelId', 'activityId'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'configure_activity_schedule',
            description: '将一个长期固定时段的活动固化保存为面板内部定时任务（写入专区 extraSchedules 并重载调度器），支持 Cron 与可选生效起止日期。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '必填，专区 ID' },
                    activityId: { type: 'string', description: '必填，活动 ID' },
                    cron: { type: 'string', description: '必填，标准 5 位 Cron 表达式（北京时间），例如 "10 19 * * 1"' },
                    enabled: { type: 'boolean', description: '是否启用该定时任务，默认 true' },
                    label: { type: 'string', description: '可选，自定义中文备注名' },
                    windowStart: { type: 'string', description: '可选，生效开始日期（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）' },
                    windowEnd: { type: 'string', description: '可选，生效结束日期（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）' },
                },
                required: ['channelId', 'activityId', 'cron'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'optimize_all_routes',
            description: '一键按当前健康分、429 沉降状态与成本档位重排全部全局智能路由的下游目标优先级（P1/P2/P3），提升命中率与低成本优先。',
            parameters: {
                type: 'object',
                properties: {
                    reason: { type: 'string', description: '简短说明本次路由优化原因' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'deduplicate_logs',
            description: '清理请求日志中 30 秒滑窗内的重复 429/503 router-blocked 排队刷屏记录，瘦身数据库并恢复日志可读性。',
            parameters: {
                type: 'object',
                properties: {
                    windowMs: { type: 'number', description: '可选，合并时间窗口（毫秒），默认 30000' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'clear_cooldowns',
            description: '解除账号的活跃 429/鉴权冷却隔离状态（可指定单个专区或全部专区），让已恢复的账号立即重新参与调度。',
            parameters: {
                type: 'object',
                properties: {
                    channelId: { type: 'string', description: '可选，仅清除指定专区的冷却；留空则清除全部专区活跃冷却' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'clear_sticky_sessions',
            description: '清空全局智能路由器的会话粘性（Sticky Session）缓存，强制后续请求按最新健康分与优先级重新选号。',
            parameters: {
                type: 'object',
                properties: {},
            },
        },
    },
];

function buildSystemPrompt(allowAutoExecute) {
    return [
        '你是 ZYAPI 控制台内置的「活动巡检与领取助手」。',
        '你的职责是帮管理员检查项目内各个反代专区的签到与活动状态，特别擅长发现并协助处理一次性活动（如新手礼包、首登奖励）和限时活动，并可将长期固定时段的活动固化为面板定时任务。',
        '',
        '活动分类体系：',
        '- daily_checkin：每日签到（每天 00:00 重置）',
        '- scheduled_recurring：长期固定时段/周期活动（每周/每日固定窗口/阶段性运营活动，支持独立 Cron 与生效起止日期）',
        '- one_time：一次性活动（单号领取成功后永久跳过，不重复刷）',
        '- query：余额/探测/运维查询（只读）',
        '',
        `当前执行权限模式：${allowAutoExecute ? '【允许直接执行】调用 run_channel_activity / configure_activity_schedule 将立即执行并返回结果。' : '【安全确认模式】调用 run_channel_activity / configure_activity_schedule 时，系统会自动生成「待确认卡片」交由管理员点击确认后执行；你依然应该主动调用它们来生成可执行卡片。'}`,
        '',
        '工作规范：',
        '1. 先调用工具查询真实数据，严禁凭空编造任何账号、积分、活动名或领取结果。',
        '2. 回复使用简洁清晰的中文，善用列表或表格汇总：区分「每日签到」「一次性活动」「长期固定时段活动」。',
        '3. 对于一次性活动，明确指出哪些账号已永久领取、哪些账号仍未领取；对于长期活动，可建议或生成定时任务配置方案。',
        '4. 如果模型本身不支持原生 function calling，你可以在回复中输出如下格式的 fenced 代码块来触发工具调用（系统会自动执行并把结果回传给你）：',
        '```tool_call',
        '{"name": "list_all_activities", "arguments": {}}',
        '```',
    ].join('\n');
}

function parseFallbackToolCalls(text) {
    const raw = String(text || '');
    const calls = [];
    const re = /```(?:tool_call|json_tool)\s*\n([\s\S]*?)```/gi;
    let m;
    while ((m = re.exec(raw)) !== null) {
        try {
            const parsed = JSON.parse(m[1].trim());
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of items) {
                if (item && typeof item.name === 'string' && item.name.trim()) {
                    calls.push({
                        id: `fallback_${crypto.randomBytes(4).toString('hex')}`,
                        name: item.name.trim(),
                        arguments: item.arguments && typeof item.arguments === 'object' ? item.arguments : {},
                    });
                }
            }
        }
        catch {
            // ignore malformed fallback block
        }
    }
    return calls;
}

function stripFallbackToolBlocks(text) {
    return String(text || '').replace(/```(?:tool_call|json_tool)\s*\n[\s\S]*?```/gi, '').trim();
}

export function listAssistantModels(deps) {
    const models = [];
    const seenKeys = new Set();
    const routes = deps.routerRepo.listAll();
    for (const r of routes) {
        if (!r.enabled)
            continue;
        const activeTargets = (r.targets || []).filter((t) => {
            if (!t.enabled)
                return false;
            return deps.accountRepo.listByChannel(t.channelId).some((a) => a.enabled);
        });
        if (activeTargets.length === 0)
            continue;
        const key = `global::${r.unifiedModel}`;
        if (seenKeys.has(key))
            continue;
        seenKeys.add(key);
        models.push({
            key,
            model: r.unifiedModel,
            channelId: null,
            source: 'global',
            label: `${r.displayName || r.unifiedModel}（全局路由 · ${activeTargets.length} 通道）`,
            targetsCount: activeTargets.length,
        });
    }
    for (const cid of CHANNEL_IDS) {
        const pod = deps.registry[cid];
        if (!pod)
            continue;
        const enabledAccs = deps.accountRepo.listByChannel(cid).filter((a) => a.enabled);
        if (enabledAccs.length === 0)
            continue;
        for (const m of deps.modelRepo.listByChannel(cid)) {
            if (!m.enabled)
                continue;
            const caps = m.capabilities || {};
            if (caps.chat === false || ((caps.image || caps.imageGeneration || caps.imageEditing || caps.video || caps.videoGeneration) && !caps.chat))
                continue;
            const key = `${cid}::${m.modelId}`;
            if (seenKeys.has(key))
                continue;
            seenKeys.add(key);
            models.push({
                key,
                model: m.modelId,
                channelId: cid,
                channelName: pod.meta.name,
                source: 'channel',
                label: `${m.displayName || m.modelId} · [${pod.meta.name}]`,
            });
        }
    }
    // Keep human-readable model names ahead of opaque 16-hex IDs (e.g. Gemini Web internal IDs)
    const isOpaqueHex = (id) => /^[0-9a-f]{12,}$/i.test(String(id || ''));
    models.sort((a, b) => {
        if (a.source !== b.source) return a.source === 'global' ? -1 : 1;
        const aHex = isOpaqueHex(a.model) ? 1 : 0;
        const bHex = isOpaqueHex(b.model) ? 1 : 0;
        if (aHex !== bHex) return aHex - bHex;
        return String(a.label || a.model).localeCompare(String(b.label || b.model));
    });
    return models;
}

export function registerAdminAiAssistantRoutes(app, deps) {
    const executeScheduleSave = (action) => {
        const channelId = String(action.channelId || '').trim();
        const activityId = String(action.activityId || '').trim();
        const cronExpr = String(action.cron || '').trim();
        if (!isChannelId(channelId))
            throw new Error(`未知专区: ${channelId}`);
        const pod = deps.registry[channelId];
        const actSpec = pod.meta.activities.find((a) => a.id === activityId);
        if (!actSpec)
            throw new Error(`专区 ${pod.meta.name} 不支持活动 ${activityId}`);
        if (!cron.validate(cronExpr))
            throw new Error(`无效的 Cron 表达式: ${cronExpr}`);
        const windowStart = typeof action.windowStart === 'string' ? action.windowStart.trim() : '';
        const windowEnd = typeof action.windowEnd === 'string' ? action.windowEnd.trim() : '';
        if (!isValidWindowBoundaryInput(windowStart))
            throw new Error(`无效的生效开始时间: ${windowStart}`);
        if (!isValidWindowBoundaryInput(windowEnd))
            throw new Error(`无效的生效结束时间: ${windowEnd}`);
        const cfg = deps.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const list = Array.isArray(cfg.extraSchedules) ? [...cfg.extraSchedules] : [];
        const entry = {
            activityId,
            cron: cronExpr,
            enabled: action.enabled !== false,
            ...(typeof action.label === 'string' && action.label.trim() ? { label: action.label.trim().slice(0, 60) } : {}),
            ...(windowStart ? { windowStart } : {}),
            ...(windowEnd ? { windowEnd } : {}),
        };
        const idx = list.findIndex((x) => x && x.activityId === activityId);
        if (idx >= 0)
            list[idx] = entry;
        else
            list.push(entry);
        const updated = deps.configRepo.update(channelId, { extraSchedules: list });
        deps.scheduler?.reloadChannel?.(channelId);
        return {
            ok: true,
            channelId,
            channelName: pod.meta.name,
            activityId,
            activityName: actSpec.name,
            schedule: entry,
            extraSchedulesCount: updated.extraSchedules?.length || 0,
        };
    };

    const executeRunActivity = async (action) => {
        const channelId = String(action.channelId || '').trim();
        const activityId = String(action.activityId || '').trim();
        if (!isChannelId(channelId))
            throw new Error(`未知专区: ${channelId}`);
        const pod = deps.registry[channelId];
        const actSpec = pod.meta.activities.find((a) => a.id === activityId);
        if (!actSpec)
            throw new Error(`专区 ${pod.meta.name} 不支持活动 ${activityId}`);
        const accountIds = Array.isArray(action.accountIds)
            ? action.accountIds.map((x) => String(x || '').trim()).filter(Boolean)
            : undefined;
        const onlyPending = action.onlyPending !== false;
        const results = await deps.scheduler.runBatchActivity(channelId, activityId, {}, {
            ...(accountIds && accountIds.length > 0 ? { onlyAccountIds: accountIds } : {}),
            onlyPending,
        });
        const succeeded = results.filter((r) => r.success && !r.skipped).length;
        const skipped = results.filter((r) => r.skipped).length;
        const captchaItems = results.filter((r) => !r.success && !r.skipped && (r.data?.captchaRequired || Number(r.data?.code) === 3007));
        const failed = Math.max(0, results.length - succeeded - skipped - captchaItems.length);
        const captchaPending = captchaItems.map((r) => {
            const d = r.data || {};
            return {
                channelId,
                channelName: pod.meta.name,
                activityId: d.activityId || activityId,
                activityName: actSpec.name,
                accountId: r.accountId,
                accountName: r.accountName || r.accountId,
                code: Number(d.code || 0) || undefined,
                planId: d.planId ? String(d.planId) : undefined,
                planName: d.planName ? String(d.planName) : undefined,
                campaignId: d.campaignId ? String(d.campaignId) : undefined,
                points: Number(d.points || 0) || undefined,
                captchaConfig: d.captchaConfig || null,
                message: r.message || '',
            };
        });
        return {
            ok: true,
            channelId,
            channelName: pod.meta.name,
            activityId,
            activityName: actSpec.name,
            scheduleKind: classifyActivity(channelId, actSpec).scheduleKind,
            onlyPending,
            executedCount: results.length,
            succeeded,
            skipped,
            captchaRequired: captchaPending.length,
            failed,
            captchaPending,
            results: results.slice(0, 30).map((r) => ({
                accountId: r.accountId,
                accountName: r.accountName,
                success: r.success,
                skipped: Boolean(r.skipped),
                captchaRequired: Boolean(r.data?.captchaRequired || Number(r.data?.code) === 3007),
                message: r.message,
                rewardSummary: r.rewardSummary || null,
            })),
        };
    };

    const runTool = async (name, rawArgs, { allowAutoExecute, pendingActions }) => {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        if (name === 'list_all_activities') {
            const filterChannelId = args.channelId && isChannelId(String(args.channelId)) ? String(args.channelId) : null;
            const filterKind = args.scheduleKind && SCHEDULE_KIND_META[String(args.scheduleKind)] ? String(args.scheduleKind) : null;
            const catalog = buildGlobalActivityCatalog({
                registry: deps.registry,
                accountRepo: deps.accountRepo,
                configRepo: deps.configRepo,
                statsRepo: deps.statsRepo,
                filterChannelId,
                filterKind,
            });
            return {
                summary: catalog.summary,
                channels: catalog.channels
                    .filter((ch) => filterChannelId || ch.activities.length > 0)
                    .map((ch) => ({
                        channelId: ch.channelId,
                        name: ch.name,
                        enabledAccounts: ch.enabledAccountCount,
                        totalAccounts: ch.accountCount,
                        supportsPreview: ch.supportsPreview,
                        autoCheckinEnabled: ch.autoCheckinEnabled,
                        checkinCron: ch.checkinCron,
                        autoClaimEnabled: ch.autoClaimEnabled,
                        claimCron: ch.claimCron,
                        activities: ch.activities.map((a) => ({
                            id: a.id,
                            name: a.name,
                            scheduleKind: a.scheduleKind,
                            frequencyLabel: a.frequencyLabel,
                            windowHint: a.windowHint,
                            recommendedCron: a.recommendedCron,
                            doneCount: a.doneCount,
                            pendingCount: a.pendingCount,
                            failedCount: a.failedCount,
                            autoScheduled: a.autoScheduled,
                            schedules: a.schedules,
                        })),
                    })),
            };
        }
        if (name === 'get_channel_activity_detail') {
            const channelId = String(args.channelId || '').trim();
            if (!isChannelId(channelId))
                return { error: `未知专区: ${channelId}` };
            const catalog = buildGlobalActivityCatalog({
                registry: deps.registry,
                accountRepo: deps.accountRepo,
                configRepo: deps.configRepo,
                statsRepo: deps.statsRepo,
                filterChannelId: channelId,
            });
            const ch = catalog.channels[0];
            const recentLogs = (deps.statsRepo.listActivityLogs(channelId, 15) || []).map((l) => ({
                accountName: l.accountName,
                activityId: l.activityId,
                success: l.success,
                alreadyCompleted: l.alreadyCompleted,
                rewardSummary: l.rewardSummary,
                message: l.message,
                createdAt: l.createdAt,
            }));
            return { channel: ch, recentLogs };
        }
        if (name === 'probe_channel_activities') {
            const channelId = String(args.channelId || '').trim();
            if (!isChannelId(channelId))
                return { error: `未知专区: ${channelId}` };
            const pod = deps.registry[channelId];
            if (!pod.previewActivities) {
                return { channelId, channelName: pod.meta.name, supportsPreview: false, message: '该专区暂不支持实时预览探测，可根据历史领取记录判断状态。' };
            }
            const targetId = args.accountId ? String(args.accountId).trim() : null;
            const enabledAccounts = targetId
                ? [deps.accountRepo.getById(channelId, targetId)].filter(Boolean)
                : deps.accountRepo.listByChannel(channelId).filter((a) => a.enabled).slice(0, 10);
            const probed = [];
            for (const acc of enabledAccounts) {
                try {
                    const map = await pod.previewActivities(acc);
                    probed.push({ accountId: acc.id, accountName: acc.name, ok: true, activities: map });
                }
                catch (err) {
                    probed.push({ accountId: acc.id, accountName: acc.name, ok: false, error: err?.message || String(err) });
                }
            }
            return { channelId, channelName: pod.meta.name, supportsPreview: true, probedCount: probed.length, probed };
        }
        if (name === 'run_channel_activity') {
            const channelId = String(args.channelId || '').trim();
            const activityId = String(args.activityId || '').trim();
            if (!isChannelId(channelId))
                return { error: `未知专区: ${channelId}` };
            const pod = deps.registry[channelId];
            const actSpec = pod.meta.activities.find((a) => a.id === activityId);
            if (!actSpec)
                return { error: `专区 ${pod.meta.name} 不支持活动 ${activityId}` };
            const meta = classifyActivity(channelId, actSpec);
            const onlyPending = args.onlyPending !== false;
            const accountIds = Array.isArray(args.accountIds) ? args.accountIds.map((x) => String(x || '').trim()).filter(Boolean) : undefined;
            if (!allowAutoExecute) {
                const catalog = buildGlobalActivityCatalog({
                    registry: deps.registry,
                    accountRepo: deps.accountRepo,
                    configRepo: deps.configRepo,
                    statsRepo: deps.statsRepo,
                    filterChannelId: channelId,
                });
                const actInfo = catalog.channels[0]?.activities?.find((a) => a.id === activityId);
                const action = {
                    actionId: `act_${crypto.randomBytes(5).toString('hex')}`,
                    type: 'run_activity',
                    channelId,
                    channelName: pod.meta.name,
                    activityId,
                    activityName: actSpec.name,
                    scheduleKind: meta.scheduleKind,
                    frequencyLabel: meta.frequencyLabel,
                    onlyPending,
                    accountIds: accountIds && accountIds.length > 0 ? accountIds : undefined,
                    pendingCount: actInfo?.pendingCount ?? 0,
                    enabledAccountCount: actInfo?.enabledAccountCount ?? 0,
                    reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 140) : '',
                };
                pendingActions.push(action);
                return {
                    queuedForConfirmation: true,
                    action,
                    note: '当前为安全确认模式，已生成待确认领取卡片，请提示用户在界面中点击「确认执行领取」按钮。',
                };
            }
            return await executeRunActivity({ channelId, activityId, accountIds, onlyPending });
        }
        if (name === 'configure_activity_schedule') {
            const channelId = String(args.channelId || '').trim();
            const activityId = String(args.activityId || '').trim();
            const cronExpr = String(args.cron || '').trim();
            if (!isChannelId(channelId))
                return { error: `未知专区: ${channelId}` };
            const pod = deps.registry[channelId];
            const actSpec = pod.meta.activities.find((a) => a.id === activityId);
            if (!actSpec)
                return { error: `专区 ${pod.meta.name} 不支持活动 ${activityId}` };
            if (!cron.validate(cronExpr))
                return { error: `无效的 Cron 表达式: ${cronExpr}` };
            const windowStart = typeof args.windowStart === 'string' ? args.windowStart.trim() : '';
            const windowEnd = typeof args.windowEnd === 'string' ? args.windowEnd.trim() : '';
            if (!isValidWindowBoundaryInput(windowStart) || !isValidWindowBoundaryInput(windowEnd)) {
                return { error: '生效起止时间格式无效，需为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm' };
            }
            if (!allowAutoExecute) {
                const action = {
                    actionId: `sch_${crypto.randomBytes(5).toString('hex')}`,
                    type: 'configure_schedule',
                    channelId,
                    channelName: pod.meta.name,
                    activityId,
                    activityName: actSpec.name,
                    cron: cronExpr,
                    enabled: args.enabled !== false,
                    label: typeof args.label === 'string' ? args.label.trim().slice(0, 60) : '',
                    windowStart,
                    windowEnd,
                };
                pendingActions.push(action);
                return {
                    queuedForConfirmation: true,
                    action,
                    note: '已生成定时任务配置卡片，等待用户在界面点击「确认保存定时任务」。',
                };
            }
            return executeScheduleSave({
                channelId,
                activityId,
                cron: cronExpr,
                enabled: args.enabled !== false,
                label: args.label,
                windowStart,
                windowEnd,
            });
        }
        if (name === 'optimize_all_routes' || name === 'deduplicate_logs' || name === 'clear_cooldowns' || name === 'clear_sticky_sessions') {
            const opLabels = {
                optimize_all_routes: '一键优化全部全局路由优先级',
                deduplicate_logs: '清理 30 秒滑窗重复 429/503 日志',
                clear_cooldowns: args.channelId ? `清除专区 ${args.channelId} 活跃冷却` : '清除全部专区活跃冷却',
                clear_sticky_sessions: '清空全局路由会话粘性缓存',
            };
            const opParams = {
                op: name,
                channelId: typeof args.channelId === 'string' && isChannelId(args.channelId.trim()) ? args.channelId.trim() : undefined,
                windowMs: Number(args.windowMs) > 0 ? Number(args.windowMs) : 30_000,
                reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 140) : '',
            };
            if (!allowAutoExecute) {
                const action = {
                    actionId: `ops_${crypto.randomBytes(5).toString('hex')}`,
                    type: 'ops_action',
                    op: name,
                    label: opLabels[name],
                    ...opParams,
                };
                pendingActions.push(action);
                return {
                    queuedForConfirmation: true,
                    action,
                    note: `已生成运维操作确认卡片（${opLabels[name]}），等待用户在界面点击确认执行。`,
                };
            }
            return executeOpsAction(opParams);
        }
        return { error: `未知工具: ${name}` };
    };

    const executeOpsAction = (params) => {
        const op = String(params?.op || '').trim();
        if (op === 'optimize_all_routes') {
            const routes = deps.routerRepo?.listAll?.() ?? [];
            const now = Date.now();
            let updatedRoutes = 0;
            for (const route of routes) {
                if (!Array.isArray(route.targets) || route.targets.length <= 1) continue;
                const scored = route.targets.map((t, idx) => {
                    const accs = deps.accountRepo.listByChannel(t.channelId).filter((a) => a.enabled && (!t.accountId || a.id === t.accountId));
                    const healthy = accs.filter((a) => !deps.cooldownRepo?.isBlocked?.(a.id, t.upstreamModel, now) && !deps.cooldownRepo?.isIn429Sink?.(a.id, t.upstreamModel, now));
                    const tierInfo = deps.router?.classifyTargetCostTier?.(t) || { tier: 3, cost: 100 };
                    const rankScore = (t.enabled ? 1000 : 0) + (healthy.length > 0 ? 500 : 0) - tierInfo.tier * 60 + Math.min(40, healthy.length * 4);
                    return { t, idx, rankScore };
                });
                scored.sort((a, b) => (b.rankScore - a.rankScore) || (a.idx - b.idx));
                const nextTargets = scored.map((s, i) => ({ ...s.t, priority: i + 1 }));
                const changed = nextTargets.some((nt, i) => nt.channelId !== route.targets[i]?.channelId || nt.upstreamModel !== route.targets[i]?.upstreamModel || nt.priority !== route.targets[i]?.priority);
                if (changed) {
                    deps.routerRepo.update(route.id, { targets: nextTargets });
                    deps.router?.clearStickyForRoute?.(route);
                    updatedRoutes++;
                }
            }
            return { ok: true, op, totalRoutes: routes.length, updatedRoutes };
        }
        if (op === 'deduplicate_logs') {
            const windowMs = Math.max(5_000, Math.min(300_000, Number(params?.windowMs || 30_000)));
            const res = deps.statsRepo?.deduplicateBlockedLogs?.(windowMs) ?? { deleted: 0, groups: 0 };
            return { ok: true, op, windowMs, ...res };
        }
        if (op === 'clear_cooldowns') {
            const cid = params?.channelId && isChannelId(String(params.channelId).trim()) ? String(params.channelId).trim() : null;
            const cids = cid ? [cid] : CHANNEL_IDS;
            let clearedAccounts = 0;
            for (const ch of cids) {
                for (const acc of deps.accountRepo.listByChannel(ch)) {
                    const n = deps.cooldownRepo?.clearAccountCooldowns?.(acc.id) ?? 0;
                    if (n > 0) clearedAccounts++;
                }
            }
            return { ok: true, op, channelId: cid || 'all', clearedAccounts };
        }
        if (op === 'clear_sticky_sessions') {
            const before = deps.router?.getRuntimeSnapshot?.()?.activeStickySessions ?? 0;
            deps.router?.clearStickySessions?.();
            return { ok: true, op, clearedSessions: before };
        }
        throw new Error(`不支持的运维操作: ${op}`);
    };

    app.get('/api/assistant/models', async () => {
        return {
            models: listAssistantModels(deps),
            tools: ASSISTANT_TOOLS.map((t) => ({ name: t.function.name, description: t.function.description })),
        };
    });

    app.post('/api/assistant/execute-action', async (req, reply) => {
        const body = req.body || {};
        try {
            if (body.type === 'configure_schedule') {
                return executeScheduleSave(body);
            }
            if (body.type === 'run_activity') {
                return await executeRunActivity(body);
            }
            if (body.type === 'ops_action') {
                return executeOpsAction(body);
            }
            return reply.code(400).send({ error: `不支持的操作类型: ${body.type}` });
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '执行操作失败' });
        }
    });

    app.post('/api/assistant/chat', async (req, reply) => {
        const body = req.body || {};
        const model = String(body.model || '').trim();
        const channelId = body.channelId && isChannelId(String(body.channelId).trim()) ? String(body.channelId).trim() : undefined;
        const allowAutoExecute = Boolean(body.allowAutoExecute);
        const maxSteps = Math.min(6, Math.max(1, Number(body.maxSteps || 5)));
        if (!model) {
            return reply.code(400).send({ error: '请先选择用于对话的模型' });
        }
        const rawMessages = Array.isArray(body.messages) ? body.messages : [];
        const userHistory = rawMessages
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
            .slice(-20)
            .map((m) => ({ role: m.role, content: m.content.trim() }));
        if (userHistory.length === 0) {
            return reply.code(400).send({ error: '对话消息不能为空' });
        }

        const convo = [
            { role: 'system', content: buildSystemPrompt(allowAutoExecute) },
            ...userHistory,
        ];
        const toolTrace = [];
        const pendingActions = [];
        let useNativeTools = true;
        let finalReply = '';
        let totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

        const invokeModel = async (messages, includeTools) => {
            const headers = { 'content-type': 'application/json' };
            if (req.headers.authorization)
                headers.authorization = req.headers.authorization;
            if (req.headers.cookie)
                headers.cookie = req.headers.cookie;
            const payload = {
                model,
                ...(channelId ? { channelId } : {}),
                protocol: 'openai',
                stream: false,
                temperature: 0.2,
                max_tokens: 4096,
                messages,
                ...(includeTools ? { tools: ASSISTANT_TOOLS, tool_choice: 'auto' } : {}),
            };
            const res = await app.inject({
                method: 'POST',
                url: '/api/test-model',
                headers,
                payload,
            });
            let data = null;
            try {
                data = res.json();
            }
            catch {
                data = { rawText: res.body };
            }
            return { statusCode: res.statusCode, data };
        };

        for (let step = 0; step < maxSteps; step++) {
            let resp = await invokeModel(convo, useNativeTools);
            if (resp.statusCode >= 400 && useNativeTools) {
                const errText = JSON.stringify(resp.data || '');
                if (/tool|function|unsupported|invalid_request|bad_request|400|422/i.test(errText)) {
                    useNativeTools = false;
                    resp = await invokeModel(convo, false);
                }
            }
            if (resp.statusCode >= 400) {
                const errMsg = resp.data?.error?.message || (typeof resp.data?.error === 'string' ? resp.data.error : '') || resp.data?.message || `模型调用失败 (HTTP ${resp.statusCode})`;
                return reply.code(resp.statusCode >= 500 ? 502 : resp.statusCode).send({
                    error: errMsg,
                    toolTrace,
                    pendingActions,
                });
            }
            const usage = resp.data?.usage || {};
            totalUsage.prompt_tokens += Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
            totalUsage.completion_tokens += Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
            totalUsage.total_tokens = totalUsage.prompt_tokens + totalUsage.completion_tokens;

            const choice = resp.data?.choices?.[0];
            const msg = choice?.message || {};
            const contentText = typeof msg.content === 'string'
                ? msg.content
                : Array.isArray(msg.content)
                    ? msg.content.map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : ''))).join('')
                    : '';
            const nativeCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

            if (nativeCalls.length > 0) {
                convo.push({
                    role: 'assistant',
                    content: contentText || null,
                    tool_calls: nativeCalls,
                });
                for (const tc of nativeCalls) {
                    const fnName = String(tc?.function?.name || '').trim();
                    let parsedArgs = {};
                    try {
                        parsedArgs = typeof tc?.function?.arguments === 'string' && tc.function.arguments.trim()
                            ? JSON.parse(tc.function.arguments)
                            : (tc?.function?.arguments && typeof tc.function.arguments === 'object' ? tc.function.arguments : {});
                    }
                    catch {
                        parsedArgs = {};
                    }
                    const startedAt = Date.now();
                    let result;
                    try {
                        result = await runTool(fnName, parsedArgs, { allowAutoExecute, pendingActions });
                    }
                    catch (err) {
                        result = { error: err?.message || String(err) };
                    }
                    const durationMs = Date.now() - startedAt;
                    toolTrace.push({
                        name: fnName,
                        arguments: parsedArgs,
                        durationMs,
                        ok: !result?.error,
                        result,
                    });
                    convo.push({
                        role: 'tool',
                        tool_call_id: tc.id || `call_${crypto.randomBytes(4).toString('hex')}`,
                        name: fnName,
                        content: JSON.stringify(result).slice(0, 14000),
                    });
                }
                continue;
            }

            const fallbackCalls = parseFallbackToolCalls(contentText);
            if (fallbackCalls.length > 0 && step < maxSteps - 1) {
                convo.push({ role: 'assistant', content: contentText });
                const resultBlocks = [];
                for (const fc of fallbackCalls) {
                    const startedAt = Date.now();
                    let result;
                    try {
                        result = await runTool(fc.name, fc.arguments, { allowAutoExecute, pendingActions });
                    }
                    catch (err) {
                        result = { error: err?.message || String(err) };
                    }
                    const durationMs = Date.now() - startedAt;
                    toolTrace.push({
                        name: fc.name,
                        arguments: fc.arguments,
                        durationMs,
                        ok: !result?.error,
                        result,
                    });
                    resultBlocks.push(`工具 ${fc.name} 返回结果：\n${JSON.stringify(result).slice(0, 10000)}`);
                }
                convo.push({
                    role: 'user',
                    content: `[系统回传工具执行结果，请基于真实结果继续整理回复，不要重复调用已完成工具]\n\n${resultBlocks.join('\n\n')}`,
                });
                continue;
            }

            finalReply = stripFallbackToolBlocks(contentText) || '已完成检查。';
            break;
        }

        if (!finalReply && toolTrace.length > 0) {
            const summaryResp = await invokeModel(convo, false);
            if (summaryResp.statusCode < 400) {
                const su = summaryResp.data?.usage || {};
                totalUsage.prompt_tokens += Number(su.prompt_tokens ?? su.input_tokens ?? 0);
                totalUsage.completion_tokens += Number(su.completion_tokens ?? su.output_tokens ?? 0);
                totalUsage.total_tokens = totalUsage.prompt_tokens + totalUsage.completion_tokens;
                const sMsg = summaryResp.data?.choices?.[0]?.message || {};
                const sText = typeof sMsg.content === 'string'
                    ? sMsg.content
                    : Array.isArray(sMsg.content)
                        ? sMsg.content.map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : ''))).join('')
                        : '';
                finalReply = stripFallbackToolBlocks(sText);
            }
        }
        if (!finalReply) {
            finalReply = '已完成多轮工具巡检，请查看上方工具调用明细与待确认操作。';
        }

        return {
            ok: true,
            model,
            channelId: channelId || null,
            reply: finalReply,
            toolTrace,
            pendingActions,
            usage: totalUsage,
        };
    });
}
