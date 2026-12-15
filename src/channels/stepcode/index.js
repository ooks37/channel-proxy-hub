import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const STEPCODE_DEFAULT_VERSION = '1.0.1';
export const STEPCODE_LOGIN_PATH = '/api/stdhttp/v1/cli-login';
export const STEPCODE_AUTHORIZE_PATH = '/cli-login-remote';
export const STEPCODE_CAMPAIGN_PATH = '/api/step.openapi.devcenter.Dashboard/ListMyCreditGrants';
export const STEPCODE_PASSPORT_REFRESH_PATH = '/passport/proto.api.passport.v1.PassportService/RefreshToken';

export const STEPCODE_SITES = Object.freeze({
    cn: {
        authBase: 'https://platform.stepfun.com',
        planBase: 'https://api.stepfun.com/step_plan/v1',
        paygBase: 'https://api.stepfun.com/v1',
        label: '国内站',
    },
    global: {
        authBase: 'https://platform.stepfun.ai',
        planBase: 'https://api.stepfun.ai/step_plan/v1',
        paygBase: 'https://api.stepfun.ai/v1',
        label: '国际站',
    },
});

export const STEPCODE_PROFILES = Object.freeze({
    step_plan: { site: 'cn', plan: true },
    step_plan_oversea: { site: 'global', plan: true },
    platform_cn: { site: 'cn', plan: false },
    platform_oversea: { site: 'global', plan: false },
});

const USABLE_MODEL_TYPES = new Set(['大语言模型', '路由模型']);

export const STEPCODE_DEFAULT_MODELS = [
    { modelId: 'step-5', upstreamId: 'step-5', displayName: 'StepCode Step-5 (1M)', aliases: ['stepcode/step-5'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 65536, description: '阶跃星辰 Step-5 旗舰模型（支持 1M 超长上下文）' } },
    { modelId: 'step-5-preview', upstreamId: 'step-5-preview', displayName: 'StepCode Step-5 Preview', aliases: ['stepcode/step-5-preview'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 65536, description: 'Step-5 预览版（支持 1M 上下文）' } },
    { modelId: 'step-3.7-flash', upstreamId: 'step-3.7-flash', displayName: 'StepCode Step-3.7 Flash', aliases: ['stepcode/step-3.7-flash'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, description: '高性价比快速推理模型' } },
    { modelId: 'step-router-v1', upstreamId: 'step-router-v1', displayName: 'StepCode Step-Router v1', aliases: ['stepcode/step-router-v1'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, description: '智能多模型自动路由' } },
    { modelId: 'step-gui', upstreamId: 'step-gui', displayName: 'StepCode Step-GUI', aliases: ['stepcode/step-gui'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 128000, maxOutputTokens: 16384, description: 'GUI 视觉操作专用模型' } },
    { modelId: 'step-3.5-flash-2603', upstreamId: 'step-3.5-flash-2603', displayName: 'StepCode Step-3.5 Flash 2603', aliases: ['stepcode/step-3.5-flash-2603'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768 } },
    { modelId: 'step-3.5-flash', upstreamId: 'step-3.5-flash', displayName: 'StepCode Step-3.5 Flash', aliases: ['stepcode/step-3.5-flash'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768 } },
];
const STEPCODE_MODEL_CAPS_MAP = new Map(STEPCODE_DEFAULT_MODELS.map((m) => [m.modelId.toLowerCase(), m.capabilities]));

export function getStepCodeClientVersion() {
    return getDynamicClientVersion('stepcode', STEPCODE_DEFAULT_VERSION);
}

export function buildStepCodeClientHeaders() {
    const ver = getStepCodeClientVersion();
    return {
        'x-step-client': 'stepcode-desktop',
        'x-step-client-version': ver,
        'User-Agent': `StepCode/${ver}`,
    };
}

export function resolveStepCodeProfile(creds = {}) {
    const p = String(creds.profile || 'step_plan').trim();
    return STEPCODE_PROFILES[p] ? p : 'step_plan';
}

