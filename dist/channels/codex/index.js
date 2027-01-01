// OpenAI Codex (ChatGPT subscription) first-class ZYAPI channel pod.
// Upstream: POST https://chatgpt.com/backend-api/codex/responses (Responses API over HTTP SSE).
// Auth: ChatGPT OAuth (access_token + rotating refresh_token), refreshed via auth.openai.com.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { sanitizeNativeResponsesBody } from '../../core/protocol/canonical.js';
import { parseBase64DataUrl } from '../../core/protocol/multipart.js';
import {
    CODEX_DEFAULT_ENDPOINT,
    CODEX_OAUTH_CLIENT_ID,
    CODEX_TOKEN_URL,
    buildCodexHeaders,
    buildCodexTokenCredentials,
    buildCodexUserAgent,
    codexClientVersion,
    decodeCodexJwt,
    parseCodexAuthInput,
    refreshCodexCredentials,
    resolveCodexEndpoint,
} from './auth.js';
import { codexStableUuid, openAiChatToResponsesBody, toCodexBackendBody } from './body.js';

export {
    CODEX_DEFAULT_ENDPOINT,
    CODEX_OAUTH_CLIENT_ID,
    CODEX_TOKEN_URL,
    buildCodexTokenCredentials,
    buildCodexUserAgent,
    codexClientVersion,
    decodeCodexJwt,
    parseCodexAuthInput,
    refreshCodexCredentials,
    resolveCodexEndpoint,
};

export const CODEX_IMAGE_HOST_MODEL = 'gpt-6.2-astra';

export const CODEX_IMAGE_MODEL = {
    modelId: 'gpt-image-2-codex',
    upstreamId: CODEX_IMAGE_HOST_MODEL,
    displayName: 'GPT Image 2 · Codex 原生生图 / 改图',
    aliases: ['codex/gpt-image-2', 'codex/image', 'codex-image', 'gpt-image-2', 'gpt-image-1', 'gpt-image-1.5', 'chatgpt/image'],
    capabilities: {
        chat: false,
        image: true,
        imageGeneration: true,
        imageEditing: true,
        vision: true,
        tools: false,
        reasoning: false,
        protocols: ['images'],
        description: '通过 ChatGPT Codex /backend-api/codex/responses 内置 image_generation 工具（gpt-image-2-codex）生成与编辑图片',
    },
};

