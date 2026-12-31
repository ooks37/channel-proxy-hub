import {
    DOUBAO_ORIGIN,
    DOUBAO_DEFAULT_BOT_ID,
    DOUBAO_WEB_AID,
    parseDoubaoSessionInput,
    buildDoubaoEndpointUrl,
    buildDoubaoHeaders,
    buildDoubaoChatPayload,
    bootstrapDoubaoSession,
    fetchDoubaoIdentity,
    parseDoubaoQuota,
    classifyDoubaoUpstreamError,
    getDoubaoCooldownMs,
    deterministicDoubaoDeviceId,
    isValidDoubaoDeviceId,
} from '../doubao-shared/index.js';

export const DOUBAO_MEDIA_MODELS = [
    { modelId: 'doubao-seedream', upstreamId: 'doubao-seedream', displayName: '豆包 · Seedream 生图', aliases: ['doubao/seedream', 'doubao-image'], capabilities: { chat: false, image: true, imageGeneration: true, vision: false, reasoning: false, tools: false, protocols: ['images'], credits: 'Free', description: '豆包原生 Seedream 图片生成（skill_type=3）' } },
    { modelId: 'doubao-seedance', upstreamId: 'doubao-seedance', displayName: '豆包 · Seedance 生视频', aliases: ['doubao/seedance', 'doubao-video'], capabilities: { chat: false, video: true, videoGeneration: true, vision: false, reasoning: false, tools: false, protocols: ['videos'], credits: 'Free', description: '豆包原生 Seedance 视频生成（skill_type=17）' } },
];

export const DOUBAO_DEFAULT_MODELS = [
    { modelId: 'doubao-auto', upstreamId: 'doubao-auto', displayName: '豆包 · 自动模式', aliases: ['doubao/auto', 'doubao'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 16384, credits: 'Free', description: '按问题复杂度自动切换快速/深度思考模式' } },
    { modelId: 'doubao-fast', upstreamId: 'doubao-fast', displayName: '豆包 · 极速回复', aliases: ['doubao/fast'], capabilities: { chat: true, vision: false, reasoning: false, tools: true, maxInputTokens: 256000, maxOutputTokens: 16384, credits: 'Free', description: '关闭深度思考，低延迟极速输出' } },
    { modelId: 'doubao-think', upstreamId: 'doubao-think', displayName: '豆包 · 深度思考', aliases: ['doubao/think', 'doubao-thinking'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, credits: 'Free', description: '开启豆包深度思考链式推理' } },
    { modelId: 'doubao-expert', upstreamId: 'doubao-expert', displayName: '豆包 · 专家推理', aliases: ['doubao/expert'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, credits: 'Free', description: '豆包高阶专家推理模式' } },
    ...DOUBAO_MEDIA_MODELS,
];

const MODE_PRESETS = {
    'doubao-fast': { deepThink: 0, modeId: '', agentMode: 0, modelItemKey: '' },
    'doubao-think': { deepThink: 1, modeId: '', agentMode: 0, modelItemKey: '' },
    'doubao-auto': { deepThink: 2, modeId: '', agentMode: 0, modelItemKey: '' },
    'doubao-expert': { deepThink: 3, modeId: '', agentMode: 0, modelItemKey: '' },
};

const bootstrapCache = new Map();
const BOOTSTRAP_TTL_MS = 5 * 60_000;

export function resolveDoubaoModelInfo(rawModel, catalog = {}) {
    let m = String(rawModel || '').trim();
    if (m.toLowerCase().startsWith('doubao/')) m = m.slice('doubao/'.length);
    const low = m.toLowerCase();
    if (MODE_PRESETS[low]) return MODE_PRESETS[low];
    if (catalog && typeof catalog === 'object') {
        if (catalog[m]) {
            const c = catalog[m];
            return { deepThink: c.deepThink ?? 2, modeId: c.modeId || '', agentMode: c.agentMode || 0, modelItemKey: c.id || m, extra: c.extra || {} };
        }
        const byName = Object.values(catalog).find((c) => String(c?.id || '').toLowerCase() === low || String(c?.name || '').toLowerCase() === low);
        if (byName) {
            return { deepThink: byName.deepThink ?? 2, modeId: byName.modeId || '', agentMode: byName.agentMode || 0, modelItemKey: byName.id, extra: byName.extra || {} };
        }
    }
    return MODE_PRESETS['doubao-auto'];
}