export function resolveStepCodeBaseUrl(creds = {}) {
    const explicit = String(creds.baseUrl || creds.endpoint || '').trim().replace(/\/+$/, '');
    if (explicit && /^https?:\/\//i.test(explicit)) return explicit;
    const p = STEPCODE_PROFILES[resolveStepCodeProfile(creds)];
    const site = STEPCODE_SITES[p.site];
    return p.plan ? site.planBase : site.paygBase;
}

export function parseStepCodeSessionInput(input = {}) {
    let rawObj = {};
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                rawObj = parsed?.step && typeof parsed.step === 'object' ? { ...parsed.step, ...parsed } : parsed;
            } catch {
                rawObj = { apiKey: trimmed };
            }
        } else {
            rawObj = { apiKey: trimmed };
        }
    } else if (input && typeof input === 'object') {
        const jsonSrc = (typeof input.sessionJson === 'string' && input.sessionJson.trim())
            ? input.sessionJson.trim()
            : (typeof input.apiKey === 'string' && input.apiKey.trim().startsWith('{') ? input.apiKey.trim() : '');
        if (jsonSrc) {
            let parsedRaw = null;
            try { parsedRaw = JSON.parse(jsonSrc); } catch {}
            const hasExplicitInnerProfile = Boolean(parsedRaw && (parsedRaw.profile || parsedRaw.step?.profile));
            const inner = parseStepCodeSessionInput(jsonSrc);
            rawObj = { ...inner.credentials };
            for (const [k, v] of Object.entries(input)) {
                if (k === 'sessionJson') continue;
                if (k === 'apiKey' && typeof v === 'string' && v.trim().startsWith('{')) continue;
                if (k === 'profile' && hasExplicitInnerProfile && v === 'step_plan' && inner.credentials.profile !== 'step_plan') continue;
                if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '')) {
                    rawObj[k] = v;
                }
            }
        } else {
            rawObj = input.step && typeof input.step === 'object' ? { ...input.step, ...input } : { ...input };
        }
    }
    const apiKey = String(rawObj.apiKey || rawObj.access || rawObj.accessToken || rawObj.key || '').replace(/^bearer\s+/i, '').trim();
    const profile = resolveStepCodeProfile(rawObj);
    const uid = String(rawObj.uid || '').trim();
    const login = rawObj.login && typeof rawObj.login === 'object' && rawObj.login.accessToken && rawObj.login.refreshToken
        ? {
            accessToken: String(rawObj.login.accessToken).trim(),
            refreshToken: String(rawObj.login.refreshToken).trim(),
            deviceId: String(rawObj.login.deviceId || '').trim(),
            appId: String(rawObj.login.appId || '').trim(),
        }
        : undefined;
    const credentials = {
        ...(apiKey ? { apiKey } : {}),
        profile,
        ...(uid ? { uid } : {}),
        ...(login ? { login } : {}),
    };
    return { credentials, uid };
}

function toMs(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n <= 1e12 ? Math.round(n * 1000) : Math.round(n);
}

export function parseStepCodePlanUsage(body = {}) {
    const planRaw = body.plan && typeof body.plan === 'object' ? body.plan : {};
    const quota = body.quota && typeof body.quota === 'object' ? body.quota : {};
    const planName = String(planRaw.name || '').trim() || 'Step Plan';
    const windows = [];
    for (const w of Array.isArray(quota.windows) ? quota.windows : []) {
        const pct = Number(w?.used_percent);
        const total = Number(w?.total);
        const remaining = Number(w?.remaining);
        let usedPct = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : undefined;
        if (usedPct === undefined && Number.isFinite(total) && total > 0 && Number.isFinite(remaining)) {
            usedPct = Math.min(100, Math.max(0, ((total - remaining) / total) * 100));
        }
        if (usedPct !== undefined) {
            windows.push({
                name: String(w?.name || w?.type || 'Window'),
                usedPercent: Math.round(usedPct * 100) / 100,
                resetsAt: toMs(w?.resets_at_ms),
            });
        }
    }
    let total = 0;
    let remain = 0;
    let counted = false;
    let nearestExpiryAt = null;
    let expiringRemain = 0;
    for (const b of Array.isArray(quota.credit_buckets) ? quota.credit_buckets : []) {
        const bTotal = Number(b?.total);
        const bRem = Number(b?.remaining);
        if (!Number.isFinite(bTotal) || !Number.isFinite(bRem)) continue;
        counted = true;
        const clampedRem = Math.min(bTotal, Math.max(0, bRem));
        total += bTotal;
        remain += clampedRem;
        const expMs = toMs(b?.expires_at_ms ?? b?.resets_at_ms);
        if (expMs && clampedRem > 0) {
            if (!nearestExpiryAt || expMs < nearestExpiryAt) {
                nearestExpiryAt = expMs;
                expiringRemain = clampedRem;
            } else if (expMs === nearestExpiryAt) {
                expiringRemain += clampedRem;
            }
        }
    }
    return {
        planName,
        allowed: quota.allowed !== false,
        reason: String(quota.reason || '').trim(),
        remainKnown: counted,
        total: counted ? Math.round(total * 100) / 100 : null,
        remain: counted ? Math.round(remain * 100) / 100 : null,
        used: counted ? Math.round(Math.max(0, total - remain) * 100) / 100 : null,
        nearestExpiryAt,
        expiringRemain: Math.round(expiringRemain * 100) / 100,
        windows,
    };
}

