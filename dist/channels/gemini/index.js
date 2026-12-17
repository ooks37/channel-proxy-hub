// Gemini Web (gemini.google.com) first-class ZYAPI channel pod.
// Reverse proxy for the official Gemini web app using Google account cookies
// (__Secure-1PSID / __Secure-1PSIDTS) + StreamGenerate / batchexecute RPC protocol.
//
// This channel is the Gemini *web client* proxy — not Gemini CLI / Cloud Code Assist
// (that protocol lives in `antigravity` and the shared cloudcode-shared module).

import {
    GEMINI_WEB_ORIGIN,
    GEMINI_WEB_DEFAULT_LANGUAGE,
    GEMINI_WEB_DEFAULT_MODEL_ID,
    GEMINI_WEB_DEFAULT_MODEL_NUMBER,
    GEMINI_WEB_SEED_MODELS,
    GEMINI_WEB_ACCOUNT_STATUS,
    GEMINI_WEB_ERROR_CODES,
    GEMINI_WEB_RPC,
    buildGeminiWebUserAgent,
    buildGeminiWebGenerateRequest,
    buildGeminiWebModelHeader,
    buildGeminiWebQuotaUpdate,
    buildGeminiWebToolTurn,
    buildGeminiWebTokenCredentials,
    classifyGeminiWebError,
    computeGeminiWebCapacity,
    ensureGeminiWebReady,
    extractCookieValue,
    extractGeminiWebInitTokens,
    fetchGeminiWebQuota,
    fetchGeminiWebUsageInfo,
    fetchGeminiWebUserStatus,
    flattenGeminiWebMessages,
    geminiWebCooldownMs,
    mergeGeminiWebSetCookies,
    normalizeGeminiWebCookieString,
    parseGeminiWebAvailableModel,
    parseGeminiWebSessionInput,
    refreshGeminiWebCredentials,
    resolveGeminiWebModel,
    resolveGeminiWebEndpoint,
    resolveGeminiWebRotateUrl,
    rotateGeminiWebCookies,
    initGeminiWebSession,
    GeminiWebFrameParser,
    parseGeminiWebResponseItems,
    extractGeminiWebRpcResults,
} from '../gemini-web-shared/core.js';

export {
    GEMINI_WEB_ORIGIN,
    GEMINI_WEB_DEFAULT_LANGUAGE,
    GEMINI_WEB_DEFAULT_MODEL_ID,
    GEMINI_WEB_DEFAULT_MODEL_NUMBER,
    GEMINI_WEB_ACCOUNT_STATUS,
    GEMINI_WEB_ERROR_CODES,
    GEMINI_WEB_RPC,
    buildGeminiWebUserAgent,
    buildGeminiWebGenerateRequest,
    buildGeminiWebModelHeader,
    buildGeminiWebQuotaUpdate,
    buildGeminiWebToolTurn,
    buildGeminiWebTokenCredentials,
    classifyGeminiWebError,
    computeGeminiWebCapacity,
    ensureGeminiWebReady,
    extractCookieValue,
    extractGeminiWebInitTokens,
    fetchGeminiWebQuota,
    fetchGeminiWebUsageInfo,
    fetchGeminiWebUserStatus,
    flattenGeminiWebMessages,
    geminiWebCooldownMs,
    mergeGeminiWebSetCookies,
    normalizeGeminiWebCookieString,
    parseGeminiWebAvailableModel,
    parseGeminiWebSessionInput,
    refreshGeminiWebCredentials,
    resolveGeminiWebModel,
    resolveGeminiWebEndpoint,
    resolveGeminiWebRotateUrl,
    rotateGeminiWebCookies,
    initGeminiWebSession,
    GeminiWebFrameParser,
    parseGeminiWebResponseItems,
    extractGeminiWebRpcResults,
};

const webModel = (modelId, displayName, hexId, modelNumber, aliases = []) => ({
    modelId,
    upstreamId: hexId,
    displayName,
    aliases: [...aliases, `gemini/${modelId}`, hexId],
    capabilities: {
        chat: true,
        vision: false,
        tools: true,
        reasoning: true,
        protocols: ['chat', 'responses', 'messages'],
        maxInputTokens: 1_000_000,
        maxOutputTokens: 65_536,
        geminiWeb: { hexId, modelNumber, capacity: 1, capacityField: 12 },
    },
});

