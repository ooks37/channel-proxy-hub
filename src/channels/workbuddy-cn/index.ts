import crypto from 'node:crypto';
import type { AccountRecord, ChannelActivityResult, ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildWorkBuddyBillingHeaders,
  buildWorkBuddyChatHeaders,
  classifyWorkBuddyError,
  getWorkBuddyDomain,
  getWorkBuddyEndpoint,
  getWorkBuddyToken,
  getWorkBuddyUid,
  WB_CN_BILLING_ORIGIN,
  WB_CN_CHAT_ORIGIN,
  WB_CN_WEB_ORIGIN,
  WB_GROWTH_CLI_UA,
  WB_MP_UA,
  WB_WEB_UA,
} from '../workbuddy-shared/disguise.js';
import {
  buildWorkBuddyChatReportEvent,
  fetchWorkBuddyQuota,
  refreshWorkBuddyCredentials,
  syncWorkBuddyModels,
} from '../workbuddy-shared/billing.js';
import { normalizeWorkBuddyOutbound } from '../workbuddy-shared/normalize.js';

export const GROWTH_WRITE_GAP_MS = 1200;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function beijingYesterdayStr(): string {
  const bjYesterday = new Date(Date.now() + 8 * 3600_000 - 86400_000);
  return bjYesterday.toISOString().slice(0, 10);
}

function deriveMd5Id(salt: string, uid: string): string {
  return crypto.createHash('md5').update(`${salt}:${uid}`).digest('hex');
}

function buildGrowthHeaders(
  account: AccountRecord,
  override?: Record<string, string>
): Record<string, string> {
  const token = getWorkBuddyToken(account);
  const uid = getWorkBuddyUid(account);
  const domain = String(account.credentials.domain || '').trim();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': WB_GROWTH_CLI_UA,
    Origin: WB_CN_BILLING_ORIGIN,
    Referer: `${WB_CN_BILLING_ORIGIN}/`,
    ...(override ?? {}),
  };
  if (uid && !headers['X-User-Id']) headers['X-User-Id'] = uid;
  if (domain && !headers['X-Domain']) headers['X-Domain'] = domain;
  return headers;
}