export const CODEX_DEFAULT_MODELS = [
    ...[
        ['gpt-6.3-astra', 'GPT-6.3 Astra', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']],
        ['gpt-6.2-astra', 'GPT-6.2 Astra', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6.2-sol', 'GPT-6.2 Sol', true, 500000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-5.5', 'GPT-5.5 (ChatGPT)', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-5.6-luna', 'GPT-5.6 Luna', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-5.6-sol', 'GPT-5.6 Sol', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-5.6-terra', 'GPT-5.6 Terra', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6-astra', 'GPT-6 Astra', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6-luna', 'GPT-6 Luna', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6-sol', 'GPT-6 Sol', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6.1-sol', 'GPT-6.1 Sol', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
        ['gpt-6.1-terra', 'GPT-6.1 Terra', true, 272000, ['low', 'medium', 'high', 'xhigh', 'max']],
    ].map(([id, displayName, reasoning, maxInputTokens, reasoningEfforts]) => ({
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [`codex/${id}`, `chatgpt/${id}`],
        capabilities: {
            chat: true,
            vision: true,
            tools: true,
            reasoning,
            protocols: ['chat', 'responses', 'messages'],
            maxInputTokens,
            maxOutputTokens: 128000,
            reasoningEfforts,
        },
    })),
    CODEX_IMAGE_MODEL,
];

function normalizeCodexImageSize(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto') return 'auto';
    if (s === '1024x1024' || s === '1:1' || s === '512x512') return '1024x1024';
    if (s === '1536x1024' || s === '1792x1024' || s === '16:9' || s === '1280x720' || s === '1920x1080' || s === '3:2' || s === 'landscape') return '1536x1024';
    if (s === '1024x1536' || s === '1024x1792' || s === '9:16' || s === '720x1280' || s === '1080x1920' || s === '2:3' || s === 'portrait') return '1024x1536';
    return 'auto';
}

function normalizeCodexImageQuality(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return undefined;
    if (s === 'hd') return 'high';
    if (s === 'standard') return 'medium';
    if (['low', 'medium', 'high', 'auto'].includes(s)) return s;
    return undefined;
}

function isCodexImageAliasModel(m) {
    const low = String(m || '').trim().toLowerCase().replace(/^(?:codex|chatgpt)\//, '');
    return !low || low === 'image' || low === 'codex-image' || low.startsWith('gpt-image') || low.startsWith('dall-e');
}

function classifyCodexUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?token|token.*(?:expired|invalid)|authorization.*failed/.test(lower))
        return 'token_expired';
    if (status === 403 && /just a moment|cloudflare|attention required|challenge-platform|cf-chl/.test(lower))
        return 'transient';
    if (status === 403 || /access_program_not_enabled|account.*(?:disabled|deactivated)|forbidden/.test(lower))
        return 'fatal';
    if (/cyber_policy|bio_policy|invalid_prompt|misalignment_policy_violation|content.?policy|content.?filter|safety/.test(lower))
        return 'content_blocked';
    if (/usage_limit_reached|usage_not_included|insufficient_quota|credit_balance_exhausted|organization_spend_limit_exceeded|quota/.test(lower))
        return 'quota_limited';
    if (status === 429)
        return 'quota_limited';
    if (status === 503 || /server_is_overloaded|policy_capacity_unavailable|slow_down/.test(lower))
        return 'upstream_error';
    if (status === 529 || /concurrency|too many (?:requests|concurrent)/.test(lower))
        return 'concurrency_limited';
    if (isContextLengthError(status, lower) || /context.?length|too many tokens|maximum context/.test(lower))
        return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422)
        return 'fatal';
    if (status >= 500)
        return 'upstream_error';
    return 'transient';
}

function codexCooldownMs(status, body, headers) {
    const data = body && typeof body === 'object' ? body : {};
    const err = data.error && typeof data.error === 'object' ? data.error : {};
    const resetsAtSec = Number(err.resets_at ?? data.resets_at ?? 0);
    if (Number.isFinite(resetsAtSec) && resetsAtSec > 0) {
        const delta = resetsAtSec * 1000 - Date.now();
        if (delta > 1000)
            return Math.min(delta + 3000, 7 * 86400_000);
    }
    const primaryReset = Number(headers?.['x-codex-primary-reset-at'] ?? 0);
    if (Number.isFinite(primaryReset) && primaryReset > 0) {
        const delta = primaryReset * 1000 - Date.now();
        if (delta > 1000)
            return Math.min(delta + 3000, 7 * 86400_000);
    }
    const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
    if (parsed != null)
        return Math.min(parsed, 7 * 86400_000);
    return status === 429 ? 30 * 60_000 : 60_000;
}

function normalizeRemoteModel(raw) {
    if (!raw || typeof raw !== 'object')
        return null;
    const slug = String(raw.slug || raw.id || raw.model || '').trim();
    if (!slug)
        return null;
    if (raw.visibility && String(raw.visibility).toLowerCase() === 'hide')
        return null;
    if (raw.supported_in_api === false)
        return null;
    const efforts = Array.isArray(raw.supported_reasoning_levels)
        ? raw.supported_reasoning_levels
            .map((x) => (x && typeof x === 'object' ? String(x.effort || x.level || '') : String(x || '')))
            .filter((x) => ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(x))
        : undefined;
    const vision = Array.isArray(raw.input_modalities) && raw.input_modalities.length > 0
        ? raw.input_modalities.some((x) => String(x || '').toLowerCase().includes('image'))
        : true;
    const ctxWin = Number(raw.context_window ?? raw.contextWindow ?? raw.max_input_tokens ?? 0);
    const maxOut = Number(raw.max_output_tokens ?? raw.maxOutputTokens ?? 0);
    return {
        modelId: slug,
        upstreamId: slug,
        displayName: String(raw.display_name || raw.displayName || raw.title || slug),
        aliases: [`codex/${slug}`, `chatgpt/${slug}`],
        capabilities: {
            chat: true,
            vision,
            tools: true,
            reasoning: true,
            protocols: ['chat', 'responses', 'messages'],
            maxInputTokens: Number.isFinite(ctxWin) && ctxWin > 0 ? Math.trunc(ctxWin) : 272000,
            maxOutputTokens: Number.isFinite(maxOut) && maxOut > 0 ? Math.trunc(maxOut) : 128000,
            ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
        },
    };
}

