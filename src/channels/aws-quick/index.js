// AWS Quick (Amazon Quick / QuickWork) first-class ZYAPI channel pod.
// Combines OAuth PKCE & refresh (aws-quickwork-2api / magpie-AWS-Quick-bridge),
// AIDP & Gateway WebSocket framing, QBS usage/settings/attachments, and tool bridge.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import {
    QUICK_APP_VERSION,
    getQuickAppVersion,
    QUICK_SURFACE,
    QuickLoginFlow,
    SOCIAL_DATA_PLANE,
    buildAwsQuickTokenCredentials,
    parseAwsQuickCredentialsInput,
    refreshQuickCredentials,
} from './oauth.js';
import {
    dialInfo,
    executeQuickChatStream,
    mapQuickModel,
    prepareQuickTurn,
    sessionFromAccount,
} from './protocol.js';
import {
    buildQuotaUpdateFromProfile,
    fetchAccountSettings,
    fetchUsageProfile,
} from './qbs.js';

export {
    QuickLoginFlow,
    buildAwsQuickTokenCredentials,
    parseAwsQuickCredentialsInput,
};

export const AWS_QUICK_DEFAULT_MODELS = [
    {
        modelId: 'smart',
        upstreamId: 'smart',
        displayName: 'Quick Smart',
        aliases: ['aws-quick/smart', 'qw-smart', 'quick-smart'],
        capabilities: {
            chat: true,
            vision: true,
            reasoning: true,
            tools: true,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
            reasoningEfforts: ['low', 'medium', 'high'],
            description: 'Amazon Quick 最强推理档（默认对应 Opus 级旗舰模型）',
        },
    },
    {
        modelId: 'balanced',
        upstreamId: 'balanced',
        displayName: 'Quick Balanced',
        aliases: ['aws-quick/balanced', 'qw-balanced', 'quick-balanced'],
        capabilities: {
            chat: true,
            vision: true,
            reasoning: true,
            tools: true,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
            reasoningEfforts: ['low', 'medium', 'high'],
            description: 'Amazon Quick 均衡档（默认对应 Sonnet 级模型）',
        },
    },
    {
        modelId: 'fast',
        upstreamId: 'fast',
        displayName: 'Quick Fast',
        aliases: ['aws-quick/fast', 'qw-fast', 'quick-fast'],
        capabilities: {
            chat: true,
            vision: true,
            reasoning: true,
            tools: true,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 32_000,
            reasoningEfforts: ['low', 'medium', 'high'],
            description: 'Amazon Quick 极速档（默认对应 Haiku 级高性价比模型）',
        },
    },
    {
        modelId: 'auto',
        upstreamId: 'auto',
        displayName: 'Quick Auto',
        aliases: ['aws-quick/auto', 'qw-auto', 'quick-auto'],
        capabilities: {
            chat: true,
            vision: true,
            reasoning: true,
            tools: true,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
            reasoningEfforts: ['low', 'medium', 'high'],
            description: 'Amazon Quick 自动智能路由档',
        },
    },
    {
        modelId: 'advanced',
        upstreamId: 'advanced',
        displayName: 'Quick Advanced',
        aliases: ['aws-quick/advanced', 'qw-advanced', 'quick-advanced'],
        capabilities: {
            chat: true,
            vision: true,
            reasoning: true,
            tools: true,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 64_000,
            reasoningEfforts: ['low', 'medium', 'high'],
            description: 'Amazon Quick Advanced 高级模型档（需账号已开通）',
        },
    },
];

function classifyAwsQuickUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /refused the sign-in|invalid.?token|(?:token|session|credential|auth|jwt|sign-in).{0,24}expired|expired.{0,24}(?:token|session|credential)|unauthorized/i.test(lower)) {
        return 'token_expired';
    }
    if (isContextLengthError(status, lower) || /exceeds.*64\s*kb|context[ _-]?length|input is too long|too many tokens/i.test(lower)) {
        return 'fatal';
    }
    if (/ended the turn without a reply|closed \(1000\)|streaming completed successfully/i.test(lower)) { /* aws-quick-empty-close-fix */
        return 'concurrency_limited';
    }
    if (/usage limit|monthly limit|allowance|quota|exhausted|billing/i.test(lower) || status === 402) {
        return 'quota_limited';
    }
    if (status === 529 || /limitexceededexception|throttlingexception|toomanyrequestsexception|too many concurrent|concurrent request|concurrency limit/i.test(lower)) {
        return 'concurrency_limited';
    }
    if (status === 429 || /throttl|rate.?limit|too many requests|capacity/i.test(lower)) {
        return 'quota_limited';
    }
    if (/guardrail|content[ _-]?filter|content[ _-]?polic|stopped this reply|automated check|did not pass|blocked/i.test(lower)) {
        return 'content_blocked';
    }
    if (status === 403) return 'token_expired';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createAwsQuickChannel(transport) {
    return {
        meta: {
            id: 'aws-quick',
            name: 'AWS Quick (Amazon QuickWork)',
            shortName: 'AWS Quick',
            region: 'intl',
            badge: 'quick.aws.com',
            description: 'Amazon Quick / QuickWork 独立反代：支持个人与企业 SSO OAuth PKCE 远程登录、Token 自动续期、AIDP/Gateway 双协议 WebSocket 通信、客户端工具调用桥接与实时额度监控',
            defaultEndpoint: SOCIAL_DATA_PLANE.prod,
            defaultMaxConcurrency: 4,
            supportsRemoteLogin: true,
            loginModes: [
                {
                    id: 'paste_callback',
                    label: 'Amazon Quick OAuth 登录（云端同代理浏览器 / 回调URL）',
                    description: '支持个人账号（quick.aws.com）与企业 SSO/Gateway，完成登录后自动拦截回调并入库；也支持复制链接本地登录后粘贴回调 URL',
                },
                {
                    id: 'token',
                    label: '导入凭据 JSON / Refresh Token',
                    description: '支持粘贴 aws-quickwork-2api、quick2api 或外部导出的账号 JSON，也可直接填写 Refresh Token',
                },
            ],
            authFields: [
                {
                    key: 'sessionJson',
                    label: '账号 JSON 一键导入（可选）',
                    type: 'textarea',
                    required: false,
                    placeholder: '粘贴 aws-quickwork-2api / quick2api / 外部导出账号 JSON（自动提取 token / tenantUrl / clientId）',
                },
                {
                    key: 'quickProvider',
                    label: '账号线路类型',
                    type: 'select',
                    required: false,
                    default: 'social',
                    options: [
                        { value: 'social', label: '个人账号 (social / quick.aws.com)' },
                        { value: 'enterprise', label: '企业账号 (enterprise / IAM Identity Center)' },
                        { value: 'gateway', label: '企业网关 (gateway / enterprise.quick.aws.com)' },
                    ],
                },
                {
                    key: 'refreshToken',
                    label: 'Refresh Token',
                    type: 'password',
                    required: false,
                    placeholder: 'OAuth refresh_token（用于自动续期）',
                },
                {
                    key: 'idToken',
                    label: 'ID Token（可选）',
                    type: 'password',
                    required: false,
                    placeholder: 'OIDC id_token JWT（个人/企业 AIDP 会话使用）',
                },
                {
                    key: 'accessToken',
                    label: 'Access Token（可选）',
                    type: 'password',
                    required: false,
                    placeholder: 'OAuth access_token（QBS 额度查询与 Gateway 使用）',
                },
                {
                    key: 'tenantUrl',
                    label: 'Tenant URL（可选）',
                    type: 'text',
                    required: false,
                    default: SOCIAL_DATA_PLANE.prod,
                    placeholder: '个人默认 cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',
                },
                {
                    key: 'region',
                    label: 'AWS Region',
                    type: 'text',
                    required: false,
                    default: 'us-east-1',
                    placeholder: 'us-east-1 / us-west-2 / eu-central-1',
                },
                {
                    key: 'clientId',
                    label: 'OIDC Client ID（自动续期用）',
                    type: 'text',
                    required: false,
                    placeholder: 'OAuth clientId（登录流程自动获取）',
                },
                {
                    key: 'clientSecret',
                    label: 'OIDC Client Secret（可选）',
                    type: 'password',
                    required: false,
                    placeholder: 'OAuth clientSecret（如有）',
                },
            ],
            defaultModels: AWS_QUICK_DEFAULT_MODELS.slice(0, 4),
            activities: [
                {
                    id: 'get_balance',
                    name: '探活与额度查询',
                    description: '查询 Amazon Quick 月度/会话/超额额度与账户可用模型档位（含 Advanced 检测）',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
        },

        async ensureReadyForChat(account) {
            const c = account?.credentials || {};
            const rt = String(c.refreshToken || c.refresh_token || '').trim();
            if (!rt) return null;
            const hasToken = Boolean(String(c.idToken || c.id_token || c.accessToken || c.access_token || '').trim());
            const exp = Number(c.expiresAt || 0);
            if (!hasToken || (exp > 0 && exp - Date.now() < 60_000)) {
                const refreshed = await refreshQuickCredentials(transport, account);
                return refreshed?.credentials || null;
            }
            return null;
        },

        prepareChatRequest(account, req) {
            const turn = prepareQuickTurn(req.body, req.upstreamModel || req.model, req.clientHeaders);
            const sess = sessionFromAccount(account);
            const dial = dialInfo(sess, { allowMissingJwt: true });
            const providerTag = dial.gateway ? 'Gateway-CBOR' : 'AIDP-WSS';
            return {
                method: 'WSS',
                url: dial.url,
                headers: dial.headers,
                body: {
                    model: turn.model,
                    thinkingEffort: turn.input.thinkingEffort || 'default',
                    toolCount: turn.allowed.size,
                    messageCount: turn.convo.length,
                },
                disguiseReport: `Amazon Quick Desktop ${getQuickAppVersion()} · ${QUICK_SURFACE} · ${providerTag}`,
                upstreamProtocol: 'openai-chat',
                forceUpstreamStream: true,
                _quickTurn: turn,
            };
        },

        executeStream(account, prepared, opts = {}) {
            return executeQuickChatStream({
                transport: opts.transport || transport,
                account,
                prepared,
                signal: opts.signal,
            });
        },

        classifyUpstreamError: classifyAwsQuickUpstreamError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 6 * 3600_000);
            const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
            const m = /try again in\s+(?:(\d+)h\s*)?(?:(\d+)m)?/i.exec(text);
            if (m && (m[1] || m[2])) {
                const secs = (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60);
                if (secs > 0) return Math.min(secs * 1000, 6 * 3600_000);
            }
            return status === 429 ? 30 * 60_000 : 60_000;
        },

        refreshCredentials(account) {
            return refreshQuickCredentials(transport, account);
        },

        async syncModels(account) {
            const base = AWS_QUICK_DEFAULT_MODELS.slice(0, 4).map((m) => ({ ...m }));
            const adv = { ...AWS_QUICK_DEFAULT_MODELS[4] };
            let curAcc = account;
            let settings = null;
            try {
                settings = await fetchAccountSettings(transport, curAcc, { force: true });
            }
            catch (err) {
                if (err?.status === 401 && curAcc?.credentials?.refreshToken) {
                    try {
                        const ref = await refreshQuickCredentials(transport, curAcc);
                        if (ref?.credentials) {
                            curAcc = { ...curAcc, credentials: ref.credentials };
                            settings = await fetchAccountSettings(transport, curAcc, { force: true });
                        }
                    }
                    catch {
                        // fallback to default models
                    }
                }
            }
            if (!settings || typeof settings !== 'object') {
                return base;
            }
            const byId = new Map(base.map((m) => [m.modelId, m]));
            const slots = settings.model_slots;
            const entries = Array.isArray(slots)
                ? slots.map((s) => [s?.id, s])
                : Object.entries(slots && typeof slots === 'object' ? slots : {});
            let hasAdvanced = settings.advanced_mode_enabled === true;
            for (const [id, slot] of entries) {
                if (typeof id !== 'string' || !slot || typeof slot !== 'object') continue;
                if (slot.enabled === false) byId.delete(id);
                else if (id === 'advanced') hasAdvanced = true;
            }
            const out = Array.from(byId.values());
            if (hasAdvanced && !byId.has('advanced')) out.push(adv);
            return out.length > 0 ? out : base;
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance') {
                return { success: false, message: `AWS Quick 不支持动作: ${activityId}` };
            }
            let curAcc = account;
            let updatedCredentials;
            const loadProfile = () => fetchUsageProfile(transport, curAcc);

            let profile;
            try {
                profile = await loadProfile();
            }
            catch (err) {
                if (err?.status === 401 && curAcc?.credentials?.refreshToken) {
                    try {
                        const ref = await refreshQuickCredentials(transport, curAcc);
                        if (ref?.credentials) {
                            updatedCredentials = ref.credentials;
                            curAcc = { ...curAcc, credentials: ref.credentials };
                            profile = await loadProfile();
                        }
                    }
                    catch (refErr) {
                        return {
                            success: false,
                            message: `AWS Quick 探活及续期失败: ${refErr?.message || err?.message || 'HTTP 401'}`,
                        };
                    }
                }
                else {
                    return {
                        success: false,
                        message: `AWS Quick 额度查询失败: ${err?.message || '未知错误'}`,
                    };
                }
            }

            const quotaUpdate = buildQuotaUpdateFromProfile(profile);
            const parts = [`套餐 ${quotaUpdate.planName}`];
            if (quotaUpdate.remainKnown && quotaUpdate.total !== null) {
                parts.push(`剩余 ${quotaUpdate.remain} / ${quotaUpdate.total}`);
            }
            return {
                success: true,
                message: `AWS Quick 通道正常 · ${parts.join(' · ')}`,
                rewardSummary: quotaUpdate.remainKnown ? `剩 ${quotaUpdate.remain}` : quotaUpdate.planName,
                ...(updatedCredentials ? { updatedCredentials } : {}),
                quotaUpdate,
                data: { profile },
            };
        },
    };
}