export const GEMINI_WEB_DEFAULT_MODELS = GEMINI_WEB_SEED_MODELS.map(([modelId, displayName, hexId, modelNumber, aliases]) =>
    webModel(modelId, displayName, hexId, modelNumber, aliases));

// Backward-compatible alias (older tests / imports referenced GEMINI_DEFAULT_MODELS).
export const GEMINI_DEFAULT_MODELS = GEMINI_WEB_DEFAULT_MODELS;

const STATUS_MESSAGES = {
    1014: 'Gemini Web 账号访问暂时受限（1014），请检查网络/代理或稍后重试',
    1016: 'Gemini Web Cookie 已失效或未登录（1016），请重新登录 gemini.google.com 并更新 Cookie',
    1021: 'Gemini Web 账号被拒绝访问（1021），请检查 Google 账号状态',
    1033: 'Gemini Web 账号未通过安全检查（1033）',
    1040: 'Gemini Web 需要先同意最新服务条款（1040），请在网页端完成',
    1042: 'Gemini Web 服务条款已过期（1042），请在网页端重新同意',
    1054: 'Gemini Web 账号被监护人限制（1054）',
    1057: 'Gemini Web 账号需要监护人批准（1057）',
    1060: 'Gemini Web 当前地区不支持访问（1060），请更换支持地区的代理',
};

