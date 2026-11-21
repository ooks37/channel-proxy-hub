import type { ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  normalizeGlmReasoningEffort,
  ZCODE_REGIONS,
} from '../zcode-shared/disguise.js';
import { ZCodeActivityRunner } from '../zcode-shared/claims.js';

export function createZCodeIntlChannel(transport: AccountTransport): ChannelPod {
  const runner = new ZCodeActivityRunner(transport, 'intl');

  return {
    meta: {
      id: 'zcode-intl',
      name: 'ZCode 国际版',
      shortName: 'ZCode 国际',
      region: 'intl',
      badge: 'zcode.z.ai',
      description: 'ZCode / Z.AI 国际版独立专区：国际站每日签到、每日领取、每周领取、阿里云国际验证码与双通道伪装',
      defaultEndpoint: ZCODE_REGIONS.intl.openaiBase,
      defaultMaxConcurrency: 3,
      defaultCheckinCron: '1 19 * * *',
      defaultClaimCron: '6 19 * * *',
      loginModes: [
        { id: 'poll', label: '国际版网页 CLI 轮询登录（走代理）', description: 'Linux 后端走所选代理调 zcode.z.ai/oauth/cli/init（自动补 redirect_uri 中转页）并轮询换证' },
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
        { id: 'daily_checkin', name: '国际站每日签到', description: 'Z.AI 国际版专属每日签到领额度接口', category: 'checkin', supportsBatch: true },
        { id: 'daily_claim', name: '每日领取（国际站免费套餐）', description: '自动上报国际站日活并领取每日免费套餐', category: 'claim', supportsBatch: true },
        { id: 'weekly_claim', name: '每周领取（国际站周活动套餐）', description: '探测并领取国际站每周/活动编码套餐（支持国际区验证码）', category: 'claim', supportsBatch: true, parameters: [
          { key: 'planId', label: '指定套餐 ID（可选）', type: 'text' },
          { key: 'captchaVerifyParam', label: '验证码参数（可选）', type: 'text' },
          { key: 'captchaRegion', label: '验证码区域（可选）', type: 'text', default: 'ga' },
        ] },
        { id: 'preview_plans', name: '探测国际站可领取套餐', description: '查询 zcode.z.ai 可领与已拥有套餐', category: 'quota', supportsBatch: true },
        { id: 'report_activation', name: '国际站设备日活上报', description: '向 zcode.z.ai 上报 app_launch + app_daily_active', category: 'checkin', supportsBatch: true },
        { id: 'get_captcha_config', name: '获取国际站验证码配置', description: '拉取国际区阿里云验证码场景参数', category: 'maintenance', supportsBatch: false },
      ],
      defaultModels: [
        { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (ZCode Intl)', aliases: ['zcode-intl/glm-5.3'] },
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
          'intl'
        );
        return {
          url: ZCODE_REGIONS.intl.messagesUrl,
          method: 'POST',
          headers,
          body: payload,
          disguiseReport: 'ZCode Intl start-plan (zai-api Anthropic Messages + device_mid)',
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
      }
      if (req.stream) {
        body.stream_options = { ...(typeof body.stream_options === 'object' && body.stream_options ? (body.stream_options as object) : {}), include_usage: true };
      }
      return {
        url: `${ZCODE_REGIONS.intl.openaiBase}/chat/completions`,
        method: 'POST',
        headers,
        body,
        disguiseReport: 'ZCode/3.14.0 Intl coding-plan 原生伪装',
      };
    },

    classifyUpstreamError(status, body) {
      if (status === 429) return 'quota_limited';
      if (status === 401 || status === 403) return 'token_expired';
      const msg = JSON.stringify(body ?? '').toLowerCase();
      if (msg.includes('quota') || msg.includes('limit')) return 'quota_limited';
      return 'fatal';
    },

    async executeActivity(activityId, account, params = {}) {
      if (activityId === 'daily_checkin') {
        return runner.intlDailyCheckin(account);
      }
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
      if (activityId === 'preview_plans') {
        const res = await runner.previewPlans(account);
        if (res.error) return { success: false, message: res.error };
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
  };
}
