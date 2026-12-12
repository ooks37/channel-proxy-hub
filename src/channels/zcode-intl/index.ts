import type { ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  applyZCodeEndpointMapping,
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  isGlm53Model,
  normalizeGlmReasoningEffort,
  ZCODE_APP_VERSION,
  ZCODE_REGIONS,
} from '../zcode-shared/disguise.js';
import { ZCodeActivityRunner } from '../zcode-shared/claims.js';
import { zcodeCaptchaPool } from '../zcode-shared/captcha-pool.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';

function formatOwnedPlanDetail(p: Record<string, any>): string {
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

export function createZCodeIntlChannel(transport: AccountTransport): ChannelPod {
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
      defaultMaxConcurrency: 3,
      defaultCheckinCron: '3 19 * * *',
      defaultClaimCron: '7 19 * * *',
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
          name: '每日领取（Start Plan / 国际站免费套餐）',
          description: '自动上报国际站日活并探测/领取 Start Plan 或每日免费套餐（支持阿里云验证码自动弹窗重试）',
          category: 'claim',
          supportsBatch: true,
          parameters: [
            { key: 'planId', label: '指定套餐 ID（可选，活动开窗时自动探测）', type: 'text' },
            { key: 'appVersion', label: '客户端版本号（可选，留空自动拉取最新官方版如 4.0.0）', type: 'text' },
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
            { key: 'appVersion', label: '客户端版本号（可选，留空自动拉取最新官方版如 4.0.0）', type: 'text' },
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
        { id: 'report_activation', name: '国际站设备日活上报', description: '向 zcode.z.ai 上报 app_launch + app_daily_active', category: 'checkin', supportsBatch: true },
        { id: 'get_captcha_config', name: '获取国际站验证码配置', description: '拉取阿里云验证码场景参数并同步验证码池状态', category: 'maintenance', supportsBatch: false },
      ],
      defaultModels: [
        { modelId: 'glm-5.4', upstreamId: 'glm-5.4', displayName: 'GLM-5.4 (ZCode Intl)', aliases: ['zcode-intl/glm-5.4'] },
        { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (ZCode Intl)', aliases: ['zcode-intl/glm-5.3'] },
        { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash (ZCode Intl)', aliases: [] },
        { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2 (ZCode Intl)', aliases: ['zcode-intl/glm-5.2'] },
        { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: 'GLM-5.1 (ZCode Intl)', aliases: ['zcode-intl/glm-5.1'] },
        { modelId: 'glm-5-turbo', upstreamId: 'glm-5-turbo', displayName: 'GLM-5-Turbo (ZCode Intl)', aliases: [] },
      ],
    },

    prepareChatRequest(account, req) {
      const plan = String(account.credentials.zcodePlan || account.credentials.zcode_plan || 'coding-plan');
      if (plan === 'start-plan') {
        const { headers, payload } = buildZCodeStartPlanRequest(
          { ...req.body, model: req.upstreamModel, stream: true },
          account,
          'intl',
          req.clientHeaders?.['anthropic-beta']
        );
        return {
          url: applyZCodeEndpointMapping('intl', ZCODE_REGIONS.intl.messagesUrl),
          method: 'POST',
          headers,
          body: payload,
          disguiseReport: `ZCode/${ZCODE_APP_VERSION} Intl start-plan (zai-api 3-block + 3-bp cache + ai-sdk)`,
          upstreamProtocol: 'anthropic-messages',
          forceUpstreamStream: true,
        };
      }

      const headers = buildZCodeCodingHeaders(account);
      const body: Record<string, unknown> = { ...req.body, model: req.upstreamModel, stream: req.stream };
      if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
      }
      delete body.max_completion_tokens;
      if (Array.isArray(body.messages)) {
        const roleFixed = (body.messages as Record<string, unknown>[]).map((m) =>
          m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m
        );
        body.messages = sanitizeToolHistory(roleFixed).messages;
      }
      if (body.reasoning && typeof body.reasoning === 'object') {
        const eff = (body.reasoning as Record<string, unknown>).effort;
        if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
          body.reasoning_effort = eff.trim();
        }
        delete body.reasoning;
      }
      const rawEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim().toLowerCase() : '';
      const lowerModel = req.upstreamModel.trim().toLowerCase();
      const isGlm52Or53 =
        isGlm53Model(lowerModel) ||
        (lowerModel.includes('glm-5.2') && !lowerModel.includes('glm-5.20') && !lowerModel.includes('glm-5.25'));
      if (!rawEffort || rawEffort === 'auto' || rawEffort === 'default') {
        delete body.reasoning_effort;
      } else if (!isGlm52Or53 && ['none', 'off', 'disabled'].includes(rawEffort)) {
        body.thinking = { type: 'disabled' };
        delete body.reasoning_effort;
      } else {
        const normalizedEffort = normalizeGlmReasoningEffort(req.upstreamModel, rawEffort || undefined);
        if (normalizedEffort) {
          body.reasoning_effort = normalizedEffort;
          delete body.thinking;
        } else if (isGlm53Model(req.upstreamModel) && Number(body.max_tokens ?? 8192) < 1024) {
          body.reasoning_effort = 'low';
          delete body.thinking;
        }
      }
      if (isGlm53Model(req.upstreamModel) && !body.reasoning_effort && Number(body.max_tokens ?? 8192) < 1024) {
        body.reasoning_effort = 'low';
        delete body.thinking;
      }
      if (req.stream) {
        body.stream_options = {
          ...(typeof body.stream_options === 'object' && body.stream_options ? (body.stream_options as object) : {}),
          include_usage: true,
        };
      }
      return {
        url: applyZCodeEndpointMapping('intl', `${ZCODE_REGIONS.intl.openaiBase}/chat/completions`),
        method: 'POST',
        headers,
        body,
        disguiseReport: `ZCode/${ZCODE_APP_VERSION} Intl coding-plan 原生伪装`,
      };
    },

    classifyUpstreamError(status, body) {
      const code = Number((body as any)?.code ?? (body as any)?.error?.code ?? 0);
      if (code === 3007) {
        zcodeCaptchaPool.noteChallenge('intl');
        return 'quota_limited';
      }
      if (status === 429 || code === 1005 || code === 1302) return 'quota_limited';
      if (status === 401 || status === 403 || code === 1006) return 'token_expired';
      const msg = JSON.stringify(body ?? '').toLowerCase();
      if (msg.includes('quota') || msg.includes('limit') || msg.includes('1302')) return 'quota_limited';
      return 'fatal';
    },

    async executeActivity(activityId, account, params = {}) {
      const appVersion = typeof params.appVersion === 'string' && params.appVersion.trim() ? params.appVersion.trim() : undefined;
      if (activityId === 'daily_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'daily',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' && params.captchaRegion.trim() ? params.captchaRegion : undefined,
          appVersion,
        });
      }
      if (activityId === 'weekly_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'weekly',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' && params.captchaRegion.trim() ? params.captchaRegion : undefined,
          appVersion,
        });
      }
      if (activityId === 'get_balance') {
        return runner.fetchBalance(account);
      }
      if (activityId === 'preview_plans') {
        const res = await runner.previewPlans(account, { appVersion });
        if (res.error) return { success: false, message: res.error };
        if (res.notDeployed) return { success: true, message: `当前暂无活动套餐开窗（ZCode/${res.appVersion || ZCODE_APP_VERSION}，上游返回 404）`, data: { ...res, items: [] } };
        const items = [
          ...res.ownedPlans.map((p: any) => ({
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
          message:
            res.plans.length > 0
              ? `国际站探测到 ${res.plans.length} 个可领套餐，已拥有 ${res.ownedPlans.length} 个套餐（ZCode/${res.appVersion || ZCODE_APP_VERSION}）`
              : `国际站上游当前未投放可领活动套餐（ZCode/${res.appVersion || ZCODE_APP_VERSION}，已拥有 ${res.ownedPlans.length} 个套餐）`,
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
      const weeklyPlans = res.plans.filter((p) => p.period === 'weekly');
      const items = [
        ...res.ownedPlans.map((p: any) => ({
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
        daily_claim:
          dailyPlans.length > 0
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
        weekly_claim:
          weeklyPlans.length > 0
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
