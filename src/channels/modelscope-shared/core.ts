import type { ChannelActivityResult, ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';

export const MODELSCOPE_SITES = {
  cn: {
    id: 'modelscope-cn' as const,
    name: 'ModelScope 国内版',
    shortName: '魔搭国内',
    badge: 'modelscope.cn',
    webOrigin: 'https://modelscope.cn',
    inferenceBase: 'https://api-inference.modelscope.cn/v1',
    defaultModels: [
      { modelId: 'deepseek-ai/DeepSeek-V3.2', upstreamId: 'deepseek-ai/DeepSeek-V3.2', displayName: 'DeepSeek V3.2 (魔搭国内)', aliases: ['deepseek-v3.2', 'deepseek-v4.1-flash'] },
      { modelId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', upstreamId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', displayName: 'Qwen3 Coder 480B (魔搭国内)', aliases: ['qwen3-coder'] },
      { modelId: 'Qwen/Qwen-Image', upstreamId: 'Qwen/Qwen-Image', displayName: 'Qwen Image 生图 (魔搭国内)', aliases: ['qwen-image'], capabilities: { image: true } },
    ],
  },
  intl: {
    id: 'modelscope-intl' as const,
    name: 'ModelScope 国际版',
    shortName: '魔搭国际',
    badge: 'modelscope.ai',
    webOrigin: 'https://modelscope.ai',
    inferenceBase: 'https://api-inference.modelscope.ai/v1',
    defaultModels: [
      { modelId: 'deepseek-ai/DeepSeek-V3.2', upstreamId: 'deepseek-ai/DeepSeek-V3.2', displayName: 'DeepSeek V3.2 (ModelScope Intl)', aliases: ['deepseek-v3.2-intl'] },
      { modelId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', upstreamId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', displayName: 'Qwen3 Coder 480B (ModelScope Intl)', aliases: [] },
      { modelId: 'Qwen/Qwen-Image', upstreamId: 'Qwen/Qwen-Image', displayName: 'Qwen Image (ModelScope Intl)', aliases: [], capabilities: { image: true } },
    ],
  },
};

export function createModelScopeChannel(
  transport: AccountTransport,
  region: 'cn' | 'intl'
): ChannelPod {
  const site = MODELSCOPE_SITES[region];

  return {
    meta: {
      id: site.id,
      name: site.name,
      shortName: site.shortName,
      region,
      badge: site.badge,
      description: `${site.name} (${site.badge}) 独立专区：一枚 ms- 令牌走绑定代理探活提取 HavanaId、每日魔粒签到、魔粒余额查询及对话/生图反代`,
      defaultEndpoint: site.inferenceBase,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: region === 'cn' ? '25 9 * * *' : '30 9 * * *',
      defaultClaimCron: region === 'cn' ? '30 9 * * *' : '35 9 * * *',
      loginModes: [
        { id: 'token', label: 'ms- 令牌走代理探活入库（支持批量）', description: `输入 ${site.badge} 的 ms- 令牌，Linux 后端走所选代理自动探活提取 HavanaId 与魔粒余额` },
      ],
      authFields: [
        { key: 'accessToken', label: 'ModelScope Token (ms-...)', type: 'password', required: true, placeholder: 'ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' },
        { key: 'userId', label: 'HavanaId (探活自动获取，可留空)', type: 'text', required: false },
      ],
      activities: [
        { id: 'checkin', name: '每日魔粒签到', description: `向 ${site.badge} 发起每日签到领取魔粒`, category: 'checkin', supportsBatch: true },
        { id: 'probe_balance', name: '令牌探活与魔粒余额查询', description: `校验 ms- 令牌有效性并读取当前魔粒余额与 HavanaId`, category: 'quota', supportsBatch: true },
      ],
      defaultModels: site.defaultModels,
    },

    prepareChatRequest(account, req) {
      const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
      const base = String(account.credentials.endpoint || site.inferenceBase).replace(/\/+$/, '');
      const pathSuffix =
        req.protocol === 'images'
          ? '/images/generations'
          : req.protocol === 'images-edits'
          ? '/images/edits'
          : '/chat/completions';
      const isImg = req.protocol === 'images' || req.protocol === 'images-edits';
      return {
        url: `${base}${pathSuffix}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: !isImg && req.stream ? 'text/event-stream' : 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'OpenAI/JS 4.77.0 ModelScope-SDK/1.23.0',
          Origin: site.webOrigin,
          Referer: `${site.webOrigin}/`,
        },
        body: isImg
          ? { ...req.body, model: req.upstreamModel }
          : { ...req.body, model: req.upstreamModel, stream: req.stream },
        disguiseReport: `${site.name} SDK 原生伪装 (${site.badge})`,
        upstreamProtocol: 'openai-chat',
      };
    },

    classifyUpstreamError(status) {
      if (status === 429) return 'quota_limited';
      if (status === 401 || status === 403) return 'token_expired';
      return 'fatal';
    },

    async executeActivity(activityId, account): Promise<ChannelActivityResult> {
      const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
      if (!token) return { success: false, message: '账号缺少 ms- 令牌' };

      const webHeaders = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        Origin: site.webOrigin,
        Referer: `${site.webOrigin}/my/overview`,
      };

      if (activityId === 'checkin') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${site.webOrigin}/api/v1/users/checkin`,
          headers: webHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const msg = String(res.data?.Message || res.data?.message || '');
        const already = msg.includes('已签到') || msg.toLowerCase().includes('already');
        if (already) {
          return { success: true, alreadyCompleted: true, message: `${site.name}今日已签到` };
        }
        const bizFailed =
          res.data?.Success === false ||
          res.data?.success === false ||
          (res.data?.Code !== undefined && Number(res.data.Code) !== 0 && Number(res.data.Code) !== 200) ||
          (res.data?.code !== undefined && Number(res.data.code) !== 0 && Number(res.data.code) !== 200);
        if (res.status >= 200 && res.status < 300 && !bizFailed) {
          return {
            success: true,
            message: `${site.name}魔粒签到成功`,
            rewardSummary: '魔粒已到账',
            data: res.data ?? undefined,
          };
        }
        return { success: false, message: `${site.name}签到失败 (HTTP ${res.status}): ${msg || res.rawText.slice(0, 120)}` };
      }

      if (activityId === 'probe_balance') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${site.webOrigin}/api/v1/users/info`,
          headers: webHeaders,
          timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300) {
          return { success: false, message: `令牌探活失败 (HTTP ${res.status})` };
        }
        const info = res.data?.Data ?? res.data?.data ?? {};
        const points = info.MoliBalance ?? info.Points ?? info.remainCredits ?? null;
        const remainNum = points !== null ? Number(points) : null;
        return {
          success: true,
          message: `令牌有效${info.Name ? ` (${info.Name})` : ''}${remainNum !== null ? `，魔粒余额 ${remainNum}` : ''}`,
          rewardSummary: remainNum !== null ? `${remainNum} 魔粒` : '探活通过',
          quotaUpdate:
            remainNum !== null
              ? { remain: remainNum, remainKnown: true, remainCredits: remainNum, updatedAt: Date.now() }
              : undefined,
          data: { havanaId: info.HavanaId ?? info.Id, name: info.Name, moli: remainNum },
        };
      }

      return { success: false, message: `${site.name}不支持动作: ${activityId}` };
    },
  };
}
