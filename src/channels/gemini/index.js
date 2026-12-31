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
    GEMINI_WEB_MAX_ATTACHMENTS,
    GEMINI_WEB_MAX_PROMPT_BYTES,
    GEMINI_WEB_TIER_WORKSPACE,
    GEMINI_WEB_CONTEXT_FILE_NAME,
    buildGeminiWebUserAgent,
    buildGeminiWebGenerateRequest,
    buildGeminiWebModelHeader,
    buildGeminiWebQuotaUpdate,
    buildGeminiWebToolTurn,
    buildGeminiWebTokenCredentials,
    buildGeminiWebAttachmentRefs,
    buildGeminiWebContextFilePrompt,
    classifyGeminiWebError,
    computeGeminiWebCapacity,
    ensureGeminiWebReady,
    extractCookieValue,
    extractGeminiWebFileData,
    extractGeminiWebInitTokens,
    uploadGeminiWebFile,
    fetchGeminiWebAbuseStatus,
    fetchGeminiWebExtraQuota,
    fetchGeminiWebQuota,
    fetchGeminiWebUsageInfo,
    fetchGeminiWebUserStatus,
    flattenGeminiWebMessages,
    geminiWebCooldownMs,
    geminiWebCookieIdentity,
    absorbGeminiWebSetCookies,
    mergeGeminiWebSetCookies,
    normalizeGeminiWebCookieString,
    parseGeminiWebAvailableModel,
    parseGeminiWebSessionInput,
    refreshGeminiWebCredentials,
    resolveGeminiWebThinkWire,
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
    buildGeminiWebAttachmentRefs,
    buildGeminiWebContextFilePrompt,
    classifyGeminiWebError,
    computeGeminiWebCapacity,
    ensureGeminiWebReady,
    extractCookieValue,
    extractGeminiWebFileData,
    extractGeminiWebInitTokens,
    uploadGeminiWebFile,
    fetchGeminiWebAbuseStatus,
    fetchGeminiWebExtraQuota,
    fetchGeminiWebQuota,
    fetchGeminiWebUsageInfo,
    fetchGeminiWebUserStatus,
    flattenGeminiWebMessages,
    geminiWebCooldownMs,
    geminiWebCookieIdentity,
    absorbGeminiWebSetCookies,
    mergeGeminiWebSetCookies,
    normalizeGeminiWebCookieString,
    parseGeminiWebAvailableModel,
    parseGeminiWebSessionInput,
    refreshGeminiWebCredentials,
    resolveGeminiWebThinkWire,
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

const GEMINI_WEB_IMAGE_MODEL = {
    modelId: 'imagen-3',
    upstreamId: GEMINI_WEB_DEFAULT_MODEL_ID,
    displayName: 'Gemini Web · Imagen 3 / Nano Banana 生图',
    aliases: ['nano-banana', 'gemini-image', 'gemini/imagen-3'],
    capabilities: {
        chat: false,
        image: true,
        imageGeneration: true,
        vision: false,
        tools: false,
        reasoning: false,
        protocols: ['images'],
        description: '通过 Gemini Web 会话调用 Imagen 3 / Nano Banana 生成图片',
    },
};

export const GEMINI_WEB_DEFAULT_MODELS = [
    ...GEMINI_WEB_SEED_MODELS.map(([modelId, displayName, hexId, modelNumber, aliases]) =>
        webModel(modelId, displayName, hexId, modelNumber, aliases)),
    GEMINI_WEB_IMAGE_MODEL,
];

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
    1061: 'Gemini Web 当前账号不可用（1061）：该 Google 账号无法使用 Gemini',
    1100: 'Gemini Web 拒绝引用附件（1100）：请使用已登录的 Cookie 账号',
    1155: 'Gemini Web 上游瞬时拒绝（1155），请重试',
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

// Anonymous-mode overrides (same model, different wire mode when no cookie is present).
const ANON_MODE_BY_HEX = {
    fbb127bbb056c959: 6, // 3.6 Flash → anonymous Auto
    cf41b0e0dd7d53e5: 1, // Flash-Lite → anonymous 3.5 Flash-Lite
};