export function quotaUpdateFromUsage(data) {
    const planName = String(data?.plan_type || data?.planType || data?.plan?.name || 'ChatGPT').trim();
    const parts = [`套餐 ${planName}`];
    const packages = [];
    let maxUsed = null;
    const clampPct = (n) => Math.max(0, Math.min(100, Math.round(n)));
    const epochMs = (raw) => {
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) return null;
        return Math.trunc(n < 1e11 ? n * 1000 : n);
    };
    const addWindow = (w, prefix = '') => {
        if (!w || typeof w !== 'object') return;
        const value = w.used_percent ?? w.usedPercent ?? w.usedPercentage;
        if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return;
        const usedRaw = Number(value);
        if (!Number.isFinite(usedRaw) || usedRaw < 0) return;
        const used = clampPct(usedRaw);
        const secs = Number(w.limit_window_seconds ?? w.limitWindowSeconds ?? w.window_seconds ?? NaN);
        const rawMins = Number(w.window_minutes ?? w.windowMinutes ?? NaN);
        const mins = Number.isFinite(rawMins) && rawMins > 0
            ? Math.round(rawMins)
            : (Number.isFinite(secs) && secs > 0 ? Math.max(1, Math.round(secs / 60)) : NaN);
        const label = Number.isFinite(mins)
            ? (mins >= 1440 && mins % 1440 === 0
                ? `${mins / 1440} 天窗口`
                : mins >= 60 && mins % 60 === 0
                    ? `${mins / 60} 小时窗口`
                    : `${mins} 分钟窗口`)
            : '窗口';
        const delay = Number(w.reset_after_seconds ?? w.resetAfterSeconds);
        const rawReset = w.reset_at ?? w.resetAt;
        const resetAt = epochMs(rawReset) || (typeof rawReset === 'string' && rawReset.includes('T') && Date.parse(rawReset))
            || (Number.isFinite(delay) && delay > 0 ? Date.now() + delay * 1000 : null);
        const remain = 100 - used;
        parts.push(`${prefix}${label}已用 ${used}%`);
        maxUsed = maxUsed == null ? used : Math.max(maxUsed, used);
        packages.push({
            name: `${prefix}${label}`,
            remain,
            total: 100,
            used,
            unit: '%',
            ...(Number.isFinite(mins) ? { windowMinutes: mins } : {}),
            ...(resetAt ? { expiryAt: resetAt, resetAt } : {}),
        });
    };
    // Official /backend-api/wham/usage schema: rate_limit.{primary_window,secondary_window}
    // with limit_window_seconds/reset_at, plus additional_rate_limits[].rate_limit.
    const officialRate = data?.rate_limit && typeof data.rate_limit === 'object' ? data.rate_limit : null;
    if (officialRate) {
        addWindow(officialRate.primary_window || officialRate.primary);
        addWindow(officialRate.secondary_window || officialRate.secondary);
    }
    if (Array.isArray(data?.additional_rate_limits)) {
        for (const extra of data.additional_rate_limits) {
            if (!extra || typeof extra !== 'object') continue;
            const extraLabel = String(extra.limit_name || extra.metered_feature || '额外限额').trim();
            const rl = extra.rate_limit && typeof extra.rate_limit === 'object' ? extra.rate_limit : null;
            if (!rl) continue;
            addWindow(rl.primary_window || rl.primary, `[${extraLabel}] `);
            addWindow(rl.secondary_window || rl.secondary, `[${extraLabel}] `);
        }
    }
    // Legacy/alternate schema: rate_limits: { <name>: { used_percent, window_minutes } }
    if (data?.rate_limits && typeof data.rate_limits === 'object') {
        for (const w of Object.values(data.rate_limits)) {
            if (w && typeof w === 'object') addWindow(w);
        }
    }
    // Older flat response shape: primary_used_percent / secondary_used_percent + window_minutes.
    if (!officialRate && maxUsed == null) {
        addWindow({
            used_percent: data?.primary_used_percent ?? data?.primaryUsedPercent,
            window_minutes: data?.primary_window_minutes ?? data?.primaryWindowMinutes,
            reset_at: data?.primary_reset_at ?? data?.primaryResetAt,
        });
        addWindow({
            used_percent: data?.secondary_used_percent ?? data?.secondaryUsedPercent,
            window_minutes: data?.secondary_window_minutes ?? data?.secondaryWindowMinutes,
            reset_at: data?.secondary_reset_at ?? data?.secondaryResetAt,
        });
    }
    const credits = data?.credits && typeof data.credits === 'object' ? data.credits : null;
    if (credits) {
        if (credits.unlimited)
            parts.push('额度不限');
        else if (credits.balance != null)
            parts.push(`余额 ${credits.balance}`);
        else if (credits.has_credits === false)
            parts.push('无 Credits');
    }
    const spendControl = data?.spend_control && typeof data.spend_control === 'object' ? data.spend_control : null;
    const indiv = spendControl?.individual_limit && typeof spendControl.individual_limit === 'object'
        ? (Array.isArray(spendControl.individual_limit) ? spendControl.individual_limit[0] : spendControl.individual_limit)
        : null;
    if (indiv) {
        const remainingPct = Number(indiv.remaining_percent ?? indiv.remainingPercent ?? NaN);
        const usedPct = Number(indiv.used_percent ?? indiv.usedPercent ?? NaN);
        if (Number.isFinite(remainingPct))
            parts.push(`消费控制剩余 ${clampPct(remainingPct)}%`);
        else if (Number.isFinite(usedPct))
            parts.push(`消费控制已用 ${clampPct(usedPct)}%`);
        const remainPct = Number.isFinite(remainingPct)
            ? clampPct(remainingPct)
            : (Number.isFinite(usedPct) ? 100 - clampPct(usedPct) : null);
        if (remainPct != null) {
            packages.push({
                name: '消费控制 individual_limit',
                remain: remainPct,
                total: 100,
                used: 100 - remainPct,
                ...(epochMs(indiv.reset_at ?? indiv.resets_at) ? { expiryAt: epochMs(indiv.reset_at ?? indiv.resets_at) } : {}),
            });
        }
    }
    const remainKnown = maxUsed != null;
    const remain = remainKnown ? 100 - maxUsed : null;
    return {
        message: `Codex 通道正常 · ${parts.join(' · ')}`,
        quotaUpdate: {
            planName,
            remainKnown,
            remainCredits: remain,
            remain,
            total: remainKnown ? 100 : null,
            used: maxUsed,
            packages,
        },
    };
}

