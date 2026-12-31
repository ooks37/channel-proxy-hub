// Meoo (秒悟 meoo.com) first-class ZYAPI channel pod.
// Auth: CLI Device Authorization (POST https://meoo.com/api/v1/cli/auth/session -> meoo.com/cli/login?session_id=...)
//       + manual personal AK (meoo_ak_...), project AK, or Cookie paste.
// Upstream: OpenAI-compatible gateway at https://api.meoo.host/meoo-ai/compatible-mode/v1 (via Project AK).
// Activities: Daily login points check-in (GET /api/mc/entitlement/init with Cookie) + Points balance & expiry grants.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const MEOO_ORIGIN = 'https://meoo.com';
export const MEOO_GATEWAY = 'https://api.meoo.host/meoo-ai/compatible-mode/v1';
const MEOO_CLIENT_HEADERS = { 'X-Meoo-Client': 'cli' };
export function getMeooWebUa() {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

export const MEOO_DEFAULT_MODELS = [
    ['deepseek-v3.2', 'DeepSeek V3.2 (Meoo)', true, false, 131072, 32768],
    ['qwen3-max', 'Qwen3 Max (Meoo)', true, true, 262144, 32768],
    ['glm-5', 'GLM-5 (Meoo)', true, false, 200000, 32768],
    ['kimi-k2.5', 'Kimi K2.5 (Meoo)', true, true, 262144, 32768],
    ['claude-sonnet-4-5', 'Claude Sonnet 4.5 (Meoo)', true, true, 200000, 32768],
].map(([id, displayName, reasoning, vision, maxInputTokens, maxOutputTokens]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`meoo/${id}`],
    capabilities: {
        chat: true,
        vision,
        tools: true,
        reasoning,
        protocols: ['chat', 'messages', 'responses'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

export function parseMeooAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let apiKey = String(src.apiKey || src.personalAk || '').trim();
    let projectAk = String(src.projectAk || src.project_ak || '').trim();
    let cookie = String(src.cookieHeader || src.cookie || '').trim();
    let userId = String(src.userId || src.uid || '').trim();
    let username = String(src.username || '').trim();
    let project = String(src.project || '').trim();

    for (const c of [src.sessionJson, src.session_json, src.token, src.apiKey]) {
        if (typeof c !== 'string' || !c.trim()) continue;
        const t = c.trim();
        if (t.startsWith('{')) {
            try {
                const p = JSON.parse(t);
                if (!apiKey) apiKey = String(p.apiKey || p.personalAk || p.ak || '').trim();
                if (!projectAk) projectAk = String(p.projectAk || p.meooProjectApiKey || '').trim();
                if (!cookie) cookie = String(p.cookie || p.cookieHeader || '').trim();
                if (!userId) userId = String(p.userId || p.uid || '').trim();
                if (!username) username = String(p.username || p.nickname || '').trim();
                if (!project) project = String(p.project || '').trim();
            } catch {}
        } else if (/^meoo_ak_/i.test(t) && !apiKey) {
            apiKey = t;
        }
    }
    if (apiKey && !/^meoo_ak_/i.test(apiKey) && !projectAk) {
        projectAk = apiKey;
        apiKey = '';
    }
    return {
        hasCredential: Boolean(apiKey || projectAk),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(projectAk ? { projectAk } : {}),
            ...(cookie ? { cookieHeader: cookie } : {}),
            ...(userId ? { uid: userId, userId } : {}),
            ...(username ? { username } : {}),
            ...(project ? { project } : {}),
        },
        userId,
        username,
    };
}

export async function initMeooDeviceLogin(doRequest) {
    const res = await doRequest({
        method: 'POST',
        url: `${MEOO_ORIGIN}/api/v1/cli/auth/session`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...MEOO_CLIENT_HEADERS,
        },
        body: {},
        timeoutMs: 18_000,
    });
    const sessionId = String(res.data?.data?.sessionId || '').trim();
    if (res.status < 200 || res.status >= 300 || !sessionId) {
        throw new Error(`秒悟 Meoo 创建设备授权会话失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    return {
        sessionId,
        authUrl: `${MEOO_ORIGIN}/cli/login?session_id=${encodeURIComponent(sessionId)}`,
        intervalMs: 2500,
        expiresAt: Date.now() + 10 * 60_000,
    };
}

export async function pollMeooDeviceLogin(doRequest, sessionId) {
    const res = await doRequest({
        method: 'GET',
        url: `${MEOO_ORIGIN}/api/v1/cli/auth/session/${encodeURIComponent(sessionId)}`,
        headers: { Accept: 'application/json', ...MEOO_CLIENT_HEADERS },
        timeoutMs: 15_000,
    });
    const data = res.data?.data || {};
    const status = String(data.status || 'pending').trim().toLowerCase();
    if (status === 'approved') {
        const apiKey = String(data.apiKey || '').trim();
        if (!apiKey) return { status: 'failed', error: 'Meoo 授权已通过但未返回个人 AK' };
        return {
            status: 'approved',
            apiKey,
            userId: String(data.userId || '').trim(),
            username: String(data.username || '').trim(),
        };
    }
    if (status === 'expired') return { status: 'expired', error: '秒悟 Meoo 授权会话已过期' };
    if (status === 'denied') return { status: 'failed', error: '用户拒绝了秒悟 Meoo 授权' };
    return { status: 'pending' };
}

export async function ensureMeooProjectAk(doRequest, creds = {}) {
    if (creds.projectAk) {
        return { projectAk: String(creds.projectAk), project: String(creds.project || '') };
    }
    const ak = String(creds.apiKey || '').trim();
    if (!ak) throw new Error('秒悟 Meoo 缺少个人 AK (meoo_ak_...) 或项目 AK');
    const authHeaders = { Accept: 'application/json', Authorization: `Bearer ${ak}`, ...MEOO_CLIENT_HEADERS };

    let userId = String(creds.uid || creds.userId || '').trim();
    if (!userId) {
        const idRes = await doRequest({
            method: 'GET',
            url: `${MEOO_ORIGIN}/open/v1/cli-compat/account/identity`,
            headers: authHeaders,
            timeoutMs: 15_000,
        }).catch(() => null);
        userId = String(idRes?.data?.data?.userId || idRes?.data?.data?.id || idRes?.data?.userId || '').trim();
    }

    const listRes = await doRequest({
        method: 'GET',
        url: `${MEOO_ORIGIN}/open/v1/cli-compat/projects?page=1&page_size=100`,
        headers: authHeaders,
        timeoutMs: 18_000,
    });
    const list = Array.isArray(listRes.data?.data?.list) ? listRes.data.data.list : (Array.isArray(listRes.data?.data) ? listRes.data.data : []);
    const candidates = list.filter((p) => {
        const urlId = String(p?.url_id || '').trim();
        if (!urlId) return false;
        if (userId && p?.creator_user_id && String(p.creator_user_id) !== userId) return false;
        if (/^(frozen|deleted|removed|disabled|banned)$/i.test(String(p?.status || ''))) return false;
        const access = p?.custom_conf?.service_access || {};
        return access.enabled === true && String(access.ak_status || '') === 'active';
    });

    for (const p of candidates) {
        const envRes = await doRequest({
            method: 'GET',
            url: `${MEOO_ORIGIN}/open/v1/cli-compat/projects/${encodeURIComponent(p.url_id)}/cloud/environment`,
            headers: authHeaders,
            timeoutMs: 18_000,
        }).catch(() => null);
        const key = String(envRes?.data?.data?.meooProjectApiKey || envRes?.data?.meooProjectApiKey || '').trim();
        if (key) {
            return { projectAk: key, project: String(p.url_id), uid: userId };
        }
    }
    throw new Error('秒悟 Meoo 账号下未找到已开通云服务且状态正常的项目，请先在 meoo.com 控制台开通云服务或直接粘贴项目 AK');
}

function parseCnIsoMs(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}+08:00`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
}

function classifyMeooError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?api.?key|expired|ak.*失效/.test(lower)) return 'token_expired';
    if (status === 429 || /insufficient|quota|points|余额不足|积分不足|rate.?limit/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createMeooChannel(transport) {
    return {
        meta: {
            id: 'meoo',
            name: '秒悟 Meoo',
            edition: '国内版',
            region: 'cn',
            description: '秒悟 Meoo（meoo.com）OpenAI 兼容网关：支持官方 CLI 设备授权自动复用项目 AK，含积分余额/过期批次查询与每日登录积分签到',
            defaultEndpoint: MEOO_GATEWAY,
            defaultMaxConcurrency: 4,
            defaultCheckinCron: '12 9 * * *',
            defaultModels: MEOO_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: '秒悟 CLI 设备授权登录（推荐）', description: '打开 meoo.com/cli/login 确认授权后自动获取个人 AK 并复用已开通云服务的项目 AK' },
                { id: 'token', label: '粘贴个人 AK / 项目 AK / Cookie JSON', description: '支持粘贴 meoo_ak_… 个人 AK、项目 AK 或附带网页 Cookie（解锁每日登录积分签到）' },
            ],
            authFields: [
                { key: 'apiKey', label: '个人 AK (meoo_ak_…)', type: 'password', required: false },
                { key: 'projectAk', label: '项目 AK（可选，自动从个人 AK 读取）', type: 'password', required: false },
                { key: 'cookieHeader', label: '网页 Cookie（可选，用于每日签到）', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日登录积分签到',
                    description: '使用网页 Cookie 调用 /api/mc/entitlement/init 领取今日登录赠送积分',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询秒悟积分与批次',
                    description: '查询可用积分总额（配置网页 Cookie 时一并返回 7 天/周期过期批次）',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持秒悟设备授权一键登录，或直接粘贴个人 AK (meoo_ak_...) / 项目 AK / 含 Cookie JSON',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const resolved = await ensureMeooProjectAk((o) => transport.requestJson(account, o), creds);
            const upstreamModel = String(req.upstreamModel || req.model || 'deepseek-v3.2').replace(/^meoo\//i, '').trim();
            return {
                method: 'POST',
                url: `${MEOO_GATEWAY}/chat/completions`,
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${resolved.projectAk}`,
                },
                body: { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyMeooError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            const resolved = await ensureMeooProjectAk((o) => transport.requestJson(account, o), creds).catch(() => null);
            if (!resolved?.projectAk) return MEOO_DEFAULT_MODELS;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${MEOO_GATEWAY}/models`,
                headers: { Accept: 'application/json', Authorization: `Bearer ${resolved.projectAk}` },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`秒悟 Meoo 模型目录拉取失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const out = list
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => {
                    const id = m.id.trim();
                    return {
                        modelId: id,
                        upstreamId: id,
                        displayName: String(m.name || id),
                        aliases: [`meoo/${id}`],
                        capabilities: {
                            chat: true,
                            vision: /vision|vl|4o|gemini|claude|kimi|qwen/i.test(id),
                            tools: true,
                            reasoning: /r1|reason|think|claude|deepseek|glm|qwen|kimi/i.test(id),
                            protocols: ['chat', 'messages', 'responses'],
                            maxInputTokens: Number(m.context_length || m.context_window) || 131072,
                            maxOutputTokens: Number(m.max_output_tokens) || 32768,
                        },
                    };
                });
            return out.length > 0 ? out : MEOO_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            const creds = account.credentials || {};
            if (activityId === 'checkin') {
                const cookie = String(creds.cookieHeader || '').trim();
                if (!cookie) {
                    return { ok: true, skipped: true, message: '秒悟每日登录积分需要补充网页 Cookie（设备授权不含网页 Cookie）' };
                }
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${MEOO_ORIGIN}/api/mc/entitlement/init`,
                    headers: {
                        Accept: 'application/json',
                        Cookie: cookie,
                        Referer: `${MEOO_ORIGIN}/`,
                        'User-Agent': getMeooWebUa(),
                    },
                    timeoutMs: 15_000,
                });
                if (res.status === 401 || res.status === 403) {
                    return { ok: false, message: '秒悟网页 Cookie 已过期，请重新粘贴' };
                }
                if (res.status < 200 || res.status >= 300) {
                    return { ok: false, message: `秒悟每日签到失败 (HTTP ${res.status})` };
                }
                const d = res.data?.data || {};
                if (d.dailyLoginSkipReason === 'ALREADY_GRANTED_TODAY') {
                    return { ok: true, alreadyDone: true, message: `秒悟今日已领取登录积分${d.dailyLoginBalanceAfter != null ? ` · 余额 ${d.dailyLoginBalanceAfter}` : ''}` };
                }
                if (d.dailyLoginGranted === true) {
                    return {
                        ok: true,
                        message: `秒悟签到成功！获得 +${Number(d.dailyLoginGrantAmount) || 0} 积分${d.dailyLoginBalanceAfter != null ? ` · 余额 ${d.dailyLoginBalanceAfter}` : ''}`,
                    };
                }
                return { ok: true, skipped: true, message: '秒悟今日未发放登录积分（无已领标记）' };
            }

            if (activityId === 'get_balance') {
                const ak = String(creds.apiKey || '').trim();
                let remain = null;
                let patch = {};
                if (ak) {
                    const res = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${MEOO_ORIGIN}/open/v1/cli-compat/account/points`,
                        headers: { Accept: 'application/json', Authorization: `Bearer ${ak}`, ...MEOO_CLIENT_HEADERS },
                        timeoutMs: 15_000,
                    });
                    if (res.status >= 200 && res.status < 300) {
                        const v = Number(res.data?.data?.account?.availableBalance);
                        if (Number.isFinite(v)) remain = v;
                    }
                    if (!creds.projectAk) {
                        const got = await ensureMeooProjectAk((o) => transport.requestJson(account, o), creds).catch(() => null);
                        if (got?.projectAk) patch = { projectAk: got.projectAk, ...(got.project ? { project: got.project } : {}), ...(got.uid ? { uid: got.uid } : {}) };
                    }
                }
                const packages = [];
                let nearestExpiryAt = null;
                let expiringRemain = 0;
                const cookie = String(creds.cookieHeader || '').trim();
                if (cookie) {
                    const gr = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${MEOO_ORIGIN}/api/mc/entitlement/get`,
                        headers: { Accept: 'application/json', Cookie: cookie, Referer: `${MEOO_ORIGIN}/`, 'User-Agent': getMeooWebUa() },
                        timeoutMs: 15_000,
                    }).catch(() => null);
                    const grants = Array.isArray(gr?.data?.data?.userPointInfo?.activeGrants) ? gr.data.data.userPointInfo.activeGrants : [];
                    for (const g of grants) {
                        const label = String(g?.sourceType || '').toUpperCase() === 'DAILY_LOGIN' ? '登录赠送(7天)' : (String(g?.sourceTypeName || g?.sourceType || '积分包'));
                        for (const gd of Array.isArray(g?.grantDetails) ? g.grantDetails : []) {
                            const r = Number(gd?.remainingAmount);
                            if (!Number.isFinite(r) || r <= 0) continue;
                            const expMs = parseCnIsoMs(gd?.expiresDate);
                            packages.push({ name: label, remain: r, total: r, used: 0, ...(expMs ? { expiryAt: expMs } : {}) });
                            if (expMs && (!nearestExpiryAt || expMs < nearestExpiryAt)) {
                                nearestExpiryAt = expMs;
                                expiringRemain = r;
                            }
                        }
                    }
                }
                return {
                    ok: true,
                    message: remain != null ? `秒悟 Meoo 当前可用积分：${remain}` : '秒悟 Meoo 项目 AK 就绪（需个人 meoo_ak_ 查询积分总额）',
                    quotaUpdate: {
                        remainKnown: remain != null,
                        remain,
                        planName: '秒悟积分池',
                        packages,
                        nearestExpiryAt,
                        expiringRemain,
                    },
                    ...(Object.keys(patch).length > 0 ? { credentialPatch: patch } : {}),
                };
            }
            return { ok: false, message: `未知活动: ${activityId}` };
        },
    };
}
