// MoBook (书灵墨宝 mobook.me) first-class ZYAPI channel pod.
// Auth: Phone + SMS OTP (via deviceToken so web sessions aren't kicked), Cookie (_tk=...; _uid=...),
//       or direct desktop API Key (dcg-...).
// Upstream: OpenAI Chat at https://model-gateway.shuwenda.com/v1/chat/completions
//           + Image Gen at https://model-gateway.shuwenda.com/v3/images/generations.
// Activities: Daily Check-in (每日签到领墨滴) + Ink-drop balance query (查询墨滴余额).

import crypto from 'node:crypto';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const MOBOOK_GATEWAY = 'https://api-gateway.shuwenda.com';
export const MOBOOK_MODEL_GATEWAY = 'https://model-gateway.shuwenda.com/v1';
export const MOBOOK_MEDIA_GATEWAY_V3 = 'https://model-gateway.shuwenda.com/v3';
export const MOBOOK_APP_KEY = '2A1C74D315CB4A01BF3DA8983695AFE2';
export const MOBOOK_APP_SECRET = '34E9023008EA445AAE6CC075CC954F46';
export const MOBOOK_VERSION = '1.0.0';
export function getMoBookVersion() {
    return getDynamicClientVersion('mobook', MOBOOK_VERSION);
}
export const MOBOOK_APP_ID = 40;
export const MOBOOK_DESKTOP_APP_ID = 200;
export const MOBOOK_ORG_ID = 1000;
export const MOBOOK_DOMAIN_ID = 1000;

const MOBOOK_CATALOG = [
    ['deepseek-v4-pro', 'DeepSeek-V4-Pro', 0.42, 1048576, 393216, false],
    ['qwen4-max', 'Qwen4-Max', 0.46, 983616, 131072, true],
    ['qwen3.8-max', 'Qwen3.8-Max', 0.56, 983616, 131072, true],
    ['qwen3.8-flash', 'Qwen3.8-Flash', 0.04, 983616, 131072, true],
    ['qwen3.7-plus', 'Qwen3.7-Plus', 0.06, 983616, 131072, true],
    ['kimi-k3.1-pro', 'Kimi-K3.1-Pro', 0.78, 1048576, 131072, true],
    ['kimi-k3.1-pro-highspeed', 'Kimi-K3.1-Pro-HighSpeed', 1.56, 1048576, 131072, true],
    ['kimi-k3', 'Kimi-K3', 1.18, 1048576, 131072, true],
    ['kimi-k2.8-preview', 'Kimi-K2.8-Preview', 0.36, 1048576, 131072, true],
    ['kimi-k2.7-code', 'Kimi-K2.7-Code', 0.36, 262144, 131072, true],
    ['glm-5.4', 'GLM-5.4', 0.41, 1048576, 131072, false],
    ['glm-5.3', 'GLM-5.3', 0.41, 1048576, 131072, false],
    ['glm-5.3-flash', 'GLM-5.3-Flash', 0.04, 1048576, 131072, true],
    ['glm-5.2', 'GLM-5.2', 0.41, 1048576, 131072, false],
    ['minimax-m4', 'MiniMax-M4', 0.11, 1000000, 131072, true],
    ['minimax-m3', 'MiniMax-M3', 0.11, 1000000, 131072, true],
    ['doubao-seed-2.0-pro', 'Doubao-Seed-2.0-Pro', 0.29, 262144, 131072, true],
    ['hy4', 'Tencent-Hy4', 0.28, 960000, 65536, true],
    ['hy4-flash', 'Tencent-Hy4-Flash', 0.03, 960000, 65536, true],
];

const MOBOOK_IMAGE_MODEL = {
    modelId: 'mobook-image',
    upstreamId: 'mobook-image',
    displayName: '书灵墨宝 · 文生图 (v3)',
    aliases: ['mobook/image'],
    capabilities: {
        chat: false,
        image: true,
        imageGeneration: true,
        vision: false,
        tools: false,
        reasoning: false,
        protocols: ['images'],
        description: '书灵墨宝模型网关 /v3/images/generations 文生图接口',
    },
};

