import type {
  AccountRecord,
  ChannelActivityResult,
  ChannelPod,
  QuotaPackageItem,
} from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildWorkBuddyBillingHeaders,
  buildWorkBuddyChatHeaders,
  classifyWorkBuddyError,
  getWorkBuddyToken,
  WB_CN_BILLING_ORIGIN,
  WB_CN_CHAT_ORIGIN,
  WB_GROWTH_CLI_UA,
  WB_MP_UA,
  WB_DESKTOP_EVENT_UA,
} from '../workbuddy-shared/disguise.js';
import { normalizeWorkBuddyOutbound } from '../workbuddy-shared/normalize.js';

export const GROWTH_WRITE_GAP_MS = 1200;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function parseWorkBuddyPackages(resData: Record<string, unknown>): {
  packages: QuotaPackageItem[];
  total: number;
  remain: number;
  used: number;
  nearestExpiryAt: number | null;
  expiringRemain: number;
} {
  const rawList = Array.isArray(resData.Packages) ? (resData.Packages as Record<string, unknown>[]) : [];
  const now = Date.now();
  const packages: QuotaPackageItem[] = rawList.map((p) => {
    const expRaw = p.ExpiresAt ?? p.expiredAt;
    let expiresAt: number | null = null;
    if (typeof expRaw === 'number' && expRaw > 0) {
      expiresAt = expRaw < 1e12 ? expRaw * 1000 : expRaw;
    } else if (typeof expRaw === 'string' && expRaw.trim()) {
      const parsed = Date.parse(expRaw);
      if (!Number.isNaN(parsed)) expiresAt = parsed;
    }
    return {
      id: String(p.PackageId ?? p.packageId ?? ''),
      name: String(p.PackageName ?? p.packageName ?? 'WorkBuddy 积分包'),
      total: Number(p.TotalQuantity ?? p.totalCredit ?? 0),
      remain: Number(p.RemainingQuantity ?? p.remainCredit ?? 0),
      used: Number(p.UsedQuantity ?? p.usedCredit ?? 0),
      unit: String(p.Unit ?? '点'),
      expiresAt,
      isPaid: Boolean(p.IsPaid ?? p.isPaid),
    };
  });

  const remain = packages.reduce((acc, p) => acc + p.remain, 0);
  const total = packages.reduce((acc, p) => acc + p.total, 0);
  const used = packages.reduce((acc, p) => acc + p.used, 0);
  const expiringPackages = packages
    .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
    .sort((a, b) => a.expiresAt! - b.expiresAt!);

  const nearestExpiryAt = expiringPackages.length > 0 ? expiringPackages[0].expiresAt : null;
  const expiringRemain = expiringPackages.length > 0 ? expiringPackages[0].remain : 0;

  return { packages, total, remain, used, nearestExpiryAt, expiringRemain };
}

