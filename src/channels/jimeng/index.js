// 即梦 AI (Jimeng / Dreamina — jimeng.jianying.com) first-class ZYAPI image & video channel pod.
// Auth: ByteDance sessionid Cookie (manual paste or cloud-browser capture at jimeng.jianying.com).
// Media: Seedream 4.0/3.1/3.0/2.1 async image generation + Seedance / 即梦视频 3.0/3.0-Pro/2.0-Pro async video generation.
// Activities: Daily free credit claim (/commerce/v1/benefits/credit_receive) & credit balance query (/commerce/v1/benefits/user_credit).

import {
    JIMENG_ORIGIN,
    buildJimengHeaders,
    buildJimengUrl,
    buildJimengVideoPayload,
    decodeJimengVideoId,
    parseJimengSessionInput,
} from '../../core/protocol/jimeng-media.js';

export { parseJimengSessionInput };

export const JIMENG_DEFAULT_MODELS = [
    {
        modelId: 'jimeng-4.0',
        upstreamId: 'jimeng-4.0',
        displayName: '即梦 4.0 · Seedream 4.0 生图',
        aliases: ['jimeng/4.0', 'seedream-4.0'],
        capabilities: {
            chat: false,
            image: true,
            imageGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['images'],
            credits: '每日免费积分',
            description: '字节即梦 Seedream 4.0 高清中文文生图模型',
        },
    },
    {
        modelId: 'jimeng-3.1',
        upstreamId: 'jimeng-3.1',
        displayName: '即梦 3.1 · 艺术文生图',
        aliases: ['jimeng/3.1', 'seedream-3.1'],
        capabilities: {
            chat: false,
            image: true,
            imageGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['images'],
            credits: '每日免费积分',
        },
    },
    {
        modelId: 'jimeng-3.0',
        upstreamId: 'jimeng-3.0',
        displayName: '即梦 3.0 · Seedream 3.0 生图',
        aliases: ['jimeng/3.0', 'seedream-3.0'],
        capabilities: {
            chat: false,
            image: true,
            imageGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['images'],
            credits: '每日免费积分',
        },
    },
    {
        modelId: 'jimeng-2.1',
        upstreamId: 'jimeng-2.1',
        displayName: '即梦 2.1 · 快速文生图',
        aliases: ['jimeng/2.1'],
        capabilities: {
            chat: false,
            image: true,
            imageGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['images'],
            credits: '每日免费积分',
        },
    },
    {
        modelId: 'jimeng-video-3.0',
        upstreamId: 'jimeng-video-3.0',
        displayName: '即梦视频 3.0 · Seedance 生视频',
        aliases: ['jimeng/video-3.0', 'seedance-1.0'],
        capabilities: {
            chat: false,
            video: true,
            videoGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['videos'],
            credits: '每日免费积分',
            description: '字节即梦 Seedance 3.0 文生视频（5s/10s，16:9 / 9:16）',
        },
    },
    {
        modelId: 'jimeng-video-3.0-pro',
        upstreamId: 'jimeng-video-3.0-pro',
        displayName: '即梦视频 3.0 Pro · 高清生视频',
        aliases: ['jimeng/video-3.0-pro', 'seedance-1.0-pro'],
        capabilities: {
            chat: false,
            video: true,
            videoGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['videos'],
            credits: '每日免费积分',
        },
    },
    {
        modelId: 'jimeng-video-2.0-pro',
        upstreamId: 'jimeng-video-2.0-pro',
        displayName: '即梦视频 2.0 Pro · 快速生视频',
        aliases: ['jimeng/video-2.0-pro'],
        capabilities: {
            chat: false,
            video: true,
            videoGeneration: true,
            vision: false,
            tools: false,
            reasoning: false,
            protocols: ['videos'],
            credits: '每日免费积分',
        },
    },
];

function classifyJimengError(status, body) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const low = raw.toLowerCase();
    if (status === 401 || /"ret"\s*:\s*"?1006"?|session.*expired|unauthorized|请先登录/.test(low))
        return 'token_expired';
    if (status === 429 || /credit|积分不足|quota|rate.?limit/.test(low))
        return 'quota_limited';
    if (status === 400 || status === 422 || /审核|policy|违规/.test(low))
        return 'content_blocked';
    if (status >= 500 || status === 408)
        return 'transient';
    return 'upstream_error';
}