export const MOBOOK_DEFAULT_MODELS = [
    ...MOBOOK_CATALOG.map(([id, displayName, rate, maxInputTokens, maxOutputTokens, vision]) => ({
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [`mobook/${id}`],
        capabilities: {
            chat: true,
            vision,
            tools: true,
            reasoning: false,
            protocols: ['chat', 'messages', 'responses'],
            maxInputTokens,
            maxOutputTokens,
            creditMultiplier: `${rate}x`,
        },
    })),
    MOBOOK_IMAGE_MODEL,
];

const MOBOOK_CATALOG_BY_ID = new Map(MOBOOK_DEFAULT_MODELS.map((m) => [m.modelId, m]));

const md5Upper = (text) => crypto.createHash('md5').update(String(text), 'utf8').digest('hex').toUpperCase();

export function signMoBookRequest(data, timestamp, apiPath) {
    const all = { timestamp, path: apiPath, version: getMoBookVersion(), ...(data || {}) };
    const joined = Object.keys(all)
        .sort()
        .map((key) => {
            const val = all[key];
            if (val === undefined) return '';
            return key + (typeof val === 'object' && val !== null ? JSON.stringify(val) : String(val));
        })
        .join('');
    return md5Upper(joined + MOBOOK_APP_SECRET);
}

