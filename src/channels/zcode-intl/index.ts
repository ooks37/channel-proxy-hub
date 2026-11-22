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

export function createZCodeIntlChannel(transport: AccountTransport): ChannelPod {
  const runner = new ZCodeActivityRunner(transport, 'intl');

  return {
    meta: {
      id: 'zcode-intl',
      name: 'ZCode 国际版',
      shortName: 'ZCode 国际',
      region: 'intl',
      badge: 'zcode.z.ai',
      description: 'ZCode / Z.AI 国际版独立专区：每日领取、每周领取、阿里云国际验证码池、自动换取 api.z.ai coding_key、动态端点映射与双通道 1:1 伪装',
      defaultEndpoint: ZCODE_REGIONS.intl.openaiBase,
      defaultMaxConcurrency: 3,
      defaultCheckinCron: '1 19 * * *',
      defaultClaimCron: '6 19 * * *',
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
          name: '每日领取（国际站免费套餐）',
          description: '自动上报国际站日活并领取每日免费套餐（支持阿里云国际验证码自动重试）',
          category: 'claim',
          supportsBatch: true,
          parameters: [
            { key: 'planId', label: '指定套餐 ID（可选）', type: 'text' },
            { key: 'captchaVerifyParam', label: '验证码参数（可选，遇 3007 弹窗自动填充）', type: 'text' },
            { key: 'captchaRegion', label: '验证码区域（可选）', type: 'text', default: 'ga' },
          ],
        },
        {
          id: 'weekly_claim',
          name: '每周领取（国际站周活动套餐）',
          description: '探测并领取国际站每周/活动编码套餐（支持国际区验证码）',
          category: 'claim',
          supportsBatch: true,
          parameters: [
            { key: 'planId', label: '指定套餐 ID（可选）', type: 'text' },
            { key: 'captchaVerifyParam', label: '验证码参数（可选）', type: 'text' },
            { key: 'captchaRegion', label: '验证码区域（可选）', type: 'text', default: 'ga' },
          ],
        },
        { id: 'get_balance', name: '查询国际站额度与到期时间', description: '查询 zcode.z.ai 实时额度桶与 api.z.ai 配额（同步至 FEFO 路由）', category: 'quota', supportsBatch: true },
        { id: 'preview_plans', name: '探测国际站可领取套餐', description: '查询 zcode.z.ai 可领与已拥有套餐', category: 'quota', supportsBatch: true },
        { id: 'report_activation', name: '国际站设备日活上报', description: '向 zcode.z.ai 上报 app_launch + app_daily_active', category: 'checkin', supportsBatch: true },
        { id: 'get_captcha_config', name: '获取国际站验证码配置', description: '拉取国际区阿里云验证码场景参数并同步验证码池状态', category: 'maintenance', supportsBatch: false },
      ],
      defaultModels: [
        { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (ZCode Intl)', aliases: ['zcode-intl/glm-5.3'] },
        { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash (ZCode Intl)', aliases: [] },
        { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2 (ZCode Intl)', aliases: ['zcode-intl/glm-5.2'] },
        { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: 'GLM-5.1 (ZCode Intl)', aliases: ['zcode-intl/glm-5.1'] },
        { modelId: 'glm-5-turbo', upstreamId: 'glm-5-turbo', displayName: 'GLM-5-Turbo (ZCode Intl)', aliases: [] },
        { modelId: 'glm-4.7', upstreamId: 'glm-4.7', displayName: 'GLM-4.7 (ZCode Intl)', aliases: [] },
        { modelId: 'glm-4.5-air', upstreamId: 'glm-4.5-air', displayName: 'GLM-4.5 Air (ZCode Intl)', aliases: [] },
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
          disguiseReport: `ZCode/${ZCODE_APP_VERSION} Intl start-plan (zai-api 3-block + 4-bp cache + ai-sdk)`,
          upstreamProtocol: 'anthropic-messages',
          forceUpstreamStream: true,
        };
      }

      const headers = buildZCodeCodingHeaders(account);
      const body: Record<string, unknown> = { ...req.body, model: req.upstreamModel, stream: req.stream };
      const normalizedEffort = normalizeGlmReasoningEffort(
        req.upstreamModel,
        typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined
      );
      if (normalizedEffort) {
        body.reasoning_effort = normalizedEffort;
      } else if (isGlm53Model(req.upstreamModel) && Number(body.max_tokens ?? 8192) < 1024) {
        body.reasoning_effort = 'low';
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
      const code = Number((body as any)?.code ?? 0);
      if (code === 3007) {
        zcodeCaptchaPool.noteChallenge();
        return 'quota_limited';
      }
      if (status === 429 || code === 1005 || code === 1302) return 'quota_limited';
      if (status === 401 || status === 403) return 'token_expired';
      const msg = JSON.stringify(body ?? '').toLowerCase();
      if (msg.includes('quota') || msg.includes('limit')) return 'quota_limited';
      return 'fatal';
    },

    async executeActivity(activityId, account, params = {}) {
      if (activityId === 'daily_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'daily',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' ? params.captchaRegion : 'ga',
        });
      }
      if (activityId === 'weekly_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'weekly',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' ? params.captchaRegion : 'ga',
        });
      }
      if (activityId === 'get_balance') {
        return runner.fetchBalance(account);
      }
      if (activityId === 'preview_plans') {
        const res = await runner.previewPlans(account);
        if (res.error) return { success: false, message: res.error };
        if (res.notDeployed) return { success: true, message: '当前暂无活动套餐开窗（上游返回 404）', data: res };
        return { success: true, message: `国际站探测到 ${res.plans.length} 个可领套餐`, data: res };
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

    async syncModels(account) {
      const { models } = await runner.syncAgentConfigs(account);
      return models;
    },
  };
}
