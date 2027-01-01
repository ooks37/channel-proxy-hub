import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
export const MODELSCOPE_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.112 Safari/537.36';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export function getModelScopeWebUa() {
    const chrome = getDynamicClientVersion('chrome', '159.0.8154.112');
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}
// api-inference.modelscope.cn is an OpenAI-compatible endpoint; real callers
// reach it through the official OpenAI SDK, whose own User-Agent is OpenAI/JS <ver>.
export const MODELSCOPE_OPENAI_JS_VERSION = '7.82.1';
export const MODELSCOPE_SDK_UA = 'OpenAI/JS 7.82.1';
export function getModelScopeSdkUa() {
    return `OpenAI/JS ${getDynamicClientVersion('openaiJs', MODELSCOPE_OPENAI_JS_VERSION)}`;
}
const MODELSCOPE_IMAGE_GEN_IDS = new Set([
    'qwen/qwen-image',
    'qwen/qwen-image-2512',
    'tongyi-mai/z-image-turbo',
    'tongyi-mai/z-image',
]);
const MODELSCOPE_IMAGE_EDIT_IDS = new Set([
    'qwen/qwen-image-edit',
    'qwen/qwen-image-edit-2509',
    'qwen/qwen-image-edit-2511',
]);
function isModelScopeImageEditModel(lower) {
    return MODELSCOPE_IMAGE_EDIT_IDS.has(lower) || /qwen-image-edit|image-edit|kontext/i.test(lower);
}
function isModelScopeImageGenModel(lower) {
    if (isModelScopeImageEditModel(lower))
        return false;
    return MODELSCOPE_IMAGE_GEN_IDS.has(lower) || /qwen-image|z-image|flux|sdxl|kolors|cogview|wanx.*image/i.test(lower);
}
const MODELSCOPE_AIGC_MEDIA_MODELS = [
    { modelId: 'Qwen/Qwen-Image', upstreamId: 'Qwen/Qwen-Image', displayName: 'Qwen Image 文生图', aliases: ['qwen-image'], capabilities: { chat: false, image: true, imageGeneration: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'Qwen/Qwen-Image-2512', upstreamId: 'Qwen/Qwen-Image-2512', displayName: 'Qwen Image 2512 高清文生图', aliases: ['qwen-image-2512'], capabilities: { chat: false, image: true, imageGeneration: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'Tongyi-MAI/Z-Image-Turbo', upstreamId: 'Tongyi-MAI/Z-Image-Turbo', displayName: 'Z-Image Turbo 极速文生图', aliases: ['z-image-turbo'], capabilities: { chat: false, image: true, imageGeneration: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'black-forest-labs/FLUX.1-Krea-dev', upstreamId: 'black-forest-labs/FLUX.1-Krea-dev', displayName: 'FLUX.1 Krea 文生图', aliases: ['flux-krea'], capabilities: { chat: false, image: true, imageGeneration: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'Qwen/Qwen-Image-Edit', upstreamId: 'Qwen/Qwen-Image-Edit', displayName: 'Qwen Image Edit 图像编辑', aliases: ['qwen-image-edit'], capabilities: { chat: false, image: true, imageGeneration: false, imageEditing: true, vision: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'Qwen/Qwen-Image-Edit-2509', upstreamId: 'Qwen/Qwen-Image-Edit-2509', displayName: 'Qwen Image Edit 2509 图像编辑', aliases: [], capabilities: { chat: false, image: true, imageGeneration: false, imageEditing: true, vision: true, tools: false, reasoning: false, credits: '每日免费额度' } },
    { modelId: 'Qwen/Qwen-Image-Edit-2511', upstreamId: 'Qwen/Qwen-Image-Edit-2511', displayName: 'Qwen Image Edit 2511 图像编辑', aliases: [], capabilities: { chat: false, image: true, imageGeneration: false, imageEditing: true, vision: true, tools: false, reasoning: false, credits: '每日免费额度' } },
];
export const MODELSCOPE_SITES = {
    cn: {
        id: 'modelscope-cn',
        name: 'ModelScope 国内版',
        shortName: '魔搭国内',
        badge: 'modelscope.cn',
        webOrigin: 'https://modelscope.cn',
        inferenceBase: 'https://api-inference.modelscope.cn/v1',
        defaultModels: [
            { modelId: 'deepseek-ai/DeepSeek-V3.2', upstreamId: 'deepseek-ai/DeepSeek-V3.2', displayName: 'DeepSeek V3.2 (魔搭国内)', aliases: ['deepseek-v3.2', 'deepseek-v4.1-flash'] },
            { modelId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', upstreamId: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', displayName: 'Qwen3 Coder 480B (魔搭国内)', aliases: ['qwen3-coder'] },
            ...MODELSCOPE_AIGC_MEDIA_MODELS,
        ],
    },
};
export function isModelScopeEnvelopeFailed(data) {
    if (!data || typeof data !== 'object')
        return false;
    if (data.Success === false || data.success === false)
        return true;
    const code = data.Code ?? data.code;
    if (code !== undefined && code !== null) {
        const str = String(code).trim().toLowerCase();
        if (str !== '' && str !== '0' && str !== '200' && str !== 'ok' && str !== 'success') {
            return true;
        }
    }
    return false;
}
export function extractModelScopeIdentity(data) {
    const d = data?.Data ?? data?.data ?? {};
    let havanaId = '';
    for (const k of ['HavanaId', 'havanaId', 'havana_id', 'userId', 'user_id', 'Id']) {
        const val = d?.[k];
        if (val !== undefined && val !== null && String(val).trim()) {
            havanaId = String(val).trim();
            break;
        }
    }
    let displayName = '';
    for (const k of ['NickName', 'FirstName', 'Name', 'nickname', 'name']) {
        const val = d?.[k];
        if (typeof val === 'string' && val.trim()) {
            displayName = val.trim();
            break;
        }
    }
    return { havanaId, displayName };
}
export async function probeModelScopeSdkToken(doRequest, site, token, endpointOverride) {
    const base = String(endpointOverride || site.inferenceBase).replace(/\/+$/, '');
    const sdkHeaders = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': getModelScopeSdkUa(),
        Authorization: `Bearer ${token}`,
    };
    let probeModel = 'Qwen/Qwen3.5-27B';
    try {
        const modelsRes = await doRequest({
            method: 'GET',
            url: `${base}/models`,
            headers: { Accept: 'application/json', 'User-Agent': getModelScopeSdkUa(), Authorization: `Bearer ${token}` },
            timeoutMs: 12_000,
        });
        const rows = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data : [];
        const chatRow = rows.find((r) => {
            const id = String(r?.id || '').trim();
            const lower = id.toLowerCase();
            return id && !isModelScopeImageGenModel(lower) && !isModelScopeImageEditModel(lower);
        });
        if (chatRow?.id) {
            probeModel = String(chatRow.id).trim();
        }
    }
    catch (err) {
        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
            throw err;
        }
        // Best-effort /models lookup; fall back to default chat model
    }
    const candidates = Array.from(new Set([probeModel, 'Qwen/Qwen3.5-27B', site.defaultModels[0]?.upstreamId].filter(Boolean)));
    let lastStatus = 0;
    let lastMsg = '';
    for (const candidateModel of candidates) {
        const authRes = await doRequest({
            method: 'POST',
            url: `${base}/chat/completions`,
            headers: sdkHeaders,
            body: { model: candidateModel, messages: [] },
            timeoutMs: 20_000,
        });
        lastStatus = authRes.status;
        lastMsg = String(authRes.data?.error?.message || authRes.data?.Message || authRes.data?.message || '').trim();
        if (authRes.status === 401 || authRes.status === 403 || /authentication failed|invalid token|unauthorized/i.test(lastMsg)) {
            return { ok: false, status: authRes.status, message: lastMsg || `HTTP ${authRes.status}`, probeModel: candidateModel };
        }
        if (authRes.status === 400 && /invalid model id/i.test(lastMsg)) {
            continue;
        }
        if (authRes.status >= 500 || authRes.status === 404) {
            return { ok: false, status: authRes.status, message: lastMsg || `HTTP ${authRes.status}`, probeModel: candidateModel };
        }
        return { ok: true, status: authRes.status, message: lastMsg, probeModel: candidateModel };
    }
    return { ok: false, status: lastStatus || 400, message: lastMsg || '无可用模型验证推理令牌', probeModel };
}
export function createModelScopeChannel(transport, region) {
    const site = MODELSCOPE_SITES[region];
    return {
        meta: {
            id: site.id,
            name: site.name,
            shortName: site.shortName,
            region,
            badge: site.badge,
            description: `${site.name} (${site.badge}) 独立专区：支持 ms- SDK 推理令牌直接探活入库，或网页 m_session_id Cookie（额外支持每日魔粒签到与余额查询）`,
            defaultEndpoint: site.inferenceBase,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: region === 'cn' ? '25 9 * * *' : '30 9 * * *',
            defaultClaimCron: region === 'cn' ? '30 9 * * *' : '35 9 * * *',
            loginModes: [
                { id: 'browser', label: `云端同代理浏览器登录 ${site.shortName}（自动捕获 m_session_id Cookie · 推荐）`, description: `在云端隔离浏览器中通过所选代理打开 ${site.badge} 登录页，完成后自动捕获 m_session_id Cookie 并同步魔粒余额入库（支持每日签到）` },
                { id: 'token', label: 'ms- 令牌 / m_session_id 走代理探活入库（支持多行批量）', description: `支持单条或多行批量粘贴 ${site.badge} 的 ms- SDK 推理令牌或网页 m_session_id Cookie；SDK 令牌将校验推理鉴权并入库，m_session_id 可额外读取 HavanaId 与魔粒余额` },
            ],
            authFields: [
                { key: 'accessToken', label: 'ModelScope Token (ms-...)', type: 'password', required: true, placeholder: 'ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' },
                { key: 'userId', label: 'HavanaId (探活自动获取，可留空)', type: 'text', required: false },
            ],
            activities: [
                { id: 'checkin', name: '每日魔粒签到（login/info 触发 + 余额同步）', description: `通过 Cookie: m_session_id 调用 ${site.badge}/api/v1/users/login/info 触发每日魔粒签到并同步最新魔粒余额`, category: 'checkin', supportsBatch: true },
                { id: 'probe_balance', name: '令牌探活与魔粒余额查询', description: `校验 ms- 令牌有效性，读取 HavanaId、魔粒余额 (/openapi/v1/magicubes/balance) 与当日推理用量`, category: 'quota', supportsBatch: true },
            ],
            defaultModels: site.defaultModels,
        },
        prepareChatRequest(account, req) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            const base = String(account.credentials.endpoint || site.inferenceBase).replace(/\/+$/, '');
            const pathSuffix = req.protocol === 'images'
                ? '/images/generations'
                : req.protocol === 'images-edits'
                    ? '/images/edits'
                    : '/chat/completions';
            const isImg = req.protocol === 'images' || req.protocol === 'images-edits';
            const body = isImg
                ? { ...req.body, model: req.upstreamModel }
                : { ...req.body, model: req.upstreamModel, stream: req.stream };
            if (req.protocol === 'images-edits' && !body.image_url && body.image !== undefined) {
                body.image_url = Array.isArray(body.image)
                    ? (body.image.length === 1 ? body.image[0] : body.image)
                    : body.image;
                delete body.image;
            }
            if (!isImg) {
                if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                    body.max_tokens = body.max_completion_tokens;
                }
                for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management', 'thinking']) {
                    delete body[drop];
                }
                if (body.reasoning && typeof body.reasoning === 'object') {
                    if (body.reasoning_effort === undefined && typeof body.reasoning.effort === 'string' && body.reasoning.effort.trim()) {
                        body.reasoning_effort = body.reasoning.effort.trim();
                    }
                    delete body.reasoning;
                }
                if (typeof body.reasoning_effort === 'string') {
                    const eff = body.reasoning_effort.trim().toLowerCase();
                    if (!eff || eff === 'auto' || eff === 'default' || eff === 'none' || eff === 'off' || eff === 'disabled') {
                        delete body.reasoning_effort;
                    }
                    else if (eff === 'xhigh' || eff === 'max') {
                        body.reasoning_effort = 'high';
                    }
                    else if (eff === 'minimal') {
                        body.reasoning_effort = 'low';
                    }
                }
                if (/\bkimi\b/i.test(String(req.upstreamModel || ''))) {
                    body.temperature = 1;
                    delete body.top_p;
                }
                if (Array.isArray(body.messages)) {
                    const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                    body.messages = sanitizeToolHistory(roleFixed).messages;
                }
            }
            // ModelScope emits usage:{0,0,0} unless stream_options.include_usage=true is merged!
            if (!isImg && req.stream) {
                const prevOpts = body.stream_options && typeof body.stream_options === 'object'
                    ? body.stream_options
                    : {};
                body.stream_options = { ...prevOpts, include_usage: true };
            }
            else if (!isImg) {
                delete body.stream_options;
            }
            return {
                url: `${base}${pathSuffix}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: !isImg && req.stream ? 'text/event-stream' : 'application/json',
                    Authorization: `Bearer ${token}`,
                    'User-Agent': getModelScopeSdkUa(),
                },
                body,
                disguiseReport: `${site.name} SDK 原生伪装 (${site.badge})`,
                upstreamProtocol: 'openai-chat',
            };
        },
        classifyUpstreamError(status, body) {
            if (status === 529)
                return 'concurrency_limited';
            if (status === 429 || status === 402)
                return 'quota_limited';
            if (status === 401)
                return 'token_expired';
            const msg = typeof body === 'string' ? body.toLowerCase() : JSON.stringify(body ?? '').toLowerCase();
            if (status === 400 && /invalid.?token|token.?expired|invalid.?api.?key|unauthorized/i.test(msg)) {
                return 'token_expired';
            }
            if (status === 400 && /datainspectionfailed|content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感/i.test(msg)) {
                return 'content_blocked';
            }
            if (!isContextLengthError(status, msg) &&
                (msg.includes('quota') ||
                    msg.includes('magicube') ||
                    msg.includes('insufficient') ||
                    msg.includes('balance') ||
                    msg.includes('rate limit') ||
                    msg.includes('limit exceeded') ||
                    /daily\s*(limit|quota|cap|exceeded|usage)/i.test(msg) ||
                    msg.includes('今日') ||
                    msg.includes('当日') ||
                    msg.includes('每日') ||
                    msg.includes('余额不足') ||
                    msg.includes('额度') ||
                    msg.includes('魔粒不足'))) {
                return 'quota_limited';
            }
            if (status === 403) {
                if (/permission|access denied|forbidden.*model|not.*authorized.*model|no access/i.test(msg)) {
                    return 'fatal';
                }
                return 'token_expired';
            }
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs: parseUpstreamQuotaCooldownMs,
        async executeActivity(activityId, account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token)
                return { success: false, message: '账号缺少 ms- 令牌' };
            // Exact 1:1 site auth uses Cookie: m_session_id=<ms-token> with real browser headers
            const cookieHeaders = {
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': region === 'intl' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9,en;q=0.8',
                'User-Agent': getModelScopeWebUa(),
                Cookie: `m_session_id=${token}`,
                Origin: site.webOrigin,
                Referer: `${site.webOrigin}/`,
            };
            const fetchMagicubesBalance = async () => {
                try {
                    const bRes = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${site.webOrigin}/openapi/v1/magicubes/balance`,
                        headers: cookieHeaders,
                        timeoutMs: 15_000,
                    });
                    if (bRes.status >= 200 && bRes.status < 300 && !isModelScopeEnvelopeFailed(bRes.data)) {
                        const d = bRes.data?.Data ?? bRes.data?.data ?? {};
                        const avail = d.available_balance ?? d.availableBalance ?? d.balance;
                        if (avail !== undefined && avail !== null && Number.isFinite(Number(avail))) {
                            return {
                                available: Number(avail),
                                frozen: Number(d.frozen_amount ?? 0),
                            };
                        }
                    }
                }
                catch {
                    // best effort
                }
                return null;
            };
            const fetchMagicubesTransactions = async () => {
                try {
                    const tRes = await transport.requestJson(account, {
                        method: 'GET',
                        url: `${site.webOrigin}/openapi/v1/magicubes/transactions?page_number=1&page_size=10`,
                        headers: cookieHeaders,
                        timeoutMs: 15_000,
                    });
                    if (tRes.status >= 200 && tRes.status < 300 && !isModelScopeEnvelopeFailed(tRes.data)) {
                        const rows = tRes.data?.data?.records ?? tRes.data?.Data?.records ?? [];
                        return Array.isArray(rows) ? rows : [];
                    }
                }
                catch {
                    // best effort
                }
                return [];
            };
            const summarizeTodayMagicubes = (records) => {
                const bjToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
                let todayEarned = 0;
                let todayExpired = 0;
                let dailyActiveDone = false;
                for (const rec of records || []) {
                    const dt = String(rec?.gmt_created || '').slice(0, 10);
                    if (dt !== bjToday) continue;
                    const amt = Number(rec?.total_amount ?? rec?.amount ?? 0) || 0;
                    if (rec?.type === 'EARN' && amt > 0) {
                        todayEarned += amt;
                        if (rec?.rule_key === 'daily_active' || rec?.category_key === 'daily') {
                            dailyActiveDone = true;
                        }
                    } else if (rec?.type === 'EXPIRE' && amt > 0) {
                        todayExpired += amt;
                    }
                }
                return { bjToday, todayEarned, todayExpired, dailyActiveDone };
            };
            if (activityId === 'checkin' || activityId === 'probe_balance') {
                const storedAuthType = String(account.credentials?.authType || '').trim();
                const doReq = (req) => transport.requestJson(account, req);
                if (storedAuthType === 'api-token') {
                    const sdkProbe = await probeModelScopeSdkToken(doReq, site, token, account.credentials?.endpoint);
                    if (!sdkProbe.ok) {
                        return {
                            success: false,
                            message: `${site.name} API 推理令牌校验失败 (HTTP ${sdkProbe.status}): ${sdkProbe.message}`,
                        };
                    }
                    if (activityId === 'checkin') {
                        return {
                            success: true,
                            alreadyCompleted: true,
                            message: `${site.name} API 推理令牌有效（探测模型 ${sdkProbe.probeModel}）；当前为 SDK 令牌而非网页 m_session_id Cookie，无法触发每日魔粒网页签到（已跳过）`,
                            rewardSummary: 'API 令牌跳过签到',
                            data: { authType: 'api-token', probeModel: sdkProbe.probeModel },
                        };
                    }
                    return {
                        success: true,
                        message: `${site.name} API 推理令牌有效（探测模型 ${sdkProbe.probeModel}；当前为 SDK 令牌而非网页 m_session_id Cookie，不支持魔粒余额查询）`,
                        rewardSummary: 'API 令牌有效',
                        data: { authType: 'api-token', probeModel: sdkProbe.probeModel },
                    };
                }
                // Calling GET /api/v1/users/login/info simultaneously verifies m_session_id cookie AND triggers daily_active Magicubes check-in!
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${site.webOrigin}/api/v1/users/login/info`,
                    headers: cookieHeaders,
                    timeoutMs: 20_000,
                });
                if (res.status === 401 || res.status === 403 || isModelScopeEnvelopeFailed(res.data)) {
                    if (storedAuthType !== 'session') {
                        const sdkProbe = await probeModelScopeSdkToken(doReq, site, token, account.credentials?.endpoint);
                        if (sdkProbe.ok) {
                            if (activityId === 'checkin') {
                                return {
                                    success: true,
                                    alreadyCompleted: true,
                                    message: `${site.name} API 推理令牌有效（探测模型 ${sdkProbe.probeModel}）；当前为 SDK 令牌而非网页 m_session_id Cookie，无法触发每日魔粒网页签到（已跳过）`,
                                    rewardSummary: 'API 令牌跳过签到',
                                    data: { authType: 'api-token', probeModel: sdkProbe.probeModel },
                                };
                            }
                            return {
                                success: true,
                                message: `${site.name} API 推理令牌有效（探测模型 ${sdkProbe.probeModel}；当前为 SDK 令牌而非网页 m_session_id Cookie，不支持魔粒余额查询）`,
                                rewardSummary: 'API 令牌有效',
                                data: { authType: 'api-token', probeModel: sdkProbe.probeModel },
                            };
                        }
                        return {
                            success: false,
                            message: `${site.name}令牌校验失败：m_session_id (${res.status}) 与 API 推理令牌 (${sdkProbe.status}) 均无效 — ${sdkProbe.message}`,
                        };
                    }
                    return {
                        success: false,
                        message: `${site.name} m_session_id 校验失败 (HTTP ${res.status}): ${res.data?.Message || res.data?.message || '令牌无效或已过期'}`,
                    };
                }
                if (res.status < 200 || res.status >= 300) {
                    return { success: false, message: `请求失败 (HTTP ${res.status})` };
                }
                const { havanaId, displayName } = extractModelScopeIdentity(res.data);
                const [bal, txRecords] = await Promise.all([
                    fetchMagicubesBalance(),
                    activityId === 'checkin' ? fetchMagicubesTransactions() : Promise.resolve([]),
                ]);
                const txSum = activityId === 'checkin' ? summarizeTodayMagicubes(txRecords) : null;
                let rateLimit = null;
                if (activityId === 'probe_balance') {
                    try {
                        const rlRes = await transport.requestJson(account, {
                            method: 'GET',
                            url: `${site.webOrigin}/api/v1/inference/rate-limit`,
                            headers: cookieHeaders,
                            timeoutMs: 15_000,
                        });
                        if (rlRes.status >= 200 && rlRes.status < 300) {
                            rateLimit = rlRes.data?.Data ?? rlRes.data?.data ?? null;
                        }
                    }
                    catch {
                        // best effort
                    }
                }
                const remainNum = bal ? bal.available : null;
                const earnHint = txSum && txSum.todayEarned > 0 ? `，今日入账 +${txSum.todayEarned} 魔粒` : '';
                const expHint = txSum && txSum.todayExpired > 0 ? `（今日到期回收 -${txSum.todayExpired}）` : '';
                return {
                    success: true,
                    message: activityId === 'checkin'
                        ? `${site.name}日活签到已触发${displayName ? ` (${displayName})` : ''}${earnHint}${remainNum !== null ? `，当前魔粒 ${remainNum}` : ''}${expHint}`
                        : `令牌有效${displayName ? ` (${displayName})` : ''}${remainNum !== null ? `，魔粒余额 ${remainNum}` : ''}`,
                    rewardSummary: activityId === 'checkin' && txSum?.todayEarned > 0
                        ? `+${txSum.todayEarned} 魔粒`
                        : remainNum !== null
                            ? `${remainNum} 魔粒`
                            : activityId === 'checkin'
                                ? '签到已触发'
                                : '探活通过',
                    quotaUpdate: remainNum !== null
                        ? { remain: remainNum, remainKnown: true, remainCredits: remainNum, updatedAt: Date.now() }
                        : undefined,
                    data: {
                        havanaId,
                        name: displayName,
                        availableBalance: remainNum,
                        frozenAmount: bal?.frozen ?? 0,
                        ...(txSum ? { todayEarned: txSum.todayEarned, todayExpired: txSum.todayExpired, dailyActiveDone: txSum.dailyActiveDone } : {}),
                        rateLimit,
                    },
                };
            }
            return { success: false, message: `${site.name}不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token) return {};
            if (String(account.credentials?.authType || '').trim() === 'api-token') {
                return {
                    checkin: {
                        activityId: 'checkin',
                        status: 'ineligible',
                        label: 'API 令牌跳过',
                        detail: '当前为 SDK 推理令牌而非网页 m_session_id，不参与网页魔粒签到',
                        checkedAt: Date.now(),
                    },
                };
            }
            const cookieHeaders = {
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': region === 'intl' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9,en;q=0.8',
                'User-Agent': getModelScopeWebUa(),
                Cookie: `m_session_id=${token}`,
                Origin: site.webOrigin,
                Referer: `${site.webOrigin}/`,
            };
            try {
                const tRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${site.webOrigin}/openapi/v1/magicubes/transactions?page_number=1&page_size=10`,
                    headers: cookieHeaders,
                    timeoutMs: 12_000,
                });
                if (tRes.status < 200 || tRes.status >= 300 || isModelScopeEnvelopeFailed(tRes.data)) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: tRes.status === 401 || tRes.status === 403 ? '凭证已失效' : `探测失败(${tRes.status})`,
                            detail: String(tRes.data?.Message || tRes.data?.message || `HTTP ${tRes.status}`),
                            checkedAt: Date.now(),
                        },
                    };
                }
                const records = Array.isArray(tRes.data?.data?.records ?? tRes.data?.Data?.records)
                    ? (tRes.data?.data?.records ?? tRes.data?.Data?.records)
                    : [];
                const bjToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
                let todayEarned = 0;
                let dailyDone = false;
                for (const rec of records) {
                    if (String(rec?.gmt_created || '').slice(0, 10) !== bjToday) continue;
                    const amt = Number(rec?.total_amount ?? rec?.amount ?? 0) || 0;
                    if (rec?.type === 'EARN' && amt > 0) {
                        todayEarned += amt;
                        if (rec?.rule_key === 'daily_active' || rec?.category_key === 'daily') dailyDone = true;
                    }
                }
                return {
                    checkin: dailyDone
                        ? {
                            activityId: 'checkin',
                            status: 'completed',
                            label: `今日已领 +${todayEarned} 魔粒`,
                            detail: `魔粒流水已确认今日 daily_active 入账 +${todayEarned}`,
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'checkin',
                            status: 'claimable',
                            label: '今日可触发日活签到',
                            detail: '魔粒流水中暂未见今日 daily_active 入账，点击签到即可领取',
                            checkedAt: Date.now(),
                        },
                };
            } catch (err) {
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
        /** Exact 1:1 GET {inferenceBase}/models with Bearer ms-token + image model decoration */
        async syncModels(account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token)
                throw new Error(`${site.name} 账号缺少 ms- 令牌`);
            const base = String(account.credentials.endpoint || site.inferenceBase).replace(/\/+$/, '');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${base}/models`,
                headers: {
                    Accept: 'application/json',
                    'User-Agent': getModelScopeSdkUa(),
                    Authorization: `Bearer ${token}`,
                },
                timeoutMs: 20_000,
            });
            if (res.status < 200 || res.status >= 300 || isModelScopeEnvelopeFailed(res.data)) {
                throw new Error(`同步 ${site.name} 模型目录失败 (HTTP ${res.status})`);
            }
            const rows = Array.isArray(res.data?.data)
                ? res.data.data
                : Array.isArray(res.data)
                    ? res.data
                    : [];
            const seen = new Set();
            const out = [];
            for (const row of rows) {
                const id = String(row?.id || '').trim();
                if (!id || seen.has(id))
                    continue;
                seen.add(id);
                const lower = id.toLowerCase();
                const isImgEdit = isModelScopeImageEditModel(lower);
                const isImgGen = isModelScopeImageGenModel(lower);
                const maxInputTokens = Number(row?.context_length ?? row?.max_context_length ?? 0) || (/80k/i.test(id) ? 81920 : /qwen3[.-]coder|qwen3\.5|minimax-m3/i.test(lower) ? 262144 : /deepseek|qwen|glm|kimi|ernie|internvl|llama|mistral/i.test(lower) ? 131072 : undefined);
                const rawCredits = row?.credits ?? row?.multiplier;
                const credits = typeof rawCredits === 'string' && rawCredits.trim()
                    ? rawCredits.trim()
                    : typeof rawCredits === 'number' && Number.isFinite(rawCredits)
                        ? `x${rawCredits}`
                        : '每日免费额度';
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: id,
                    aliases: [],
                    capabilities: isImgGen || isImgEdit
                        ? {
                            chat: false,
                            image: true,
                            imageGeneration: isImgGen,
                            imageEditing: isImgEdit,
                            vision: isImgEdit,
                            tools: false,
                            reasoning: false,
                            credits,
                            syncedAt: Date.now(),
                        }
                        : {
                            chat: true,
                            tools: true,
                            ...(maxInputTokens ? { maxInputTokens } : {}),
                            credits,
                            syncedAt: Date.now(),
                        },
                });
            }
            // ModelScope's /v1/models omits dedicated AIGC async image-gen endpoints; preserve curated AIGC catalog
            for (const mm of MODELSCOPE_AIGC_MEDIA_MODELS) {
                if (!seen.has(mm.modelId)) {
                    seen.add(mm.modelId);
                    out.push({
                        ...mm,
                        aliases: region === 'cn' ? mm.aliases : [],
                        capabilities: { ...mm.capabilities, syncedAt: Date.now() },
                    });
                }
            }
            return out;
        },
    };
}