export function createWorkBuddyCnChannel(transport: AccountTransport): ChannelPod {
  return {
    meta: {
      id: 'workbuddy-cn',
      name: 'WorkBuddy 国内版',
      shortName: 'WB 国内',
      region: 'cn',
      badge: 'codebuddy.cn',
      description: '腾讯 WorkBuddy 国内版独立专区：Go-Struct 出站归一化、每日签到、新手礼包与补偿、成长任务树、猫猫旅行、开学季转盘与连登管家',
      defaultEndpoint: WB_CN_CHAT_ORIGIN,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: '5 9 * * *',
      defaultClaimCron: '10 9 * * *',
      loginModes: [
        { id: 'poll', label: '网页远程扫码/授权登录（推荐）', description: 'Linux 后端走所选代理向 copilot.tencent.com 发起 auth/state 并云端轮询，自动拉取真实 UID' },
        { id: 'token', label: '手动粘贴 Access Token', description: '直接录入 accessToken / refreshToken / uid' },
      ],
      authFields: [
        { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: 'WorkBuddy 国内版访问凭证' },
        { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false, placeholder: '用于自动静默续期' },
        { key: 'uid', label: '用户 UID', type: 'text', required: false, placeholder: '留空自动从 JWT sub 解出' },
        { key: 'domain', label: '企业域 (X-Domain)', type: 'text', required: false, placeholder: '默认 copilot.tencent.com' },
        { key: 'enterpriseId', label: '企业 ID (可选)', type: 'text', required: false },
      ],
      activities: [
        { id: 'checkin', name: '每日积分签到', description: '国内版每日签到 (POST /v2/billing/meter/daily-checkin + 自动查活动状态)', category: 'checkin', supportsBatch: true },
        { id: 'claim_rewards', name: '新手礼包与活动补偿', description: '一键调用 codebuddy.cn 领取新手礼包 (claim-gift) 与活动补偿 (claim-compensation)', category: 'claim', supportsBatch: true },
        { id: 'growth_daily', name: '成长中心每日活跃上报', description: '向 codebuddy.cn/v2/report 上报 35 字段 chat_request_send 事件点亮连登地图', category: 'growth', supportsBatch: true },
        { id: 'growth_tasks', name: '成长任务树一键巡检', description: '拉取 /v2/activity/growth/tasks（含小程序任务）、接单、1.2s 间隔上报并领奖（含 Web 回退）', category: 'growth', supportsBatch: true },
        { id: 'cat_travel', name: '猫猫旅行一键领养/出发/领奖', description: '检测 /activity/growth/buddy/info 与 travel/status，自动领奖并派往古镇客栈 (location_id=4)', category: 'growth', supportsBatch: true },
        { id: 'school_activity', name: '开学季活动与幸运转盘', description: '走 codebuddy.cn/portal/activity/school 全链路激活任务、分享、领次数并抽转盘', category: 'growth', supportsBatch: true },
        { id: 'streak_manager', name: '连登管家（补签卡 / 档位兑换 / 抽奖）', description: '检测昨日漏签自动用补签卡、兑换 7d/14d/28d 连登奖励并抽完幸运抽奖', category: 'growth', supportsBatch: true },
        { id: 'get_user_resource_summary', name: '刷新积分与到期明细', description: '调用真实 /v2/billing/meter/get-user-resource（企业号走 enterprise-user-usage）同步 FEFO 路由', category: 'quota', supportsBatch: true },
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
      const base = getWorkBuddyEndpoint(account, 'cn');
      return {
        url: `${base}/v2/chat/completions`,
        method: 'POST',
        headers,
        body,
        disguiseReport: report || 'WorkBuddy/5.5.4 CN 原生伪装',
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

      const endpoint = getWorkBuddyEndpoint(account, 'cn');
      const uid = getWorkBuddyUid(account);
      const billingHeaders = buildWorkBuddyBillingHeaders(account, 'cn');

      if (activityId === 'checkin') {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${endpoint}/v2/billing/meter/daily-checkin`,
          headers: billingHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const code = res.data?.code;
        const msg = String(res.data?.msg || res.data?.message || '');
        const isDuplicateMsg =
          (msg.includes('已签到') || msg.includes('已领取')) &&
          !msg.includes('可能') &&
          !msg.includes('未能') &&
          !msg.includes('失败');
        const already =
          res.status === 409 ||
          ((res.status === 400 || res.status === 200) && isDuplicateMsg) ||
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
          const reward = res.data?.data?.reward ?? res.data?.data?.points ?? res.data?.data?.credit;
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
        if (String(account.credentials.enterpriseId || '').trim()) {
          return { success: true, alreadyCompleted: true, message: '企业账号跳过个人新手礼包与补偿领取' };
        }
        const results: Record<string, any> = {};
        let totalCredit = 0;
        let claimedAny = false;
        let alreadyAll = true;
        const notes: string[] = [];

        for (const [label, path] of [
          ['新手礼包', '/billing/meter/claim-gift'],
          ['活动补偿', '/billing/meter/claim-compensation'],
        ] as const) {
          const res = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_BILLING_ORIGIN}${path}`,
            headers: billingHeaders,
            body: {},
            timeoutMs: 20_000,
          });
          results[label] = { status: res.status, data: res.data };
          const code = res.data?.code;
          const msg = String(res.data?.msg || res.data?.message || '');
          if (res.status >= 200 && res.status < 300 && (code === 0 || code === undefined)) {
            claimedAny = true;
            alreadyAll = false;
            const c = Number(res.data?.data?.credit ?? 0);
            if (c > 0) totalCredit += c;
            notes.push(`${label}成功${c > 0 ? `(+${c})` : ''}`);
          } else if (res.status === 409 || res.status === 400 || msg.includes('已领取') || msg.includes('不可领取')) {
            notes.push(`${label}: ${msg || '已领取/暂不可领'}`);
          } else {
            alreadyAll = false;
            notes.push(`${label}异常(HTTP ${res.status})`);
          }
        }

        return {
          success: claimedAny || alreadyAll,
          alreadyCompleted: !claimedAny && alreadyAll,
          message: notes.join('；'),
          rewardSummary: totalCredit > 0 ? `+${totalCredit} 积分` : claimedAny ? '礼包已入账' : undefined,
          data: results,
        };
      }

      if (activityId === 'growth_daily') {
        if (!uid) {
          return { success: false, message: '账号缺少 UID（无 userId 上报会被上游静默丢弃），请补全 UID 或重新登录' };
        }
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
          headers: buildGrowthHeaders(account),
          body: [buildWorkBuddyChatReportEvent(uid, 'deepseek-v4-flash', 'DeepSeek V4 Flash', 'craft')],
          timeoutMs: 20_000,
        });
        if (res.status >= 200 && res.status < 300) {
          return {
            success: true,
            message: '已上报国内版成长中心日活事件 (chat_request_send)',
            data: res.data ?? undefined,
          };
        }
        return { success: false, message: `日活上报失败 (HTTP ${res.status})` };
      }

      if (activityId === 'growth_tasks') {
        if (String(account.credentials.enterpriseId || '').trim()) {
          return { success: false, message: '企业账号不支持成长任务中心' };
        }
        const cliHeaders = buildGrowthHeaders(account);
        const mpHeaders = buildGrowthHeaders(account, { 'X-Client-Platform': 'miniprogram' });
        const webClaimHeaders = buildGrowthHeaders(account, {
          Accept: 'application/json, text/plain, */*',
          Origin: WB_CN_WEB_ORIGIN,
          Referer: `${WB_CN_WEB_ORIGIN}/profile/growth-center`,
          'x-client-platform': 'web',
          'User-Agent': WB_WEB_UA,
          'X-Domain': WB_CN_WEB_ORIGIN,
        });

        const fetchList = async (mp: boolean) =>
          transport.requestJson<Record<string, any>>(account, {
            method: 'GET',
            url: `${WB_CN_CHAT_ORIGIN}/v2/activity/growth/tasks`,
            headers: mp ? mpHeaders : cliHeaders,
            timeoutMs: 20_000,
          });

        const mainList = await fetchList(false);
        const mpList = await fetchList(true).catch(() => null);
        const rawMain: Array<Record<string, any> & { _mp?: boolean }> = Array.isArray(mainList.data?.data?.tasks)
          ? mainList.data.data.tasks.map((t: any) => ({ ...t, _mp: false }))
          : [];
        const seenCodes = new Set(rawMain.map((t) => String(t.task_code || t.code || '')));
        if (mpList && Array.isArray(mpList.data?.data?.tasks)) {
          for (const t of mpList.data.data.tasks) {
            const code = String(t.task_code || t.code || '');
            if (code && !seenCodes.has(code)) {
              seenCodes.add(code);
              rawMain.push({ ...t, _mp: true });
            }
          }
        }

        let accepted = 0;
        let reported = 0;
        let claimed = 0;
        let totalCredit = 0;
        let totalEnergy = 0;

        for (const t of rawMain) {
          const code = String(t.task_code || t.code || '').trim();
          if (!code || code === 'Expert_Philanthropy' || t.locked) continue;
          const reqHeaders = t._mp ? mpHeaders : cliHeaders;
          let status = String(t.accept_status || t.status || '');

          if (status === 'not_accepted') {
            await sleep(GROWTH_WRITE_GAP_MS);
            const accRes = await transport.requestJson<Record<string, any>>(account, {
              method: 'POST',
              url: `${WB_CN_CHAT_ORIGIN}/v2/activity/growth/tasks/accept`,
              headers: reqHeaders,
              body: { task_codes: [code] },
              timeoutMs: 20_000,
            });
            if (accRes.status >= 200 && accRes.status < 300) {
              accepted++;
              status = 'accepted';
            }
          }

          if (status === 'accepted' && uid) {
            await sleep(GROWTH_WRITE_GAP_MS);
            if (code === 'Library_read') {
              await transport.requestJson(account, {
                method: 'POST',
                url: `${WB_CN_WEB_ORIGIN}/v2/report`,
                headers: buildGrowthHeaders(account, {
                  'x-client-platform': 'web',
                  Origin: WB_CN_WEB_ORIGIN,
                  Referer: `${WB_CN_WEB_ORIGIN}/space/d/o0KWYeynteVv06UnAZqIFm`,
                  'User-Agent': WB_WEB_UA,
                  'X-Domain': WB_CN_WEB_ORIGIN,
                }),
                body: [
                  {
                    eventCode: 'web_element_click',
                    timestamp: Date.now(),
                    reportDelay: 0,
                    pageURL: `${WB_CN_WEB_ORIGIN}/space/d/o0KWYeynteVv06UnAZqIFm`,
                    elementId: 'library_doc_intro_click',
                    elementName: 'WorkBuddy资料库介绍',
                    os: 'Win32',
                    arch: '',
                    osVersion: '10.0',
                    userAgent: WB_WEB_UA,
                    machineId: deriveMd5Id('webmachine', uid),
                    userId: uid,
                    userNickname: String(account.name || ''),
                  },
                ],
                timeoutMs: 20_000,
              });
              reported++;
            } else if (code === 'chat_5' || code === 'Model_chat_GLM5.2' || code.startsWith('Sequential_Tasks_')) {
              const isGlm = code === 'Model_chat_GLM5.2' || code === 'Sequential_Tasks_5';
              const extra = t._mp
                ? {
                    source: 'mini_program',
                    ideName: 'wx_app_cloud',
                    ideType: 'WorkBuddy_MP',
                    extName: 'workbuddy-mp',
                    extVersion: isGlm ? '2.2.8' : '2.4.0',
                    mode: 'chat',
                    ...(isGlm
                      ? {
                          ideVersion: '2.2.8',
                          product: 'SaaS',
                          os: 'android',
                          osVersion: '14',
                          arch: 'arm64',
                          timezone: 'Asia/Shanghai',
                          machineId: deriveMd5Id('mpmachine', uid),
                        }
                      : {}),
                  }
                : undefined;
              await transport.requestJson(account, {
                method: 'POST',
                url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
                headers: cliHeaders,
                body: [
                  buildWorkBuddyChatReportEvent(
                    uid,
                    isGlm ? 'glm-5.2' : 'deepseek-v4-flash',
                    isGlm ? 'GLM-5.2' : 'DeepSeek V4 Flash',
                    t._mp ? 'chat' : 'craft',
                    extra
                  ),
                ],
                timeoutMs: 20_000,
              });
              reported++;
            } else if (code === 'create_canvas') {
              const now = Date.now();
              const convId = `cph-${crypto.randomUUID()}`;
              await transport.requestJson(account, {
                method: 'POST',
                url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
                headers: cliHeaders,
                body: [
                  {
                    eventCode: 'wbx_design_canvas_task_create',
                    id: `wbx-canvas-${now}`,
                    source: 'summon_keyword',
                    isCustomModel: false,
                    inputLength: 12,
                    cost: 0,
                    isSuccessful: true,
                    conversationId: convId,
                    requestId: convId,
                    timestamp: now,
                    userId: uid,
                  },
                ],
                timeoutMs: 20_000,
              });
              reported++;
            } else if (code === 'automation_1') {
              await transport.requestJson(account, {
                method: 'POST',
                url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
                headers: cliHeaders,
                body: [
                  {
                    eventCode: 'automated_task_create_suc',
                    source: 'manually',
                    modelId: 'deepseek-v4-flash',
                    scheduleType: 'recurring',
                    schedule: { type: 'recurring', rrule: 'FREQ=WEEKLY;BYDAY=FR;BYHOUR=9;BYMINUTE=0' },
                    timestamp: Date.now(),
                    userId: uid,
                  },
                ],
                timeoutMs: 20_000,
              });
              reported++;
            }
          }

          if (status === 'completed' || status === 'claimable' || t.claimable === true) {
            await sleep(GROWTH_WRITE_GAP_MS);
            let claimRes = await transport.requestJson<Record<string, any>>(account, {
              method: 'POST',
              url: `${WB_CN_CHAT_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
              headers: reqHeaders,
              timeoutMs: 20_000,
            });
            if (claimRes.status === 400) {
              claimRes = await transport.requestJson<Record<string, any>>(account, {
                method: 'POST',
                url: `${WB_CN_WEB_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
                headers: webClaimHeaders,
                timeoutMs: 20_000,
              });
            }
            if (claimRes.status >= 200 && claimRes.status < 300 && (claimRes.data?.code === 0 || claimRes.data?.code === undefined)) {
              claimed++;
              totalCredit += Number(claimRes.data?.data?.credit ?? 0);
              totalEnergy += Number(claimRes.data?.data?.energy ?? 0);
            }
          }
        }

        return {
          success: mainList.status >= 200 && mainList.status < 300,
          message: `成长任务巡检完成：共 ${rawMain.length} 项，接单 ${accepted}、上报 ${reported}、领奖 ${claimed}${totalCredit > 0 ? ` (+${totalCredit} 积分)` : ''}`,
          rewardSummary: totalCredit > 0 ? `+${totalCredit} 积分${totalEnergy > 0 ? ` / +${totalEnergy} 能量` : ''}` : claimed > 0 ? `领奖 ${claimed} 项` : undefined,
          data: { taskCount: rawMain.length, accepted, reported, claimed, totalCredit, totalEnergy },
        };
      }

      if (activityId === 'cat_travel') {
        const cliHeaders = buildGrowthHeaders(account);
        const actions: string[] = [];

        // 1. Check buddy existence; adopt if needed
        const infoRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/info`,
          headers: cliHeaders,
          timeoutMs: 20_000,
        });
        const buddy = infoRes.data?.data?.buddy;
        if (infoRes.status >= 200 && infoRes.status < 300 && (!buddy || !buddy.id)) {
          if (uid) {
            await transport.requestJson(account, {
              method: 'POST',
              url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
              headers: cliHeaders,
              body: [buildWorkBuddyChatReportEvent(uid, 'deepseek-v4-flash', 'DeepSeek V4 Flash', 'craft')],
              timeoutMs: 20_000,
            });
            await sleep(GROWTH_WRITE_GAP_MS);
          }
          await transport.requestJson(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/agreement`,
            headers: cliHeaders,
            body: { agree: true },
            timeoutMs: 20_000,
          });
          await sleep(600);
          const adoptRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/first`,
            headers: cliHeaders,
            body: {},
            timeoutMs: 20_000,
          });
          if (adoptRes.status >= 200 && adoptRes.status < 300 && (adoptRes.data?.code === 0 || adoptRes.data?.code === undefined)) {
            actions.push(`已领养猫猫 (+${adoptRes.data?.data?.credit ?? 300} 积分)`);
          }
        }

        // 2. Travel status -> claim (with record_id) -> depart (with location_id: 4)
        const statusRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/status`,
          headers: cliHeaders,
          timeoutMs: 20_000,
        });
        const st = statusRes.data?.data ?? {};
        let ok = statusRes.status >= 200 && statusRes.status < 300;
        let rewardCredit = 0;

        if (ok && (st.state === 'arrived' || st.status === 'arrived' || st.canClaim)) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const recordId = st.record_id ?? st.recordId;
          const claimRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/claim`,
            headers: cliHeaders,
            body: recordId != null ? { record_id: Number(recordId) } : {},
            timeoutMs: 20_000,
          });
          if (claimRes.status >= 200 && claimRes.status < 300 && (claimRes.data?.code === 0 || claimRes.data?.code === undefined)) {
            rewardCredit += Number(claimRes.data?.data?.reward_credit ?? st.reward_credit ?? 0);
            actions.push(`已领取旅行奖励${rewardCredit > 0 ? ` (+${rewardCredit} 积分)` : ''}`);
          } else {
            ok = false;
            actions.push(`领奖失败 (HTTP ${claimRes.status})`);
          }
        }

        if (ok && !st.daily_limit_reached && (st.state === 'idle' || st.status === 'idle' || st.canDepart || actions.length > 0)) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const depRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/depart`,
            headers: cliHeaders,
            body: { location_id: 4 },
            timeoutMs: 20_000,
          });
          if (depRes.status >= 200 && depRes.status < 300 && (depRes.data?.code === 0 || depRes.data?.code === undefined)) {
            actions.push('已派往古镇客栈 (location_id=4)');
          } else {
            actions.push(`出发返回 HTTP ${depRes.status}`);
          }
        }

        return {
          success: ok,
          message:
            actions.length > 0
              ? `猫猫旅行：${actions.join('，')}`
              : ok
              ? st.daily_limit_reached
                ? '猫猫今日旅行次数已达上限'
                : '猫猫正在旅行途中'
              : `猫猫旅行查询失败 (HTTP ${statusRes.status})`,
          rewardSummary: rewardCredit > 0 ? `+${rewardCredit} 积分` : undefined,
          data: { buddy, travel: st, actions },
        };
      }

      if (activityId === 'school_activity') {
        const mpHeaders = buildGrowthHeaders(account, { 'User-Agent': WB_MP_UA });
        const tasksRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks`,
          headers: mpHeaders,
          timeoutMs: 20_000,
        });
        if (tasksRes.status < 200 || tasksRes.status >= 300) {
          return { success: false, message: `开学季任务查询失败 (HTTP ${tasksRes.status})` };
        }
        const d = tasksRes.data?.data ?? {};
        if (d.in_period === false) {
          return { success: true, alreadyCompleted: true, message: '开学季活动当前未在开放期内', data: d };
        }
        const tasks: Record<string, any>[] = Array.isArray(d.tasks) ? d.tasks : [];
        let tasksClaimed = 0;

        for (const t of tasks) {
          const code = String(t.task_code || '').trim();
          if (!code || code === 'task_student_verify' || t.status === 'claimed') continue;
          if (t.status === 'pending') {
            await sleep(GROWTH_WRITE_GAP_MS);
            await transport.requestJson(account, {
              method: 'POST',
              url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/${encodeURIComponent(code)}/viewed`,
              headers: mpHeaders,
              timeoutMs: 20_000,
            });
          }
          if (code === 'share_invite' && t.status !== 'completed') {
            await sleep(GROWTH_WRITE_GAP_MS);
            await transport.requestJson(account, {
              method: 'POST',
              url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/share-complete`,
              headers: mpHeaders,
              body: { channel: 'wechat' },
              timeoutMs: 20_000,
            });
          } else if (code === 'chat_3_times' && uid && t.status !== 'completed') {
            await sleep(GROWTH_WRITE_GAP_MS);
            await transport.requestJson(account, {
              method: 'POST',
              url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
              headers: mpHeaders,
              body: [
                buildWorkBuddyChatReportEvent(uid, 'deepseek-v4-flash', 'DeepSeek V4 Flash', 'chat', {
                  source: 'mini_program',
                  ideName: 'wx_app_cloud',
                  ideType: 'WorkBuddy_MP',
                  extName: 'workbuddy-mp',
                  extVersion: 'SaaS',
                  activityId: 'school_open_day_2026',
                }),
              ],
              timeoutMs: 20_000,
            });
          }
          if (t.status === 'completed' || code === 'share_invite') {
            await sleep(GROWTH_WRITE_GAP_MS);
            const cRes = await transport.requestJson<Record<string, any>>(account, {
              method: 'POST',
              url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/${encodeURIComponent(code)}/claim`,
              headers: mpHeaders,
              timeoutMs: 20_000,
            });
            if (cRes.status >= 200 && cRes.status < 300 && (cRes.data?.code === 0 || cRes.data?.code === undefined)) {
              tasksClaimed++;
            }
          }
        }

        // Check wheel chances & draw
        const cfgRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/config`,
          headers: mpHeaders,
          timeoutMs: 20_000,
        });
        let chances = Number(cfgRes.data?.data?.chance?.balance ?? 0);
        let draws = 0;
        let wheelCredit = 0;
        while (chances > 0 && draws < 10) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const drawRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/wheel/draw`,
            headers: mpHeaders,
            body: { draw_uuid: crypto.randomUUID() },
            timeoutMs: 20_000,
          });
          if (drawRes.status === 409 || Number(drawRes.data?.code) === 40900 || drawRes.status >= 400) break;
          draws++;
          wheelCredit += Number(drawRes.data?.data?.credit_amount ?? 0);
          chances = Number(drawRes.data?.data?.chance_balance ?? chances - 1);
        }

        return {
          success: true,
          message: `开学季巡检完成：共 ${tasks.length} 项任务，领奖 ${tasksClaimed} 项，转盘抽奖 ${draws} 次${wheelCredit > 0 ? ` (+${wheelCredit} 积分)` : ''}`,
          rewardSummary: wheelCredit > 0 ? `+${wheelCredit} 积分` : draws > 0 ? `转盘 ${draws} 次` : undefined,
          data: { tasksCount: tasks.length, tasksClaimed, draws, wheelCredit },
        };
      }

      if (activityId === 'streak_manager') {
        const cliHeaders = buildGrowthHeaders(account);
        const notes: string[] = [];
        let totalCredit = 0;

        // 1. Check heatmap & streak status
        const [hmRes, stRes] = await Promise.all([
          transport.requestJson<Record<string, any>>(account, {
            method: 'GET',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/heatmap`,
            headers: cliHeaders,
            timeoutMs: 20_000,
          }),
          transport.requestJson<Record<string, any>>(account, {
            method: 'GET',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/streak`,
            headers: cliHeaders,
            timeoutMs: 20_000,
          }),
        ]);
        if (stRes.status < 200 || stRes.status >= 300) {
          return { success: false, message: `连登状态查询失败 (HTTP ${stRes.status})` };
        }
        const st = stRes.data?.data ?? {};
        const streakDays = Number(st.streak?.days ?? 0);
        const makeupBalance = Number(st.makeup_cards?.balance ?? 0);
        const yesterday = beijingYesterdayStr();
        const cells: Record<string, any>[] = Array.isArray(hmRes.data?.data?.cells) ? hmRes.data.data.cells : [];
        const yCell = cells.find((c) => String(c.date || '').startsWith(yesterday));

        if (makeupBalance > 0 && yCell && Number(yCell.score ?? 0) === 0) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const muRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/makeup-cards/use`,
            headers: cliHeaders,
            body: { target_date: yesterday },
            timeoutMs: 20_000,
          });
          if (muRes.status >= 200 && muRes.status < 300 && (muRes.data?.code === 0 || muRes.data?.code === undefined)) {
            notes.push(`已使用补签卡补签 ${yesterday}`);
          }
        }

        // 2. Redeem unlocked tiers (7d, 14d, 28d)
        const rs = st.redemption_status ?? {};
        const tiers: Array<{ tier: string; credit?: number }> = Array.isArray(rs.tiers)
          ? rs.tiers
          : [{ tier: '7d' }, { tier: '14d' }, { tier: '28d' }];
        let redeemed = 0;
        for (const t of tiers) {
          const tierStatus = rs[`tier_${t.tier}_status`];
          if (tierStatus === 'unlocked') {
            await sleep(GROWTH_WRITE_GAP_MS);
            const rRes = await transport.requestJson<Record<string, any>>(account, {
              method: 'POST',
              url: `${WB_CN_CHAT_ORIGIN}/activity/growth/redeem`,
              headers: cliHeaders,
              body: { tier: t.tier, client_token: crypto.randomUUID() },
              timeoutMs: 20_000,
            });
            if (rRes.status >= 200 && rRes.status < 300 && (rRes.data?.code === 0 || rRes.data?.code === undefined)) {
              redeemed++;
              totalCredit += Number(t.credit ?? rRes.data?.data?.credit ?? 0);
              notes.push(`已兑换 ${t.tier} 档位`);
            }
          }
        }

        // 3. Exhaust lottery draws (cap 20)
        const lotRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${WB_CN_CHAT_ORIGIN}/activity/growth/lottery/summary`,
          headers: cliHeaders,
          timeoutMs: 20_000,
        });
        const chances = Math.min(20, Number(lotRes.data?.data?.chances ?? 0));
        let drawn = 0;
        for (let i = 0; i < chances; i++) {
          await sleep(GROWTH_WRITE_GAP_MS);
          const dRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/lottery/draw`,
            headers: cliHeaders,
            body: { client_token: crypto.randomUUID() },
            timeoutMs: 20_000,
          });
          if (dRes.status < 200 || dRes.status >= 300 || (dRes.data?.code !== undefined && Number(dRes.data.code) !== 0)) {
            break;
          }
          drawn++;
          totalCredit += Number(dRes.data?.data?.credit ?? 0);
        }
        if (drawn > 0) notes.push(`完成抽奖 ${drawn} 次`);

        return {
          success: true,
          message: `连登 ${streakDays} 天（补签卡 ${makeupBalance}）${notes.length ? `：${notes.join('，')}` : '，当前无待领奖励'}`,
          rewardSummary: totalCredit > 0 ? `+${totalCredit} 积分` : redeemed + drawn > 0 ? `领奖 ${redeemed + drawn} 次` : undefined,
          data: { streakDays, makeupBalance, redeemed, drawn, totalCredit },
        };
      }

      if (activityId === 'get_user_resource_summary') {
        return fetchWorkBuddyQuota(transport, account, 'cn');
      }

      return { success: false, message: `WorkBuddy 国内版不支持动作: ${activityId}` };
    },

    async refreshCredentials(account) {
      return refreshWorkBuddyCredentials(transport, account, 'cn');
    },

    async syncModels(account) {
      return syncWorkBuddyModels(transport, account, 'cn');
    },
  };
}