export function createDoubaoChannel(transport) {
    return {
        meta: {
            id: 'doubao',
            name: '豆包 Doubao',
            shortName: '豆包',
            region: 'cn',
            badge: 'doubao.com',
            description: '字节跳动豆包网页/对话独立专区：官方原生扫码登录、实时同步 _ROUTER_DATA 设备上下文与最新 pc_version、doubao-native SSE 深度思考流式解析与风控识别',
            defaultEndpoint: DOUBAO_ORIGIN,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: '15 9 * * *',
            defaultClaimCron: '20 9 * * *',
            loginModes: [
                { id: 'poll', label: '云端官方页面登录（扫码 / 短信，防风控最稳 · 推荐）', description: '通过同代理云端隔离浏览器打开 doubao.com 官方登录弹窗（自带完整官网风控签名），支持豆包/抖音/飞书扫码或手机验证码登录，成功后自动采集全量 Cookie 与真实设备上下文入库' },
                { id: 'qr', label: '极速纯接口扫码登录（免浏览器）', description: '直连 accounts.doubao.com 拉取官方二维码（60 秒有效）；若触发账号二次验证将明确提示，可改用云端官方页面登录' },
                { id: 'token', label: '手动粘贴 Cookie / Session 快照', description: '粘贴包含 sessionid 的豆包网页 Cookie 字符串、Cookie JSON 数组或会话快照' },
            ],
            authFields: [
                { key: 'cookieHeader', label: '豆包 Cookie（需含 sessionid=...）', type: 'textarea', required: true },
                { key: 'deviceId', label: 'Device ID（可选，留空自动从官网上下文获取）', type: 'text', required: false },
            ],
            activities: [
                { id: 'get_balance', name: '会话身份校验与订阅额度探测', description: '调用 /passport/account/info/v2/ 校验 Cookie 活性并查询 /alice/commerce/sale/subscription/overview/ 订阅额度', category: 'quota', supportsBatch: true },
            ],
            defaultModels: DOUBAO_DEFAULT_MODELS,
        },

        async ensureReadyForChat(account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'web' }).credentials;
            if (!parsed.cookieHeader) return null;
            const cachedAt = bootstrapCache.get(account.id) || 0;
            const hasFullCtx = Boolean(isValidDoubaoDeviceId(parsed.deviceId) && parsed.assistantBotId && parsed.clientVersion);
            if (hasFullCtx && Date.now() - cachedAt < BOOTSTRAP_TTL_MS) return null;
            try {
                const { credentials: next } = await bootstrapDoubaoSession((opts) => transport.requestJson(account, opts), parsed, { isWork: false });
                bootstrapCache.set(account.id, Date.now());
                return { ...account.credentials, ...next, clientProfile: 'web', appId: next.appId || DOUBAO_WEB_AID };
            } catch {
                return null;
            }
        },

        prepareChatRequest(account, req) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'web' });
            const creds = {
                ...parsed.credentials,
                clientProfile: 'web',
                appId: parsed.credentials.appId || DOUBAO_WEB_AID,
                deviceId: parsed.credentials.deviceId || deterministicDoubaoDeviceId(account.id || parsed.credentials.cookieHeader),
            };
            if (!creds.cookieHeader) {
                throw new Error('豆包账号缺少有效 Cookie（需包含 sessionid），请扫码登录或重新导入 Cookie');
            }
            const isImgGen = req.protocol === 'images' || req.protocol === 'images-edits';
            const isVidGen = req.protocol === 'videos' || req.protocol === 'videos-generations';
            const modelInfo = (isImgGen || isVidGen)
                ? MODE_PRESETS['doubao-fast']
                : resolveDoubaoModelInfo(req.upstreamModel || req.model, creds.modelCatalog);
            const effectiveReq = isImgGen
                ? { ...req, body: { messages: [{ role: 'user', content: `生成一张图片：${String(req.body?.prompt || '').trim()}${req.body?.size ? `（比例/尺寸 ${req.body.size}）` : ''}` }] } }
                : isVidGen
                    ? { ...req, body: { messages: [{ role: 'user', content: `生成一段视频：${String(req.body?.prompt || '').trim()}${req.body?.size ? `（比例/尺寸 ${req.body.size}）` : ''}${req.body?.seconds ? `（时长 ${req.body.seconds}秒）` : ''}` }] } }
                    : req;
            const { payload, toolTurn } = buildDoubaoChatPayload({ account, creds, req: effectiveReq, isWork: false, resolvedModelInfo: modelInfo });
            if (isImgGen) {
                payload.ext = { ...(payload.ext || {}), input_skill: JSON.stringify({ skill_id: '3', skill_type: 3, variables: {} }) };
            }
            else if (isVidGen) {
                payload.ext = { ...(payload.ext || {}), input_skill: JSON.stringify({ skill_id: '17', skill_type: 17, variables: {} }) };
            }
            return {
                url: buildDoubaoEndpointUrl('chat', creds, { isWork: false }),
                method: 'POST',
                headers: buildDoubaoHeaders(creds, { isWork: false, isStream: true }),
                body: payload,
                upstreamProtocol: 'doubao-native',
                forceUpstreamStream: true,
                ...(isImgGen ? { responseAdapter: 'stream-to-openai-image' } : isVidGen ? { responseAdapter: 'stream-to-openai-video' } : {}),
                streamOptions: toolTurn ? { toolTurn } : undefined,
                disguiseReport: `Doubao Web (aid=${creds.appId}, pc_version=${creds.clientVersion || 'auto'}${isImgGen ? ', skill=image' : isVidGen ? ', skill=video' : `, deepThink=${modelInfo.deepThink}`})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyDoubaoUpstreamError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return getDoubaoCooldownMs(status, body, headers);
        },

        async syncModels(account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'web' }).credentials;
            if (!parsed.cookieHeader) throw new Error('豆包账号缺少 Cookie，无法同步模型目录');
            const { credentials: next } = await bootstrapDoubaoSession((opts) => transport.requestJson(account, opts), parsed, { isWork: false });
            const catalog = next.modelCatalog || {};
            const out = [...DOUBAO_DEFAULT_MODELS];
            const seen = new Set(out.map((m) => m.modelId));
            for (const [key, item] of Object.entries(catalog)) {
                const mid = `doubao-${key}`;
                if (seen.has(mid) || seen.has(key)) continue;
                seen.add(mid);
                out.push({
                    modelId: mid,
                    upstreamId: key,
                    displayName: `豆包 · ${item.name || key}`,
                    aliases: [`doubao/${key}`],
                    capabilities: { chat: true, vision: false, reasoning: (item.deepThink ?? 2) > 0, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, credits: 'Free', syncedAt: Date.now() },
                });
            }
            return out;
        },

        async executeActivity(activityId, account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'web' });
            if (!parsed.credentials.cookieHeader) {
                return { success: false, message: '豆包账号缺少 Cookie，请先扫码登录或导入 Cookie' };
            }
            if (activityId === 'get_balance') {
                const doReq = (opts) => transport.requestJson(account, opts);
                let identity;
                try {
                    identity = await fetchDoubaoIdentity(doReq, parsed.credentials);
                } catch (err) {
                    return { success: false, message: err?.message || '豆包 Cookie 已失效，请重新扫码登录' };
                }
                const { credentials: synced } = await bootstrapDoubaoSession(doReq, { ...parsed.credentials, userId: identity.userId }, { isWork: false });
                let quotaInfo = null;
                try {
                    const [ovRes, enRes] = await Promise.all([
                        doReq({
                            method: 'POST',
                            url: buildDoubaoEndpointUrl('quota', synced, { isWork: false }),
                            headers: buildDoubaoHeaders(synced, { isWork: false }),
                            body: { product_line: 'membership' },
                            timeoutMs: 15_000,
                        }),
                        doReq({
                            method: 'POST',
                            url: buildDoubaoEndpointUrl('quotaName', synced, { isWork: false }),
                            headers: buildDoubaoHeaders(synced, { isWork: false }),
                            body: {},
                            timeoutMs: 15_000,
                        }).catch(() => ({ data: {} })),
                    ]);
                    if (ovRes.status >= 200 && ovRes.status < 300) {
                        quotaInfo = parseDoubaoQuota(ovRes.data, enRes.data);
                    }
                } catch {
                    // Best effort quota read
                }
                const modelsCount = Object.keys(synced.modelCatalog || {}).length;
                const quotaUpdate = quotaInfo
                    ? {
                        remainKnown: quotaInfo.remainKnown,
                        ...(quotaInfo.remainKnown ? { remain: quotaInfo.remain, remainCredits: quotaInfo.remain, total: quotaInfo.total, used: quotaInfo.used } : {}),
                        planName: quotaInfo.planName,
                        packages: quotaInfo.windows.filter(w => !w.unlimited && Number.isFinite(w.usedPercent) && /(?:5 小时|近 7 天)$/.test(w.label))
                            .map(w => ({ name: w.label, total: 100, remain: Math.max(0, 100 - w.usedPercent), used: w.usedPercent })),
                        updatedAt: Date.now(),
                    }
                    : { remainKnown: false, updatedAt: Date.now() };
                return {
                    success: true,
                    message: `豆包会话正常 · ${identity.name}${quotaInfo ? ` · ${quotaInfo.planName}${quotaInfo.remainKnown ? `（剩 ${quotaInfo.remain}/${quotaInfo.total}）` : ''}` : ''}${modelsCount ? ` · 发现 ${modelsCount} 个目录项` : ''}`,
                    rewardSummary: quotaInfo?.remainKnown ? `${quotaInfo.remain} 额度` : `${identity.name} 在线`,
                    quotaUpdate,
                    updatedCredentials: { ...account.credentials, ...synced },
                    data: { identity, quota: quotaInfo, modelsCount, botId: synced.assistantBotId || DOUBAO_DEFAULT_BOT_ID },
                };
            }
            return { success: false, message: `豆包不支持动作: ${activityId}` };
        },
    };
}
