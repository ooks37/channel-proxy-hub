import {
    DOUBAO_ORIGIN,
    DOUBAO_WORK_AID,
    DOUBAO_DEFAULT_BOT_ID,
    parseDoubaoSessionInput,
    buildDoubaoEndpointUrl,
    buildDoubaoHeaders,
    buildDoubaoChatPayload,
    bootstrapDoubaoSession,
    fetchDoubaoIdentity,
    parseDoubaoQuota,
    previewDoubaoWorkCampaigns,
    runDoubaoWorkCheckin,
    classifyDoubaoUpstreamError,
    getDoubaoCooldownMs,
    deterministicDoubaoDeviceId,
    isValidDoubaoDeviceId,
} from '../doubao-shared/index.js';

export const DOUBAO_WORK_MEDIA_MODELS = [
    { modelId: 'doubao-work-seedream', upstreamId: 'doubao-work-seedream', displayName: '豆包工作 · Seedream 生图', aliases: ['doubao-work/seedream'], capabilities: { chat: false, image: true, imageGeneration: true, vision: false, reasoning: false, tools: false, protocols: ['images'], description: '豆包工作桌面端原生 Seedream 图片生成（skill_type=3）' } },
    { modelId: 'doubao-work-seedance', upstreamId: 'doubao-work-seedance', displayName: '豆包工作 · Seedance 生视频', aliases: ['doubao-work/seedance'], capabilities: { chat: false, video: true, videoGeneration: true, vision: false, reasoning: false, tools: false, protocols: ['videos'], description: '豆包工作桌面端原生 Seedance 视频生成（skill_type=17）' } },
];

export const DOUBAO_WORK_DEFAULT_MODELS = [
    { modelId: 'doubao-work-pro', upstreamId: '5', displayName: '豆包工作 · 豆包 2.1 Pro', aliases: ['doubao-work/5', 'doubao-2.1-pro', '5'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, description: '豆包工作桌面模式旗舰 2.1 Pro（含深度思考与工具调用）' } },
    { modelId: 'doubao-work-auto', upstreamId: '9', displayName: '豆包工作 · 自动模型', aliases: ['doubao-work/9', '9'], capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, description: '豆包工作桌面模式智能自动路由模型' } },
    ...DOUBAO_WORK_MEDIA_MODELS,
];

const WORK_PRESETS = {
    'doubao-work-pro': { modelItemKey: '5', modeId: '3', agentMode: 1, deepThink: 10001 },
    'doubao-2.1-pro': { modelItemKey: '5', modeId: '3', agentMode: 1, deepThink: 10001 },
    '5': { modelItemKey: '5', modeId: '3', agentMode: 1, deepThink: 10001 },
    'doubao-work-auto': { modelItemKey: '9', modeId: '3', agentMode: 1, deepThink: 10001 },
    '9': { modelItemKey: '9', modeId: '3', agentMode: 1, deepThink: 10001 },
};

const bootstrapCache = new Map();
const BOOTSTRAP_TTL_MS = 5 * 60_000;

export function resolveDoubaoWorkModelInfo(rawModel, catalog = {}) {
    let m = String(rawModel || '').trim();
    if (m.toLowerCase().startsWith('doubao-work/')) m = m.slice('doubao-work/'.length);
    const low = m.toLowerCase();
    if (catalog && typeof catalog === 'object') {
        if (catalog[m]) {
            const c = catalog[m];
            return { modelItemKey: c.id || m, modeId: c.modeId || '3', agentMode: c.agentMode || 1, deepThink: c.deepThink ?? 10001, extra: c.extra || {} };
        }
        const presetTarget = WORK_PRESETS[low]?.modelItemKey;
        if (presetTarget && catalog[presetTarget]) {
            const c = catalog[presetTarget];
            return { modelItemKey: c.id || presetTarget, modeId: c.modeId || '3', agentMode: c.agentMode || 1, deepThink: c.deepThink ?? 10001, extra: c.extra || {} };
        }
        const byName = Object.values(catalog).find((c) => String(c?.id || '').toLowerCase() === low || String(c?.name || '').toLowerCase() === low);
        if (byName) {
            return { modelItemKey: byName.id, modeId: byName.modeId || '3', agentMode: byName.agentMode || 1, deepThink: byName.deepThink ?? 10001, extra: byName.extra || {} };
        }
    }
    if (WORK_PRESETS[low]) return WORK_PRESETS[low];
    if (/^[\w.:/%+-]{1,64}$/.test(m)) {
        return { modelItemKey: m, modeId: '3', agentMode: 1, deepThink: 10001 };
    }
    return WORK_PRESETS['doubao-work-auto'];
}