export function parseStepCodeCampaignGrants(body = {}) {
    const total = Number(body?.total?.credit_total);
    const residual = Number(body?.total?.credit_residual);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(residual)) return null;
    const remain = Math.min(total, Math.max(0, residual));
    let nearestExpiryAt = null;
    let expiringRemain = 0;
    for (const g of Array.isArray(body.grants) ? body.grants : []) {
        if (g?.usable_now !== true) continue;
        const expMs = toMs(g?.expire_at);
        const gRem = Math.min(remain, Math.max(0, Number(g?.credit_residual) || 0));
        if (expMs && gRem > 0) {
            if (!nearestExpiryAt || expMs < nearestExpiryAt) {
                nearestExpiryAt = expMs;
                expiringRemain = gRem;
            } else if (expMs === nearestExpiryAt) {
                expiringRemain += gRem;
            }
        }
    }
    return {
        planName: 'StepCode 活动额度',
        remainKnown: true,
        total: Math.round(total * 100) / 100,
        remain: Math.round(remain * 100) / 100,
        used: Math.round((total - remain) * 100) / 100,
        nearestExpiryAt,
        expiringRemain: Math.round(expiringRemain * 100) / 100,
    };
}

export async function initStepCodeCliLogin(doRequest, profileId = 'step_plan') {
    const profileKey = STEPCODE_PROFILES[profileId] ? profileId : 'step_plan';
    const site = STEPCODE_SITES[STEPCODE_PROFILES[profileKey].site];
    const pollToken = crypto.randomBytes(32).toString('hex');
    const ver = getStepCodeClientVersion();
    const res = await doRequest({
        method: 'POST',
        url: `${site.authBase}${STEPCODE_LOGIN_PATH}/init`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pollToken}`,
            ...buildStepCodeClientHeaders(),
        },
        body: {
            profile: profileKey,
            origin: site.authBase,
            client: { name: 'stepcode', version: ver, platform: 'win32-x64' },
        },
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`StepCode 发起远程登录失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const flowId = String(res.data?.flow_id || '').trim();
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(flowId)) {
        throw new Error('StepCode 登录响应缺少有效的 flow_id');
    }
    return {
        profileId: profileKey,
        authBase: site.authBase,
        pollToken,
        flowId,
        intervalMs: Math.min(30_000, Math.max(1500, (Number(res.data?.poll_interval_sec) || 2) * 1000)),
        authUrl: `${site.authBase}${STEPCODE_AUTHORIZE_PATH}?flow_id=${encodeURIComponent(flowId)}`,
    };
}