function modelFromCapabilities(upstreamModel, caps) {
    const gw = caps && typeof caps === 'object' ? caps.geminiWeb : null;
    const hexId = gw?.hexId || (/^[0-9a-f]{16}$/i.test(String(upstreamModel || '')) ? String(upstreamModel) : '');
    if (!hexId) return null;
    const capacity = Number(gw?.capacity) || 1;
    const capacityField = Number(gw?.capacityField) || 12;
    const modelNumber = Number(gw?.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER;
    return {
        modelId: upstreamModel,
        upstreamId: hexId,
        displayName: upstreamModel,
        modelNumber,
        capacity,
        capacityField,
        modelHeader: buildGeminiWebModelHeader(hexId, capacityField === 13 ? `null,${capacity}` : String(capacity), modelNumber),
        isAvailable: true,
    };
}

function resolveRequestModel(req, creds) {
    const caps = req.modelCapabilities;
    const capModel = modelFromCapabilities(req.upstreamModel, caps);
    if (capModel) return capModel;
    const discovered = Array.isArray(creds._discoveredModels) ? creds._discoveredModels : [];
    const requested = req.upstreamModel || req.model || '';
    const resolved = resolveGeminiWebModel(requested, discovered, { allowDefault: true });
    if (resolved) return resolved;
    // Fall back to the account's default (first discovered) model, else Auto.
    if (discovered.length > 0) {
        const first = discovered[0];
        return {
            modelId: first.modelId || 'gemini-auto',
            upstreamId: first.upstreamId || first.modelIdHex || GEMINI_WEB_DEFAULT_MODEL_ID,
            displayName: first.displayName || 'Auto',
            modelNumber: Number(first.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER,
            capacity: Number(first.capacity) || 1,
            capacityField: Number(first.capacityField) || 12,
            modelHeader: first.modelHeader || buildGeminiWebModelHeader(first.upstreamId || GEMINI_WEB_DEFAULT_MODEL_ID, '1', Number(first.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER),
        };
    }
    return {
        modelId: 'gemini-auto',
        upstreamId: GEMINI_WEB_DEFAULT_MODEL_ID,
        displayName: 'Auto',
        modelNumber: GEMINI_WEB_DEFAULT_MODEL_NUMBER,
        capacity: 1,
        capacityField: 12,
        modelHeader: buildGeminiWebModelHeader(GEMINI_WEB_DEFAULT_MODEL_ID, '1', GEMINI_WEB_DEFAULT_MODEL_NUMBER),
    };
}

function modelsFromUserStatus(statusRes) {
    const list = [];
    const seen = new Set();
    for (const m of statusRes.models || []) {
        if (!m || m.isAvailable === false) continue;
        const key = String(m.modelId || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        list.push({
            modelId: m.modelId,
            upstreamId: m.upstreamId,
            displayName: m.displayName || m.modelId,
            aliases: [...new Set([...(m.aliases || []), `gemini/${m.modelId}`, String(m.upstreamId || '').toLowerCase()].filter(Boolean))],
            capabilities: {
                chat: true,
                vision: false,
                tools: true,
                reasoning: true,
                protocols: ['chat', 'responses', 'messages'],
                maxInputTokens: 1_000_000,
                maxOutputTokens: 65_536,
                ...(m.description ? { description: m.description } : {}),
                geminiWeb: {
                    hexId: m.upstreamId,
                    modelNumber: m.modelNumber,
                    capacity: m.capacity,
                    capacityField: m.capacityField,
                },
            },
        });
    }
    return list;
}

export function createGeminiChannel(transport) {
    return {
        meta: {
            id: 'gemini',
            name: 'Gemini Web (gemini.google.com)',
            shortName: 'Gemini',
            region: 'intl',
            badge: 'gemini.google.com',
            description: 'Google Gemini 网页客户端独立反代：Cookie（__Secure-1PSID / __Secure-1PSIDTS）登录、StreamGenerate 原生流式解析、GetUserStatus 动态模型目录、额度/用量探测、Chat/Anthropic/Responses 三协议入口',
            defaultEndpoint: GEMINI_WEB_ORIGIN,
            defaultMaxConcurrency: 2,
            supportAutoRefresh: true,
            loginModes: [
                {
                    id: 'token',
                    label: '粘贴 Gemini 网页 Cookie',
                    description: '粘贴 gemini.google.com 的 Cookie 字符串（需含 __Secure-1PSID 与 __Secure-1PSIDTS），或浏览器导出的 Cookie JSON 数组 / 会话 JSON。',
                },
            ],
            authFields: [
                {
                    key: 'cookieHeader',
                    label: 'Gemini Web Cookie（需含 __Secure-1PSID）',
                    type: 'textarea',
                    required: true,
                    placeholder: '__Secure-1PSID=...; __Secure-1PSIDTS=...; 或粘贴 Cookie JSON 数组',
                },
                {
                    key: 'language',
                    label: '界面语言（可选）',
                    type: 'text',
                    required: false,
                    placeholder: '默认 en-US，例如 zh-CN / en-US',
                },
                {
                    key: 'endpoint',
                    label: 'API 端点覆盖（可选）',
                    type: 'text',
                    required: false,
                    placeholder: '默认 https://gemini.google.com',
                },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '会话校验与额度查询',
                    description: '校验 Gemini Web Cookie 活性（GetUserStatus）、同步可用模型目录并查询 5 小时/每周用量与模型配额',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: GEMINI_WEB_DEFAULT_MODELS,
        },

        async ensureReadyForChat(account) {
            const parsed = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!parsed.cookieHeader) return null;
            return ensureGeminiWebReady(transport, account);
        },

        prepareChatRequest(account, req) {
            const creds = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!creds.cookieHeader || !extractCookieValue(creds.cookieHeader, '__Secure-1PSID')) {
                throw new Error('Gemini Web 账号缺少有效 Cookie（需包含 __Secure-1PSID），请重新登录 gemini.google.com 并粘贴 Cookie');
            }
            const model = resolveRequestModel(req, creds);
            const toolTurn = buildGeminiWebToolTurn(req.body || {});
            const prompt = toolTurn.prompt || '你好';
            const extendedThinking = Boolean(
                req.modelCapabilities?.extendedThinking ||
                /thinking|reasoning/i.test(String(req.upstreamModel || req.model || '')) ||
                req.body?.reasoning_effort === 'high' && /gemini-web/.test(String(req.body?.model || '')),
            );
            const built = buildGeminiWebGenerateRequest(creds, {
                prompt,
                model,
                extendedThinking,
                temporary: req.body?.store === false,
            });
            return {
                url: built.url,
                method: 'POST',
                headers: built.headers,
                body: built.body,
                upstreamProtocol: 'gemini-web',
                forceUpstreamStream: true,
                streamOptions: toolTurn.active ? { toolTurn } : undefined,
                disguiseReport: `Gemini Web (gemini.google.com, model=${model.modelId}, lang=${creds.language || GEMINI_WEB_DEFAULT_LANGUAGE}, at=${creds.at ? 'cookie' : 'guest'})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyGeminiWebError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return geminiWebCooldownMs(status, body, headers);
        },

        refreshCredentials(account) {
            return refreshGeminiWebCredentials(transport, account);
        },

        async syncModels(account) {
            const parsed = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!parsed.cookieHeader || !extractCookieValue(parsed.cookieHeader, '__Secure-1PSID')) {
                throw new Error('Gemini Web 账号缺少 Cookie，无法同步模型目录');
            }
            let creds = parsed;
            if (!creds.at || !creds.bl || !creds.fsid) {
                const ready = await ensureGeminiWebReady(transport, account);
                if (ready) creds = parseGeminiWebSessionInput({ ...account.credentials, ...ready }).credentials;
            }
            const statusRes = await fetchGeminiWebUserStatus(transport, account, creds);
            if (statusRes.statusCode !== 1000) {
                throw new Error(STATUS_MESSAGES[statusRes.statusCode] || `Gemini Web 账号状态异常 (${statusRes.statusCode})`);
            }
            const models = modelsFromUserStatus(statusRes);
            if (models.length === 0) {
                throw new Error('Gemini Web 未返回可用模型列表');
            }
            return models;
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance' && activityId !== 'probe_balance') {
                return { success: false, message: `Gemini Web 不支持动作: ${activityId}` };
            }
            const parsed = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!parsed.cookieHeader || !extractCookieValue(parsed.cookieHeader, '__Secure-1PSID')) {
                return { success: false, message: 'Gemini Web 账号缺少 Cookie（需包含 __Secure-1PSID），请重新登录并粘贴 Cookie' };
            }
            let creds = parsed;
            let updated = null;
            try {
                if (!creds.at || !creds.bl || !creds.fsid) {
                    const ready = await ensureGeminiWebReady(transport, account);
                    if (ready) {
                        creds = parseGeminiWebSessionInput({ ...account.credentials, ...ready }).credentials;
                        updated = ready;
                    }
                }
                const statusRes = await fetchGeminiWebUserStatus(transport, account, creds);
                if (statusRes.statusCode !== 1000) {
                    const statusMsg = STATUS_MESSAGES[statusRes.statusCode] || `Gemini Web 账号状态异常 (${statusRes.statusCode})`;
                    return { success: false, message: statusMsg, data: { statusCode: statusRes.statusCode } };
                }
                const models = modelsFromUserStatus(statusRes);
                let usage = null;
                let quotas = {};
                try {
                    const u = await fetchGeminiWebUsageInfo(transport, account, creds);
                    usage = u.usage;
                }
                catch {
                    // usage info is best-effort
                }
                try {
                    const q = await fetchGeminiWebQuota(transport, account, creds);
                    quotas = q.quotas || {};
                }
                catch {
                    // quota RPC is best-effort
                }
                const quotaUpdate = buildGeminiWebQuotaUpdate(usage, quotas);
                const parts = [quotaUpdate.planName];
                if (quotaUpdate.remainKnown) parts.push(`剩余 ${quotaUpdate.remain}%`);
                if (models.length > 0) parts.push(`可用模型 ${models.length} 个`);
                return {
                    success: true,
                    message: `Gemini Web 通道正常 · ${parts.join(' · ')}`,
                    rewardSummary: quotaUpdate.remainKnown ? `剩 ${quotaUpdate.remain}%` : quotaUpdate.planName,
                    quotaUpdate,
                    ...(updated ? { updatedCredentials: updated } : {}),
                    data: { statusCode: statusRes.statusCode, usage, quotas, models: models.map((m) => ({ modelId: m.modelId, upstreamId: m.upstreamId, displayName: m.displayName })) },
                };
            }
            catch (err) {
                const msg = String(err?.message || '未知错误');
                if (err?.status === 401 || /401|失效|未认证|unauthenticated/i.test(msg)) {
                    return { success: false, message: `Gemini Web 会话校验失败: ${msg}` };
                }
                return { success: false, message: `Gemini Web 额度查询失败: ${msg}` };
            }
        },
    };
}