export function createJimengChannel(transport) {
    return {
        meta: {
            id: 'jimeng',
            name: '即梦 AI (生图/生视频)',
            shortName: '即梦 AI',
            region: 'cn',
            badge: 'jimeng.jianying.com',
            description: '字节跳动即梦 AI 原生生图与生视频专区：支持 Seedream 4.0/3.1/3.0 文生图与 Seedance / 即梦 3.0 文生视频、每日免费积分领取与余额查询',
            defaultEndpoint: JIMENG_ORIGIN,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: '18 9 * * *',
            defaultClaimCron: '22 9 * * *',
            loginModes: [
                {
                    id: 'token',
                    label: '粘贴即梦 sessionid / Cookie 入库（推荐）',
                    description: '在浏览器登录 jimeng.jianying.com 后，复制 Cookie 中的 sessionid 值或完整 Cookie 字符串粘贴入库，立即解锁 Seedream 生图与 Seedance 生视频',
                },
                {
                    id: 'browser',
                    label: '云端同代理浏览器登录 jimeng.jianying.com',
                    description: '在云端隔离浏览器打开即梦官网登录页，扫码或手机号登录后自动捕获 sessionid Cookie 并查询积分入库',
                },
            ],
            authFields: [
                { key: 'sessionid', label: '即梦 sessionid / Cookie', type: 'password', required: true, placeholder: '粘贴 sessionid 值或 sessionid=...; Cookie 字符串' },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日领取即梦免费积分',
                    description: '调用 /commerce/v1/benefits/credit_receive 领取每日免费绘图/视频积分',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询即梦积分余额',
                    description: '调用 /commerce/v1/benefits/user_credit 查询当前赠礼/VIP/购买总积分',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: JIMENG_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const parsed = parseJimengSessionInput(account?.credentials || {});
            if (!parsed.hasCredential) {
                throw new Error('即梦 AI 账号缺少有效 sessionid Cookie，请先登录 jimeng.jianying.com 并粘贴 sessionid');
            }
            const creds = parsed.credentials;
            const modelId = String(req.upstreamModel || req.model || 'jimeng-4.0').replace(/^jimeng\//i, '').trim();
            if (req.protocol === 'images' || req.protocol === 'images-edits') {
                return {
                    url: buildJimengUrl(creds, '/mweb/v1/aigc_draft/generate'),
                    method: 'POST',
                    headers: buildJimengHeaders(creds, '/mweb/v1/aigc_draft/generate'),
                    body: req.body || {},
                    upstreamProtocol: 'jimeng-async-image',
                    jimengCreds: creds,
                    jimengModel: modelId,
                    disguiseReport: `即梦 AI 生图 (${modelId} · jimeng.jianying.com)`,
                };
            }
            if (req.protocol === 'videos' || req.protocol === 'videos-generations') {
                const method = String(req.httpMethod || 'POST').toUpperCase();
                const rawSub = String(req.upstreamSubpath || '').split('?')[0].replace(/^\/+/, '');
                if (method === 'POST' && !rawSub) {
                    const genPath = '/mweb/v1/aigc_draft/generate';
                    return {
                        url: buildJimengUrl(creds, genPath),
                        method: 'POST',
                        headers: buildJimengHeaders(creds, genPath),
                        body: buildJimengVideoPayload(modelId, req.body || {}),
                        upstreamProtocol: 'jimeng-video',
                        responseAdapter: 'jimeng-video-create',
                        jimengMeta: {
                            model: modelId,
                            seconds: req.body?.seconds ?? req.body?.duration ?? '5',
                            size: req.body?.size || '1280x720',
                        },
                        disguiseReport: `即梦 AI 生视频 (${modelId} · jimeng.jianying.com)`,
                    };
                }
                if (method === 'GET' && rawSub) {
                    const isContent = /\/content$/i.test(rawSub);
                    const videoId = rawSub.replace(/\/content$/i, '').split('/')[0];
                    const historyId = decodeJimengVideoId(videoId);
                    if (historyId) {
                        const pollPath = '/mweb/v1/get_history_by_ids';
                        return {
                            url: buildJimengUrl(creds, pollPath),
                            method: 'POST',
                            headers: buildJimengHeaders(creds, pollPath),
                            body: { history_ids: [historyId] },
                            upstreamProtocol: 'jimeng-video',
                            responseAdapter: isContent ? 'jimeng-video-content' : 'jimeng-video-poll',
                            jimengMeta: {
                                videoId,
                                historyId,
                                model: modelId,
                            },
                            disguiseReport: `即梦 AI 视频${isContent ? '下载' : '进度'} (${videoId})`,
                        };
                    }
                }
            }
            const err = new Error('即梦 AI 专区仅支持图片生成 (/v1/images/generations) 与视频生成 (/v1/videos)，请前往「生图 / 生视频工坊」调用');
            err.status = 400;
            throw err;
        },

        classifyUpstreamError: classifyJimengError,

        getUpstreamCooldownMs(status) {
            return status === 429 ? 10 * 60_000 : 60_000;
        },

        async syncModels() {
            return JIMENG_DEFAULT_MODELS.map((m) => ({
                ...m,
                capabilities: { ...m.capabilities, syncedAt: Date.now() },
            }));
        },

        async executeActivity(arg1, arg2) {
            const isStdSig = typeof arg1 === 'string';
            const activityId = isStdSig ? arg1 : arg2;
            const account = isStdSig ? arg2 : arg1;
            const parsed = parseJimengSessionInput(account?.credentials || {});
            if (!parsed.hasCredential) {
                return { success: false, ok: false, message: '即梦 AI 账号缺少 sessionid Cookie' };
            }
            const creds = parsed.credentials;
            if (activityId === 'checkin') {
                const uri = '/commerce/v1/benefits/credit_receive';
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: buildJimengUrl(creds, uri),
                    headers: buildJimengHeaders(creds, uri),
                    body: { time_zone: 'Asia/Shanghai' },
                    timeoutMs: 20_000,
                });
                const ret = String(res.data?.ret ?? '');
                if (res.status >= 200 && res.status < 300 && (ret === '0' || ret === '')) {
                    const total = Number(res.data?.data?.cur_total_credits ?? res.data?.data?.receive_quota ?? 0);
                    return {
                        success: true,
                        ok: true,
                        message: total > 0 ? `即梦每日免费积分领取成功，当前积分 ${total}` : '即梦每日免费积分已领取',
                        ...(total > 0 ? { quotaUpdate: { remainCredits: total, remainKnown: true, unit: '积分' } } : {}),
                    };
                }
                const errMsg = String(res.data?.errmsg || res.data?.message || `HTTP ${res.status}`);
                if (/已领取|already|received|重复/i.test(errMsg)) {
                    return { success: true, ok: true, alreadyCompleted: true, message: '即梦今日免费积分已领取' };
                }
                return { success: false, ok: false, message: `即梦积分领取失败: ${errMsg}` };
            }
            if (activityId === 'get_balance') {
                const uri = '/commerce/v1/benefits/user_credit';
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: buildJimengUrl(creds, uri),
                    headers: buildJimengHeaders(creds, uri),
                    body: {},
                    timeoutMs: 20_000,
                });
                const ret = String(res.data?.ret ?? '');
                if (res.status < 200 || res.status >= 300 || (ret && ret !== '0')) {
                    const errMsg = String(res.data?.errmsg || res.data?.message || `HTTP ${res.status}`);
                    return { success: false, ok: false, message: `查询即梦积分失败: ${errMsg}` };
                }
                const c = res.data?.data?.credit || res.data?.data || {};
                const gift = Number(c.gift_credit || 0);
                const purchase = Number(c.purchase_credit || 0);
                const vip = Number(c.vip_credit || 0);
                const total = gift + purchase + vip;
                return {
                    success: true,
                    ok: true,
                    message: `即梦当前可用积分 ${total}（赠礼 ${gift} / VIP ${vip} / 购买 ${purchase}）`,
                    quotaUpdate: { remainCredits: total, remainKnown: true, unit: '积分', planName: vip > 0 ? '即梦 VIP' : '即梦免费版' },
                    data: { total, gift, vip, purchase },
                };
            }
            return { success: false, ok: false, message: `即梦 AI 不支持动作: ${activityId}` };
        },
    };
}
