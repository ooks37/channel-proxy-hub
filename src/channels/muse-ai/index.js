// Meta Muse Web (muse.ai) first-class ZYAPI multimodal channel pod.
// Transport: Pure-Node.js browser-free Hatch Noise Protocol (Noise_XX_25519_AESGCM_SHA256 over wss://hatch.metaaivm.com/v1/noise).
// Capabilities:
//   - Chat (/v1/chat/completions, /v1/messages, /v1/responses — streaming SSE & JSON + vision)
//   - Image generation & editing (/v1/images/generations, /v1/images/edits, /v1/images/variations)
//   - Video generation & image-to-video (/v1/videos, /v1/videos/generations, /v1/videos/:id, /content — 4-30s native audio)
// Auth: Cookie (hatch_sess=..., optional __Host-hatch_one_tap for 30d/90d silent renewal), direct wss://, or cloud-browser login at https://muse.ai.

import {
    MUSE_AI_ORIGIN,
    isMuseAiVideoId,
    parseMuseAiAuthInput,
    renewMuseAiSessionHttp,
} from '../../core/protocol/muse-ai-hatch.js';

export { parseMuseAiAuthInput };

export const MUSE_AI_DEFAULT_MODELS = [
    {
        modelId: 'muse-ai-chat',
        upstreamId: 'muse-ai-chat',
        displayName: 'Muse.ai · 智能对话助手',
        aliases: ['muse-ai/chat', 'muse-ai/muse-spark', 'muse-web'],
        capabilities: {
            chat: true,
            vision: true,
            tools: false,
            reasoning: false,
            protocols: ['chat', 'responses', 'messages'],
            maxInputTokens: 128000,
            maxOutputTokens: 16384,
            credits: '免费/订阅额度',
            description: 'Meta Muse Web (muse.ai) 纯协议 Noise 隧道对话，支持图文输入与流式输出',
        },
    },
    {
        modelId: 'muse-ai-image',
        upstreamId: 'muse-ai-image',
        displayName: 'Muse.ai · Muse Image 2 文生图 / 改图',
        aliases: ['muse-ai/image', 'muse-image-2', 'muse-ai/muse-image-2'],
        capabilities: {
            chat: false,
            image: true,
            imageGeneration: true,
            imageEditing: true,
            vision: true,
            tools: false,
            reasoning: false,
            protocols: ['images'],
            credits: '免费/订阅额度',
            description: 'Meta Muse (muse.ai) 原生文生图与多参考图编辑（1:1 / 16:9 / 9:16 / 4:3 / 3:4）',
        },
    },
    {
        modelId: 'muse-ai-video',
        upstreamId: 'muse-ai-video',
        displayName: 'Muse.ai · Muse Video 2.0 生视频 (含原生音画)',
        aliases: ['muse-ai/video', 'muse-video', 'muse-video-2', 'muse-video-2.0', 'muse-ai/muse-video-2.0'],
        capabilities: {
            chat: false,
            video: true,
            videoGeneration: true,
            vision: true,
            tools: false,
            reasoning: false,
            protocols: ['videos'],
            credits: '免费/订阅额度',
            description: 'Meta Muse Video 2.0（4-30 秒、720p/24fps 原生对白与音效，支持文生视频与首帧图生视频）',
        },
    },
];

function classifyMuseAiError(status, body) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const low = raw.toLowerCase();
    if (status === 401 || /hatch_sess|muse_auth_expired|session.*expired|authentication required|会话已失效/.test(low))
        return 'token_expired';
    if (status === 429 || /video_daily_budget_exhausted|limit for the last 7 days|quota|rate.?limit|额度已达上限/.test(low))
        return 'quota_limited';
    if (status === 400 || status === 422 || /机密|confidential|未产出|content.?policy/.test(low))
        return 'content_blocked';
    if (status >= 500 || status === 408)
        return 'transient';
    return 'upstream_error';
}

