// OpenAI Codex (ChatGPT subscription) first-class ZYAPI channel pod.
// Upstream: POST https://chatgpt.com/backend-api/codex/responses (Responses API over HTTP SSE).
// Auth: ChatGPT OAuth (access_token + rotating refresh_token), refreshed via auth.openai.com.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { sanitizeNativeResponsesBody } from '../../core/protocol/canonical.js';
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

export const CODEX_DEFAULT_MODELS = [
    ['gpt-5.5', 'GPT-5.5 (ChatGPT)', true],
    ['gpt-5.6-luna', 'GPT-5.6 Luna', true],
    ['gpt-5.6-sol', 'GPT-5.6 Sol', true],
    ['gpt-5.6-terra', 'GPT-5.6 Terra', true],
    ['gpt-6-astra', 'GPT-6 Astra', true],
    ['gpt-6-luna', 'GPT-6 Luna', true],
    ['gpt-6-sol', 'GPT-6 Sol', true],
    ['gpt-6.1-sol', 'GPT-6.1 Sol', true],
    ['gpt-6.1-terra', 'GPT-6.1 Terra', true],
].map(([id, displayName, reasoning]) => ({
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
        maxInputTokens: 272000,
        maxOutputTokens: 128000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
}));

function classifyCodexUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?token|token.*(?:expired|invalid)|authorization.*failed/.test(lower))
        return 'token_expired';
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
            .filter((x) => ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(x))
        : undefined;
    const vision = Array.isArray(raw.input_modalities) && raw.input_modalities.length > 0
        ? raw.input_modalities.some((x) => String(x || '').toLowerCase().includes('image'))
        : true;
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
        const label = Number.isFinite(mins) ? `${mins} 分钟窗口` : '窗口';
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
            const model = String(req.upstreamModel || req.model || req.body?.model || 'gpt-5.5').trim();
            let responsesBody;
            if (req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && Array.isArray(req.rawBody.input)) {
                responsesBody = sanitizeNativeResponsesBody(req.rawBody, { stripPreviousResponseId: true });
            }
            else {
                responsesBody = openAiChatToResponsesBody(req.body, model, true);
            }
            const sticky = String(req.stickyKey || `${account?.id || 'codex'}:${model}`);
            const sessionId = codexStableUuid(`codex-session:${account?.id || ''}:${sticky}`);
            const threadId = codexStableUuid(`codex-thread:${account?.id || ''}:${sticky}`);
            const effort = String(req.body?.reasoning_effort || req.body?.reasoning?.effort || req.rawBody?.reasoning?.effort || req.modelCapabilities?.reasoningEffort || '').trim();
            const { body } = toCodexBackendBody(responsesBody, {
                model,
                effort,
                sessionId,
                threadId,
                installationId: String(creds.installationId || ''),
            });
            const base = resolveCodexEndpoint(creds);
            const headers = buildCodexHeaders(creds, creds.accessToken, {
                'session-id': sessionId,
                'thread-id': threadId,
                'x-client-request-id': threadId,
                'x-codex-window-id': `${threadId}:0`,
            });
            if (!headers['chatgpt-account-id'])
                delete headers['chatgpt-account-id'];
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
                    if (models.length > 0)
                        return models;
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