export function createWorkBuddyCnChannel(transport: AccountTransport): ChannelPod {
  return {
    meta: {
      id: 'workbuddy-cn',
      name: 'WorkBuddy 国内版',
      shortName: 'WB 国内',
      region: 'cn',
      badge: 'codebuddy.cn',
      description: '腾讯 WorkBuddy 国内版独立专区：Go-Struct 出站归一化、每日签到、新手礼包、成长任务树、开学季、猫猫旅行与连登管家',
      defaultEndpoint: WB_CN_CHAT_ORIGIN,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: '5 9 * * *',
      defaultClaimCron: '10 9 * * *',
      loginModes: [
        { id: 'poll', label: '网页远程扫码/授权登录（推荐）', description: 'Linux 后端走所选代理发起 auth/state 并云端轮询，无需本机回调' },
        { id: 'token', label: '手动粘贴 Access Token', description: '直接录入 accessToken / refreshToken / uid' },
      ],
      authFields: [
        { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: 'WorkBuddy 国内版访问凭证' },
        { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false, placeholder: '用于自动静默续期' },
        { key: 'uid', label: '用户 UID', type: 'text', required: false, placeholder: '用于缓存键隔离与计费域认证' },
        { key: 'domain', label: '企业域 (X-Domain)', type: 'text', required: false, placeholder: '默认 www.codebuddy.cn' },
        { key: 'enterpriseId', label: '企业 ID (可选)', type: 'text', required: false },
      ],
      activities: [
        { id: 'checkin', name: '每日积分签到', description: '国内版每日签到 (POST /v2/billing/meter/daily-checkin)', category: 'checkin', supportsBatch: true },
        { id: 'claim_rewards', name: '新手礼包与活动补偿', description: '一键领取国内版新手礼包与一次性奖励补偿', category: 'claim', supportsBatch: true },
        { id: 'growth_daily', name: '成长中心每日活跃上报', description: '向 /v2/report 上报 chat_request_send 点亮连登地图', category: 'growth', supportsBatch: true },
        { id: 'growth_tasks', name: '成长任务树一键巡检', description: '查询成长任务列表、接单、合规间隔(1.2s)事件点亮并领奖', category: 'growth', supportsBatch: true },
        { id: 'cat_travel', name: '猫猫旅行一键出发/领奖', description: '检测猫猫旅行状态，已到达自动领奖并开启新一轮旅行', category: 'growth', supportsBatch: true },
        { id: 'school_activity', name: '开学季活动/幸运转盘', description: '使用小程序指纹 UA 查询并领取开学季任务与转盘奖励', category: 'growth', supportsBatch: true },
        { id: 'get_user_resource_summary', name: '刷新积分与到期明细', description: '同步各积分包剩余量与最近过期时间（供全局 FEFO 路由优先消耗）', category: 'quota', supportsBatch: true },
      ],
      defaultModels: [
        { modelId: 'deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', aliases: ['deepseek-v4.1-flash-1m', 'deepseek-v4-flash', 'deepseek-flash'] },
        { modelId: 'deepseek-v4-pro', upstreamId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', aliases: ['deepseek-v4'] },
        { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2', aliases: ['glm5.2'] },
        { modelId: 'glm-5.1', upstreamId: 'glm-5.1', displayName: 'GLM-5.1', aliases: [] },
        { modelId: 'kimi-k2.6', upstreamId: 'kimi-k2.6', displayName: 'Kimi K2.6', aliases: ['kimi'] },
        { modelId: 'minimax-m3.1-flash', upstreamId: 'minimax-m3.1-flash', displayName: 'MiniMax M3.1 Flash', aliases: ['minimax-3.1-flash', 'minimax-m2.7'] },
        { modelId: 'hy3', upstreamId: 'hy3', displayName: 'HY3 (混元 3.0)', aliases: ['hunyuan-3'] },
      ],
    },

    prepareChatRequest(account, req) {
      const headers = buildWorkBuddyChatHeaders(account, 'cn');
      const { body, report } = normalizeWorkBuddyOutbound(
        { ...req.body, model: req.upstreamModel, stream: true },
        account,
        req.degraded
      );
      const base = String(account.credentials.chatEndpoint || WB_CN_CHAT_ORIGIN).replace(/\/+$/, '');
      return {
        url: `${base}/v2/chat/completions`,
        method: 'POST',
        headers,
        body,
        disguiseReport: report || 'WorkBuddy/5.5.4 原生伪装',
        upstreamProtocol: 'openai-chat',
        forceUpstreamStream: true,
      };
    },

    classifyUpstreamError: classifyWorkBuddyError,

    async executeActivity(activityId, account): Promise<ChannelActivityResult> {
      const token = getWorkBuddyToken(account);
      if (!token) {
        return { success: false, message: '账号缺少 accessToken' };
      }

      const billingHeaders = buildWorkBuddyBillingHeaders(account, 'cn');

      if (activityId === 'checkin') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${WB_CN_BILLING_ORIGIN}/v2/billing/meter/daily-checkin`,
          headers: billingHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const code = res.data?.code;
        const msg = String(res.data?.msg || res.data?.message || '');
        const already =
          res.status === 409 ||
          msg.includes('已签到') ||
          msg.includes('已领取') ||
          res.data?.data?.already_checked_in === true;
        if (already) {
          return {
            success: true,
            alreadyCompleted: true,
            message: `今日已完成签到${msg ? ` (${msg})` : ''}`,
            data: res.data ?? undefined,
          };
        }
        if (res.status >= 200 && res.status < 300 && (code === 0 || code === '0' || code === undefined)) {
          const streak = res.data?.data?.streak_days ?? res.data?.data?.streakDays;
          const reward = res.data?.data?.reward ?? res.data?.data?.points;
          return {
            success: true,
            message: `国内版签到成功${streak ? `，连签 ${streak} 天` : ''}`,
            rewardSummary: reward ? `+${reward} 积分` : '每日签到完成',
            data: res.data ?? undefined,
          };
        }
        return {
          success: false,
          message: `签到失败 (HTTP ${res.status}): ${msg || res.rawText.slice(0, 160)}`,
        };
      }

      if (activityId === 'claim_rewards') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${WB_CN_BILLING_ORIGIN}/billing/meter/claim-gift`,
          headers: billingHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const code = res.data?.code;
        const msg = String(res.data?.msg || res.data?.message || '');
        if (res.status >= 200 && res.status < 300 && (code === 0 || code === undefined)) {
          return { success: true, message: '新手礼包/活动补偿领取成功', rewardSummary: '礼包已入账', data: res.data ?? undefined };
        }
        if (msg.includes('已领取') || res.status === 409) {
          return { success: true, alreadyCompleted: true, message: '新手礼包已领取过' };
        }
        return { success: false, message: `礼包领取失败 (HTTP ${res.status}): ${msg || res.rawText.slice(0, 120)}` };
      }

      if (activityId === 'growth_daily') {
        const uid = String(account.credentials.uid || '').trim();
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
          headers: { ...billingHeaders, 'User-Agent': WB_DESKTOP_EVENT_UA },
          body: {
            event: 'chat_request_send',
            userId: uid,
            timestamp: Date.now(),
            product: 'WorkBuddy',
            ideVersion: '5.5.6',
          },
          timeoutMs: 20_000,
        });
        if (res.status >= 200 && res.status < 300) {
          return { success: true, message: '已上报国内版成长中心日活事件 (chat_request_send)', data: res.data ?? undefined };
        }
        return { success: false, message: `日活上报失败 (HTTP ${res.status})` };
      }

      if (activityId === 'growth_tasks') {
        const cliHeaders = { ...billingHeaders, 'User-Agent': WB_GROWTH_CLI_UA };
        const listRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/growth/tasks`,
          headers: cliHeaders,
          timeoutMs: 20_000,
        });
        const tasks = Array.isArray(listRes.data?.data?.tasks) ? (listRes.data.data.tasks as Record<string, any>[]) : [];
        let claimed = 0;
        for (const t of tasks) {
          if (t.status === 'claimable' || t.claimable === true) {
            await sleep(GROWTH_WRITE_GAP_MS);
            const claimRes = await transport.requestJson<Record<string, any>>(account, {
              method: 'POST',
              url: `${WB_CN_CHAT_ORIGIN}/activity/growth/tasks/claim`,
              headers: cliHeaders,
              body: { taskId: t.id ?? t.taskId },
              timeoutMs: 20_000,
            });
            if (claimRes.status >= 200 && claimRes.status < 300 && claimRes.data?.code === 0) {
              claimed++;
            }
          }
        }
        return {
          success: listRes.status >= 200 && listRes.status < 300,
          message: `成长任务巡检完成：共 ${tasks.length} 项任务，成功领奖 ${claimed} 项`,
          rewardSummary: claimed > 0 ? `完成 ${claimed} 项成长领奖` : undefined,
          data: { taskCount: tasks.length, claimed },
        };
      }

      if (activityId === 'cat_travel') {
        const cliHeaders = { ...billingHeaders, 'User-Agent': WB_GROWTH_CLI_UA };
        const statusRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/status`,
          headers: cliHeaders,
          timeoutMs: 20_000,
        });
        const st = statusRes.data?.data ?? {};
        const actions: string[] = [];
        let ok = statusRes.status >= 200 && statusRes.status < 300;
        if (ok && (st.canClaim || st.status === 'arrived')) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const claimRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/claim`,
            headers: cliHeaders,
            body: {},
            timeoutMs: 20_000,
          });
          if (claimRes.status >= 200 && claimRes.status < 300 && (claimRes.data?.code === 0 || claimRes.data?.code === undefined)) {
            actions.push('已领取旅行奖励');
          } else {
            ok = false;
            actions.push(`领奖失败 (HTTP ${claimRes.status})`);
          }
        }
        if (ok && (st.canDepart || st.status === 'idle' || actions.length > 0)) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const depRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/depart`,
            headers: cliHeaders,
            body: {},
            timeoutMs: 20_000,
          });
          if (depRes.status >= 200 && depRes.status < 300 && (depRes.data?.code === 0 || depRes.data?.code === undefined)) {
            actions.push('已派出新一轮旅行');
          } else {
            ok = false;
            actions.push(`出发失败 (HTTP ${depRes.status})`);
          }
        }
        return {
          success: ok,
          message: actions.length > 0 ? `猫猫旅行：${actions.join('，')}` : ok ? '猫猫正在旅行途中' : `猫猫旅行查询失败 (HTTP ${statusRes.status})`,
          data: st,
        };
      }

      if (activityId === 'school_activity') {
        const mpHeaders = { ...billingHeaders, 'User-Agent': WB_MP_UA };
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/school/status`,
          headers: mpHeaders,
          timeoutMs: 20_000,
        });
        return {
          success: res.status >= 200 && res.status < 300,
          message: res.status >= 200 && res.status < 300 ? '已探测开学季活动状态' : `开学季接口返回 HTTP ${res.status}`,
          data: res.data ?? undefined,
        };
      }

      if (activityId === 'get_user_resource_summary') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${WB_CN_BILLING_ORIGIN}/billing/meter/get-user-resource-summary`,
          headers: billingHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && res.data?.code !== 0)) {
          return { success: false, message: `配额查询失败 (HTTP ${res.status}): ${res.data?.msg || res.rawText.slice(0, 120)}` };
        }
        const parsed = parseWorkBuddyPackages((res.data?.data ?? {}) as Record<string, unknown>);
        return {
          success: true,
          message: `剩余积分 ${parsed.remain} / ${parsed.total}（共 ${parsed.packages.length} 个积分包）`,
          rewardSummary: `剩余 ${parsed.remain} 点`,
          quotaUpdate: {
            remain: parsed.remain,
            remainKnown: true,
            total: parsed.total,
            used: parsed.used,
            nearestExpiryAt: parsed.nearestExpiryAt,
            expiringRemain: parsed.expiringRemain,
            packages: parsed.packages,
            remainCredits: parsed.remain,
            updatedAt: Date.now(),
          },
          data: parsed,
        };
      }

      return { success: false, message: `WorkBuddy 国内版不支持动作: ${activityId}` };
    },

    async refreshCredentials(account) {
      const refreshToken = String(account.credentials.refreshToken || '').trim();
      if (!refreshToken) return null;
      const res = await transport.requestJson<Record<string, any>>(account, {
        method: 'POST',
        url: `${WB_CN_BILLING_ORIGIN}/v2/plugin/auth/token/refresh`,
        headers: buildWorkBuddyBillingHeaders(account, 'cn'),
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