export function createMuseAiChannel(transport) {
    return {
        meta: {
            id: 'muse-ai',
            name: 'Muse.ai (生图/生视频/对话)',
            shortName: 'Muse.ai',
            region: 'intl',
            badge: 'muse.ai',
            description: 'Meta Muse 网页版 (muse.ai) 纯协议 Noise 反代专区：无需浏览器，原生支持 Muse Image 2 文生图/改图、Muse Video 2.0 音画同步生视频（4-30s）与多模态对话、48h VM 保活及 One-Tap 静默续签',
            defaultEndpoint: MUSE_AI_ORIGIN,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: '25 4,16 * * *',
            defaultClaimCron: '30 4 * * *',
            loginModes: [
                {
                    id: 'token',
                    label: '粘贴 muse.ai Cookie / wss:// 链接入库（推荐）',
                    description: '在浏览器登录 muse.ai 后，复制包含 hatch_sess= 的完整 Cookie（附带 __Host-hatch_one_tap 可自动 30/90 天免密续签）、Cookie JSON 数组或 wss://hatch.metaaivm.com/v1/noise?... 链接粘贴入库',
                },
                {
                    id: 'browser',
                    label: '云端同代理浏览器登录 muse.ai',
                    description: '通过账号独立代理打开 https://muse.ai 登录页，完成 Meta 登录后自动提取 hatch_sess、__Host-hatch_one_tap 等核心 Cookie 入库',
                },
            ],
            authFields: [
                { key: 'cookieHeader', label: 'Muse.ai Cookie (hatch_sess=...) 或 wss:// 链接', type: 'password', required: true, placeholder: '粘贴包含 hatch_sess= 的 Cookie / JSON 或 wss:// 链接' },
            ],
            activities: [
                {
                    id: 'keepalive',
                    name: '会话保活与 VM 唤醒 (One-Tap 续签)',
                    description: '调用 muse.ai/api/session 轮换 Cookie、遇 401 时触发 One-Tap 免密续签，并按需调用 /api/hatch/vm/wake 唤醒云端工作区',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'check_session',
                    name: '检测登录态与云端 VM 状态',
                    description: '只读请求 GET /api/session?vm_state=live 检测工作区分配与运行状态',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: MUSE_AI_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const parsed = parseMuseAiAuthInput(account?.credentials || {});
            if (!parsed.hasCredential) {
                throw new Error('Muse.ai 账号缺少有效的 hatch_sess Cookie 或 wss:// 链接，请先在账号页录入凭据');
            }
            const creds = parsed.credentials;
            const modelId = String(req.upstreamModel || req.model || 'muse-ai-chat').replace(/^muse-ai\//i, '').trim();

            if (req.protocol === 'images' || req.protocol === 'images-edits' || req.protocol === 'images-variations') {
                return {
                    url: `${creds.baseUrl || MUSE_AI_ORIGIN}/api/session`,
                    method: 'POST',
                    headers: {},
                    body: req.body || {},
                    multipartParts: req.multipartParts || [],
                    upstreamProtocol: 'muse-ai-image',
                    museAiCreds: creds,
                    museAiModel: modelId,
                    disguiseReport: `Muse.ai 纯协议 Noise 生图 (${modelId} · muse.ai)`,
                };
            }

            if (req.protocol === 'videos' || req.protocol === 'videos-generations') {
                const method = String(req.httpMethod || 'POST').toUpperCase();
                const rawSub = String(req.upstreamSubpath || '').split('?')[0].replace(/^\/+/, '');
                if (method === 'POST' && !rawSub) {
                    return {
                        url: `${creds.baseUrl || MUSE_AI_ORIGIN}/api/session`,
                        method: 'POST',
                        headers: {},
                        body: req.body || {},
                        multipartParts: req.multipartParts || [],
                        upstreamProtocol: 'muse-ai-video-create',
                        museAiCreds: creds,
                        museAiModel: modelId,
                        disguiseReport: `Muse.ai 纯协议 Noise 生视频 (${modelId} · muse.ai)`,
                    };
                }
                if (method === 'GET' && rawSub) {
                    const isContent = /\/content$/i.test(rawSub);
                    const videoId = rawSub.replace(/\/content$/i, '').split('/')[0];
                    if (isMuseAiVideoId(videoId)) {
                        return {
                            url: `${creds.baseUrl || MUSE_AI_ORIGIN}/api/session`,
                            method: 'GET',
                            headers: {},
                            body: {},
                            upstreamProtocol: isContent ? 'muse-ai-video-content' : 'muse-ai-video-poll',
                            museAiCreds: creds,
                            museAiMeta: { videoId, model: modelId },
                            disguiseReport: `Muse.ai 视频${isContent ? '下载' : '进度'} (${videoId})`,
                        };
                    }
                }
            }

            return {
                url: `${creds.baseUrl || MUSE_AI_ORIGIN}/api/session`,
                method: 'POST',
                headers: {},
                body: req.body || {},
                upstreamProtocol: 'muse-ai-chat',
                museAiCreds: creds,
                museAiModel: modelId,
                disguiseReport: `Muse.ai 纯协议 Noise 对话 (${modelId} · muse.ai)`,
            };
        },

        classifyUpstreamError: classifyMuseAiError,

        getUpstreamCooldownMs(status) {
            return status === 429 ? 15 * 60_000 : 60_000;
        },

        async syncModels() {
            return MUSE_AI_DEFAULT_MODELS.map((m) => ({
                ...m,
                capabilities: { ...m.capabilities, syncedAt: Date.now() },
            }));
        },

        async refreshCredentials(account) {
            const parsed = parseMuseAiAuthInput(account?.credentials || {});
            const creds = parsed.credentials || {};
            if (!creds.cookieHeader && !creds.hatchSess) {
                return null;
            }
            const info = await renewMuseAiSessionHttp(transport, account, creds, { wakeVm: true });
            if (!info.ok && !info.cookieHeader && !info.hatchSess) {
                throw new Error(`Muse.ai 会话保活/One-Tap 续签未确认 (status=${info.session?.status || 'unknown'})`);
            }
            const nextCreds = {
                ...creds,
                ...(info.cookieHeader ? { cookieHeader: info.cookieHeader } : {}),
                ...(info.hatchSess ? { hatchSess: info.hatchSess } : {}),
                ...(info.vmId ? { vmId: info.vmId } : {}),
                refreshedAt: Date.now(),
            };
            return { credentials: nextCreds };
        },

        async executeActivity(arg1, arg2) {
            const isStdSig = typeof arg1 === 'string';
            const activityId = isStdSig ? arg1 : arg2;
            const account = isStdSig ? arg2 : arg1;
            const parsed = parseMuseAiAuthInput(account?.credentials || {});
            if (!parsed.hasCredential) {
                return { success: false, ok: false, message: 'Muse.ai 账号缺少 hatch_sess Cookie 或 wss:// 链接' };
            }
            const creds = parsed.credentials;
            if (!creds.cookieHeader && !creds.hatchSess) {
                return { success: true, ok: true, message: '当前账号仅配置了直连 wss:// 链接，建议补充 hatch_sess Cookie 以启用自动保活' };
            }
            if (activityId === 'keepalive' || activityId === 'check_session') {
                const wakeVm = activityId === 'keepalive';
                try {
                    const info = await renewMuseAiSessionHttp(transport, account, creds, { wakeVm, forceWake: wakeVm });
                    const updatedCredentials = {
                        ...creds,
                        ...(info.cookieHeader ? { cookieHeader: info.cookieHeader } : {}),
                        ...(info.hatchSess ? { hatchSess: info.hatchSess } : {}),
                        ...(info.vmId ? { vmId: info.vmId } : {}),
                        ...(info.ok ? { refreshedAt: Date.now() } : {}),
                    };
                    const parts = [
                        info.ok ? '工作区已分配' : (info.issueText ? `无访问权限：${info.issueText}` : `状态=${info.session?.status || 'unknown'}`),
                        info.vmState ? `VM=${info.vmState}` : '',
                        info.oneTapRenewed ? 'One-Tap 已免密续签' : '',
                        info.wakeHttp ? `唤醒 HTTP ${info.wakeHttp}` : '',
                    ].filter(Boolean);
                    return {
                        success: info.ok,
                        ok: info.ok,
                        message: `Muse.ai ${wakeVm ? '保活' : '检测'}完成：${parts.join(' · ')}`,
                        rewardSummary: info.ok ? (info.oneTapRenewed ? '保活 + One-Tap 续签' : (wakeVm ? '保活成功' : '会话有效')) : undefined,
                        updatedCredentials,
                        data: { vmId: info.vmId, vmState: info.vmState, status: info.session?.status, oneTapRenewed: info.oneTapRenewed },
                    };
                } catch (err) {
                    return { success: false, ok: false, message: err?.message || 'Muse.ai 会话保活失败' };
                }
            }
            return { success: false, ok: false, message: `Muse.ai 不支持动作: ${activityId}` };
        },
    };
}