function withMode(m) {
    if (!m) return m;
    const mode = Number(m.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER;
    const anonMode = ANON_MODE_BY_HEX[String(m.upstreamId || '').toLowerCase()] || 0;
    return { ...m, mode, anonMode };
}

function resolveRequestModel(req, creds) {
    const caps = req.modelCapabilities;
    const capModel = modelFromCapabilities(req.upstreamModel, caps);
    if (capModel) return withMode(capModel);
    const discovered = Array.isArray(creds._discoveredModels) ? creds._discoveredModels : [];
    const requested = req.upstreamModel || req.model || '';
    const resolved = resolveGeminiWebModel(requested, discovered, { allowDefault: true });
    if (resolved) return withMode(resolved);
    // Fall back to the account's default (first discovered) model, else Auto.
    if (discovered.length > 0) {
        const first = discovered[0];
        return withMode({
            modelId: first.modelId || 'gemini-auto',
            upstreamId: first.upstreamId || first.modelIdHex || GEMINI_WEB_DEFAULT_MODEL_ID,
            displayName: first.displayName || 'Auto',
            modelNumber: Number(first.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER,
            capacity: Number(first.capacity) || 1,
            capacityField: Number(first.capacityField) || 12,
            modelHeader: first.modelHeader || buildGeminiWebModelHeader(first.upstreamId || GEMINI_WEB_DEFAULT_MODEL_ID, '1', Number(first.modelNumber) || GEMINI_WEB_DEFAULT_MODEL_NUMBER),
        });
    }
    return withMode({
        modelId: 'gemini-auto',
        upstreamId: GEMINI_WEB_DEFAULT_MODEL_ID,
        displayName: 'Auto',
        modelNumber: GEMINI_WEB_DEFAULT_MODEL_NUMBER,
        capacity: 1,
        capacityField: 12,
        modelHeader: buildGeminiWebModelHeader(GEMINI_WEB_DEFAULT_MODEL_ID, '1', GEMINI_WEB_DEFAULT_MODEL_NUMBER),
    });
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

function extractGeminiWebLatestUserText(msg) {
    const c = msg?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
        return c
            .map((p) => (typeof p === 'string' ? p : (p?.type === 'text' || p?.type === 'input_text') && typeof p.text === 'string' ? p.text : ''))
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

export function createGeminiChannel(transport) {
    // Tier (jSf9Qc) cache keyed by account + cookie identity; 12h TTL for a known tier, 10m for unknown.
    const tierCache = new Map();
    const resolveAccountTier = async (account, creds) => {
        const cookieHeader = creds.cookieHeader || '';
        const key = `${account?.id || ''}|${geminiWebCookieIdentity(cookieHeader)}`;
        const now = Date.now();
        const persistedTier = Number(creds._tier);
        const persistedAt = Number(creds._tierAt || 0);
        if (persistedTier && persistedAt && now - persistedAt < 12 * 3600_000) {
            if (persistedTier === GEMINI_WEB_TIER_WORKSPACE) return persistedTier;
            if (persistedTier > 0) return persistedTier;
        }
        const hit = tierCache.get(key);
        if (hit && now - hit.at < hit.ttl) return hit.tier;
        let tier = 0;
        let ttl = 10 * 60_000;
        try {
            const u = await fetchGeminiWebUsageInfo(transport, account, creds);
            if (u?.workspace) { tier = GEMINI_WEB_TIER_WORKSPACE; ttl = 12 * 3600_000; }
            else if (Number(u?.tier) > 0) { tier = Number(u.tier); ttl = 12 * 3600_000; }
        }
        catch {
            // unknown tier → treated as free (no no-hang slot)
        }
        tierCache.set(key, { tier, at: now, ttl });
        return tier;
    };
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
                    id: 'browser',
                    label: '云端同代理浏览器登录 Google / Gemini Web（推荐）',
                    description: '在云端隔离 Chromium 中直接通过所选代理打开 gemini.google.com（自动放行 Google 登录），登录成功后自动捕获 __Secure-1PSID / __Secure-1PSIDTS 全量 Cookie 入库。',
                },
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
            // Gemini Web exposes a per-account (tier-dependent) model list: sync must union all enabled accounts.
            unionModelSync: true,
        },

        async ensureReadyForChat(account) {
            const parsed = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!parsed.cookieHeader) return null;
            return ensureGeminiWebReady(transport, account);
        },

        async prepareChatRequest(account, req) {
            const creds = parseGeminiWebSessionInput(account?.credentials || {}).credentials;
            if (!creds.cookieHeader || !extractCookieValue(creds.cookieHeader, '__Secure-1PSID')) {
                throw new Error('Gemini Web 账号缺少有效 Cookie（需包含 __Secure-1PSID），请重新登录 gemini.google.com 并粘贴 Cookie');
            }
            const model = resolveRequestModel(req, creds);
            const isImageGen = req.protocol === 'images';
            const toolTurn = isImageGen ? { active: false, prompt: '' } : buildGeminiWebToolTurn(req.body || {});
            let prompt = isImageGen
                ? (() => {
                    const p = String(req.body?.prompt || '').trim();
                    const sz = String(req.body?.size || req.body?.aspect_ratio || '').trim();
                    if (!p)
                        return 'Generate an image';
                    return sz ? `Generate an image (${sz}): ${p}` : `Generate an image: ${p}`;
                })()
                : (toolTurn.prompt || '你好');
            const extendedThinking = Boolean(
                req.modelCapabilities?.extendedThinking ||
                /thinking|reasoning/i.test(String(req.upstreamModel || req.model || '')) ||
                req.body?.reasoning_effort === 'high' && /gemini-web/.test(String(req.body?.model || '')),
            );
            const thinkWire = resolveGeminiWebThinkWire(req.body || {}, {
                extendedThinking,
                modelId: `${req.upstreamModel || ''} ${model.modelId || ''}`,
            });
            const signedIn = Boolean(extractCookieValue(creds.cookieHeader, '__Secure-1PSID'));
            // Attachments: inline data: URLs/images uploaded to Google's push endpoint. Requires a signed-in cookie
            // (anonymous uploads succeed but referencing them upstream returns 1100).
            let fileRefs = [];
            let attachmentNote = '';
            try {
                const extracted = await extractGeminiWebFileData(transport, account, creds, req.body || {});
                if (extracted.files.length > 0) {
                    if (!signedIn) throw new Error('Gemini Web 附件需要已登录的 Cookie 账号（匿名会话引用上传文件会被上游拒绝 1100）');
                    fileRefs = extracted.files;
                    attachmentNote = ` attachments=${fileRefs.length}`;
                }
                else if (extracted.skipped > 0 && !signedIn) {
                    // skipped oversized/anonymous attachments: prompt still proceeds without files
                }
            }
            catch (err) {
                if (String(err?.message || '').includes('1100')) throw err;
                // best-effort upload: continue without attachments
            }
            // Long conversations: the web endpoint silently truncates bodies over ~130KB from the tail,
            // which is exactly where the newest user request lives. Move the prompt into a `message.txt`
            // attachment and send only a short instruction instead.
            if (signedIn && Buffer.byteLength(prompt, 'utf8') > GEMINI_WEB_MAX_PROMPT_BYTES) {
                const msgs = Array.isArray(req.body?.messages) ? req.body.messages : [];
                const lastUser = [...msgs].reverse().find((m) => String(m?.role || 'user').toLowerCase() === 'user');
                const latest = lastUser ? extractGeminiWebLatestUserText(lastUser) : '';
                const ref = await uploadGeminiWebFile(transport, account, creds, Buffer.from(prompt, 'utf8'), GEMINI_WEB_CONTEXT_FILE_NAME, 'text/plain');
                fileRefs.push({ ref, name: GEMINI_WEB_CONTEXT_FILE_NAME, kind: 3, mime: 'text/plain' });
                prompt = buildGeminiWebContextFilePrompt(latest, GEMINI_WEB_MAX_PROMPT_BYTES);
                attachmentNote += ` context-file=${Buffer.byteLength(prompt, 'utf8')}B`;
            }
            else if (!signedIn && Buffer.byteLength(prompt, 'utf8') > GEMINI_WEB_MAX_PROMPT_BYTES) {
                const err = new Error(`Gemini Web 提示词超过 ${GEMINI_WEB_MAX_PROMPT_BYTES} 字节上限，且匿名会话无法转附件，请使用已登录 Cookie 或缩短输入`);
                err.status = 413;
                throw err;
            }
            const reqFileData = fileRefs.length > 0 ? buildGeminiWebAttachmentRefs(fileRefs) : null;
            const tier = signedIn ? await resolveAccountTier(account, creds) : 0;
            if (tier && !(Number(creds._tier) === tier && Number(creds._tierAt) && Date.now() - Number(creds._tierAt) < 12 * 3600_000)) {
                creds._tier = tier;
                creds._tierAt = Date.now();
            }
            const temporary = Boolean(req.body?.store === false && signedIn);
            const built = buildGeminiWebGenerateRequest(creds, {
                prompt,
                model,
                reqFileData,
                thinkWire,
                tier,
                temporary,
            });
            const modeLabel = built.mode;
            return {
                url: built.url,
                method: 'POST',
                headers: built.headers,
                body: built.body,
                upstreamProtocol: 'gemini-web',
                forceUpstreamStream: true,
                ...(isImageGen ? { responseAdapter: 'stream-to-openai-image' } : {}),
                streamOptions: toolTurn.active ? { toolTurn } : undefined,
                disguiseReport: `Gemini Web (gemini.google.com, model=${model.modelId}, mode=${modeLabel}, think=${built.thinkWire}, tier=${tier || '?'}, lang=${creds.language || GEMINI_WEB_DEFAULT_LANGUAGE}, at=${creds.at ? 'cookie' : 'guest'}${isImageGen ? ' images' : ''}${attachmentNote})`,
            };
        },

        /** Absorb Set-Cookie rotations (SIDCC / __Secure-1PSIDTS) from any upstream response into account credentials. */
        absorbUpstreamResponse(account, headers) {
            const creds = account?.credentials || {};
            const current = normalizeGeminiWebCookieString(creds.cookieHeader || creds.cookies || '');
            if (!current || !headers) return null;
            const setCookie = headers['set-cookie'] ?? headers['Set-Cookie'];
            const absorbed = absorbGeminiWebSetCookies(current, setCookie);
            if (!absorbed) return null;
            const psidts = extractCookieValue(absorbed.cookieHeader, '__Secure-1PSIDTS');
            return {
                ...creds,
                cookieHeader: absorbed.cookieHeader,
                ...(psidts ? { psidts } : {}),
                lastCookieSyncAt: Date.now(),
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
            if (!models.some((m) => m.modelId === GEMINI_WEB_IMAGE_MODEL.modelId)) {
                models.push({ ...GEMINI_WEB_IMAGE_MODEL, capabilities: { ...GEMINI_WEB_IMAGE_MODEL.capabilities, syncedAt: Date.now() } });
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
            const absorbCookie = (cookieHeader) => {
                if (!cookieHeader) return;
                const current = creds.cookieHeader || '';
                if (cookieHeader === current) return;
                const identityBefore = geminiWebCookieIdentity(current);
                const identityAfter = geminiWebCookieIdentity(cookieHeader);
                if (identityBefore !== '|' && identityBefore !== identityAfter) return;
                creds = { ...creds, cookieHeader };
                const psidts = extractCookieValue(cookieHeader, '__Secure-1PSIDTS');
                if (psidts) creds.psidts = psidts;
                updated = { ...creds };
            };
            try {
                if (!creds.at || !creds.bl || !creds.fsid) {
                    const ready = await ensureGeminiWebReady(transport, account);
                    if (ready) {
                        creds = parseGeminiWebSessionInput({ ...account.credentials, ...ready }).credentials;
                        updated = ready;
                    }
                }
                const statusRes = await fetchGeminiWebUserStatus(transport, account, creds);
                absorbCookie(statusRes.cookieHeader);
                if (statusRes.statusCode !== 1000) {
                    const statusMsg = STATUS_MESSAGES[statusRes.statusCode] || `Gemini Web 账号状态异常 (${statusRes.statusCode})`;
                    return { success: false, message: statusMsg, data: { statusCode: statusRes.statusCode } };
                }
                const models = modelsFromUserStatus(statusRes);
                let usage = null;
                let quotas = {};
                let extra = null;
                let abuse = null;
                try {
                    const u = await fetchGeminiWebUsageInfo(transport, account, creds);
                    absorbCookie(u?.cookieHeader);
                    usage = u.usage;
                    if (u?.tier) tierCache.set(`${account?.id || ''}|${geminiWebCookieIdentity(creds.cookieHeader || '')}`, { tier: Number(u.tier), at: Date.now(), ttl: 12 * 3600_000 });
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
                try {
                    const e = await fetchGeminiWebExtraQuota(transport, account, creds);
                    extra = e.extra || null;
                }
                catch {
                    // extra quota is best-effort
                }
                try {
                    const a = await fetchGeminiWebAbuseStatus(transport, account, creds);
                    abuse = a.abuse || null;
                }
                catch {
                    // abuse status is best-effort
                }
                const quotaUpdate = buildGeminiWebQuotaUpdate(usage, quotas);
                const parts = [quotaUpdate.planName];
                if (quotaUpdate.remainKnown) parts.push(`剩余 ${quotaUpdate.remain}%`);
                if (models.length > 0) parts.push(`可用模型 ${models.length} 个`);
                if (extra?.is_blocked) parts.push('附加功能额度已封禁');
                if (abuse && abuse.is_clean === false) parts.push('账号存在风控标记');
                return {
                    success: true,
                    message: `Gemini Web 通道正常 · ${parts.join(' · ')}`,
                    rewardSummary: quotaUpdate.remainKnown ? `剩 ${quotaUpdate.remain}%` : quotaUpdate.planName,
                    quotaUpdate,
                    ...(updated ? { updatedCredentials: updated } : {}),
                    data: { statusCode: statusRes.statusCode, usage, quotas, extra, abuse, models: models.map((m) => ({ modelId: m.modelId, upstreamId: m.upstreamId, displayName: m.displayName })) },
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
