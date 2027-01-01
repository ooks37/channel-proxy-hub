import { buildWorkBuddyBillingHeaders, buildWorkBuddyChatHeaders, classifyWorkBuddyError, getWorkBuddyCooldownMs, getWorkBuddyEndpoint, getWorkBuddyToken, getWorkBuddyUid, getWorkBuddyWebUa, WB_INTL_ORIGIN, } from '../workbuddy-shared/disguise.js';
import { buildWorkBuddyChatReportEvent, fetchWorkBuddyQuota, refreshWorkBuddyCredentials, syncWorkBuddyModels, } from '../workbuddy-shared/billing.js';
import { normalizeWorkBuddyOutbound } from '../workbuddy-shared/normalize.js';
const DEFAULT_INTL_KEEPALIVE_MODELS = ['deepseek-v4.1-flash', 'hy4flash-free', 'hy3', 'hy4-preview', 'hy4-preview-f'];
export function createWorkBuddyIntlChannel(transport) {
    return {
        meta: {
            id: 'workbuddy-intl',
            name: 'WorkBuddy 国际版',
            shortName: 'WB 国际',
            region: 'intl',
            badge: 'workbuddy.ai',
            description: 'WorkBuddy 国际版 (workbuddy.ai) 独立专区：5.13.4 原生客户端伪装、/v2 每日打卡、桌面流式 + Web 会话双保活与真实周期配额读数',
            defaultEndpoint: WB_INTL_ORIGIN,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: '10 9 * * *',
            defaultClaimCron: '15 9 * * *',
            loginModes: [
                { id: 'poll', label: '国际站网页远程登录（走代理轮询）', description: '通过所选代理调用 workbuddy.ai/v2/plugin/auth/state?platform=workbuddy-ai，浏览器授权后自动拉取 UID' },
                { id: 'token', label: '手动粘贴 Access Token', description: '录入国际版 accessToken 与 refreshToken' },
            ],
            authFields: [
                { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: 'WorkBuddy 国际版访问凭证' },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
                { key: 'uid', label: '用户 UID', type: 'text', required: false, placeholder: '留空自动从 JWT sub 解出' },
                { key: 'domain', label: 'Domain (X-Domain)', type: 'text', required: false, default: 'www.workbuddy.ai' },
            ],
            activities: [
                { id: 'checkin', name: '国际版每日打卡 + 双重日活保活', description: '查活动状态 → 上报 /v2/report → POST /v2/billing/meter/daily-checkin → 最小流式对话 + Web /console/as/conversations/ 保活', category: 'checkin', supportsBatch: true },
                { id: 'keepalive', name: '仅执行国际版日活保活（30 点/日）', description: '走免费模型最小流式对话 + Web 会话创建（无 X-IDE 指纹）触发国际版每日活跃积分', category: 'growth', supportsBatch: true },
                { id: 'get_activity_status', name: '签到活动状态探测', description: 'POST /billing/meter/checkin-activity-status 探测活动与今日完成状态', category: 'checkin', supportsBatch: true },
                { id: 'get_user_resource_summary', name: '国际版配额与到期明细', description: '调用真实 /v2/billing/meter/get-user-resource 同步周期容量与过期时间至 FEFO 路由', category: 'quota', supportsBatch: true },
            ],
            defaultModels: [
                { modelId: 'deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash (Intl)', aliases: ['deepseek-flash'] },
                { modelId: 'deepseek-v4-pro', upstreamId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro (Intl)', aliases: [] },
                { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3 (Intl)', aliases: [] },
                { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash (Intl)', aliases: [] },
                { modelId: 'minimax-m3.1-flash', upstreamId: 'minimax-m3.1-flash', displayName: 'MiniMax M3.1 Flash (Intl)', aliases: [] },
            ],
        },
        prepareChatRequest(account, req) {
            const headers = buildWorkBuddyChatHeaders(account, 'intl', { clientHeaders: req.clientHeaders, body: req.body });
            const { body, report } = normalizeWorkBuddyOutbound({ ...req.body, model: req.upstreamModel, stream: true }, account, req.degraded);
            const base = getWorkBuddyEndpoint(account, 'intl');
            return {
                url: `${base}/v2/chat/completions`,
                method: 'POST',
                headers,
                body,
                disguiseReport: report || 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.181.0 国际版伪装',
                upstreamProtocol: 'openai-chat',
                forceUpstreamStream: true,
            };
        },
        classifyUpstreamError: classifyWorkBuddyError,
        getUpstreamCooldownMs: getWorkBuddyCooldownMs,
        async executeActivity(activityId, account) {
            const token = getWorkBuddyToken(account);
            if (!token)
                return { success: false, message: '账号缺少 accessToken' };
            const base = getWorkBuddyEndpoint(account, 'intl');
            const uid = getWorkBuddyUid(account);
            const headers = buildWorkBuddyBillingHeaders(account, 'intl');
            const runKeepaliveProbes = async () => {
                let desktopModel = null;
                let webConvId = null;
                // 1. Minimal desktop stream chat (with full 5.9.4 disguise)
                for (const model of DEFAULT_INTL_KEEPALIVE_MODELS) {
                    try {
                        const chatHeaders = buildWorkBuddyChatHeaders(account, 'intl');
                        const streamRes = await transport.requestStream(account, {
                            method: 'POST',
                            url: `${base}/v2/chat/completions`,
                            headers: chatHeaders,
                            body: {
                                model,
                                stream: true,
                                max_tokens: 16,
                                reasoning_effort: 'none',
                                messages: [
                                    { role: 'system', content: 'You are a helpful assistant.' },
                                    { role: 'user', content: 'hi' },
                                ],
                            },
                            headerTimeoutMs: 15_000,
                            timeoutMs: 20_000,
                            signal: AbortSignal.timeout(20_000),
                        });
                        if (streamRes.status >= 200 && streamRes.status < 300) {
                            let bytes = 0;
                            let sample = '';
                            for await (const chunk of streamRes.stream) {
                                bytes += chunk.length;
                                if (sample.length < 2048)
                                    sample += String(chunk).slice(0, 2048 - sample.length);
                                if (bytes >= 64 * 1024)
                                    break;
                            }
                            const trimmed = sample.trim();
                            const looksSse = trimmed.includes('data:');
                            let looksBizErr = false;
                            if (!looksSse && trimmed.startsWith('{')) {
                                try {
                                    const obj = JSON.parse(trimmed);
                                    if (obj?.error || (obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200)) {
                                        looksBizErr = true;
                                    }
                                }
                                catch {
                                    // ignore parse error
                                }
                            }
                            if (bytes > 0 && (looksSse || !looksBizErr)) {
                                desktopModel = model;
                                break;
                            }
                        }
                    }
                    catch {
                        // try next free model
                    }
                }
                // 2. Web Channel Agent Conversation (strips ALL desktop X-IDE-* / CLI UA fingerprints!)
                for (const model of DEFAULT_INTL_KEEPALIVE_MODELS) {
                    try {
                        const webHeaders = {
                            'Content-Type': 'application/json',
                            Accept: 'application/json, text/plain, */*',
                            'User-Agent': getWorkBuddyWebUa(),
                            Origin: 'https://www.workbuddy.ai',
                            Referer: 'https://www.workbuddy.ai/app',
                            Authorization: `Bearer ${token}`,
                        };
                        if (uid)
                            webHeaders['X-User-Id'] = uid;
                        const webRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${base}/console/as/conversations/`,
                            headers: webHeaders,
                            body: {
                                prompt: 'Hi',
                                model,
                                conversationOrigin: 'workbuddy-app',
                                plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }],
                            },
                            timeoutMs: 20_000,
                        });
                        const code = webRes.data?.code;
                        const convId = String(webRes.data?.data?.id || '').trim();
                        if (webRes.status >= 200 && webRes.status < 300 && (code === 0 || code == null) && convId) {
                            webConvId = convId;
                            break;
                        }
                    }
                    catch {
                        // try next free model
                    }
                }
                return { desktopModel, webConvId };
            };
            if (activityId === 'checkin') {
                const notes = [];
                // 1. Activity status probe (NO /v2 prefix on Intl!)
                let active = true;
                let todayCheckedIn = false;
                let dailyCreditHint = 0;
                try {
                    const stRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${base}/billing/meter/checkin-activity-status`,
                        headers,
                        body: {},
                        timeoutMs: 20_000,
                    });
                    if (stRes.status >= 200 && stRes.status < 300 && stRes.data?.code === 0) {
                        active = stRes.data?.data?.active !== false;
                        todayCheckedIn = Boolean(stRes.data?.data?.today_checked_in ?? stRes.data?.data?.todayCheckedIn);
                        dailyCreditHint = Number(stRes.data?.data?.daily_credit ?? stRes.data?.data?.today_credit ?? 0) || 0;
                    }
                }
                catch {
                    // best effort
                }
                // 2. Report chat_request_send to /v2/report (requires userId)
                if (uid) {
                    try {
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${base}/v2/report`,
                            headers,
                            body: [buildWorkBuddyChatReportEvent(uid, 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 'craft')],
                            timeoutMs: 15_000,
                        });
                        notes.push('日活事件已上报');
                    }
                    catch {
                        // best effort
                    }
                }
                // 3. Daily checkin (WITH /v2 prefix!)
                let checkinOk = false;
                let alreadyCompleted = false;
                let checkinData = null;
                if (todayCheckedIn) {
                    checkinOk = true;
                    alreadyCompleted = true;
                    notes.push('今日已打卡');
                }
                else if (active) {
                    const res = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${base}/v2/billing/meter/daily-checkin`,
                        headers,
                        body: {},
                        timeoutMs: 20_000,
                    });
                    checkinData = res.data;
                    const msg = String(res.data?.msg || res.data?.message || '');
                    if (res.status === 409 || msg.toLowerCase().includes('already') || msg.includes('已签到')) {
                        checkinOk = true;
                        alreadyCompleted = true;
                        notes.push('今日已打卡');
                    }
                    else if (res.status >= 200 && res.status < 300 && (res.data?.code === 0 || res.data?.code === undefined)) {
                        checkinOk = true;
                        notes.push('每日打卡成功');
                    }
                    else if (res.status === 401 || res.status === 403) {
                        return { success: false, message: `国际版打卡鉴权失效 (HTTP ${res.status}): ${msg || res.rawText.slice(0, 80)}`, data: { checkin: res.data } };
                    }
                    else {
                        notes.push(`打卡返回 HTTP ${res.status}: ${msg || res.rawText.slice(0, 80)}`);
                    }
                }
                // 4. Dual keepalive probes (desktop stream + web conversation)
                const ka = await runKeepaliveProbes();
                if (ka.desktopModel)
                    notes.push(`桌面流保活(${ka.desktopModel})`);
                if (ka.webConvId)
                    notes.push(`Web会话保活(${ka.webConvId.slice(0, 8)})`);
                const ok = active ? checkinOk : Boolean(ka.desktopModel || ka.webConvId);
                const items = [
                    { name: '每日打卡', passed: checkinOk, status: alreadyCompleted ? '今日已签' : checkinOk ? '已通过' : '未通过', detail: active ? (checkinOk ? '打卡正常' : '未成功') : '活动未开启' },
                    { name: '桌面流保活', passed: Boolean(ka.desktopModel), status: ka.desktopModel ? '已通过' : '未命中', detail: ka.desktopModel || '免费模型均未响应' },
                    { name: 'Web会话保活', passed: Boolean(ka.webConvId), status: ka.webConvId ? '已通过' : '未命中', detail: ka.webConvId ? `会话 ${ka.webConvId.slice(0, 8)}` : '会话创建未命中' },
                ];
                const grantedCredit = !alreadyCompleted && checkinOk
                    ? (Number(checkinData?.data?.credit ?? checkinData?.data?.reward_credit ?? checkinData?.data?.daily_credit ?? dailyCreditHint) || 0)
                    : 0;
                const rewardSummary = grantedCredit > 0
                    ? `+${grantedCredit} 积分${ka.webConvId ? ' · Web保活' : ''}`
                    : ka.webConvId
                        ? '打卡 + Web保活完成'
                        : checkinOk
                            ? (alreadyCompleted ? '今日已签' : '打卡成功')
                            : undefined;
                return {
                    success: ok,
                    alreadyCompleted: alreadyCompleted && !ka.webConvId,
                    message: notes.join('；') || '国际版打卡完成',
                    rewardSummary,
                    data: { checkin: checkinData, grantedCredit, keepalive: ka, items },
                };
            }
            if (activityId === 'keepalive') {
                if (uid) {
                    try {
                        await transport.requestJson(account, {
                            method: 'POST',
                            url: `${base}/v2/report`,
                            headers,
                            body: [buildWorkBuddyChatReportEvent(uid, 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 'craft')],
                            timeoutMs: 15_000,
                        });
                    }
                    catch {
                        // best effort
                    }
                }
                const ka = await runKeepaliveProbes();
                const ok = Boolean(ka.desktopModel || ka.webConvId);
                const items = [
                    { name: '桌面流保活', passed: Boolean(ka.desktopModel), status: ka.desktopModel ? '已通过' : '未命中', detail: ka.desktopModel || '免费模型均未响应' },
                    { name: 'Web会话保活', passed: Boolean(ka.webConvId), status: ka.webConvId ? '已通过' : '未命中', detail: ka.webConvId ? `会话 ${ka.webConvId.slice(0, 8)}` : '会话创建未命中' },
                ];
                return {
                    success: ok,
                    message: ok
                        ? `国际版保活完成：桌面流=${ka.desktopModel || '未命中'}，Web会话=${ka.webConvId || '未命中'}`
                        : '国际版保活失败：所有免费模型流式与 Web 会话探测均未成功',
                    rewardSummary: ka.webConvId ? 'Web 日活已触发' : ka.desktopModel ? '流式保活通过' : undefined,
                    data: { ...ka, items },
                };
            }
            if (activityId === 'get_activity_status') {
                const res = await transport.requestJson(account, {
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
                return fetchWorkBuddyQuota(transport, account, 'intl');
            }
            return { success: false, message: `WorkBuddy 国际版不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const token = getWorkBuddyToken(account);
            if (!token)
                return {};
            const base = getWorkBuddyEndpoint(account, 'intl');
            const headers = buildWorkBuddyBillingHeaders(account, 'intl');
            try {
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${base}/billing/meter/checkin-activity-status`,
                    headers,
                    body: {},
                    timeoutMs: 15_000,
                });
                if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: res.status === 401 || res.status === 403 ? '凭证已失效' : `探测失败(${res.status})`,
                            detail: String(res.data?.msg || res.data?.message || `HTTP ${res.status}`),
                            checkedAt: Date.now(),
                        },
                    };
                }
                const d = res.data?.data ?? {};
                const todayDone = Boolean(d.today_checked_in ?? d.todayCheckedIn);
                const active = d.active !== false;
                const streak = Number(d.streak_days ?? d.streakDays ?? 0);
                const dailyCredit = Number(d.daily_credit ?? d.today_credit ?? 0) || 0;
                const cumDays = Number(d.cumulative_days ?? d.cumulativeDays ?? 0) || 0;
                const milestones = Array.isArray(d.milestones) ? d.milestones : [];
                const nextMs = milestones.find((m) => !m?.claimed);
                const msNote = nextMs ? `（累计 ${cumDays}/${nextMs.days} 天可再领 +${nextMs.credit} 点）` : '';
                return {
                    checkin: todayDone
                        ? {
                            activityId: 'checkin',
                            status: 'completed',
                            label: `今日已签${streak > 0 ? ` · 连签${streak}天` : ''}`,
                            detail: `国际版今日打卡已完成${msNote}`,
                            checkedAt: Date.now(),
                        }
                        : active
                            ? {
                                activityId: 'checkin',
                                status: 'claimable',
                                label: `今日可打卡${dailyCredit > 0 ? ` (+${dailyCredit}点)` : ''}`,
                                detail: `国际版每日打卡开放中，今日尚未打卡${msNote}`,
                                ...(dailyCredit > 0 ? { rewardHint: `+${dailyCredit} 点` } : {}),
                                checkedAt: Date.now(),
                            }
                            : {
                                activityId: 'checkin',
                                status: 'ineligible',
                                label: '打卡未开放',
                                detail: '上游返回 active=false',
                                checkedAt: Date.now(),
                            },
                };
            }
            catch (err) {
                return {
                    checkin: {
                        activityId: 'checkin',
                        status: 'error',
                        label: '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    },
                };
            }
        },
        async refreshCredentials(account) {
            return refreshWorkBuddyCredentials(transport, account, 'intl');
        },
        async syncModels(account) {
            return syncWorkBuddyModels(transport, account, 'intl');
        },
    };
}