export function createCodexChannel(transport) {
    return {
        meta: {
            id: 'codex',
            name: 'OpenAI Codex (ChatGPT 订阅)',
            shortName: 'Codex',
            region: 'intl',
            badge: 'chatgpt.com',
            description: 'OpenAI Codex CLI / ChatGPT 订阅独立反代：OAuth 凭据导入与自动续期、Responses 原生流、Chat/Anthropic/Responses 三协议入口、额度查询',
            defaultEndpoint: CODEX_DEFAULT_ENDPOINT,
            defaultMaxConcurrency: 2,
            supportAutoRefresh: true,
            loginModes: [
                {
                    id: 'paste_callback',
                    label: 'OpenAI OAuth 浏览器登录（推荐，支持云端浏览器自动拦截 / 粘贴回调）',
                    description: '通过官方 Codex CLI PKCE OAuth 授权登录 ChatGPT 账号，云端同代理浏览器自动接管 localhost:1455 回调换证入库；也可使用本地无痕浏览器登录后粘贴回调 URL。',
                },
                {
                    id: 'token',
                    label: '粘贴 auth.json / Refresh Token',
                    description: '支持 Codex CLI 的 ~/.codex/auth.json 全文，或直接粘贴 refresh_token。导入后请勿在原机器继续使用同一账号，避免 refresh_token 轮换冲突。',
                },
            ],
            authFields: [
                {
                    key: 'sessionJson',
                    label: 'auth.json / 凭据 JSON（推荐）',
                    type: 'textarea',
                    required: false,
                    placeholder: '粘贴 Codex CLI auth.json 全文（tokens.access_token / refresh_token / id_token / account_id）',
                },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false, placeholder: '也可只粘贴 refresh_token（rt_...）' },
                { key: 'accessToken', label: 'Access Token（可选）', type: 'password', required: false, placeholder: '临时 access_token；留空则自动用 refreshToken 换取' },
                { key: 'idToken', label: 'ID Token（可选）', type: 'password', required: false, placeholder: '用于解析 account_id / 套餐 / 邮箱' },
                { key: 'accountId', label: 'ChatGPT Account ID（可选）', type: 'text', required: false, placeholder: '自动从 id_token 提取' },
                { key: 'endpoint', label: 'API 端点覆盖（可选）', type: 'text', required: false, placeholder: '默认 https://chatgpt.com/backend-api/codex' },
            ],
            defaultModels: CODEX_DEFAULT_MODELS.map((m) => ({ ...m })),
            activities: [
                {
                    id: 'get_balance',
                    name: '额度查询',
                    description: '查询 ChatGPT 订阅的 Codex 使用窗口与 credits 余额',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
        },

        async ensureReadyForChat(account) {
            const c = account?.credentials || {};
            const rt = String(c.refreshToken || c.refresh_token || '').trim();
            if (!rt)
                return null;
            const access = String(c.accessToken || c.access_token || '').trim();
            const expRaw = Number(c.expiresAt || c.expires_at || 0);
            const expMs = expRaw > 0 ? (expRaw < 1e11 ? expRaw * 1000 : expRaw) : Number(decodeCodexJwt(access).exp || 0) * 1000;
            const lastRefreshRaw = Number(c.lastRefresh || c.last_refresh || 0);
            const lastRefreshMs = lastRefreshRaw > 0 ? (lastRefreshRaw < 1e11 ? lastRefreshRaw * 1000 : lastRefreshRaw) : 0;
            const nearExpiry = expMs > 0 && expMs - Date.now() < 5 * 60_000;
            // Official Codex refresh rule: near expiry (<=5 min), or last refresh is at least 8 days old.
            const staleRefresh = lastRefreshMs > 0 && Date.now() - lastRefreshMs >= 8 * 86400_000;
            if (!access || nearExpiry || staleRefresh) {
                const refreshed = await refreshCodexCredentials(transport, account, 'scheduled');
                return refreshed?.credentials || null;
            }
            return null;
        },

        prepareChatRequest(account, req) {
            const creds = account?.credentials || {};
            const rawModel = String(req.upstreamModel || req.model || req.body?.model || 'gpt-5.5').trim();
            const isImgProto = req.protocol === 'images' || req.protocol === 'images-edits' || req.protocol === 'images-variations';
            const sticky = String(req.stickyKey || `${account?.id || 'codex'}:${rawModel}`);
            const sessionId = codexStableUuid(`codex-session:${account?.id || ''}:${sticky}`);
            const threadId = codexStableUuid(`codex-thread:${account?.id || ''}:${sticky}`);
            const base = resolveCodexEndpoint(creds);
            const turnState = !req.isFailoverAttempt && typeof req.clientHeaders?.['x-codex-turn-state'] === 'string'
                ? req.clientHeaders['x-codex-turn-state'].trim()
                : '';
            const betaFeatures = typeof req.clientHeaders?.['x-codex-beta-features'] === 'string'
                ? req.clientHeaders['x-codex-beta-features'].trim()
                : '';
            const headers = buildCodexHeaders(creds, creds.accessToken, {
                'session-id': sessionId,
                'thread-id': threadId,
                'x-client-request-id': threadId,
                'x-codex-window-id': `${threadId}:0`,
                ...(turnState ? { 'x-codex-turn-state': turnState } : {}),
                ...(betaFeatures ? { 'x-codex-beta-features': betaFeatures } : {}),
            });
            if (!headers['chatgpt-account-id'])
                delete headers['chatgpt-account-id'];

            if (isImgProto) {
                const hostModel = isCodexImageAliasModel(rawModel) ? CODEX_IMAGE_HOST_MODEL : rawModel.replace(/^(?:codex|chatgpt)\//i, '');
                const content = [];
                if (req.protocol === 'images-edits' || req.protocol === 'images-variations') {
                    const mpFiles = Array.isArray(req.multipartParts)
                        ? req.multipartParts.filter((p) => p && p.isFile && p.buffer && (p.name === 'image' || p.name === 'image[]' || p.name === 'mask'))
                        : [];
                    if (mpFiles.length > 0) {
                        for (const f of mpFiles) {
                            content.push({
                                type: 'input_image',
                                image_url: `data:${f.contentType || 'image/png'};base64,${f.buffer.toString('base64')}`,
                            });
                        }
                    }
                    else {
                        const rawImgs = Array.isArray(req.body?.images)
                            ? req.body.images
                            : (Array.isArray(req.body?.image) ? req.body.image : (req.body?.image ? [req.body.image] : []));
                        for (const rawImg of rawImgs) {
                            const s = String(rawImg?.image_url?.url || rawImg?.url || rawImg || '').trim();
                            if (parseBase64DataUrl(s) || /^https?:\/\//i.test(s)) {
                                content.push({ type: 'input_image', image_url: s });
                            }
                        }
                    }
                }
                const promptText = String(req.body?.prompt || (req.protocol === 'images-variations' ? 'Create an artistic variation of the attached image.' : 'Generate an image')).trim();
                content.push({ type: 'input_text', text: promptText });
                const imgQuality = normalizeCodexImageQuality(req.body?.quality);
                const imgFmtRaw = String(req.body?.output_format || '').trim().toLowerCase();
                const imgFmt = ['png', 'jpeg', 'webp'].includes(imgFmtRaw) ? imgFmtRaw : 'png';
                const imgBgRaw = String(req.body?.background || '').trim().toLowerCase();
                const imgBg = ['transparent', 'opaque', 'auto'].includes(imgBgRaw) ? imgBgRaw : undefined;
                const imgTool = {
                    type: 'image_generation',
                    size: normalizeCodexImageSize(req.body?.size || req.body?.aspect_ratio),
                    output_format: imgFmt,
                    ...(imgQuality ? { quality: imgQuality } : {}),
                    ...(imgBg ? { background: imgBg } : {}),
                };
                const { body } = toCodexBackendBody({
                    model: hostModel,
                    instructions: 'You are an image generation assistant. Immediately call the image_generation tool to fulfill the user request without asking clarifying questions.',
                    input: [{ type: 'message', role: 'user', content }],
                    tools: [imgTool],
                    stream: true,
                }, {
                    model: hostModel,
                    effort: 'low',
                    sessionId,
                    threadId,
                    installationId: String(creds.installationId || ''),
                });
                return {
                    url: `${base}/responses`,
                    method: 'POST',
                    headers,
                    body,
                    disguiseReport: `Codex CLI ${codexClientVersion()} · GPT Image 2 (${hostModel} · image_generation)`,
                    upstreamProtocol: 'openai-responses',
                    forceUpstreamStream: true,
                    responseAdapter: 'stream-to-openai-image',
                };
            }

            const model = rawModel;
            let responsesBody;
            if (req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && Array.isArray(req.rawBody.input)) {
                responsesBody = sanitizeNativeResponsesBody(req.rawBody, { stripPreviousResponseId: true });
            }
            else {
                responsesBody = openAiChatToResponsesBody(req.body, model, true);
            }
            const effort = String(req.body?.reasoning_effort || req.body?.reasoning?.effort || req.rawBody?.reasoning?.effort || req.modelCapabilities?.reasoningEffort || '').trim();
            const serviceTier = String(req.rawBody?.service_tier || req.body?.service_tier || '').trim();
            const { body } = toCodexBackendBody(responsesBody, {
                model,
                effort,
                serviceTier,
                sessionId,
                threadId,
                installationId: String(creds.installationId || ''),
            });
            return {
                url: `${base}/responses`,
                method: 'POST',
                headers,
                body,
                disguiseReport: `Codex CLI ${codexClientVersion()} · chatgpt.com · ${creds.planType || 'ChatGPT'}`,
                upstreamProtocol: 'openai-responses',
                forceUpstreamStream: true,
            };
        },

        classifyUpstreamError: classifyCodexUpstreamError,
        getUpstreamCooldownMs: codexCooldownMs,
        refreshCredentials: (account) => refreshCodexCredentials(transport, account, 'forced'),

        async syncModels(account) {
            const creds = account?.credentials || {};
            const base = resolveCodexEndpoint(creds);
            try {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${base}/models?client_version=${encodeURIComponent(codexClientVersion())}`,
                    headers: {
                        ...buildCodexHeaders(creds, creds.accessToken),
                        Accept: 'application/json',
                    },
                    timeoutMs: 30_000,
                });
                if (res.status >= 200 && res.status < 300) {
                    const data = res.data || {};
                    const list = Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : [];
                    const models = list.map(normalizeRemoteModel).filter(Boolean);
                    if (models.length > 0) {
                        const preferredHost = models.find((m) => /gpt-6\.2-astra|gpt-6\.3-astra|gpt-6\.1-sol|gpt-5\.5/i.test(m.modelId))?.modelId || models[0].modelId || CODEX_IMAGE_HOST_MODEL;
                        if (!models.some((m) => m.modelId === CODEX_IMAGE_MODEL.modelId)) {
                            models.push({ ...CODEX_IMAGE_MODEL, upstreamId: preferredHost, capabilities: { ...CODEX_IMAGE_MODEL.capabilities } });
                        }
                        return models;
                    }
                }
            }
            catch {
                // fall through to baked catalog
            }
            return CODEX_DEFAULT_MODELS.map((m) => ({ ...m }));
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance' && activityId !== 'probe_balance')
                return { success: false, message: `Codex 不支持动作: ${activityId}` };
            const creds = account?.credentials || {};
            const base = resolveCodexEndpoint(creds);
            const usageUrl = base === CODEX_DEFAULT_ENDPOINT
                ? 'https://chatgpt.com/backend-api/wham/usage'
                : `${new URL(base).origin}/backend-api/wham/usage`;
            const doFetch = () => transport.requestJson(account, {
                method: 'GET',
                url: usageUrl,
                headers: { ...buildCodexHeaders(creds, creds.accessToken), Accept: 'application/json' },
                timeoutMs: 30_000,
            });
            let res;
            try {
                res = await doFetch();
                if (res.status === 401 && creds.refreshToken) {
                    const refreshed = await refreshCodexCredentials(transport, account, 'unauthorized_recovery');
                    const nextAcc = { ...account, credentials: refreshed.credentials };
                    res = await transport.requestJson(nextAcc, {
                        method: 'GET',
                        url: usageUrl,
                        headers: { ...buildCodexHeaders(refreshed.credentials, refreshed.credentials.accessToken), Accept: 'application/json' },
                        timeoutMs: 30_000,
                    });
                    if (res.status >= 200 && res.status < 300) {
                        const q = quotaUpdateFromUsage(res.data || {});
                        return { success: true, ...q, updatedCredentials: refreshed.credentials, data: res.data };
                    }
                }
            }
            catch (err) {
                return { success: false, message: `Codex 额度查询失败: ${err?.message || '未知错误'}` };
            }
            if (res.status < 200 || res.status >= 300) {
                return { success: false, message: `Codex 额度查询失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}` };
            }
            return { success: true, ...quotaUpdateFromUsage(res.data || {}), data: res.data };
        },
    };
}