export function createDoubaoWorkChannel(transport) {
    return {
        meta: {
            id: 'doubao-work',
            name: '豆包工作 Doubao Work',
            shortName: '豆包工作',
            region: 'cn',
            badge: '桌面工作模式',
            description: '字节跳动豆包工作（Doubao Work）桌面模式独立专区：aid=1044603 pc_client 深度伪装、动态目录同步（豆包 2.1 Pro / 自动）、历史预算压平防 502、内置沙箱防误触、每日自动签到与 5h/7d/月度额度监控',
            defaultEndpoint: DOUBAO_ORIGIN,
            defaultMaxConcurrency: 1,
            defaultCheckinCron: '12 9 * * *',
            defaultClaimCron: '16 9 * * *',
            loginModes: [
                { id: 'poll', label: '云端官方页面登录（扫码 / 短信，防风控最稳 · 推荐）', description: '通过同代理云端隔离浏览器打开 doubao.com 官方登录弹窗（自带完整官网风控签名），支持扫码或短信登录并自动补齐工作模式目录；如需桌面端签到可在创建后补充 Local State device_id' },
                { id: 'qr', label: '极速纯接口扫码登录（免浏览器）', description: '直连 accounts.doubao.com 拉取官方二维码（60 秒有效）；若触发账号二次验证将明确提示，可改用云端官方页面登录' },
                { id: 'token', label: '导入电脑版 Cookie / 账号备份 JSON', description: '粘贴豆包电脑版 Cookie（含 sessionid）+ 可选 device_id，或直接粘贴 doubao-work 账号备份 JSON' },
            ],
            authFields: [
                { key: 'cookieHeader', label: '豆包工作 Cookie 或备份 JSON（需含 sessionid）', type: 'textarea', required: true },
                { key: 'deviceId', label: '桌面端 Device ID（来自 Doubao/Local State，开启桌面签到推荐填写）', type: 'text', required: false },
            ],
            activities: [
                { id: 'daily_checkin', name: '豆包工作每日签到领积分', description: '调用 /alice/ug/campaign/landing/checkin + 活动任务兜底领取每日工作模式积分（自动保护网页版 Cookie 防 710010702）', category: 'checkin', supportsBatch: true },
                { id: 'get_balance', name: '工作模式 5h/7d/月度额度监控', description: '读取 /alice/commerce/sale/subscription/overview/ 订阅与奖励窗口，并校验模型目录活性', category: 'quota', supportsBatch: true },
            ],
            defaultModels: DOUBAO_WORK_DEFAULT_MODELS,
        },

        async ensureReadyForChat(account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'desktop' }).credentials;
            if (!parsed.cookieHeader) return null;
            const cachedAt = bootstrapCache.get(account.id) || 0;
            const hasFullCtx = Boolean(isValidDoubaoDeviceId(parsed.deviceId) && parsed.assistantBotId && parsed.modelCatalog && Object.keys(parsed.modelCatalog).length > 0);
            if (hasFullCtx && Date.now() - cachedAt < BOOTSTRAP_TTL_MS) return null;
            try {
                const { credentials: next } = await bootstrapDoubaoSession((opts) => transport.requestJson(account, opts), parsed, { isWork: true });
                bootstrapCache.set(account.id, Date.now());
                return { ...account.credentials, ...next };
            } catch {
                return null;
            }
        },

        prepareChatRequest(account, req) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'desktop' });
            const hasRealDevice = Boolean(isValidDoubaoDeviceId(parsed.credentials.deviceId));
            const creds = {
                ...parsed.credentials,
                clientProfile: hasRealDevice && parsed.credentials.clientProfile !== 'web' ? 'desktop' : (parsed.credentials.clientProfile || 'desktop'),
                appId: hasRealDevice && parsed.credentials.clientProfile !== 'web' ? DOUBAO_WORK_AID : (parsed.credentials.appId || DOUBAO_WORK_AID),
                deviceId: parsed.credentials.deviceId || deterministicDoubaoDeviceId(`work:${account.id || parsed.credentials.cookieHeader}`),
            };
            if (!creds.cookieHeader) {
                throw new Error('豆包工作账号缺少有效 Cookie（需包含 sessionid），请扫码登录或导入电脑版 Cookie');
            }
            const isImgGen = req.protocol === 'images' || req.protocol === 'images-edits';
            const isVidGen = req.protocol === 'videos' || req.protocol === 'videos-generations';
            const modelInfo = (isImgGen || isVidGen)
                ? WORK_PRESETS['doubao-work-auto']
                : resolveDoubaoWorkModelInfo(req.upstreamModel || req.model, creds.modelCatalog);
            const effectiveReq = isImgGen
                ? { ...req, body: { messages: [{ role: 'user', content: `生成一张图片：${String(req.body?.prompt || '').trim()}${req.body?.size ? `（比例/尺寸 ${req.body.size}）` : ''}` }] } }
                : isVidGen
                    ? { ...req, body: { messages: [{ role: 'user', content: `生成一段视频：${String(req.body?.prompt || '').trim()}${req.body?.size ? `（比例/尺寸 ${req.body.size}）` : ''}${req.body?.seconds ? `（时长 ${req.body.seconds}秒）` : ''}` }] } }
                    : req;
            const { payload, toolTurn } = buildDoubaoChatPayload({ account, creds, req: effectiveReq, isWork: !(isImgGen || isVidGen), resolvedModelInfo: modelInfo });
            if (isImgGen) {
                payload.ext = { ...(payload.ext || {}), input_skill: JSON.stringify({ skill_id: '3', skill_type: 3, variables: {} }) };
            }
            else if (isVidGen) {
                payload.ext = { ...(payload.ext || {}), input_skill: JSON.stringify({ skill_id: '17', skill_type: 17, variables: {} }) };
            }
            return {
                url: buildDoubaoEndpointUrl('chat', creds, { isWork: true }),
                method: 'POST',
                headers: buildDoubaoHeaders(creds, { isWork: true, isStream: true }),
                body: payload,
                upstreamProtocol: 'doubao-native',
                forceUpstreamStream: true,
                ...(isImgGen ? { responseAdapter: 'stream-to-openai-image' } : isVidGen ? { responseAdapter: 'stream-to-openai-video' } : {}),
                streamOptions: toolTurn ? { toolTurn } : undefined,
                disguiseReport: `Doubao Work (${creds.clientProfile === 'web' ? 'WebFallback' : 'Desktop pc_client'}, aid=${creds.appId}${isImgGen ? ', skill=image' : isVidGen ? ', skill=video' : `, model_item_key=${modelInfo.modelItemKey || '9'}`})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyDoubaoUpstreamError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return getDoubaoCooldownMs(status, body, headers);
        },

        async syncModels(account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'desktop' }).credentials;
            if (!parsed.cookieHeader) throw new Error('豆包工作账号缺少 Cookie，无法同步模型目录');
            const { credentials: next } = await bootstrapDoubaoSession((opts) => transport.requestJson(account, opts), parsed, { isWork: true });
            const catalog = next.modelCatalog || {};
            const out = [];
            const seen = new Set();
            for (const [key, item] of Object.entries(catalog)) {
                const modelId = key === '5' ? 'doubao-work-pro' : key === '9' ? 'doubao-work-auto' : `doubao-work-${key}`;
                if (seen.has(modelId)) continue;
                seen.add(modelId);
                out.push({
                    modelId,
                    upstreamId: key,
                    displayName: `豆包工作 · ${item.name || key}`,
                    aliases: [`doubao-work/${key}`, key],
                    capabilities: { chat: true, vision: false, reasoning: true, tools: true, maxInputTokens: 256000, maxOutputTokens: 32768, syncedAt: Date.now() },
                });
            }
            for (const mm of DOUBAO_WORK_MEDIA_MODELS) {
                if (!seen.has(mm.modelId)) {
                    seen.add(mm.modelId);
                    out.push({ ...mm, capabilities: { ...mm.capabilities, syncedAt: Date.now() } });
                }
            }
            return out.length > 0 ? out : DOUBAO_WORK_DEFAULT_MODELS;
        },

        async executeActivity(activityId, account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'desktop' });
            if (!parsed.credentials.cookieHeader) {
                return { success: false, message: '豆包工作账号缺少 Cookie，请先扫码登录或导入 Cookie' };
            }
            const doReq = (opts) => transport.requestJson(account, opts);

            if (activityId === 'daily_checkin') {
                return runDoubaoWorkCheckin(doReq, parsed.credentials);
            }

            if (activityId === 'get_balance') {
                let identity;
                try {
                    identity = await fetchDoubaoIdentity(doReq, parsed.credentials);
                } catch (err) {
                    return { success: false, message: err?.message || '豆包工作 Cookie 会话已失效，请重新登录' };
                }
                const { credentials: synced } = await bootstrapDoubaoSession(doReq, { ...parsed.credentials, userId: identity.userId }, { isWork: true });
                const [ovRes, enRes] = await Promise.all([
                    doReq({
                        method: 'POST',
                        url: buildDoubaoEndpointUrl('quota', synced, { isWork: true }),
                        headers: buildDoubaoHeaders(synced, { isWork: true }),
                        body: { product_line: 'membership' },
                        timeoutMs: 20_000,
                    }).catch((err) => ({ status: 0, error: err?.message })),
                    doReq({
                        method: 'POST',
                        url: buildDoubaoEndpointUrl('quotaName', synced, { isWork: true }),
                        headers: buildDoubaoHeaders(synced, { isWork: true }),
                        body: {},
                        timeoutMs: 15_000,
                    }).catch(() => ({ data: {} })),
                ]);
                const quotaInfo = ovRes && ovRes.status >= 200 && ovRes.status < 300 ? parseDoubaoQuota(ovRes.data, enRes.data) : null;
                const modelsCount = Object.keys(synced.modelCatalog || {}).length;
                const winSummary = quotaInfo?.windows?.length
                    ? quotaInfo.windows.map((w) => `${w.label}:${w.unlimited ? '不限' : (w.usedPercent != null ? `已用${w.usedPercent}%` : (w.remain != null ? `剩${w.remain}` : '-'))}`).join(' / ')
                    : '';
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
                    message: `豆包工作正常 · ${identity.name} · ${quotaInfo?.planName || '在线'}${winSummary ? ` · ${winSummary}` : ''}${modelsCount ? ` · ${modelsCount} 个模型` : ''}`,
                    rewardSummary: quotaInfo?.remainKnown ? `${quotaInfo.remain} 额度` : `${quotaInfo?.planName || identity.name}`,
                    quotaUpdate,
                    updatedCredentials: { ...account.credentials, ...synced },
                    data: { identity, quota: quotaInfo, modelsCount, botId: synced.assistantBotId || DOUBAO_DEFAULT_BOT_ID },
                };
            }

            return { success: false, message: `豆包工作不支持动作: ${activityId}` };
        },

        async previewActivities(account) {
            const parsed = parseDoubaoSessionInput(account.credentials || {}, { defaultProfile: 'desktop' });
            if (!parsed.credentials.cookieHeader) return {};
            try {
                return await previewDoubaoWorkCampaigns((opts) => transport.requestJson(account, opts), parsed.credentials);
            } catch (err) {
                return {
                    daily_checkin: {
                        activityId: 'daily_checkin',
                        status: 'error',
                        label: '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    },
                };
            }
        },
    };
}