export async function pollStepCodeCliLogin(doRequest, flow) {
    const res = await doRequest({
        method: 'GET',
        url: `${flow.authBase}${STEPCODE_LOGIN_PATH}/poll/${encodeURIComponent(flow.flowId)}`,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${flow.pollToken}`,
            ...buildStepCodeClientHeaders(),
        },
        timeoutMs: 15_000,
    });
    if (res.status === 404 || res.status === 410 || Number(res.data?.status) === 404) {
        return { state: 'failed', error: String(res.data?.desc || '').trim() || 'StepFun 远程授权会话不存在或已过期，请重新发起' };
    }
    if (res.status === 401 || res.status === 403) {
        return { state: 'failed', error: `StepFun 远程授权轮询被拒绝 (HTTP ${res.status})，请重新发起` };
    }
    if (res.status < 200 || res.status >= 300) return { state: 'pending' };
    const st = String(res.data?.state || '').trim().toLowerCase();
    if (st === 'pending') return { state: 'pending' };
    if (st === 'expired' || st === 'timeout') {
        return { state: 'failed', error: String(res.data?.desc || '').trim() || 'StepFun 远程授权会话已过期，请重新发起' };
    }
    if (st === 'failed' || st === 'denied' || st === 'canceled' || st === 'cancelled') {
        return { state: 'failed', error: res.data?.reason === 'denied' || st === 'denied' ? 'StepFun 登录在浏览器中被拒绝' : (String(res.data?.desc || '').trim() || 'StepFun 登录未完成') };
    }
    if (st === 'ready') {
        const cred = res.data?.credential || {};
        const apiKey = String(cred.api_key || '').trim();
        if (!apiKey) return { state: 'failed', error: 'StepFun 登录成功但未返回 api_key' };
        const rawLogin = cred.login && typeof cred.login === 'object' ? cred.login : null;
        const login = rawLogin?.access_token && rawLogin?.refresh_token
            ? {
                accessToken: String(rawLogin.access_token).trim(),
                refreshToken: String(rawLogin.refresh_token).trim(),
                deviceId: String(rawLogin.device_id || '').trim(),
                appId: String(rawLogin.app_id || '').trim(),
            }
            : undefined;
        return {
            state: 'ready',
            apiKey,
            uid: String(res.data?.uid || '').trim(),
            profile: flow.profileId,
            ...(login ? { login } : {}),
        };
    }
    return { state: 'pending' };
}

function isStepCodeQuotaExhausted(status, low) {
    return status === 402 || /no_active_subscription|no active subscription|insufficient_quota|insufficient balance|余额不足|额度不足/i.test(low);
}

export function classifyStepCodeUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const low = text.toLowerCase();
    if (status === 401 || /invalid_api_key|incorrect api key|unauthorized/i.test(low)) return 'token_expired';
    if (status === 529) return 'concurrency_limited';
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感/i.test(low)) return 'content_blocked';
    if (!isContextLengthError(status, low) && isStepCodeQuotaExhausted(status, low)) return 'quota_limited';
    if (status === 403) return 'token_expired';
    if (status === 429 || (!isContextLengthError(status, low) && /rate.?limit|too many requests/i.test(low))) return 'quota_limited';
    if (status === 404 || /model.?not.?found/i.test(low)) return 'fatal';
    if (status >= 500 || status === 408 || status === 0) return 'transient';
    return 'fatal';
}

export function getStepCodeCooldownMs(status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const low = text.toLowerCase();
    const retryAfter = Number(headers?.['retry-after'] || headers?.['Retry-After'] || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30 * 60_000, Math.max(5_000, Math.round(retryAfter * 1000)));
    }
    const cls = classifyStepCodeUpstreamError(status, body);
    if (cls === 'quota_limited') {
        return isStepCodeQuotaExhausted(status, low) ? 30 * 60_000 : 90_000;
    }
    if (cls === 'token_expired') return 5 * 60_000;
    if (cls === 'transient') return 20_000;
    return 15_000;
}

export function createStepCodeChannel(transport) {
    return {
        meta: {
            id: 'stepcode',
            name: '阶跃 StepCode',
            shortName: 'StepCode',
            region: 'cn',
            badge: 'stepfun.com',
            description: '阶跃星辰 StepCode 独立专区：强制携带 x-step-client: stepcode-desktop 与 StepCode UA 伪装（解锁 step-5/3.7-flash 活动额度并绕过 WAF）、官方远程浏览器 CLI 授权与 5h/7d/活动积分监控',
            defaultEndpoint: STEPCODE_SITES.cn.planBase,
            defaultMaxConcurrency: 4,
            defaultCheckinCron: '30 9 * * *',
            defaultClaimCron: '35 9 * * *',
            loginModes: [
                { id: 'poll', label: 'StepFun 浏览器远程授权（推荐）', description: '调用官方 /cli-login/init 生成授权页，登录后自动轮询获取 Step Plan API Key 与活动额度会话' },
                { id: 'token', label: '粘贴 StepFun API Key / auth.json', description: '粘贴 sk-... API Key 或本机 ~/.stepcode/auth.json 内容，支持国内站/国际站与 Step Plan/按量付费' },
            ],
            authFields: [
                { key: 'apiKey', label: 'StepFun API Key（或粘贴 ~/.stepcode/auth.json）', type: 'password', required: true },
                { key: 'profile', label: '站点与计费档案', type: 'select', default: 'step_plan', required: false, options: [{ value: 'step_plan', label: 'Step Plan（国内站）' }, { value: 'platform_cn', label: '按量付费（国内站）' }, { value: 'step_plan_oversea', label: 'Step Plan（国际站）' }, { value: 'platform_oversea', label: '按量付费（国际站）' }] },
            ],
            activities: [
                { id: 'get_balance', name: 'Step Plan 窗口与活动额度查询', description: '查询 /step_plan/v1/usage（5h/7d/积分桶）或按量余额，并合并 Oasis 活动赠送积分批次', category: 'quota', supportsBatch: true },
            ],
            defaultModels: STEPCODE_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const { credentials: creds } = parseStepCodeSessionInput(account.credentials || {});
            if (!creds.apiKey) {
                throw new Error('StepCode 账号缺少有效的 StepFun API Key，请先登录或导入 Key');
            }
            const base = resolveStepCodeBaseUrl(creds);
            let targetModel = String(req.upstreamModel || req.model || 'step-5').trim();
            if (targetModel.toLowerCase().startsWith('stepcode/')) targetModel = targetModel.slice('stepcode/'.length);
            const body = { ...(req.body || {}), model: targetModel };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management', 'reasoning', 'thinking']) {
                delete body[drop];
            }
            if (Array.isArray(body.messages)) {
                const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                body.messages = sanitizeToolHistory(roleFixed).messages;
            }
            return {
                url: `${base}/chat/completions`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: req.stream ? 'text/event-stream' : 'application/json',
                    Authorization: `Bearer ${creds.apiKey}`,
                    ...buildStepCodeClientHeaders(),
                },
                body,
                upstreamProtocol: 'openai-chat',
                disguiseReport: `StepCode/${getStepCodeClientVersion()} (x-step-client=stepcode-desktop, profile=${resolveStepCodeProfile(creds)}, model=${targetModel})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyStepCodeUpstreamError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return getStepCodeCooldownMs(status, body, headers);
        },

        async syncModels(account) {
            const { credentials: creds } = parseStepCodeSessionInput(account.credentials || {});
            if (!creds.apiKey) throw new Error('StepCode 账号缺少 API Key');
            const base = resolveStepCodeBaseUrl(creds);
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${base}/models`,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${creds.apiKey}`,
                    ...buildStepCodeClientHeaders(),
                },
                timeoutMs: 20_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`StepCode 模型目录读取失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const typed = list.filter((e) => typeof e?.model_type === 'string');
            const usable = typed.length ? typed.filter((e) => USABLE_MODEL_TYPES.has(e.model_type)) : list;
            const out = [];
            const seen = new Set();
            for (const entry of usable) {
                const id = String(entry?.id || '').trim();
                if (!id || seen.has(id)) continue;
                seen.add(id);
                const knownCaps = STEPCODE_MODEL_CAPS_MAP.get(id.toLowerCase());
                const maxIn = Number(entry?.context_length ?? entry?.max_context_length ?? knownCaps?.maxInputTokens ?? (/^step-5/i.test(id) ? 1000000 : 256000));
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: `StepCode ${id}`,
                    aliases: [`stepcode/${id}`],
                    capabilities: {
                        chat: true,
                        vision: knownCaps?.vision ?? /gui|vision|vl|step-5|3\.7/i.test(id),
                        reasoning: knownCaps?.reasoning ?? true,
                        tools: knownCaps?.tools ?? true,
                        maxInputTokens: Number.isFinite(maxIn) && maxIn > 0 ? maxIn : 256000,
                        maxOutputTokens: knownCaps?.maxOutputTokens ?? (/^step-5/i.test(id) ? 65536 : 32768),
                        syncedAt: Date.now(),
                    },
                });
            }
            for (const known of STEPCODE_DEFAULT_MODELS) {
                if (!seen.has(known.modelId)) {
                    seen.add(known.modelId);
                    out.push(known);
                }
            }
            return out;
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance') {
                return { success: false, message: `StepCode 不支持动作: ${activityId}` };
            }
            const { credentials: creds } = parseStepCodeSessionInput(account.credentials || {});
            if (!creds.apiKey) return { success: false, message: 'StepCode 账号缺少 API Key' };
            const profileKey = resolveStepCodeProfile(creds);
            const profile = STEPCODE_PROFILES[profileKey];
            const site = STEPCODE_SITES[profile.site];
            const base = resolveStepCodeBaseUrl(creds);

            const url = profile.plan ? `${base}/usage` : `${base}/accounts`;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${creds.apiKey}`,
                    ...buildStepCodeClientHeaders(),
                },
                timeoutMs: 15_000,
            });
            if (res.status === 401 || res.status === 403) {
                return { success: false, message: `StepCode 凭据被拒绝 (HTTP ${res.status})，请重新登录` };
            }
            if (res.status < 200 || res.status >= 300) {
                return { success: false, message: `StepCode 额度查询失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}` };
            }

            let summary;
            let quotaUpdate;
            if (profile.plan) {
                const u = parseStepCodePlanUsage(res.data);
                summary = `${u.planName}${u.remainKnown ? ` · 剩 ${u.remain}/${u.total} 积分` : ''}${u.windows.length ? ` · ${u.windows.map((w) => `${w.name}:${w.usedPercent}%`).join(' / ')}` : ''}`;
                quotaUpdate = {
                    remainKnown: u.remainKnown,
                    ...(u.remainKnown ? { remain: u.remain, remainCredits: u.remain, total: u.total, used: u.used } : {}),
                    planName: u.planName,
                    ...(u.nearestExpiryAt ? { nearestExpiryAt: u.nearestExpiryAt, expiringRemain: u.expiringRemain } : {}),
                    updatedAt: Date.now(),
                };
            } else {
                const bal = Number(res.data?.balance);
                const known = Number.isFinite(bal);
                const sym = profile.site === 'global' ? '$' : '¥';
                summary = known ? `按量付费 · 余额 ${sym}${bal.toFixed(2)}` : '按量付费 · 正常';
                quotaUpdate = {
                    remainKnown: known,
                    ...(known ? { remain: bal, remainCredits: bal } : {}),
                    planName: `按量付费 (${site.label})`,
                    updatedAt: Date.now(),
                };
            }

            // Optional Oasis campaign credit grants query (when browser login saved Oasis session)
            let campaign = null;
            if (creds.login?.accessToken && creds.login?.refreshToken) {
                const oasisToken = `${creds.login.accessToken}...${creds.login.refreshToken}`;
                const cRes = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${site.authBase}${STEPCODE_CAMPAIGN_PATH}`,
                    headers: {
                        'Content-Type': 'application/json',
                        'Connect-Protocol-Version': '1',
                        'Oasis-Token': oasisToken,
                        Cookie: `Oasis-Token=${oasisToken}`,
                        'Oasis-appID': creds.login.appId || '',
                        'Oasis-Platform': 'web',
                        'Oasis-Webid': creds.login.deviceId || '',
                        ...buildStepCodeClientHeaders(),
                    },
                    body: {},
                    timeoutMs: 15_000,
                }).catch(() => null);
                if (cRes && cRes.status >= 200 && cRes.status < 300) {
                    campaign = parseStepCodeCampaignGrants(cRes.data);
                    if (campaign && !quotaUpdate.remainKnown) {
                        quotaUpdate = {
                            remainKnown: true,
                            remain: campaign.remain,
                            remainCredits: campaign.remain,
                            total: campaign.total,
                            used: campaign.used,
                            planName: campaign.planName,
                            ...(campaign.nearestExpiryAt ? { nearestExpiryAt: campaign.nearestExpiryAt, expiringRemain: campaign.expiringRemain } : {}),
                            updatedAt: Date.now(),
                        };
                        summary = `${campaign.planName} · 剩 ${campaign.remain}/${campaign.total} 积分`;
                    }
                }
            }

            return {
                success: true,
                message: `StepCode 通道正常 · ${summary}`,
                rewardSummary: quotaUpdate.remainKnown ? `${quotaUpdate.remain} 额度` : `${site.label}在线`,
                quotaUpdate,
                data: { profile: profileKey, usage: res.data, campaign },
            };
        },
    };
}
