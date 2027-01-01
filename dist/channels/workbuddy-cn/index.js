import crypto from 'node:crypto';
import { buildWorkBuddyBillingHeaders, buildWorkBuddyChatHeaders, classifyWorkBuddyError, getWorkBuddyChatUa, getWorkBuddyCooldownMs, getWorkBuddyEndpoint, getWorkBuddyToken, getWorkBuddyUid, WB_CN_BILLING_ORIGIN, WB_CN_CHAT_ORIGIN, WB_CN_WEB_ORIGIN, getWorkBuddyGrowthCliUa, getWorkBuddyWebUa, WB_MP_UA, } from '../workbuddy-shared/disguise.js';
import { buildWorkBuddyChatReportEvent, fetchWorkBuddyQuota, refreshWorkBuddyCredentials, syncWorkBuddyModels, } from '../workbuddy-shared/billing.js';
import { normalizeWorkBuddyOutbound } from '../workbuddy-shared/normalize.js';
export const GROWTH_WRITE_GAP_MS = 1200;
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function growthGapMs() {
    if (process.env.VITEST || process.env.NODE_ENV === 'test')
        return 0;
    return GROWTH_WRITE_GAP_MS + crypto.randomInt(250, 1400);
}
function beijingYesterdayStr() {
    const bjYesterday = new Date(Date.now() + 8 * 3600_000 - 86400_000);
    return bjYesterday.toISOString().slice(0, 10);
}
function deriveMd5Id(salt, uid) {
    return crypto.createHash('md5').update(`${salt}:${uid}`).digest('hex');
}
function buildGrowthHeaders(account, override) {
    const token = getWorkBuddyToken(account);
    const uid = getWorkBuddyUid(account);
    const domain = String(account.credentials.domain || '').trim();
    const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': getWorkBuddyGrowthCliUa(),
        Origin: WB_CN_BILLING_ORIGIN,
        Referer: `${WB_CN_BILLING_ORIGIN}/`,
        ...(override ?? {}),
    };
    if (uid && !headers['X-User-Id'])
        headers['X-User-Id'] = uid;
    if (domain && !headers['X-Domain'])
        headers['X-Domain'] = domain;
    if (headers['X-Domain']) {
        headers['X-Domain'] = String(headers['X-Domain']).replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    }
    return headers;
}
function isRiskBlock(status, body) {
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { /* plain upstream error */ }
    }
    if ([body?.code, body?.error?.code, body?.error_code].some(code => String(code).trim() === '11140'))
        return true;
    const message = typeof body === 'string' ? body : body?.error?.message ?? body?.message ?? body?.msg;
    return status === 403 && /异常行为|检测到异常操作|触发风控/.test(message ?? '');
}