export async function callMoBookApi(doRequest, cred, apiPath, data = {}, { method = 'POST', timeoutMs = 20_000 } = {}) {
    const meta = {
        _orgId: Number(cred?.orgId) || MOBOOK_ORG_ID,
        _domainId: MOBOOK_DOMAIN_ID,
        _appId: Number(cred?.appId) || MOBOOK_APP_ID,
        _userId: Number(cred?.uid) || 0,
    };
    const body = { ...meta, ...data };
    const timestamp = Date.now();
    const sign = signMoBookRequest(body, timestamp, apiPath);
    const querySource = method === 'GET' ? body : meta;
    const query = new URLSearchParams(
        Object.entries(querySource).map(([k, v]) => [k, typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)]),
    ).toString();
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(cred?.tk ? { authorization: String(cred.tk) } : {}),
        appkey: MOBOOK_APP_KEY,
        sign,
        timestamp: String(timestamp),
        version: getMoBookVersion(),
        locale: 'zh-CN',
        platform: String(cred?.platform || 'web'),
        source_system: 'dcg-agent-web',
        app_version: getMoBookVersion(),
        user_id: String(meta._userId),
        org_id: String(meta._orgId),
    };
    const res = await doRequest({
        method,
        url: `${MOBOOK_GATEWAY}${apiPath}?${query}`,
        headers,
        ...(method !== 'GET' ? { body } : {}),
        timeoutMs,
    });
    if (res.status === 401 || res.status === 403) {
        const err = new Error(`墨宝登录态已失效 (HTTP ${res.status})`);
        err.httpStatus = res.status;
        throw err;
    }
    const payload = res.data && typeof res.data === 'object' ? res.data : null;
    if (res.status < 200 || res.status >= 300 || !payload) {
        throw new Error(`墨宝接口 ${apiPath} 失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
    }
    const code = Number(payload.code);
    if (Number.isFinite(code) && code !== 0) {
        const err = new Error(`墨宝接口 ${apiPath} 报错 (code ${code}): ${String(payload.message || payload.msg || '未知错误')}`);
        err.code = String(code);
        throw err;
    }
    return payload.data;
}

export function extractMoBookCookieFields(raw) {
    const s = String(raw || '').trim();
    const tkMatch = /(?:^|[;\s])_tk\s*=\s*([^;\s]+)/i.exec(s);
    const uidMatch = /(?:^|[;\s])_uid\s*=\s*([^;\s]+)/i.exec(s);
    return {
        tk: tkMatch ? decodeURIComponent(tkMatch[1].trim()) : '',
        uid: uidMatch ? decodeURIComponent(uidMatch[1].trim()) : '',
    };
}

export function parseMoBookAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let tk = String(src.tk || src.accessToken || '').trim();
    let uid = String(src.uid || src.userId || '').trim();
    let apiKey = String(src.apiKey || src.api_key || '').trim();
    let phone = String(src.phone || src.mobile || '').trim();
    let deviceToken = String(src.deviceToken || '').trim();
    let baseUrl = String(src.baseUrl || '').trim();

    for (const c of [src.sessionJson, src.session_json, src.cookieHeader, src.cookie, src.token, src.apiKey]) {
        if (typeof c !== 'string' || !c.trim()) continue;
        const t = c.trim();
        if (t.startsWith('{')) {
            try {
                const p = JSON.parse(t);
                if (!tk) tk = String(p.tk || p._tk || p.token || p.accessToken || '').trim();
                if (!uid) uid = String(p.uid || p._uid || p.userId || '').trim();
                if (!apiKey) apiKey = String(p.apiKey || p.api_key || '').trim();
                if (!phone) phone = String(p.phone || p.mobile || '').trim();
                if (!deviceToken) deviceToken = String(p.deviceToken || '').trim();
                if (p.cookie || p.cookieHeader) {
                    const f = extractMoBookCookieFields(p.cookie || p.cookieHeader);
                    if (!tk && f.tk) tk = f.tk;
                    if (!uid && f.uid) uid = f.uid;
                }
            } catch {}
        } else {
            if (/^dcg-/i.test(t) && !apiKey) apiKey = t;
            const f = extractMoBookCookieFields(t);
            if (!tk && f.tk) tk = f.tk;
            if (!uid && f.uid) uid = f.uid;
        }
    }
    if (tk && /^dcg-/i.test(tk) && !apiKey) {
        apiKey = tk;
        tk = '';
    }
    return {
        hasCredential: Boolean(apiKey || tk),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(tk ? { tk } : {}),
            ...(uid ? { uid } : {}),
            ...(phone ? { phone } : {}),
            ...(deviceToken ? { deviceToken } : {}),
            ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
        },
        uid,
        phone,
    };
}

export async function sendMoBookSms(doRequest, mobileNo) {
    const phone = String(mobileNo || '').replace(/\D/g, '').replace(/^86(?=1[3-9]\d{9}$)/, '');
    if (!/^1[3-9]\d{9}$/.test(phone)) throw new Error('请输入有效的 11 位中国大陆手机号');
    const verify = await callMoBookApi(doRequest, { tk: '', uid: '' }, '/user/verifyConfig', {}).catch(() => null);
    if (verify?.captchaEnable === true) {
        throw new Error('墨宝本次短信登录触发了人机验证（阿里云滑块），请在浏览器登录 https://mobook.me 后复制 Cookie (_tk=...; _uid=...) 粘贴登录');
    }
    await callMoBookApi(doRequest, { tk: '', uid: '' }, '/user/generateCode', { mobileNo: phone });
    return { mobileNo: phone };
}

export async function verifyMoBookSms(doRequest, mobileNo, verificationCode, deviceToken = '') {
    const phone = String(mobileNo || '').replace(/\D/g, '').replace(/^86(?=1[3-9]\d{9}$)/, '');
    const code = String(verificationCode || '').replace(/\s+/g, '');
    if (!/^1[3-9]\d{9}$/.test(phone)) throw new Error('请输入有效的 11 位中国大陆手机号');
    if (!/^\d{4,8}$/.test(code)) throw new Error('请输入有效的 4-6 位短信验证码');
    const devTok = deviceToken || `cph-${crypto.randomBytes(12).toString('hex')}`;
    const data = await callMoBookApi(doRequest, { tk: '', uid: '' }, '/user/login', {
        mobileNo: phone,
        verificationCode: code,
        deviceToken: devTok,
    });
    const tk = String(data?.token || '').trim();
    const uid = String(data?.userId || '').trim();
    if (!tk) throw new Error('墨宝登录成功但未返回 token');
    return { tk, uid, phone, deviceToken: devTok };
}

export async function fetchMoBookApiKey(doRequest, cred) {
    let data = null;
    try {
        data = await callMoBookApi(doRequest, cred, '/organization/getApiKeyConfigDetail', {});
    } catch (err) {
        if (String(err?.code) !== '2022') throw err;
    }
    let apiKey = String(data?.openClawProviders?.apiKey || '').trim();
    if (!apiKey) {
        data = await callMoBookApi(
            doRequest,
            { ...cred, appId: MOBOOK_DESKTOP_APP_ID, platform: 'desktop' },
            '/organization/getApiKeyConfigDetail',
            {},
        );
        apiKey = String(data?.openClawProviders?.apiKey || '').trim();
    }
    if (!apiKey) throw new Error('墨宝未返回 API Key（请确认账号已开通服务）');
    return {
        apiKey,
        baseUrl: String(data?.openClawProviders?.baseUrl || '').trim().replace(/\/+$/, '') || MOBOOK_MODEL_GATEWAY,
    };
}

function classifyMoBookError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?api.?key|未登录|token.*失效/.test(lower)) return 'token_expired';
    if (status === 429 || /insufficient|balance|墨滴不足|余额不足|quota|rate.?limit/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createMoBookChannel(transport) {
    return {
        meta: {
            id: 'mobook',
            name: '书灵墨宝 MoBook',
            edition: '国内版',
            region: 'cn',
            description: '书灵墨宝（mobook.me）多模型网关：覆盖 Qwen4/Kimi-K3.1/GLM-5.4/DeepSeek-V4/MiniMax-M4，支持短信/Cookie/Key 登录、原生生图与每日签到领墨滴',
            defaultEndpoint: MOBOOK_MODEL_GATEWAY,
            defaultMaxConcurrency: 4,
            defaultCheckinCron: '10 9 * * *',
            defaultModels: MOBOOK_DEFAULT_MODELS,
            loginModes: [
                { id: 'sms', label: '手机号 + 短信验证码登录（推荐）', description: '通过独立 deviceToken 登记客户端会话（不顶掉网页端），自动换取 dcg- 模型网关 Key 并解锁每日签到' },
                { id: 'token', label: '粘贴 Cookie (_tk; _uid) 或 API Key (dcg-…)', description: '粘贴浏览器 _tk=...; _uid=... 完整 Cookie（支持签到+余额）或直接粘贴桌面端 dcg- API Key' },
            ],
            authFields: [
                { key: 'apiKey', label: 'MoBook API Key (dcg-…)', type: 'password', required: false },
                { key: 'tk', label: '网页会话 _tk', type: 'password', required: false },
                { key: 'uid', label: '用户 _uid', type: 'text', required: false },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日签到领墨滴',
                    description: '自动领取书灵墨宝当日签到墨滴积分',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询墨滴余额',
                    description: '查询书灵墨宝账户当前可用墨滴积分',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                sms: true,
                token: true,
                tokenHint: '支持手机号短信验证码登录，或粘贴完整 Cookie (_tk=...; _uid=...) / 桌面端 API Key (dcg-...)',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            let apiKey = String(creds.apiKey || '').trim();
            let baseUrl = String(creds.baseUrl || MOBOOK_MODEL_GATEWAY).replace(/\/+$/, '');
            if (!apiKey && creds.tk) {
                const fetched = await fetchMoBookApiKey((o) => transport.requestJson(account, o), creds);
                apiKey = fetched.apiKey;
                baseUrl = fetched.baseUrl || baseUrl;
            }
            if (!apiKey) throw new Error('书灵墨宝账号缺少 API Key (dcg-...) 或 Cookie (_tk)');
            const upstreamModel = String(req.upstreamModel || req.model || 'deepseek-v4-pro').replace(/^mobook\//i, '').trim();
            if (req.protocol === 'images') {
                const mediaBase = baseUrl.replace(/\/v1$/i, '/v3');
                const imgBody = { ...(req.rawBody || req.body || {}) };
                delete imgBody.model;
                return {
                    method: 'POST',
                    url: `${mediaBase}/images/generations`,
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${apiKey}`,
                    },
                    body: imgBody,
                    disguiseReport: `书灵墨宝 Images (${mediaBase}/images/generations)`,
                    upstreamProtocol: 'openai-chat',
                    rawPassthrough: true,
                };
            }
            return {
                method: 'POST',
                url: `${baseUrl}/chat/completions`,
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                body: { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyMoBookError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            let apiKey = String(creds.apiKey || '').trim();
            if (!apiKey && creds.tk) {
                const fetched = await fetchMoBookApiKey((o) => transport.requestJson(account, o), creds).catch(() => null);
                if (fetched?.apiKey) apiKey = fetched.apiKey;
            }
            const showMap = new Map();
            if (creds.tk) {
                const show = await callMoBookApi((o) => transport.requestJson(account, o), creds, '/modelgw/v1/model-show', {}, { method: 'GET' }).catch(() => null);
                for (const m of Array.isArray(show) ? show : []) {
                    const id = String(m?.modelCode || '').trim();
                    if (!id) continue;
                    const mult = Number(m.multiplier);
                    showMap.set(id, {
                        name: String(m.name || '').trim() || id,
                        multiplier: Number.isFinite(mult) && mult >= 0 ? mult : null,
                    });
                }
            }
            let liveIds = [];
            if (apiKey) {
                const baseUrl = String(creds.baseUrl || MOBOOK_MODEL_GATEWAY).replace(/\/+$/, '');
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${baseUrl}/models`,
                    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
                    timeoutMs: 18_000,
                }).catch(() => null);
                if (res && res.status >= 200 && res.status < 300) {
                    const arr = Array.isArray(res.data?.data) ? res.data.data : [];
                    liveIds = arr.map((m) => String(m?.id || '').trim()).filter((id) => id && !/^test-/i.test(id));
                }
            }
            const seen = new Set();
            const out = [];
            const addOne = (id) => {
                if (!id || seen.has(id)) return;
                seen.add(id);
                const known = MOBOOK_CATALOG_BY_ID.get(id);
                const live = showMap.get(id);
                const lower = id.toLowerCase();
                const isVideo = /^(?:sora|veo|kling|runway|luma|seedance|cogvideo|hailuo|vidu|pixverse|pika)|video/i.test(lower);
                const isImage = !isVideo && /dall-e|gpt-image|flux|sdxl|imagen|kolors|cogview|image|seedream|jimeng|wanx|recraft|ideogram/i.test(lower);
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: live?.name || known?.displayName || id,
                    aliases: [`mobook/${id}`],
                    capabilities: {
                        ...(known?.capabilities || {
                            chat: !isImage && !isVideo,
                            vision: false,
                            tools: !isImage && !isVideo,
                            reasoning: false,
                            protocols: isImage ? ['images'] : isVideo ? ['videos'] : ['chat', 'messages', 'responses'],
                            ...(isImage ? { image: true, imageGeneration: true } : {}),
                            ...(isVideo ? { video: true, videoGeneration: true } : {}),
                            maxInputTokens: 262144,
                            maxOutputTokens: 131072,
                        }),
                        ...(live?.multiplier != null ? { creditMultiplier: `${live.multiplier}x` } : {}),
                    },
                });
            };
            for (const id of liveIds) addOne(id);
            for (const id of showMap.keys()) addOne(id);
            if (!seen.has(MOBOOK_IMAGE_MODEL.modelId)) {
                out.push({ ...MOBOOK_IMAGE_MODEL, capabilities: { ...MOBOOK_IMAGE_MODEL.capabilities, syncedAt: Date.now() } });
            }
            return out.length > 0 ? out : MOBOOK_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            const creds = account.credentials || {};
            if (!creds.tk) {
                if (activityId === 'get_balance' && creds.apiKey) {
                    return {
                        ok: true,
                        message: '当前为纯 API Key 模式（完整墨滴余额与每日签到需要粘贴 _tk/_uid Cookie 或使用短信登录）',
                        quotaUpdate: { remainKnown: false, planName: 'API Key 模式' },
                    };
                }
                return { ok: false, message: '书灵墨宝签到与余额查询需要网页会话 (_tk / _uid Cookie)' };
            }
            if (activityId === 'checkin') {
                const act = await callMoBookApi((o) => transport.requestJson(account, o), creds, '/activity/getUserCheckinActivity', {
                    userId: Number(creds.uid) || 0,
                    appId: MOBOOK_APP_ID,
                    _appId: MOBOOK_APP_ID,
                });
                const activityIdNum = Number(act?.activity?.activityId);
                if (!Number.isFinite(activityIdNum) || activityIdNum <= 0) {
                    return { ok: true, skipped: true, message: '书灵墨宝当前暂无进行中的签到活动' };
                }
                try {
                    const res = await callMoBookApi((o) => transport.requestJson(account, o), creds, '/activity/dailyCheckin', {
                        userId: Number(creds.uid) || 0,
                        activityId: activityIdNum,
                    });
                    const pts = Number(res?.point ?? res?.points ?? act?.activityRule?.benefit?.point ?? 0);
                    return {
                        ok: true,
                        message: pts > 0 ? `书灵墨宝签到成功！获得 +${pts} 墨滴` : '书灵墨宝今日签到成功',
                    };
                } catch (err) {
                    const msg = String(err?.message || '');
                    if (/已签到|重复|already|今天已/i.test(msg)) {
                        return { ok: true, alreadyDone: true, message: '书灵墨宝今日已签到' };
                    }
                    return { ok: false, message: msg };
                }
            }
            if (activityId === 'get_balance') {
                let uid = String(creds.uid || '').trim();
                if (!uid) {
                    const u = await callMoBookApi((o) => transport.requestJson(account, o), creds, '/user/getUserById', {}).catch(() => null);
                    if (u?.id) uid = String(u.id);
                }
                const bal = await callMoBookApi((o) => transport.requestJson(account, o), { ...creds, uid }, '/point/getUserPointAccount', {
                    accountType: '10',
                    userId: Number(uid) || 0,
                });
                const amount = Number(bal?.pointAmount);
                const known = Number.isFinite(amount);
                let apiKeyPatch = {};
                if (!creds.apiKey) {
                    const fetched = await fetchMoBookApiKey((o) => transport.requestJson(account, o), { ...creds, uid }).catch(() => null);
                    if (fetched?.apiKey) apiKeyPatch = { apiKey: fetched.apiKey, baseUrl: fetched.baseUrl };
                }
                return {
                    ok: true,
                    message: known ? `书灵墨宝当前余额：${amount} 墨滴` : '书灵墨宝会话正常',
                    quotaUpdate: {
                        remainKnown: known,
                        remain: known ? amount : null,
                        planName: '墨滴钱包',
                        packages: known ? [{ name: '可用墨滴', remain: amount, total: amount, used: 0 }] : [],
                    },
                    ...(uid || apiKeyPatch.apiKey ? { credentialPatch: { ...(uid ? { uid } : {}), ...apiKeyPatch } } : {}),
                };
            }
            return { ok: false, message: `未知活动: ${activityId}` };
        },
    };
}
