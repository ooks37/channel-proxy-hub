import type { ChannelActivityResult, ChannelPod, QuotaPackageItem } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildWorkBuddyBillingHeaders,
  buildWorkBuddyChatHeaders,
  classifyWorkBuddyError,
  getWorkBuddyToken,
  WB_INTL_ORIGIN,
} from '../workbuddy-shared/disguise.js';
import { normalizeWorkBuddyOutbound } from '../workbuddy-shared/normalize.js';

export function createWorkBuddyIntlChannel(transport: AccountTransport): ChannelPod {
  return {
    meta: {
      id: 'workbuddy-intl',
      name: 'WorkBuddy 国际版',
      shortName: 'WB 国际',
      region: 'intl',
      badge: 'workbuddy.ai',
      description: 'WorkBuddy 国际版 (workbuddy.ai) 独立专区：全链路代理隔离、国际版每日打卡、签到活动状态探测与配额汇总',
      defaultEndpoint: WB_INTL_ORIGIN,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: '10 9 * * *',
      defaultClaimCron: '15 9 * * *',
      loginModes: [
        { id: 'poll', label: '国际站网页远程登录（走代理轮询）', description: '通过所选代理调用 workbuddy.ai/v2/plugin/auth/state，浏览器授权后自动回填' },
        { id: 'token', label: '手动粘贴 Access Token', description: '录入国际版 accessToken 与 refreshToken' },
      ],
      authFields: [
        { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: 'WorkBuddy 国际版访问凭证' },
        { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
        { key: 'uid', label: '用户 UID', type: 'text', required: false },
        { key: 'domain', label: 'Domain (X-Domain)', type: 'text', required: false, default: 'www.workbuddy.ai' },
      ],
      activities: [
        { id: 'checkin', name: '国际版每日活跃打卡', description: 'POST /billing/meter/daily-checkin', category: 'checkin', supportsBatch: true },
        { id: 'get_activity_status', name: '签到活动状态探测', description: '探测国际版签到活动开启与今日完成状态', category: 'checkin', supportsBatch: true },
        { id: 'get_user_resource_summary', name: '国际版配额与到期明细', description: '拉取国际版点数与周期容量（同步至 FEFO 路由）', category: 'quota', supportsBatch: true },
      ],
      defaultModels: [
        { modelId: 'deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash (Intl)', aliases: ['deepseek-flash'] },
        { modelId: 'claude-3-7-sonnet', upstreamId: 'claude-3-7-sonnet', displayName: 'Claude 3.7 Sonnet (Intl)', aliases: [] },
        { modelId: 'claude-3-5-sonnet-20241022', upstreamId: 'claude-3-5-sonnet-20241022', displayName: 'Claude 3.5 Sonnet (Intl)', aliases: [] },
        { modelId: 'gpt-4o', upstreamId: 'gpt-4o', displayName: 'GPT-4o (Intl)', aliases: [] },
        { modelId: 'minimax-m3.1-flash', upstreamId: 'minimax-m3.1-flash', displayName: 'MiniMax M3.1 Flash (Intl)', aliases: [] },
      ],
    },

    prepareChatRequest(account, req) {
      const headers = buildWorkBuddyChatHeaders(account, 'intl');
      const { body, report } = normalizeWorkBuddyOutbound(
        { ...req.body, model: req.upstreamModel, stream: true },
        account,
        req.degraded
      );
      const base = String(account.credentials.endpoint || WB_INTL_ORIGIN).replace(/\/+$/, '');
      return {
        url: `${base}/v2/chat/completions`,
        method: 'POST',
        headers,
        body,
        disguiseReport: report || 'WorkBuddy Intl 原生伪装',
        upstreamProtocol: 'openai-chat',
        forceUpstreamStream: true,
      };
    },

    classifyUpstreamError: classifyWorkBuddyError,

    async executeActivity(activityId, account): Promise<ChannelActivityResult> {
      const token = getWorkBuddyToken(account);
      if (!token) return { success: false, message: '账号缺少 accessToken' };
      const base = String(account.credentials.endpoint || WB_INTL_ORIGIN).replace(/\/+$/, '');
      const headers = buildWorkBuddyBillingHeaders(account, 'intl');

      if (activityId === 'checkin') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${base}/billing/meter/daily-checkin`,
          headers,
          body: {},
          timeoutMs: 20_000,
        });
        const msg = String(res.data?.msg || res.data?.message || '');
        if (res.status === 409 || msg.includes('already') || msg.includes('已签到')) {
          return { success: true, alreadyCompleted: true, message: '国际版今日已打卡' };
        }
        if (res.status >= 200 && res.status < 300 && (res.data?.code === 0 || res.data?.code === undefined)) {
          return { success: true, message: '国际版每日打卡成功', rewardSummary: '打卡成功', data: res.data ?? undefined };
        }
        return { success: false, message: `国际版打卡失败 (HTTP ${res.status}): ${msg || res.rawText.slice(0, 140)}` };
      }

      if (activityId === 'get_activity_status') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${base}/billing/meter/checkin-activity-status`,
          headers,
          body: {},
          timeoutMs: 20_000,
        });
        return {
          success: res.status >= 200 && res.status < 300,
          message: res.status >= 200 && res.status < 300 ? '已获取国际版活动状态' : `探测失败 (HTTP ${res.status})`,
          data: res.data ?? undefined,
        };
      }

      if (activityId === 'get_user_resource_summary') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${base}/billing/meter/get-user-resource-summary`,
          headers,
          body: {},
          timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300) {
          return { success: false, message: `国际版配额查询失败 (HTTP ${res.status})` };
        }
        const rawPkgs = Array.isArray(res.data?.data?.Packages) ? (res.data.data.Packages as Record<string, any>[]) : [];
        const now = Date.now();
        const packages: QuotaPackageItem[] = rawPkgs.map((p) => {
          const expRaw = p.ExpiresAt ?? p.expiredAt;
          const expiresAt = typeof expRaw === 'number' && expRaw > 0 ? (expRaw < 1e12 ? expRaw * 1000 : expRaw) : null;
          return {
            id: String(p.PackageId ?? ''),
            name: String(p.PackageName ?? 'Intl Plan'),
            total: Number(p.TotalQuantity ?? 0),
            remain: Number(p.RemainingQuantity ?? 0),
            used: Number(p.UsedQuantity ?? 0),
            expiresAt,
            isPaid: Boolean(p.IsPaid),
          };
        });
        const remain = packages.reduce((s, p) => s + p.remain, 0);
        const total = packages.reduce((s, p) => s + p.total, 0);
        const used = packages.reduce((s, p) => s + p.used, 0);
        const expiring = packages.filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now).sort((a, b) => a.expiresAt! - b.expiresAt!);
        return {
          success: true,
          message: `国际版剩余点数 ${remain} / ${total}`,
          rewardSummary: `剩余 ${remain} 点`,
          quotaUpdate: {
            remain,
            remainKnown: true,
            total,
            used,
            nearestExpiryAt: expiring[0]?.expiresAt ?? null,
            expiringRemain: expiring[0]?.remain ?? 0,
            packages,
            remainCredits: remain,
            updatedAt: now,
          },
          data: { remain, total, packages },
        };
      }

      return { success: false, message: `WorkBuddy 国际版不支持动作: ${activityId}` };
    },

    async refreshCredentials(account) {
      const refreshToken = String(account.credentials.refreshToken || '').trim();
      if (!refreshToken) return null;
      const base = String(account.credentials.endpoint || WB_INTL_ORIGIN).replace(/\/+$/, '');
      const res = await transport.requestJson<Record<string, any>>(account, {
        method: 'POST',
        url: `${base}/v2/plugin/auth/token/refresh`,
        headers: buildWorkBuddyBillingHeaders(account, 'intl'),
        body: { refreshToken },
        timeoutMs: 20_000,
      });
      const nextToken = res.data?.data?.accessToken || res.data?.accessToken;
      if (!nextToken) return null;
      return {
        credentials: {
          ...account.credentials,
          accessToken: nextToken,
          refreshToken: res.data?.data?.refreshToken || refreshToken,
        },
        expiresAt: res.data?.data?.expiresAt,
      };
    },
  };
}