export function createWorkBuddyCnChannel(transport) {
    let pauseUntil = 0;
    // Never retain a copy of the refresh secret in the rejection cache.
    const revoked = new Map();
    function classifyChatError(status, body) {
        if (!isRiskBlock(status, body)) {
            let payload = body;
            if (typeof body === 'string') {
                try { payload = JSON.parse(body); } catch { /* gateway text */ }
            }
            const code = String(payload?.code ?? payload?.error?.code ?? '');
            if (code === '12153') return 'session_revoked';
            const kind = classifyWorkBuddyError(status, payload);
            if (kind === 'token_expired' && code !== '10112') return 'auth_unconfirmed';
            return kind;
        }
        pauseUntil = Date.now() + 10 * 60_000;
        return 'risk_blocked';
    }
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
            defaultClaimCron: '15 9,12,16,20 * * *',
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
                { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3', aliases: [] },
                { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash', aliases: [] },
                { modelId: 'glm-5.2', upstreamId: 'glm-5.2', displayName: 'GLM-5.2', aliases: ['glm5.2'] },
                { modelId: 'minimax-m3.1-flash', upstreamId: 'minimax-m3.1-flash', displayName: 'MiniMax M3.1 Flash', aliases: ['minimax-3.1-flash'] },
                { modelId: 'kimi-k3.1-pro', upstreamId: 'kimi-k3.1-pro', displayName: 'Kimi K3.1 Pro', aliases: [] },
                { modelId: 'hy4flash-free', upstreamId: 'hy4flash-free', displayName: 'Hy4 Flash (Free)', aliases: [] },
            ],
        },
        prepareChatRequest(account, req) {
            const headers = buildWorkBuddyChatHeaders(account, 'cn', { clientHeaders: req.clientHeaders, body: req.body });
            const { body, report } = normalizeWorkBuddyOutbound({ ...req.body, model: req.upstreamModel, stream: true }, account, req.degraded);
            const base = getWorkBuddyEndpoint(account, 'cn');
            return {
                url: `${base}/v2/chat/completions`,
                method: 'POST',
                headers,
                body,
                disguiseReport: report || `${getWorkBuddyChatUa('cn')} CN 原生伪装`,
                upstreamProtocol: 'openai-chat',
                forceUpstreamStream: true,
            };
        },
        chatPauseMs: () => Math.max(0, pauseUntil - Date.now()),
        classifyChatError,
        classifyUpstreamError: classifyWorkBuddyError,
        getUpstreamCooldownMs: getWorkBuddyCooldownMs,
        async executeActivity(activityId, account) {
            const token = getWorkBuddyToken(account);
            if (!token) {
                return { success: false, message: '账号缺少 accessToken' };
            }
            const endpoint = getWorkBuddyEndpoint(account, 'cn');
            const uid = getWorkBuddyUid(account);
            const billingHeaders = buildWorkBuddyBillingHeaders(account, 'cn');
            if (activityId === 'checkin') {
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${endpoint}/v2/billing/meter/daily-checkin`,
                    headers: billingHeaders,
                    body: {},
                    timeoutMs: 20_000,
                });
                const code = res.data?.code;
                const msg = String(res.data?.msg || res.data?.message || '');
                const isDuplicateMsg = (msg.includes('已签到') || msg.includes('已领取')) &&
                    !msg.includes('可能') &&
                    !msg.includes('未能') &&
                    !msg.includes('失败');
                const already = res.status === 409 ||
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
                const results = {};
                const items = [];
                let totalCredit = 0;
                let claimedAny = false;
                let alreadyAll = true;
                const notes = [];
                for (const [label, path] of [
                    ['新手礼包', '/billing/meter/claim-gift'],
                    ['活动补偿', '/billing/meter/claim-compensation'],
                ]) {
                    const res = await transport.requestJson(account, {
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
                        if (c > 0)
                            totalCredit += c;
                        notes.push(`${label}成功${c > 0 ? `(+${c})` : ''}`);
                        items.push({ name: label, passed: true, status: '已领取', detail: c > 0 ? `+${c} 积分` : '领取成功' });
                    }
                    else if (res.status === 401 ||
                        res.status === 403 ||
                        code === 401 ||
                        code === 403 ||
                        code === 10112 ||
                        /登录已过期|未登录|token.*expir|invalid.?token|unauthorized/i.test(msg)) {
                        return { success: false, message: `${label}鉴权失效 (HTTP ${res.status}${code !== undefined ? `, code=${code}` : ''}): ${msg || '凭证已过期'}`, data: results };
                    }
                    else if (res.status === 409 || code === 10001 || code === '10001' ||
                        msg.includes('已领取') ||
                        msg.includes('不可领取') ||
                        msg.includes('重复') ||
                        msg.includes('限领') ||
                        msg.includes('资格') ||
                        msg.includes('无待领') ||
                        msg.includes('未开启') ||
                        msg.includes('已过期') ||
                        msg.includes('已结束') ||
                        /already|claimed|not eligible|expired|ended|not started|limit/i.test(msg)) {
                        notes.push(`${label}: ${msg || '已领取/暂不可领'}`);
                        items.push({ name: label, passed: true, status: '已领/无待领', detail: msg || '已领取或暂不可领' });
                    }
                    else {
                        alreadyAll = false;
                        notes.push(`${label}异常(HTTP ${res.status})`);
                        items.push({ name: label, passed: false, status: `HTTP ${res.status}`, detail: msg || '接口返回异常' });
                    }
                }
                return {
                    success: claimedAny || alreadyAll,
                    alreadyCompleted: !claimedAny && alreadyAll,
                    message: notes.join('；'),
                    rewardSummary: totalCredit > 0 ? `+${totalCredit} 积分` : claimedAny ? '礼包已入账' : undefined,
                    data: { ...results, items },
                };
            }
            if (activityId === 'growth_daily') {
                if (!uid) {
                    return { success: false, message: '账号缺少 UID（无 userId 上报会被上游静默丢弃），请补全 UID 或重新登录' };
                }
                const res = await transport.requestJson(account, {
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
                    'User-Agent': getWorkBuddyWebUa(),
                    'X-Domain': WB_CN_WEB_ORIGIN,
                });
                const fetchList = async (mp) => transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/v2/activity/growth/tasks`,
                    headers: mp ? mpHeaders : cliHeaders,
                    timeoutMs: 20_000,
                });
                const mainList = await fetchList(false);
                if (mainList.status < 200 || mainList.status >= 300 || (mainList.data?.code !== undefined && Number(mainList.data.code) !== 0)) {
                    const errMsg = String(mainList.data?.msg || mainList.data?.message || mainList.rawText.slice(0, 120) || '').trim();
                    return {
                        success: false,
                        message: `成长任务查询失败 (HTTP ${mainList.status}${mainList.data?.code !== undefined ? `, code=${mainList.data.code}` : ''})${errMsg ? `: ${errMsg}` : ''}`,
                    };
                }
                const mpList = await fetchList(true).catch(() => null);
                const rawMain = Array.isArray(mainList.data?.data?.tasks)
                    ? mainList.data.data.tasks.map((t) => ({ ...t, _mp: false }))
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
                const items = [];
                for (const t of rawMain) {
                    const code = String(t.task_code || t.code || '').trim();
                    const title = String(t.title || t.task_name || t.name || code || '未知任务').trim();
                    if (!code)
                        continue;
                    const isManualOnly = code === 'Expert_Philanthropy' || code === 'wb_wechat_oa_subscribe_task' || code === 'task_student_verify' || /公众号|微信.*关注|学生认证/.test(title);
                    if (isManualOnly || t.locked) {
                        items.push({
                            name: title,
                            code,
                            passed: false,
                            status: t.locked ? '未解锁' : '需人工完成',
                            detail: t.locked ? '前置条件未解锁' : '需在微信/客户端手动完成，自动巡检已跳过',
                        });
                        continue;
                    }
                    const reqHeaders = t._mp ? mpHeaders : cliHeaders;
                    let status = String(t.accept_status || t.status || '');
                    let claimedNow = false;
                    let claimErr = '';
                    let itemCredit = 0;
                    if (status === 'not_accepted') {
                        await sleep(growthGapMs());
                        const accRes = await transport.requestJson(account, {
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
                        await sleep(growthGapMs());
                        if (code === 'Library_read') {
                            await transport.requestJson(account, {
                                method: 'POST',
                                url: `${WB_CN_WEB_ORIGIN}/v2/report`,
                                headers: buildGrowthHeaders(account, {
                                    'x-client-platform': 'web',
                                    Origin: WB_CN_WEB_ORIGIN,
                                    Referer: `${WB_CN_WEB_ORIGIN}/space/d/o0KWYeynteVv06UnAZqIFm`,
                                    'User-Agent': getWorkBuddyWebUa(),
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
                                        userAgent: getWorkBuddyWebUa(),
                                        machineId: deriveMd5Id('webmachine', uid),
                                        userId: uid,
                                        userNickname: String(account.name || ''),
                                    },
                                ],
                                timeoutMs: 20_000,
                            });
                            reported++;
                        }
                        else if (code === 'chat_5' || code === 'Model_chat_GLM5.2' || code.startsWith('Sequential_Tasks_')) {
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
                                    buildWorkBuddyChatReportEvent(uid, isGlm ? 'glm-5.2' : 'deepseek-v4-flash', isGlm ? 'GLM-5.2' : 'DeepSeek V4 Flash', t._mp ? 'chat' : 'craft', extra),
                                ],
                                timeoutMs: 20_000,
                            });
                            reported++;
                        }
                        else if (code === 'create_canvas') {
                            const now = Date.now();
                            const convId = crypto.randomUUID();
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
                        }
                        else if (code === 'automation_1') {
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
                        await sleep(growthGapMs());
                        let claimRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
                            headers: reqHeaders,
                            body: {},
                            timeoutMs: 20_000,
                        });
                        if (claimRes.status === 400) {
                            claimRes = await transport.requestJson(account, {
                                method: 'POST',
                                url: `${WB_CN_WEB_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
                                headers: webClaimHeaders,
                                body: {},
                                timeoutMs: 20_000,
                            });
                        }
                        if (claimRes.status >= 200 && claimRes.status < 300 && (claimRes.data?.code === 0 || claimRes.data?.code === undefined)) {
                            claimed++;
                            claimedNow = true;
                            itemCredit = Number(claimRes.data?.data?.credit ?? 0);
                            totalCredit += itemCredit;
                            totalEnergy += Number(claimRes.data?.data?.energy ?? 0);
                        }
                        else {
                            const cm = String(claimRes.data?.msg || claimRes.data?.message || '').trim();
                            claimErr = cm ? `${cm} (HTTP ${claimRes.status})` : `HTTP ${claimRes.status}`;
                        }
                    }
                    const alreadyClaimed = status === 'claimed' || status === 'rewarded' || status === 'finished';
                    const passed = claimedNow || alreadyClaimed;
                    items.push({
                        name: title,
                        code,
                        passed,
                        status: claimedNow ? '本次领奖' : alreadyClaimed ? '已过/已领' : claimErr ? '领奖失败' : status || '进行中',
                        detail: claimedNow
                            ? itemCredit > 0
                                ? `+${itemCredit} 积分`
                                : '领奖成功'
                            : alreadyClaimed
                                ? '已完成'
                                : claimErr || (t._mp ? '小程序任务进行中' : '尚未达标/待二次巡检'),
                    });
                }
                if (reported > 0) {
                    await sleep(process.env.VITEST || process.env.NODE_ENV === 'test' ? 0 : 1500);
                    try {
                        const [reMain, reMp] = await Promise.all([fetchList(false), fetchList(true).catch(() => null)]);
                        const reTasks = [];
                        if (Array.isArray(reMain?.data?.data?.tasks))
                            reTasks.push(...reMain.data.data.tasks.map((t) => ({ ...t, _mp: false })));
                        const reSeen = new Set(reTasks.map((t) => String(t.task_code || t.code || '')));
                        if (Array.isArray(reMp?.data?.data?.tasks)) {
                            for (const t of reMp.data.data.tasks) {
                                const c = String(t.task_code || t.code || '');
                                if (c && !reSeen.has(c)) {
                                    reSeen.add(c);
                                    reTasks.push({ ...t, _mp: true });
                                }
                            }
                        }
                        for (const rt of reTasks) {
                            const code = String(rt.task_code || rt.code || '').trim();
                            const st = String(rt.accept_status || rt.status || '');
                            if (!code || !(st === 'completed' || st === 'claimable' || rt.claimable === true))
                                continue;
                            await sleep(growthGapMs());
                            const reqHeaders = rt._mp ? mpHeaders : cliHeaders;
                            let cRes = await transport.requestJson(account, {
                                method: 'POST',
                                url: `${WB_CN_CHAT_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
                                headers: reqHeaders,
                                body: {},
                                timeoutMs: 20_000,
                            });
                            if (cRes.status === 400) {
                                cRes = await transport.requestJson(account, {
                                    method: 'POST',
                                    url: `${WB_CN_WEB_ORIGIN}/activity/growth/tasks/${encodeURIComponent(code)}/claim`,
                                    headers: webClaimHeaders,
                                    body: {},
                                    timeoutMs: 20_000,
                                });
                            }
                            if (cRes.status >= 200 && cRes.status < 300 && (cRes.data?.code === 0 || cRes.data?.code === undefined)) {
                                claimed++;
                                const ic = Number(cRes.data?.data?.credit ?? 0);
                                totalCredit += ic;
                                totalEnergy += Number(cRes.data?.data?.energy ?? 0);
                                const existing = items.find((x) => x.code === code);
                                if (existing) {
                                    existing.passed = true;
                                    existing.status = '本次领奖';
                                    existing.detail = ic > 0 ? `+${ic} 积分` : '领奖成功';
                                }
                            }
                        }
                    }
                    catch {
                        // best effort second-pass claim
                    }
                }
                const passedTasks = items.filter((i) => i.passed).length;
                return {
                    success: mainList.status >= 200 && mainList.status < 300,
                    message: `成长任务巡检完成：共 ${rawMain.length} 项（已过 ${passedTasks} / 未过 ${items.length - passedTasks}），接单 ${accepted}、上报 ${reported}、领奖 ${claimed}${totalCredit > 0 ? ` (+${totalCredit} 积分)` : ''}`,
                    rewardSummary: totalCredit > 0 ? `+${totalCredit} 积分${totalEnergy > 0 ? ` / +${totalEnergy} 能量` : ''}` : claimed > 0 ? `领奖 ${claimed} 项` : undefined,
                    data: { taskCount: rawMain.length, accepted, reported, claimed, totalCredit, totalEnergy, items },
                };
            }
            if (activityId === 'cat_travel') {
                const cliHeaders = buildGrowthHeaders(account);
                const actions = [];
                let rewardCredit = 0;
                let adoptedNow = false;
                let claimedNow = false;
                // 1. Check buddy existence; adopt if needed
                const infoRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/info`,
                    headers: cliHeaders,
                    timeoutMs: 20_000,
                });
                const buddy = infoRes.data?.data?.buddy;
                const buddyId = buddy?.id ?? buddy?.instance_id;
                const infoOk = infoRes.status >= 200 && infoRes.status < 300 && (infoRes.data?.code === undefined || Number(infoRes.data.code) === 0);
                if (infoOk && !buddyId) {
                    if (uid) {
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_BILLING_ORIGIN}/v2/report`,
                            headers: cliHeaders,
                            body: [buildWorkBuddyChatReportEvent(uid, 'deepseek-v4-flash', 'DeepSeek V4 Flash', 'craft')],
                            timeoutMs: 20_000,
                        });
                        await sleep(growthGapMs());
                    }
                    await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/agreement`,
                        headers: cliHeaders,
                        body: { agree: true },
                        timeoutMs: 20_000,
                    });
                    await sleep(600);
                    const adoptRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/first`,
                        headers: cliHeaders,
                        body: {},
                        timeoutMs: 20_000,
                    });
                    if (adoptRes.status >= 200 && adoptRes.status < 300 && (adoptRes.data?.code === 0 || adoptRes.data?.code === undefined)) {
                        adoptedNow = true;
                        const adoptCredit = Number(adoptRes.data?.data?.credit ?? 300);
                        if (Number.isFinite(adoptCredit) && adoptCredit > 0)
                            rewardCredit += adoptCredit;
                        actions.push(`已领养猫猫 (+${adoptCredit} 积分)`);
                    }
                }
                // 2. Travel status -> claim (with record_id) -> depart (with location_id: 4)
                const statusRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/status`,
                    headers: cliHeaders,
                    timeoutMs: 20_000,
                });
                const st = statusRes.data?.data ?? {};
                let ok = statusRes.status >= 200 && statusRes.status < 300 && (statusRes.data?.code === undefined || Number(statusRes.data.code) === 0);
                if (ok && (st.state === 'arrived' || st.status === 'arrived' || st.canClaim)) {
                    await sleep(GROWTH_WRITE_GAP_MS);
                    const recordId = st.record_id ?? st.recordId;
                    const claimRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/claim`,
                        headers: cliHeaders,
                        body: recordId != null ? { record_id: Number(recordId) } : {},
                        timeoutMs: 20_000,
                    });
                    if (claimRes.status >= 200 && claimRes.status < 300 && (claimRes.data?.code === 0 || claimRes.data?.code === undefined)) {
                        claimedNow = true;
                        const travelReward = Number(claimRes.data?.data?.reward_credit ?? st.reward_credit ?? 0);
                        if (Number.isFinite(travelReward) && travelReward > 0)
                            rewardCredit += travelReward;
                        actions.push(`已领取旅行奖励${travelReward > 0 ? ` (+${travelReward} 积分)` : ''}`);
                    }
                    else {
                        ok = false;
                        actions.push(`领奖失败 (HTTP ${claimRes.status})`);
                    }
                }
                if (ok && !st.daily_limit_reached && (st.state === 'idle' || st.status === 'idle' || st.canDepart || adoptedNow || claimedNow)) {
                    await sleep(GROWTH_WRITE_GAP_MS);
                    const depRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/depart`,
                        headers: cliHeaders,
                        body: { location_id: 4 },
                        timeoutMs: 20_000,
                    });
                    if (depRes.status >= 200 && depRes.status < 300 && (depRes.data?.code === 0 || depRes.data?.code === undefined)) {
                        actions.push('已派往古镇客栈 (location_id=4)');
                    }
                    else {
                        const dm = String(depRes.data?.msg || depRes.data?.message || '').trim();
                        actions.push(`出发失败 (HTTP ${depRes.status}${dm ? ': ' + dm : ''})`);
                    }
                }
                const travelItems = [
                    {
                        name: '猫猫领养',
                        passed: Boolean(buddyId) || actions.some((a) => a.includes('已领养')),
                        status: buddyId ? '已领养' : actions.some((a) => a.includes('已领养')) ? '本次领养' : '未领养',
                        detail: buddyId ? `${buddy?.name || 'Buddy'} #${buddyId}` : '首次领养检测',
                    },
                    {
                        name: '旅行领奖',
                        passed: rewardCredit > 0 || !(st.state === 'arrived' || st.status === 'arrived' || st.canClaim),
                        status: rewardCredit > 0 ? `+${rewardCredit} 积分` : st.canClaim ? '领奖失败' : '无待领',
                        detail: String(st.state || st.status || '正常'),
                    },
                    {
                        name: '派遣出发',
                        passed: actions.some((a) => a.includes('已派往')) || Boolean(st.daily_limit_reached) || st.state === 'traveling' || st.status === 'traveling',
                        status: actions.some((a) => a.includes('已派往'))
                            ? '已出发'
                            : st.daily_limit_reached
                                ? '今日上限'
                                : st.state === 'traveling' || st.status === 'traveling'
                                    ? '旅行中'
                                    : '未触发',
                        detail: '目标：古镇客栈',
                    },
                ];
                const arriveSec = Number(st.arrive_at ?? 0);
                const nowSec = Number(st.server_now ?? Math.floor(Date.now() / 1000));
                const remMin = arriveSec > nowSec ? Math.ceil((arriveSec - nowSec) / 60) : 0;
                const remTxt = remMin >= 60 ? `${Math.floor(remMin / 60)}小时${remMin % 60}分` : remMin > 0 ? `${remMin}分钟` : '';
                const isTravelingNow = ok && actions.length === 0 && !st.daily_limit_reached && (st.state === 'traveling' || st.status === 'traveling');
                const nextCheckAt = arriveSec > nowSec ? arriveSec * 1000 : null;
                return {
                    success: ok,
                    alreadyCompleted: ok && actions.length === 0 && Boolean(st.daily_limit_reached),
                    message: actions.length > 0
                        ? `猫猫旅行：${actions.join('，')}`
                        : ok
                            ? st.daily_limit_reached
                                ? '猫猫今日旅行次数已达上限'
                                : `猫猫正在旅行途中${remTxt ? `（预计 ${remTxt} 后到站可领奖）` : ''}`
                            : `猫猫旅行查询失败 (HTTP ${statusRes.status})`,
                    rewardSummary: rewardCredit > 0 ? `+${rewardCredit} 积分` : undefined,
                    data: {
                        buddy,
                        travel: st,
                        actions,
                        items: travelItems,
                        ...(isTravelingNow ? { inProgress: true, ...(nextCheckAt ? { nextCheckAt } : {}) } : {}),
                    },
                };
            }
            if (activityId === 'school_activity') {
                const mpHeaders = buildGrowthHeaders(account, { 'User-Agent': WB_MP_UA });
                const tasksRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks`,
                    headers: mpHeaders,
                    timeoutMs: 20_000,
                });
                if (tasksRes.status < 200 || tasksRes.status >= 300 || (tasksRes.data?.code !== undefined && Number(tasksRes.data.code) !== 0)) {
                    return { success: false, message: `开学季任务查询失败 (HTTP ${tasksRes.status}${tasksRes.data?.code !== undefined ? `, code=${tasksRes.data.code}` : ''})` };
                }
                const d = tasksRes.data?.data ?? {};
                if (d.in_period === false) {
                    return { success: true, alreadyCompleted: true, message: '开学季活动当前未在开放期内', data: { ...d, items: [] } };
                }
                const tasks = Array.isArray(d.tasks) ? d.tasks : [];
                let tasksClaimed = 0;
                const schoolItems = [];
                for (const t of tasks) {
                    const code = String(t.task_code || '').trim();
                    const label = String(t.title || t.name || code || '开学季任务');
                    if (!code)
                        continue;
                    if (code === 'task_student_verify') {
                        schoolItems.push({ name: label, passed: false, status: '跳过认证', detail: '需学生认证，策略跳过' });
                        continue;
                    }
                    if (t.status === 'claimed') {
                        schoolItems.push({ name: label, passed: true, status: '已领取', detail: '此前已完成' });
                        continue;
                    }
                    let claimedThis = false;
                    if (t.status === 'pending') {
                        await sleep(growthGapMs());
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/${encodeURIComponent(code)}/viewed`,
                            headers: mpHeaders,
                            body: {},
                            timeoutMs: 20_000,
                        });
                    }
                    if (code === 'share_invite' && t.status !== 'completed') {
                        await sleep(growthGapMs());
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/share-complete`,
                            headers: mpHeaders,
                            body: { channel: 'wechat' },
                            timeoutMs: 20_000,
                        });
                    }
                    else if (code === 'chat_3_times' && uid && t.status !== 'completed') {
                        await sleep(growthGapMs());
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
                    if (t.status === 'completed' || code === 'share_invite' || (code === 'chat_3_times' && uid)) {
                        await sleep(growthGapMs());
                        const cRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks/${encodeURIComponent(code)}/claim`,
                            headers: mpHeaders,
                            body: {},
                            timeoutMs: 20_000,
                        });
                        if (cRes.status >= 200 && cRes.status < 300 && (cRes.data?.code === 0 || cRes.data?.code === undefined)) {
                            tasksClaimed++;
                            claimedThis = true;
                        }
                    }
                    schoolItems.push({
                        name: label,
                        passed: claimedThis,
                        status: claimedThis ? '本次领奖' : String(t.status || '待完成'),
                        detail: claimedThis ? '领奖成功' : '已触发上报/尚未达标',
                    });
                }
                // Check wheel chances & draw
                const cfgRes = await transport.requestJson(account, {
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
                    const drawRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/wheel/draw`,
                        headers: mpHeaders,
                        body: { draw_uuid: crypto.randomUUID() },
                        timeoutMs: 20_000,
                    });
                    if (drawRes.status < 200 || drawRes.status >= 300 || (drawRes.data?.code !== undefined && Number(drawRes.data.code) !== 0))
                        break;
                    draws++;
                    wheelCredit += Number(drawRes.data?.data?.credit_amount ?? 0);
                    chances = Number(drawRes.data?.data?.chance_balance ?? chances - 1);
                }
                schoolItems.push({
                    name: '幸运转盘',
                    passed: draws > 0 || Number(cfgRes.data?.data?.chance?.balance ?? 0) === 0,
                    status: draws > 0 ? `抽 ${draws} 次` : '无剩余次数',
                    detail: wheelCredit > 0 ? `+${wheelCredit} 积分` : '已检测',
                });
                return {
                    success: true,
                    message: `开学季巡检完成：共 ${tasks.length} 项任务，领奖 ${tasksClaimed} 项，转盘抽奖 ${draws} 次${wheelCredit > 0 ? ` (+${wheelCredit} 积分)` : ''}`,
                    rewardSummary: wheelCredit > 0 ? `+${wheelCredit} 积分` : draws > 0 ? `转盘 ${draws} 次` : undefined,
                    data: { tasksCount: tasks.length, tasksClaimed, draws, wheelCredit, items: schoolItems },
                };
            }
            if (activityId === 'streak_manager') {
                const cliHeaders = buildGrowthHeaders(account);
                const notes = [];
                const streakItems = [];
                let totalCredit = 0;
                // 1. Check heatmap & streak status
                const [hmRes, stRes] = await Promise.all([
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/heatmap`,
                        headers: cliHeaders,
                        timeoutMs: 20_000,
                    }),
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/streak`,
                        headers: cliHeaders,
                        timeoutMs: 20_000,
                    }),
                ]);
                if (stRes.status < 200 || stRes.status >= 300 || (stRes.data?.code !== undefined && Number(stRes.data.code) !== 0)) {
                    return { success: false, message: `连登状态查询失败 (HTTP ${stRes.status}${stRes.data?.code !== undefined ? `, code=${stRes.data.code}` : ''})` };
                }
                const st = stRes.data?.data ?? {};
                const streakDays = Number(st.streak?.days ?? 0);
                const makeupBalance = Number(st.makeup_cards?.balance ?? 0);
                const yesterday = beijingYesterdayStr();
                const cells = Array.isArray(hmRes.data?.data?.cells) ? hmRes.data.data.cells : [];
                const yCell = cells.find((c) => String(c.date || '').startsWith(yesterday));
                const yesterdayMissed = Boolean(yCell && Number(yCell.score ?? 0) === 0);
                let usedMakeup = false;
                if (makeupBalance > 0 && yesterdayMissed) {
                    await sleep(GROWTH_WRITE_GAP_MS);
                    const muRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${WB_CN_CHAT_ORIGIN}/activity/growth/makeup-cards/use`,
                        headers: cliHeaders,
                        body: { target_date: yesterday },
                        timeoutMs: 20_000,
                    });
                    if (muRes.status >= 200 && muRes.status < 300 && (muRes.data?.code === 0 || muRes.data?.code === undefined)) {
                        usedMakeup = true;
                        notes.push(`已使用补签卡补签 ${yesterday}`);
                    }
                }
                streakItems.push({
                    name: `连登 ${streakDays} 天`,
                    passed: !yesterdayMissed || usedMakeup,
                    status: usedMakeup ? '已补签' : yesterdayMissed ? '昨日漏签' : '正常',
                    detail: `剩余补签卡 ${makeupBalance} 张`,
                });
                // 2. Redeem unlocked tiers (7d, 14d, 28d)
                const rs = st.redemption_status ?? {};
                const tiers = Array.isArray(rs.tiers)
                    ? rs.tiers
                    : [{ tier: '7d' }, { tier: '14d' }, { tier: '28d' }];
                let redeemed = 0;
                let totalEnergy = 0;
                let totalCards = 0;
                let totalChances = 0;
                for (const t of tiers) {
                    const tierStatus = String(rs[`tier_${t.tier}_status`] || 'locked');
                    const canRedeemTier = tierStatus === 'available' || tierStatus === 'unlocked' || tierStatus === 'claimable';
                    let tierRedeemedNow = false;
                    if (canRedeemTier) {
                        await sleep(growthGapMs());
                        const rRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${WB_CN_CHAT_ORIGIN}/activity/growth/redeem`,
                            headers: cliHeaders,
                            body: { tier: t.tier, client_token: crypto.randomUUID() },
                            timeoutMs: 20_000,
                        });
                        if (rRes.status >= 200 && rRes.status < 300 && (rRes.data?.code === 0 || rRes.data?.code === undefined)) {
                            redeemed++;
                            tierRedeemedNow = true;
                            const tc = Number(t.credit ?? rRes.data?.data?.credit ?? 0) || 0;
                            const te = Number(t.energy ?? rRes.data?.data?.energy ?? 0) || 0;
                            const tca = Number(t.cards ?? rRes.data?.data?.cards ?? 0) || 0;
                            const tch = Number(t.chances ?? rRes.data?.data?.chances ?? 0) || 0;
                            totalCredit += tc;
                            totalEnergy += te;
                            totalCards += tca;
                            totalChances += tch;
                            const tierRewards = [];
                            if (tc > 0) tierRewards.push(`+${tc}积分`);
                            if (te > 0) tierRewards.push(`+${te}算力`);
                            if (tca > 0) tierRewards.push(`+${tca}补签卡`);
                            if (tch > 0) tierRewards.push(`+${tch}抽奖`);
                            notes.push(tierRewards.length ? `已兑换 ${t.tier} 档位(${tierRewards.join('/')})` : `已兑换 ${t.tier} 档位`);
                        }
                    }
                    streakItems.push({
                        name: `${t.tier} 连登档位`,
                        passed: tierRedeemedNow || tierStatus === 'redeemed' || tierStatus === 'claimed',
                        status: tierRedeemedNow ? '本次兑换' : tierStatus === 'redeemed' || tierStatus === 'claimed' ? '已兑换' : canRedeemTier ? '兑换失败' : '未达标',
                        detail: `状态: ${tierStatus}`,
                    });
                }
                if (redeemed > 0) {
                    await sleep(growthGapMs());
                }
                // 3. Exhaust lottery draws (cap 20)
                const lotRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/lottery/summary`,
                    headers: cliHeaders,
                    timeoutMs: 20_000,
                });
                const chances = Math.min(20, Number(lotRes.data?.data?.chances ?? 0));
                let drawn = 0;
                for (let i = 0; i < chances; i++) {
                    await sleep(GROWTH_WRITE_GAP_MS);
                    const dRes = await transport.requestJson(account, {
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
                if (drawn > 0)
                    notes.push(`完成抽奖 ${drawn} 次`);
                streakItems.push({
                    name: '连登抽奖',
                    passed: drawn > 0 || chances === 0,
                    status: drawn > 0 ? `已抽 ${drawn} 次` : '无次数',
                    detail: `可用次数 ${chances}`,
                });
                const nonCreditParts = [];
                if (totalEnergy > 0) nonCreditParts.push(`+${totalEnergy}算力`);
                if (totalCards > 0) nonCreditParts.push(`+${totalCards}补签卡`);
                if (drawn > 0) nonCreditParts.push(`抽奖${drawn}次`);
                return {
                    success: true,
                    message: `连登 ${streakDays} 天（补签卡 ${makeupBalance}）${notes.length ? `：${notes.join('，')}` : '，当前无待领奖励'}`,
                    rewardSummary: totalCredit > 0
                        ? `+${totalCredit} 积分`
                        : nonCreditParts.length > 0
                            ? nonCreditParts.join(' · ')
                            : redeemed + drawn > 0
                                ? `领奖 ${redeemed + drawn} 次`
                                : undefined,
                    data: { streakDays, makeupBalance, redeemed, drawn, totalCredit, totalEnergy, totalCards, totalChances, items: streakItems },
                };
            }
            if (activityId === 'get_user_resource_summary') {
                return fetchWorkBuddyQuota(transport, account, 'cn');
            }
            return { success: false, message: `WorkBuddy 国内版不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const now = Date.now();
            const out = {};
            const token = getWorkBuddyToken(account);
            if (!token) {
                return out;
            }
            const endpoint = getWorkBuddyEndpoint(account, 'cn');
            const billingHeaders = buildWorkBuddyBillingHeaders(account, 'cn');
            const cliHeaders = buildGrowthHeaders(account);
            const mpHeaders = buildGrowthHeaders(account, { 'X-Client-Platform': 'miniprogram' });
            const schoolMpHeaders = buildGrowthHeaders(account, { 'User-Agent': WB_MP_UA });
            const isEnterprise = Boolean(String(account.credentials.enterpriseId || '').trim());
            const bjToday = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
            const yesterday = beijingYesterdayStr();
            // 1. Checkin eligibility
            const pCheckin = transport
                .requestJson(account, {
                method: 'POST',
                url: `${endpoint}/billing/meter/checkin-activity-status`,
                headers: billingHeaders,
                body: {},
                timeoutMs: 15_000,
            })
                .then((res) => {
                const d = res.data?.data ?? {};
                if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
                    out.checkin = {
                        activityId: 'checkin',
                        status: 'error',
                        label: `探测失败(${res.status})`,
                        detail: String(res.data?.msg || `HTTP ${res.status}`),
                        checkedAt: Date.now(),
                    };
                    return;
                }
                const todayDone = Boolean(d.today_checked_in ?? d.todayCheckedIn);
                const active = d.active !== false;
                const streak = Number(d.streak_days ?? d.streakDays ?? 0);
                const dailyCredit = Number(d.daily_credit ?? d.today_credit ?? 0);
                out.checkin = todayDone
                    ? {
                        activityId: 'checkin',
                        status: 'completed',
                        label: `今日已签${streak > 0 ? ` · 连签${streak}天` : ''}`,
                        detail: `今日签到已完成${dailyCredit > 0 ? `（每日 +${dailyCredit} 点）` : ''}`,
                        checkedAt: Date.now(),
                    }
                    : active
                        ? {
                            activityId: 'checkin',
                            status: 'claimable',
                            label: `可签到${dailyCredit > 0 ? ` (+${dailyCredit}点)` : ''}`,
                            detail: `活动开放中，今日尚未签到${streak > 0 ? `（当前已连签 ${streak} 天）` : ''}`,
                            rewardHint: dailyCredit > 0 ? `+${dailyCredit} 点` : undefined,
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'checkin',
                            status: 'ineligible',
                            label: '签到未开放',
                            detail: '上游返回 active=false，当前未开放每日签到',
                            checkedAt: Date.now(),
                        };
            })
                .catch((err) => {
                out.checkin = {
                    activityId: 'checkin',
                    status: 'error',
                    label: '探测异常',
                    detail: err?.message || String(err),
                    checkedAt: Date.now(),
                };
            });
            // 2. Newbie gift & compensation hint (upstream has no read-only GET gift-status endpoint)
            if (isEnterprise) {
                out.claim_rewards = {
                    activityId: 'claim_rewards',
                    status: 'ineligible',
                    label: '企业号不适用',
                    detail: '企业账号不参与个人新手礼包与补偿活动',
                    checkedAt: now,
                };
            }
            else {
                const pkgs = account.quotaDetail?.packages || [];
                const hasGiftPkg = pkgs.some((p) => String(p.name || '').includes('新手') ||
                    String(p.name || '').includes('赠送') ||
                    String(p.id || '').includes('006_'));
                out.claim_rewards = {
                    activityId: 'claim_rewards',
                    status: 'unknown',
                    label: hasGiftPkg ? '大概率已领 · 点验证' : '可检测/幂等领取',
                    detail: hasGiftPkg
                        ? '积分包中已检测到赠送包；上游未提供独立只读查礼包接口，可点执行幂等校验活动补偿'
                        : '上游未提供独立只读查询接口，点击执行将安全幂等尝试领取新手礼包与活动补偿',
                    checkedAt: now,
                };
            }
            // 3. Growth tasks
            const pTasks = isEnterprise
                ? Promise.resolve().then(() => {
                    out.growth_tasks = {
                        activityId: 'growth_tasks',
                        status: 'ineligible',
                        label: '企业号不支持',
                        detail: '企业账号不开放成长任务中心',
                        checkedAt: Date.now(),
                    };
                })
                : Promise.all([
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${WB_CN_CHAT_ORIGIN}/v2/activity/growth/tasks`,
                        headers: cliHeaders,
                        timeoutMs: 15_000,
                    }),
                    transport
                        .requestJson(account, {
                        method: 'GET',
                        url: `${WB_CN_CHAT_ORIGIN}/v2/activity/growth/tasks`,
                        headers: mpHeaders,
                        timeoutMs: 15_000,
                    })
                        .catch(() => null),
                ])
                    .then(([mainRes, mpRes]) => {
                    if (mainRes.status < 200 || mainRes.status >= 300 || (mainRes.data?.code !== undefined && Number(mainRes.data.code) !== 0)) {
                        out.growth_tasks = {
                            activityId: 'growth_tasks',
                            status: 'error',
                            label: `探测失败(${mainRes.status})`,
                            detail: String(mainRes.data?.msg || mainRes.data?.message || `HTTP ${mainRes.status}`),
                            checkedAt: Date.now(),
                        };
                        return;
                    }
                    const list = Array.isArray(mainRes.data?.data?.tasks)
                        ? [...mainRes.data.data.tasks]
                        : [];
                    const seen = new Set(list.map((t) => String(t.task_code || t.code || '')));
                    if (mpRes && Array.isArray(mpRes.data?.data?.tasks)) {
                        for (const t of mpRes.data.data.tasks) {
                            const c = String(t.task_code || t.code || '');
                            if (c && !seen.has(c)) {
                                seen.add(c);
                                list.push(t);
                            }
                        }
                    }
                    let claimableCnt = 0;
                    let actionableCnt = 0;
                    let doneCnt = 0;
                    let potentialCredit = 0;
                    const items = [];
                    for (const t of list) {
                        const code = String(t.task_code || t.code || '').trim();
                        const title = String(t.title || t.task_name || t.name || code || '任务').trim();
                        const st = String(t.accept_status || t.status || '');
                        const rc = Number(t.reward_credit ?? 0);
                        const isManualOnly = code === 'Expert_Philanthropy' || code === 'wb_wechat_oa_subscribe_task' || code === 'wb_finder_follow' || code === 'task_student_verify' || /公众号|视频号|微信.*关注|学生认证/.test(title);
                        if (isManualOnly || t.locked) {
                            items.push({ name: title, passed: false, status: t.locked ? '未解锁' : '需人工完成', detail: t.locked ? '未解锁' : '需手动完成' });
                            continue;
                        }
                        if (st === 'claimed' || st === 'rewarded' || st === 'finished') {
                            doneCnt++;
                            items.push({ name: title, passed: true, status: '已领取', detail: rc > 0 ? `+${rc}点` : '已完成' });
                        }
                        else if (st === 'completed' || st === 'claimable' || t.claimable === true) {
                            claimableCnt++;
                            potentialCredit += rc;
                            items.push({ name: title, passed: false, status: '可直接领奖', detail: rc > 0 ? `+${rc}点` : '待领取' });
                        }
                        else {
                            actionableCnt++;
                            potentialCredit += rc;
                            items.push({
                                name: title,
                                passed: false,
                                status: st === 'not_accepted' ? '未接单' : '进行中',
                                detail: rc > 0 ? `完成后 +${rc}点` : st,
                            });
                        }
                    }
                    out.growth_tasks =
                        claimableCnt > 0
                            ? {
                                activityId: 'growth_tasks',
                                status: 'claimable',
                                label: `可领 ${claimableCnt} 项${potentialCredit > 0 ? ` (+${potentialCredit}点)` : ''}`,
                                detail: `共 ${list.length} 项：直接可领 ${claimableCnt}、可做 ${actionableCnt}、已领 ${doneCnt}`,
                                rewardHint: potentialCredit > 0 ? `+${potentialCredit} 点` : undefined,
                                items,
                                checkedAt: Date.now(),
                            }
                            : actionableCnt > 0
                                ? {
                                    activityId: 'growth_tasks',
                                    status: 'claimable',
                                    label: `待做 ${actionableCnt} 项`,
                                    detail: `共 ${list.length} 项：未完成 ${actionableCnt}、已领 ${doneCnt}`,
                                    items,
                                    checkedAt: Date.now(),
                                }
                                : {
                                    activityId: 'growth_tasks',
                                    status: 'completed',
                                    label: `已全领 (${doneCnt}/${list.length})`,
                                    detail: '当前全部可参与成长任务均已完成并领奖',
                                    items,
                                    checkedAt: Date.now(),
                                };
                })
                    .catch((err) => {
                    out.growth_tasks = {
                        activityId: 'growth_tasks',
                        status: 'error',
                        label: '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    };
                });
            // 4. Cat travel
            const pCat = Promise.all([
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/info`,
                    headers: cliHeaders,
                    timeoutMs: 15_000,
                }),
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/buddy/travel/status`,
                    headers: cliHeaders,
                    timeoutMs: 15_000,
                }),
            ])
                .then(([infoRes, stRes]) => {
                if (stRes.status < 200 || stRes.status >= 300 || (stRes.data?.code !== undefined && Number(stRes.data.code) !== 0)) {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'error',
                        label: `探测失败(${stRes.status})`,
                        detail: String(stRes.data?.msg || stRes.data?.message || `HTTP ${stRes.status}`),
                        checkedAt: Date.now(),
                    };
                    return;
                }
                const buddy = infoRes.data?.data?.buddy;
                const buddyId = buddy?.id ?? buddy?.instance_id;
                const st = stRes.data?.data ?? {};
                const state = String(st.state || st.status || '');
                const infoOk = infoRes.status >= 200 && infoRes.status < 300 && (infoRes.data?.code === undefined || Number(infoRes.data.code) === 0);
                if (!buddyId && infoOk) {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'claimable',
                        label: '未领养 · 可领+300',
                        detail: '尚未领养猫猫，执行可领养(+300 积分)并首次派遣出发',
                        rewardHint: '+300 点',
                        checkedAt: Date.now(),
                    };
                    return;
                }
                if (state === 'arrived' || st.canClaim) {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'claimable',
                        label: '已到站 · 可领奖',
                        detail: `${buddy?.name || '猫猫'}已从${st.location?.name || '旅行地'}归来，可立即领奖并再次出发`,
                        checkedAt: Date.now(),
                    };
                }
                else if (st.daily_limit_reached) {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'completed',
                        label: '今日次数已满',
                        detail: `${buddy?.name || '猫猫'}今日旅行次数已达上限`,
                        checkedAt: Date.now(),
                    };
                }
                else if (state === 'traveling') {
                    const arriveSec = Number(st.arrive_at ?? 0);
                    const nowSec = Number(st.server_now ?? Math.floor(Date.now() / 1000));
                    const remMin = arriveSec > nowSec ? Math.ceil((arriveSec - nowSec) / 60) : 0;
                    const remTxt = remMin >= 60 ? `${Math.floor(remMin / 60)}h${remMin % 60}m` : `${remMin}m`;
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'ineligible',
                        label: `旅行中${remMin > 0 ? ` · 剩${remTxt}` : ''}`,
                        detail: `${buddy?.name || '猫猫'}正在前往「${st.location?.name || '古镇客栈'}」途中${remMin > 0 ? `，预计 ${remTxt} 后到站可领奖` : ''}`,
                        checkedAt: Date.now(),
                    };
                }
                else if (state === 'idle' || st.canDepart) {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'claimable',
                        label: '空闲 · 可派遣出发',
                        detail: `${buddy?.name || '猫猫'}当前空闲，点击可立即派往古镇客栈`,
                        checkedAt: Date.now(),
                    };
                }
                else {
                    out.cat_travel = {
                        activityId: 'cat_travel',
                        status: 'unknown',
                        label: state || '状态未知',
                        detail: `travel/status HTTP ${stRes.status}`,
                        checkedAt: Date.now(),
                    };
                }
            })
                .catch((err) => {
                out.cat_travel = {
                    activityId: 'cat_travel',
                    status: 'error',
                    label: '探测异常',
                    detail: err?.message || String(err),
                    checkedAt: Date.now(),
                };
            });
            // 5. School activity
            const pSchool = Promise.all([
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/config`,
                    headers: schoolMpHeaders,
                    timeoutMs: 15_000,
                }),
                transport
                    .requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_BILLING_ORIGIN}/portal/activity/school/tasks`,
                    headers: schoolMpHeaders,
                    timeoutMs: 15_000,
                })
                    .catch(() => null),
            ])
                .then(([cfgRes, tasksRes]) => {
                if (cfgRes.status < 200 || cfgRes.status >= 300 || (cfgRes.data?.code !== undefined && Number(cfgRes.data.code) !== 0)) {
                    out.school_activity = {
                        activityId: 'school_activity',
                        status: 'error',
                        label: `探测失败(${cfgRes.status})`,
                        detail: String(cfgRes.data?.msg || cfgRes.data?.message || `HTTP ${cfgRes.status}`),
                        checkedAt: Date.now(),
                    };
                    return;
                }
                const cfg = cfgRes.data?.data ?? {};
                const tData = tasksRes?.data?.data ?? {};
                const inPeriod = cfg.in_period !== false && tData.in_period !== false;
                if (!inPeriod) {
                    out.school_activity = {
                        activityId: 'school_activity',
                        status: 'ineligible',
                        label: '活动已结束',
                        detail: `开学季非开放期${cfg.end_at ? `（已于 ${String(cfg.end_at).slice(0, 10)} 结束）` : ''}`,
                        checkedAt: Date.now(),
                    };
                    return;
                }
                const chances = Number(cfg.chance?.balance ?? 0);
                const tasks = Array.isArray(tData.tasks) ? tData.tasks : [];
                const pendingTasks = tasks.filter((t) => t.task_code !== 'task_student_verify' && t.status !== 'claimed');
                if (chances > 0 || pendingTasks.length > 0) {
                    out.school_activity = {
                        activityId: 'school_activity',
                        status: 'claimable',
                        label: `可领 ${pendingTasks.length} 任务 · ${chances} 转盘`,
                        detail: `开放期内，剩余 ${chances} 次转盘机会，待完成/领奖任务 ${pendingTasks.length} 项`,
                        checkedAt: Date.now(),
                    };
                }
                else {
                    out.school_activity = {
                        activityId: 'school_activity',
                        status: 'completed',
                        label: '已全领 · 0 转盘',
                        detail: '开学季任务已全部领取，转盘次数为 0',
                        checkedAt: Date.now(),
                    };
                }
            })
                .catch((err) => {
                out.school_activity = {
                    activityId: 'school_activity',
                    status: 'error',
                    label: '探测异常',
                    detail: err?.message || String(err),
                    checkedAt: Date.now(),
                };
            });
            // 6. Streak + Heatmap (covers both streak_manager & growth_daily!)
            const pStreak = Promise.all([
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/streak`,
                    headers: cliHeaders,
                    timeoutMs: 15_000,
                }),
                transport.requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/heatmap`,
                    headers: cliHeaders,
                    timeoutMs: 15_000,
                }),
                transport
                    .requestJson(account, {
                    method: 'GET',
                    url: `${WB_CN_CHAT_ORIGIN}/activity/growth/lottery/summary`,
                    headers: cliHeaders,
                    timeoutMs: 15_000,
                })
                    .catch(() => null),
            ])
                .then(([stRes, hmRes, lotRes]) => {
                if (stRes.status < 200 || stRes.status >= 300 || (stRes.data?.code !== undefined && Number(stRes.data.code) !== 0)) {
                    const detail = String(stRes.data?.msg || stRes.data?.message || `HTTP ${stRes.status}`);
                    out.streak_manager = { activityId: 'streak_manager', status: 'error', label: `探测失败(${stRes.status})`, detail, checkedAt: Date.now() };
                    out.growth_daily = { activityId: 'growth_daily', status: 'error', label: `探测失败(${stRes.status})`, detail, checkedAt: Date.now() };
                    return;
                }
                const st = stRes.data?.data ?? {};
                const streakDays = Number(st.streak?.days ?? 0);
                const nextTier = String(st.streak?.next_tier || '');
                const nextRem = Number(st.streak?.next_tier_remaining ?? 0);
                const makeupBal = Number(st.makeup_cards?.balance ?? 0);
                const cells = Array.isArray(hmRes.data?.data?.cells) ? hmRes.data.data.cells : [];
                const todayCell = cells.find((c) => String(c.date || '').startsWith(bjToday));
                const yCell = cells.find((c) => String(c.date || '').startsWith(yesterday));
                const todayLit = Boolean(todayCell && Number(todayCell.score ?? 0) > 0);
                const yesterdayMissed = Boolean(yCell && Number(yCell.score ?? 0) === 0);
                out.growth_daily = todayLit
                    ? {
                        activityId: 'growth_daily',
                        status: 'completed',
                        label: '今日已点亮',
                        detail: `成长热力图今日 (${bjToday}) 已活跃 (score=${todayCell?.score})`,
                        checkedAt: Date.now(),
                    }
                    : {
                        activityId: 'growth_daily',
                        status: 'claimable',
                        label: '今日未点亮 · 可上报',
                        detail: `成长热力图今日 (${bjToday}) 尚未点亮，点击即可上报日活`,
                        checkedAt: Date.now(),
                    };
                const rs = st.redemption_status ?? {};
                const unlockedTiers = ['7d', '14d', '28d'].filter((k) => {
                    const stTier = String(rs[`tier_${k}_status`] || '');
                    return stTier === 'available' || stTier === 'unlocked' || stTier === 'claimable';
                });
                const chances = Number(lotRes?.data?.data?.chances ?? 0);
                const canMakeup = yesterdayMissed && makeupBal > 0;
                const parts = [];
                if (unlockedTiers.length > 0)
                    parts.push(`可兑 ${unlockedTiers.join('/')} 档位`);
                if (chances > 0)
                    parts.push(`可抽奖 ${chances} 次`);
                if (canMakeup)
                    parts.push(`可补签昨日`);
                out.streak_manager =
                    parts.length > 0
                        ? {
                            activityId: 'streak_manager',
                            status: 'claimable',
                            label: parts.join(' · '),
                            detail: `当前连登 ${streakDays} 天，补签卡 ${makeupBal} 张，${parts.join('，')}`,
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'streak_manager',
                            status: 'ineligible',
                            label: `连登${streakDays}天 · 暂无可领`,
                            detail: `当前连登 ${streakDays} 天${nextTier ? `（距 ${nextTier} 档位还差 ${nextRem} 天）` : ''}，补签卡 ${makeupBal} 张，抽奖 0 次`,
                            checkedAt: Date.now(),
                        };
            })
                .catch((err) => {
                out.streak_manager = {
                    activityId: 'streak_manager',
                    status: 'error',
                    label: '探测异常',
                    detail: err?.message || String(err),
                    checkedAt: Date.now(),
                };
            });
            await Promise.allSettled([pCheckin, pTasks, pCat, pSchool, pStreak]);
            return out;
        },
        async refreshCredentials(account) {
            const token = String(account.credentials.refreshToken || '').trim();
            if (!token) return null;
            const key = crypto.createHash('sha256').update(token).digest('hex');
            if (revoked.has(key)) throw Object.assign(new Error(revoked.get(key)), { code: 'WB_SESSION_REVOKED' });
            try {
                return await refreshWorkBuddyCredentials(transport, account, 'cn');
            } catch (err) {
                if (err.code === 'WB_SESSION_REVOKED') {
                    if (revoked.size >= 4096) revoked.delete(revoked.keys().next().value);
                    revoked.set(key, err.message);
                }
                throw err;
            }
        },
        async syncModels(account) {
            return syncWorkBuddyModels(transport, account, 'cn');
        },
    };
}
