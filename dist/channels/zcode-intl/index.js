import { applyZCodeEndpointMapping, buildZCodeCodingHeaders, buildZCodeStartPlanRequest, classifyZCodeUpstreamError, getEffectiveZCodeAppVersion, getZCodeUpstreamCooldownMs, isGlm53Model, isGlmThinkingRequiredModel, normalizeGlmReasoningEffort, ZCODE_APP_VERSION, ZCODE_REGIONS, } from '../zcode-shared/disguise.js';
import { ZCodeActivityRunner } from '../zcode-shared/claims.js';
import { zcodeCaptchaPool } from '../zcode-shared/captcha-pool.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
function formatOwnedPlanDetail(p) {
    const rawEnd = p.ends_at ?? p.endsAt;
    if (typeof rawEnd === 'number' && rawEnd > 0) {
        const ms = rawEnd < 1e12 ? rawEnd * 1000 : rawEnd;
        return `到期 ${new Date(ms).toLocaleString('zh-CN', { hour12: false })}`;
    }
    if (typeof rawEnd === 'string' && rawEnd.trim()) {
        return `到期 ${rawEnd.trim().slice(0, 16)}`;
    }
    return p.status ? `状态: ${String(p.status)}` : '生效中';
}
export function createZCodeIntlChannel(transport) {
    const runner = new ZCodeActivityRunner(transport, 'intl');
    return {
        meta: {
            id: 'zcode-intl',
            name: 'ZCode 国际版',
            shortName: 'ZCode 国际',
            region: 'intl',
            badge: 'zcode.z.ai',
            description: 'ZCode / Z.AI 国际版独立专区：Start Plan / 每日领取、每周领取、阿里云验证码池、自动换取 api.z.ai coding_key、动态端点映射与双通道 1:1 伪装',
            defaultEndpoint: ZCODE_REGIONS.intl.openaiBase,
            defaultMaxConcurrency: 1,
            defaultCheckinCron: '5,35 10,19,20 * * *',
            defaultClaimCron: '5,35 10,19,20 * * *',
            loginModes: [
                { id: 'poll', label: '国际版网页 CLI 轮询登录（走代理）', description: 'Linux 后端走所选代理调 zcode.z.ai/oauth/cli/init（自动补 redirect_uri 中转页）并经 /api/auth/z/login 换取 coding_key + JWT' },
                { id: 'token', label: '手动填写 API Key / JWT', description: '录入 api.z.ai API Key 与 zcode.z.ai JWT' },
            ],
            authFields: [
                { key: 'apiKey', label: 'API Key (api.z.ai)', type: 'password', required: false },
                { key: 'jwt', label: 'JWT Token (zcode.z.ai)', type: 'password', required: false },
                {
                    key: 'zcodePlan',
                    label: '默认对话通道',
                    type: 'select',
                    default: 'coding-plan',
                    options: [
                        { label: '编码套餐 (coding-plan / api.z.ai)', value: 'coding-plan' },
                        { label: '活动套餐 (start-plan / Anthropic)', value: 'start-plan' },
                    ],
                },
            ],
            activities: [
                {
                    id: 'daily_claim',
                    name: '每日签到领礼包（国际站日活 + 免费 / 活动 / 周末礼包）',
                    description: '一站式执行：先上报国际站设备日活，再探测并自动领取免费体验、营销弹窗与已开窗周末礼包，领完自动核对额度（遇 3007 自动落盘待领池）',
                    category: 'claim',
                    supportsBatch: true,
                    parameters: [
                        { key: 'planId', label: '指定套餐 ID（可选，活动开窗时自动探测）', type: 'text' },
                        { key: 'appVersion', label: '客户端版本号（可选，留空自动拉取最新官方版如 4.2.4）', type: 'text' },
                        { key: 'captchaVerifyParam', label: '验证码参数（可选，遇 3007 弹窗自动填充）', type: 'text' },
                        { key: 'captchaRegion', label: '验证码区域（可选，留空自动按上游配置）', type: 'text' },
                    ],
                },
                {
                    id: 'weekly_claim',
                    name: '每周领取（国际站周活动套餐）',
                    description: '探测并领取国际站每周/活动编码套餐（支持手动指定 planId 及验证码自动弹窗）',
                    category: 'claim',
                    supportsBatch: true,
                    parameters: [
                        { key: 'planId', label: '指定套餐 ID（可选）', type: 'text' },
                        { key: 'appVersion', label: '客户端版本号（可选，留空自动拉取最新官方版如 4.2.4）', type: 'text' },
                        { key: 'captchaVerifyParam', label: '验证码参数（可选，遇 3007 弹窗自动填充）', type: 'text' },
                        { key: 'captchaRegion', label: '验证码区域（可选，留空自动按上游配置）', type: 'text' },
                    ],
                },
                { id: 'get_balance', name: '查询国际站额度与到期时间', description: '查询 zcode.z.ai 实时额度桶/生效套餐与 api.z.ai 配额（同步至 FEFO 路由）', category: 'quota', supportsBatch: true },
                {
                    id: 'preview_plans',
                    name: '探测国际站可领取套餐',
                    description: '按最新官方客户端版本探测 billing/preview、marketing/touch 可领活动与已拥有套餐',
                    category: 'quota',
                    supportsBatch: true,
                    parameters: [
                        { key: 'appVersion', label: '客户端版本号（可选，留空自动拉取最新官方版）', type: 'text' },
                    ],
                },
                { id: 'report_activation', name: '国际站设备日活上报（已合入主签到）', description: '向 zcode.z.ai 上报 app_launch + app_daily_active（已随「每日签到领礼包」自动执行）', category: 'checkin', supportsBatch: true },
                { id: 'rewards_summary', name: '查询国际站奖励中心与邀请任务', description: '查询 ZCode 4.2.4 奖励中心（/api/v1/incentive/referral/summary 与奖励记录）', category: 'quota', supportsBatch: false },
                { id: 'get_captcha_config', name: '获取国际站验证码配置', description: '拉取阿里云验证码场景参数并同步验证码池状态', category: 'maintenance', supportsBatch: false },
            ],
            defaultModels: [
                { modelId: 'glm-5.4', upstreamId: 'glm-5.4', displayName: 'GLM-5.4 (ZCode Intl)', aliases: ['zcode-intl/glm-5.4', 'GLM-5.4'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, canDisableThinking: false, maxInputTokens: 1000000, maxOutputTokens: 128000, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max' } },
                { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (ZCode Intl)', aliases: ['zcode-intl/glm-5.3', 'GLM-5.3'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, canDisableThinking: false, maxInputTokens: 1000000, maxOutputTokens: 128000, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max' } },
                { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash (ZCode Intl)', aliases: ['GLM-5.3-Flash'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, canDisableThinking: false, maxInputTokens: 1000000, maxOutputTokens: 128000, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max' } },
                { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2 (ZCode Intl)', aliases: ['zcode-intl/glm-5.2', 'GLM-5.2'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, canDisableThinking: true, maxInputTokens: 1000000, maxOutputTokens: 128000, reasoningEfforts: ['disabled', 'high', 'max'], defaultEffort: 'high' } },
                { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: 'GLM-5.1 (ZCode Intl)', aliases: ['zcode-intl/glm-5.1'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, canDisableThinking: true, maxInputTokens: 200000, maxOutputTokens: 64000, reasoningEfforts: ['disabled', 'enabled'], defaultEffort: 'enabled' } },
                { modelId: 'glm-5-turbo', upstreamId: 'glm-5-turbo', displayName: 'GLM-5-Turbo (ZCode Intl)', aliases: ['GLM-5-Turbo'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, canDisableThinking: true, maxInputTokens: 200000, maxOutputTokens: 64000, reasoningEfforts: ['disabled', 'enabled'], defaultEffort: 'enabled' } },
            ],
        },
        prepareChatRequest(account, req) {
            const plan = String(account.credentials.zcodePlan || account.credentials.zcode_plan || 'coding-plan');
            if (plan === 'start-plan') {
                const { headers, payload } = buildZCodeStartPlanRequest({ ...req.body, model: req.upstreamModel, stream: true }, account, 'intl', req.clientHeaders?.['anthropic-beta'], req.clientHeaders?.['x-session-id']);
                return {
                    url: applyZCodeEndpointMapping('intl', ZCODE_REGIONS.intl.messagesUrl),
                    method: 'POST',
                    headers,
                    body: payload,
                    disguiseReport: `ZCode/${getEffectiveZCodeAppVersion()} Intl start-plan (zai-api 3-block + 3-bp cache + ai-sdk)`,
                    upstreamProtocol: 'anthropic-messages',
                    forceUpstreamStream: true,
                };
            }
            const headers = buildZCodeCodingHeaders(account, {
                isIntl: true,
                requestId: req.clientHeaders?.['x-request-id'],
                sessionId: req.clientHeaders?.['x-session-id'],
                traceId: req.clientHeaders?.['x-zcode-trace-id'],
                queryId: req.clientHeaders?.['x-query-id'],
            });
            const body = { ...req.body, model: req.upstreamModel, stream: req.stream };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management']) {
                delete body[drop];
            }
            if (Array.isArray(body.messages)) {
                const roleFixed = body.messages.map((m) => m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m);
                body.messages = sanitizeToolHistory(roleFixed).messages;
            }
            if (body.reasoning && typeof body.reasoning === 'object') {
                const eff = body.reasoning.effort;
                if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
                    body.reasoning_effort = eff.trim();
                }
                delete body.reasoning;
            }
            const rawEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim().toLowerCase() : '';
            const lowerModel = req.upstreamModel.trim().toLowerCase();
            const isThinkingReq = isGlmThinkingRequiredModel(lowerModel);
            const isGlm52OrReq = isThinkingReq ||
                (lowerModel.includes('glm-5.2') && !lowerModel.includes('glm-5.20') && !lowerModel.includes('glm-5.25'));
            if (!rawEffort || rawEffort === 'auto' || rawEffort === 'default') {
                delete body.reasoning_effort;
            }
            else if (!isGlm52OrReq && ['none', 'off', 'disabled'].includes(rawEffort)) {
                body.thinking = { type: 'disabled' };
                delete body.reasoning_effort;
            }
            else {
                const normalizedEffort = normalizeGlmReasoningEffort(req.upstreamModel, rawEffort || undefined);
                if (normalizedEffort) {
                    body.reasoning_effort = normalizedEffort;
                    delete body.thinking;
                }
                else if (isThinkingReq && Number(body.max_tokens ?? 8192) < 1024) {
                    body.reasoning_effort = 'low';
                    delete body.thinking;
                }
            }
            if (isThinkingReq && !body.reasoning_effort && Number(body.max_tokens ?? 8192) < 1024) {
                body.reasoning_effort = 'low';
                delete body.thinking;
            }
            if (req.stream) {
                body.stream_options = {
                    ...(typeof body.stream_options === 'object' && body.stream_options ? body.stream_options : {}),
                    include_usage: true,
                };
            }
            else {
                delete body.stream_options;
            }
            return {
                url: applyZCodeEndpointMapping('intl', `${ZCODE_REGIONS.intl.openaiBase}/chat/completions`),
                method: 'POST',
                headers,
                body,
                disguiseReport: `ZCode/${getEffectiveZCodeAppVersion()} Intl coding-plan 原生伪装`,
            };
        },
        classifyUpstreamError(status, body) {
            return classifyZCodeUpstreamError('intl', status, body);
        },
        getUpstreamCooldownMs: getZCodeUpstreamCooldownMs,
        async executeActivity(activityId, account, params = {}) {
            const appVersion = typeof params.appVersion === 'string' && params.appVersion.trim() ? params.appVersion.trim() : undefined;
            if (activityId === 'daily_claim') {
                return runner.claimPlan(account, {
                    periodFilter: 'daily',
                    planId: typeof params.planId === 'string' ? params.planId : undefined,
                    campaignId: typeof params.campaignId === 'string' ? params.campaignId : undefined,
                    captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
                    captchaRegion: typeof params.captchaRegion === 'string' && params.captchaRegion.trim() ? params.captchaRegion : undefined,
                    appVersion,
                });
            }
            if (activityId === 'weekly_claim') {
                return runner.claimPlan(account, {
                    periodFilter: 'weekly',
                    planId: typeof params.planId === 'string' ? params.planId : undefined,
                    campaignId: typeof params.campaignId === 'string' ? params.campaignId : undefined,
                    captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
                    captchaRegion: typeof params.captchaRegion === 'string' && params.captchaRegion.trim() ? params.captchaRegion : undefined,
                    appVersion,
                });
            }
            if (activityId === 'rewards_summary') {
                return runner.fetchRewardsSummary(account);
            }
            if (activityId === 'get_balance') {
                return runner.fetchBalance(account);
            }
            if (activityId === 'preview_plans') {
                const res = await runner.previewPlans(account, { appVersion });
                if (res.error)
                    return { success: false, message: res.error };
                if (res.notDeployed)
                    return { success: true, message: `当前暂无活动套餐开窗（ZCode/${res.appVersion || getEffectiveZCodeAppVersion()}，上游返回 404）`, data: { ...res, items: [] } };
                const items = [
                    ...res.ownedPlans.map((p) => ({
                        name: String(p.name || p.plan_name || p.plan_id || 'Owned Plan'),
                        passed: true,
                        status: '已拥有',
                        detail: formatOwnedPlanDetail(p),
                    })),
                    ...res.plans.map((p) => ({
                        name: p.name || p.planId,
                        passed: false,
                        status: '可领取',
                        detail: `${p.period === 'weekly' ? '周套餐' : p.period === 'daily' ? '日/体验套餐' : '活动套餐'} (${p.planId})${p.description ? ` · ${p.description}` : ''}`,
                    })),
                ];
                return {
                    success: true,
                    message: res.plans.length > 0
                        ? `国际站探测到 ${res.plans.length} 个可领套餐，已拥有 ${res.ownedPlans.length} 个套餐（ZCode/${res.appVersion || getEffectiveZCodeAppVersion()}）`
                        : `国际站上游当前未投放可领活动套餐（ZCode/${res.appVersion || getEffectiveZCodeAppVersion()}，已拥有 ${res.ownedPlans.length} 个套餐）`,
                    data: { ...res, items },
                };
            }
            if (activityId === 'report_activation') {
                const res = await runner.reportActivation(account);
                return { success: res.ok, message: res.ok ? '国际站设备日活上报成功' : `上报失败: ${res.error}` };
            }
            if (activityId === 'get_captcha_config') {
                return runner.getCaptchaConfig(account);
            }
            return { success: false, message: `ZCode 国际版不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const res = await runner.previewPlans(account);
            const now = Date.now();
            if (res.error) {
                return {
                    daily_claim: { activityId: 'daily_claim', status: 'error', label: '探测失败', detail: res.error, checkedAt: now },
                    weekly_claim: { activityId: 'weekly_claim', status: 'error', label: '探测失败', detail: res.error, checkedAt: now },
                };
            }
            if (res.notDeployed) {
                return {
                    daily_claim: { activityId: 'daily_claim', status: 'ineligible', label: '暂未开窗', detail: '国际站当前未开放活动套餐', checkedAt: now },
                    weekly_claim: { activityId: 'weekly_claim', status: 'ineligible', label: '暂未开窗', detail: '国际站当前未开放活动套餐', checkedAt: now },
                };
            }
            const dailyPlans = res.plans.filter((p) => p.period === 'daily' || p.period === 'other' || !p.period);
            const weeklyPlans = res.plans.filter((p) => p.period === 'weekly' || p.source === 'marketing_touch');
            const items = [
                ...res.ownedPlans.map((p) => ({
                    name: String(p.name || p.plan_name || p.plan_id || 'Owned Plan'),
                    passed: true,
                    status: '已拥有',
                    detail: formatOwnedPlanDetail(p),
                })),
                ...res.plans.map((p) => ({
                    name: p.name || p.planId,
                    passed: false,
                    status: '可领取',
                    detail: p.description ? `${p.planId} · ${p.description}` : p.planId,
                })),
            ];
            return {
                daily_claim: dailyPlans.length > 0
                    ? {
                        activityId: 'daily_claim',
                        status: 'claimable',
                        label: `可领 ${dailyPlans.length} 个日/体验套餐`,
                        detail: dailyPlans.map((p) => p.name || p.planId).join('、'),
                        items,
                        checkedAt: now,
                    }
                    : {
                        activityId: 'daily_claim',
                        status: res.ownedPlans.length > 0 ? 'completed' : 'ineligible',
                        label: res.ownedPlans.length > 0 ? `已拥有(${res.ownedPlans.length})` : '无可领套餐',
                        detail: `当前无可领每日套餐（已拥有 ${res.ownedPlans.length} 个）`,
                        items,
                        checkedAt: now,
                    },
                weekly_claim: weeklyPlans.length > 0
                    ? {
                        activityId: 'weekly_claim',
                        status: 'claimable',
                        label: `可领 ${weeklyPlans.length} 个周套餐`,
                        detail: weeklyPlans.map((p) => p.name || p.planId).join('、'),
                        items,
                        checkedAt: now,
                    }
                    : {
                        activityId: 'weekly_claim',
                        status: 'ineligible',
                        label: '无可领周套餐',
                        detail: `当前无可领每周套餐（已拥有 ${res.ownedPlans.length} 个）`,
                        items,
                        checkedAt: now,
                    },
            };
        },
        async syncModels(account) {
            const { models } = await runner.syncAgentConfigs(account);
            return models;
        },
    };
}
