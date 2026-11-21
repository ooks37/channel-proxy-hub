import type { ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  normalizeGlmReasoningEffort,
  ZCODE_REGIONS,
} from '../zcode-shared/disguise.js';
import { ZCodeActivityRunner } from '../zcode-shared/claims.js';

export function createZCodeCnChannel(transport: AccountTransport): ChannelPod {
  const runner = new ZCodeActivityRunner(transport, 'cn');

  return {
    meta: {
      id: 'zcode-cn',
      name: 'ZCode 国内版',
      shortName: 'ZCode 国内',
      region: 'cn',
      badge: 'bigmodel.cn',
      description: 'ZCode / 智谱国内版独立专区：coding-plan / start-plan 双通道伪装、设备日活上报、每日领取、每周领取与阿里云滑块验证码',
      defaultEndpoint: ZCODE_REGIONS.cn.openaiBase,
      defaultMaxConcurrency: 3,
      defaultCheckinCron: '1 19 * * *',
      defaultClaimCron: '5 19 * * *',
      loginModes: [
        { id: 'poll', label: '国内版网页 CLI 轮询登录（走代理）', description: 'Linux 后端走所选代理调 oauth/cli/init（自动补 redirect 中转页）并云端轮询换取 apiKey + jwt' },
        { id: 'token', label: '手动填写 API Key / JWT', description: '同时支持 coding-plan API Key 与 start-plan/领套餐 JWT' },
      ],
      authFields: [
        { key: 'apiKey', label: 'API Key (coding-plan)', type: 'password', required: false, placeholder: '编码套餐 OpenAI 通道凭证' },
        { key: 'jwt', label: 'JWT Token (领套餐 / start-plan)', type: 'password', required: false, placeholder: '活动套餐领取与 Anthropic 通道凭证' },
        {
          key: 'zcodePlan',
          label: '默认对话通道',
          type: 'select',
          default: 'coding-plan',
          options: [
            { label: '编码套餐 (coding-plan / OpenAI 端点)', value: 'coding-plan' },
            { label: '活动套餐 (start-plan / Anthropic 端点)', value: 'start-plan' },
          ],
        },
      ],
      activities: [
        { id: 'daily_claim', name: '每日领取（每日 1 亿 Token / 免费套餐）', description: '自动上报设备日活并领取国内版当日免费套餐（同步当晚过期时间至 FEFO 路由）', category: 'claim', supportsBatch: true },
        { id: 'weekly_claim', name: '每周领取（周特惠/活动编码套餐）', description: '探测并领取国内版每周/限时活动套餐（支持传入阿里云滑块验证码参数）', category: 'claim', supportsBatch: true, parameters: [
          { key: 'planId', label: '指定套餐 ID（可选）', type: 'text' },
          { key: 'captchaVerifyParam', label: '阿里云验证码参数（可选）', type: 'text' },
          { key: 'captchaRegion', label: '验证码区域（可选）', type: 'text', default: 'cn' },
        ] },
        { id: 'preview_plans', name: '探测国内版可领取套餐', description: '查询 open.bigmodel.cn 可领与已拥有套餐（为空自动先激活再重探）', category: 'quota', supportsBatch: true },
        { id: 'report_activation', name: '上报设备日活', description: '向国内站上报 app_launch + app_daily_active 设备活跃事件', category: 'checkin', supportsBatch: true },
        { id: 'get_captcha_config', name: '获取阿里云验证码配置', description: '拉取国内版滑块/无痕验证码场景 ID', category: 'maintenance', supportsBatch: false },
      ],
      defaultModels: [
        { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (ZCode 国内)', aliases: ['zcode-cn/glm-5.3'] },
        { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2 (ZCode 国内)', aliases: ['zcode-cn/glm-5.2'] },
        { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: 'GLM-5.1 (ZCode 国内)', aliases: ['zcode/glm-5.1'] },
        { modelId: 'glm-5-turbo', upstreamId: 'glm-5-turbo', displayName: 'GLM-5-Turbo (ZCode 国内)', aliases: ['glm-5-turbo-1m'] },
        { modelId: 'glm-4.7', upstreamId: 'glm-4.7', displayName: 'GLM-4.7 (ZCode 国内)', aliases: [] },
        { modelId: 'glm-4.5-air', upstreamId: 'glm-4.5-air', displayName: 'GLM-4.5 Air (ZCode 国内)', aliases: [] },
      ],
    },

    prepareChatRequest(account, req) {
      const plan = String(account.credentials.zcodePlan || account.credentials.zcode_plan || 'coding-plan');
      if (plan === 'start-plan') {
        const { headers, payload } = buildZCodeStartPlanRequest(
          { ...req.body, model: req.upstreamModel, stream: true },
          account,
          'cn'
        );
        return {
          url: ZCODE_REGIONS.cn.messagesUrl,
          method: 'POST',
          headers,
          body: payload,
          disguiseReport: 'ZCode CN start-plan (Anthropic Messages + device_mid)',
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
        url: `${ZCODE_REGIONS.cn.openaiBase}/chat/completions`,
        method: 'POST',
        headers,
        body,
        disguiseReport: 'ZCode/3.14.0 CLI coding-plan 原生伪装',
      };
    },

    classifyUpstreamError(status, body) {
      if (status === 429) return 'quota_limited';
      if (status === 401 || status === 403) return 'token_expired';
      const msg = JSON.stringify(body ?? '').toLowerCase();
      if (msg.includes('quota') || msg.includes('limit') || msg.includes('1302')) return 'quota_limited';
      return 'fatal';
    },

    async executeActivity(activityId, account, params = {}) {
      if (activityId === 'daily_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'daily',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' ? params.captchaRegion : 'cn',
        });
      }
      if (activityId === 'weekly_claim') {
        return runner.claimPlan(account, {
          periodFilter: 'weekly',
          planId: typeof params.planId === 'string' ? params.planId : undefined,
          captchaVerifyParam: typeof params.captchaVerifyParam === 'string' ? params.captchaVerifyParam : undefined,
          captchaRegion: typeof params.captchaRegion === 'string' ? params.captchaRegion : 'cn',
        });
      }
      if (activityId === 'preview_plans') {
        const res = await runner.previewPlans(account);
        if (res.error) return { success: false, message: res.error };
        return {
          success: true,
          message: `探测到 ${res.plans.length} 个可领套餐，已拥有 ${res.ownedPlans.length} 个套餐`,
          data: res,
        };
      }
      if (activityId === 'report_activation') {
        const res = await runner.reportActivation(account);
        return { success: res.ok, message: res.ok ? '国内版设备日活上报成功' : `上报失败: ${res.error}` };
      }
      if (activityId === 'get_captcha_config') {
        return runner.getCaptchaConfig(account);
      }
      return { success: false, message: `ZCode 国内版不支持动作: ${activityId}` };
    },
  };
}
