// GitHub Copilot first-class ZYAPI channel pod.
// Auth: GitHub OAuth Device Code (https://github.com/login/device/code) or direct gho_/ghu_ token.
//       Supports both GitHub.com and GitHub Enterprise (company.ghe.com).
// Upstream: https://api.githubcopilot.com (or https://copilot-api.<enterpriseDomain>),
//           automatically exchanging the GitHub OAuth token at /copilot_internal/v2/token.
// Quota: Monthly premium request/credit allowance via GET /copilot_internal/user.

import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { sanitizeNativeResponsesBody } from '../../core/protocol/canonical.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';

export const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
export const COPILOT_DEFAULT_CHAT_VERSION = '0.48.1';
export const COPILOT_DEFAULT_EDITOR_VERSION = '1.140.0';

export function buildCopilotClientHeaders() {
    const chatVer = getDynamicClientVersion('githubCopilot', COPILOT_DEFAULT_CHAT_VERSION);
    const editorVer = getDynamicRuntimeVersion('githubCopilot', 'vscode', COPILOT_DEFAULT_EDITOR_VERSION);
    return {
        'User-Agent': `GitHubCopilotChat/${chatVer}`,
        'Editor-Version': `vscode/${editorVer}`,
        'Editor-Plugin-Version': `copilot-chat/${chatVer}`,
        'Copilot-Integration-Id': 'vscode-chat',
    };
}

export const COPILOT_DEFAULT_MODELS = [
    ['claude-sonnet-4.6', 'Claude Sonnet 4.6 (Copilot)', true, true, 200000, 64000],
    ['claude-opus-4.6', 'Claude Opus 4.6 (Copilot)', true, true, 200000, 64000],
    ['claude-haiku-4.5', 'Claude Haiku 4.5 (Copilot)', true, true, 200000, 64000],
    ['gpt-5.2', 'GPT-5.2 (Copilot)', true, true, 272000, 128000],
    ['gpt-5.1-codex', 'GPT-5.1 Codex (Copilot)', true, true, 272000, 128000],
    ['gpt-4.1', 'GPT-4.1 (Copilot)', false, true, 128000, 32768],
    ['gemini-2.5-pro', 'Gemini 2.5 Pro (Copilot)', true, true, 1000000, 65536],
    ['o4-mini', 'o4-mini (Copilot)', true, true, 200000, 100000],
    ['grok-code-fast-1', 'Grok Code Fast 1 (Copilot)', true, false, 256000, 32768],
].map(([id, displayName, reasoning, vision, maxInputTokens, maxOutputTokens]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`github-copilot/${id}`, `copilot/${id}`],
    capabilities: {
        chat: true,
        vision,
        tools: true,
        reasoning,
        protocols: ['chat', 'responses', 'messages'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

const RESPONSES_AGENT_TYPES = new Set([
    'file_search_call', 'computer_call', 'computer_call_output', 'web_search_call',
    'function_call', 'function_call_output', 'image_generation_call', 'code_interpreter_call',
    'local_shell_call', 'local_shell_call_output', 'mcp_list_tools', 'mcp_approval_request',
    'mcp_approval_response', 'mcp_call', 'reasoning',
]);

export function normalizeGithubDomain(raw) {
    const input = String(raw || '').trim();
    if (!input) return 'github.com';
    const u = new URL(input.includes('://') ? input : `https://${input}`);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(u.hostname)) {
        throw new Error('无效的 GitHub 域名（示例：github.com 或 company.ghe.com）');
    }
    return u.hostname.toLowerCase();
}

export function getCopilotUrls(enterpriseDomain = '') {
    const host = enterpriseDomain ? normalizeGithubDomain(enterpriseDomain) : 'github.com';
    const isEnterprise = host !== 'github.com';
    const apiBase = `https://api.${host}`;
    const copilotBase = isEnterprise ? `https://copilot-api.${host}` : 'https://api.githubcopilot.com';
    return {
        host,
        deviceCodeUrl: `https://${host}/login/device/code`,
        accessTokenUrl: `https://${host}/login/oauth/access_token`,
        copilotTokenUrl: `${apiBase}/copilot_internal/v2/token`,
        userUrl: `${apiBase}/copilot_internal/user`,
        copilotBase,
    };
}

export function parseCopilotAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let oauthToken = String(src.refreshToken || src.oauthToken || src.githubToken || src.accessToken || src.token || '').trim();
    let copilotToken = String(src.copilotToken || '').trim();
    let enterpriseUrl = String(src.enterpriseUrl || src.domain || '').trim();
    let login = String(src.login || src.username || '').trim();
    let expiresAt = Number(src.expiresAt || 0) || 0;

    const jsonText = [src.sessionJson, src.session_json, src.token, src.accessToken].find((x) => typeof x === 'string' && x.trim().startsWith('{'));
    if (jsonText) {
        try {
            const p = JSON.parse(jsonText.trim());
            oauthToken = String(p.refresh || p.refreshToken || p.oauth_token || p.github_token || p.access_token || oauthToken || '').trim();
            copilotToken = String(p.copilotToken || (typeof p.access === 'string' && p.access.includes('tid=') ? p.access : '') || copilotToken || '').trim();
            enterpriseUrl = String(p.enterpriseUrl || p.enterprise_url || p.domain || enterpriseUrl || '').trim();
            login = String(p.login || p.user || p.accountId || login || '').trim();
            if (Number(p.expires || p.expiresAt) > 0) expiresAt = Number(p.expires || p.expiresAt);
        } catch {
            // ignore
        }
    }
    oauthToken = oauthToken.replace(/^(?:bearer|token)\s+/i, '').trim();
    const normDomain = enterpriseUrl ? normalizeGithubDomain(enterpriseUrl) : '';
    return {
        hasCredential: Boolean(oauthToken || copilotToken),
        credentials: {
            ...(oauthToken ? { refreshToken: oauthToken } : {}),
            ...(copilotToken ? { accessToken: copilotToken } : {}),
            ...(expiresAt > 0 ? { expiresAt } : {}),
            ...(normDomain && normDomain !== 'github.com' ? { enterpriseUrl: normDomain } : {}),
            ...(login ? { login } : {}),
        },
        login,
        enterpriseUrl: normDomain,
    };
}

export async function initCopilotDeviceLogin(doRequest, enterpriseDomain = '') {
    const urls = getCopilotUrls(enterpriseDomain);
    const res = await doRequest({
        method: 'POST',
        url: urls.deviceCodeUrl,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': buildCopilotClientHeaders()['User-Agent'],
        },
        body: { client_id: COPILOT_CLIENT_ID, scope: 'read:user' },
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data?.device_code || !res.data?.user_code) {
        throw new Error(`GitHub Copilot 发起设备授权失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const intervalSec = Math.max(5, Number(res.data.interval) || 5);
    const expiresInSec = Math.min(1800, Math.max(60, Number(res.data.expires_in) || 900));
    return {
        deviceCode: String(res.data.device_code),
        userCode: String(res.data.user_code),
        authUrl: String(res.data.verification_uri_complete || res.data.verification_uri || `https://${urls.host}/login/device`),
        enterpriseUrl: urls.host !== 'github.com' ? urls.host : '',
        intervalMs: intervalSec * 1000,
        expiresAt: Date.now() + expiresInSec * 1000,
    };
}

export async function pollCopilotDeviceLogin(doRequest, deviceCode, enterpriseDomain = '') {
    const urls = getCopilotUrls(enterpriseDomain);
    const res = await doRequest({
        method: 'POST',
        url: urls.accessTokenUrl,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': buildCopilotClientHeaders()['User-Agent'],
        },
        body: {
            client_id: COPILOT_CLIENT_ID,
            device_code: String(deviceCode || ''),
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
        timeoutMs: 20_000,
    });
    const d = res.data && typeof res.data === 'object' ? res.data : {};
    if (d.access_token) {
        return { status: 'approved', refreshToken: String(d.access_token) };
    }
    if (d.error === 'authorization_pending') return { status: 'pending' };
    if (d.error === 'slow_down') return { status: 'slow_down' };
    if (d.error === 'expired_token') return { status: 'expired', error: 'GitHub 设备码已过期' };
    if (d.error === 'access_denied') return { status: 'failed', error: '用户取消了 GitHub Copilot 授权' };
    if (res.status >= 500 || res.status === 429) return { status: 'pending' };
    return { status: 'failed', error: `GitHub 授权失败: ${d.error_description || d.error || `HTTP ${res.status}`}` };
}

export async function exchangeCopilotToken(doRequest, oauthToken, enterpriseDomain = '') {
    const tok = String(oauthToken || '').trim();
    if (!tok) throw new Error('GitHub Copilot 缺少 GitHub OAuth Token');
    const urls = getCopilotUrls(enterpriseDomain);
    const res = await doRequest({
        method: 'GET',
        url: urls.copilotTokenUrl,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${tok}`,
            ...buildCopilotClientHeaders(),
        },
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data?.token) {
        const err = new Error(`GitHub Copilot 换取推理令牌失败 (HTTP ${res.status}): ${String(res.data?.message || res.rawText || '').slice(0, 180)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const expSec = Number(res.data.expires_at) || 0;
    const apiBase = String(res.data?.endpoints?.api || '').trim().replace(/\/+$/, '') || urls.copilotBase;
    return {
        accessToken: String(res.data.token),
        expiresAt: expSec > 0 ? expSec * 1000 - 3 * 60_000 : Date.now() + 20 * 60_000,
        copilotBase: apiBase,
    };
}

export function parseCopilotUsage(data = {}) {
    const planName = String(data.copilot_plan || 'Copilot').trim();
    const login = String(data.login || '').trim();
    const resetIso = data.quota_reset_date_utc || data.quota_reset_date || data.limited_user_reset_date || null;
    const resetMs = resetIso ? (Date.parse(String(resetIso)) || null) : null;
    const packages = [];
    const parts = [`套餐 ${planName}`];
    let primaryRemain = null;
    let primaryTotal = null;
    let primaryUsed = null;
    let unlimited = false;

    const snapshots = data.quota_snapshots && typeof data.quota_snapshots === 'object' ? data.quota_snapshots : null;
    if (snapshots) {
        for (const [id, label] of [['premium_interactions', 'Premium 请求'], ['chat', 'Chat'], ['completions', 'Completions']]) {
            const q = snapshots[id];
            if (!q || typeof q !== 'object') continue;
            const qReset = q.quota_reset_at ? (Date.parse(String(q.quota_reset_at)) || resetMs) : resetMs;
            if (q.unlimited === true) {
                if (id === 'premium_interactions') unlimited = true;
                packages.push({ name: label, remain: 100, total: 100, used: 0, unlimited: true });
                parts.push(`${label}: 不限量`);
                continue;
            }
            const limit = Number(q.entitlement);
            const rem = Number(q.quota_remaining ?? q.remaining);
            if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(rem)) continue;
            const remain = Math.max(0, Math.round(rem * 100) / 100);
            const used = Math.max(0, Math.round((limit - remain) * 100) / 100);
            packages.push({ name: label, remain, total: limit, used, ...(qReset ? { expiryAt: qReset } : {}) });
            parts.push(`${label} ${remain}/${limit}`);
            if (id === 'premium_interactions' || primaryRemain === null) {
                primaryRemain = remain;
                primaryTotal = limit;
                primaryUsed = used;
            }
        }
    } else if (data.monthly_quotas && data.limited_user_quotas) {
        for (const [id, label] of [['chat', 'Chat'], ['completions', 'Completions']]) {
            const limit = Number(data.monthly_quotas[id]);
            const rem = Number(data.limited_user_quotas[id]);
            if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(rem)) continue;
            const remain = Math.max(0, rem);
            const used = Math.max(0, limit - remain);
            packages.push({ name: label, remain, total: limit, used, ...(resetMs ? { expiryAt: resetMs } : {}) });
            parts.push(`${label} ${remain}/${limit}`);
            if (primaryRemain === null) {
                primaryRemain = remain;
                primaryTotal = limit;
                primaryUsed = used;
            }
        }
    }
    return {
        login,
        message: `GitHub Copilot 正常 · ${parts.join(' · ')}`,
        quotaUpdate: {
            remainKnown: primaryRemain !== null || unlimited,
            remain: primaryRemain,
            total: primaryTotal,
            used: primaryUsed,
            unlimited,
            planName,
            packages,
            nearestExpiryAt: resetMs,
        },
    };
}

function detectInitiatorAndVision(body, isResponses) {
    let isAgentCall = false;
    let isVision = false;
    if (isResponses && Array.isArray(body?.input) && body.input.length > 0) {
        const last = body.input[body.input.length - 1];
        isAgentCall = last?.role === 'assistant' || (typeof last?.type === 'string' && RESPONSES_AGENT_TYPES.has(last.type));
        isVision = body.input.some((item) => Array.isArray(item?.content) && item.content.some((p) => p?.type === 'input_image'));
    } else if (Array.isArray(body?.messages) && body.messages.length > 0) {
        const last = body.messages[body.messages.length - 1];
        isAgentCall = last?.role === 'tool' || last?.role === 'assistant';
        isVision = body.messages.some((m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === 'image_url'));
    }
    return { isAgentCall, isVision };
}

function classifyCopilotError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /token.*expired|unauthorized|bad credentials/.test(lower)) return 'token_expired';
    if (status === 429 || /rate.?limit|quota|too many requests/.test(lower)) return 'quota_limited';
    if (status === 403 && /no copilot|seat|subscription|forbidden|access denied/.test(lower)) return 'fatal';
    if (/content_filter|responsibleaipolicy|content.?policy/.test(lower)) return 'content_blocked';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createGitHubCopilotChannel(transport) {
    return {
        meta: {
            id: 'github-copilot',
            name: 'GitHub Copilot',
            edition: 'Copilot',
            region: 'intl',
            description: 'GitHub Copilot 订阅反代（GitHub.com 与 Enterprise）：支持 Claude/GPT/Gemini/o4/Grok，自动换取推理短令牌并追踪月度 Premium 请求额度',
            defaultEndpoint: 'https://api.githubcopilot.com',
            defaultMaxConcurrency: 4,
            supportAutoRefresh: true,
            defaultModels: COPILOT_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'GitHub 设备码授权（推荐）', description: '调用官方 GitHub Device Flow（支持 GitHub.com 与 Enterprise），确认设备码后自动换取 Copilot 推理短令牌' },
                { id: 'token', label: '粘贴 GitHub OAuth Token (gho_/ghu_)', description: '直接粘贴已授权的 GitHub OAuth Token 或 JSON，支持选填 GitHub Enterprise 域名' },
            ],
            authFields: [
                { key: 'refreshToken', label: 'GitHub OAuth Token (gho_/ghu_)', type: 'password', required: true },
                { key: 'enterpriseUrl', label: 'GitHub Enterprise 域名（可选）', type: 'text', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '查询 Copilot 月度配额',
                    description: '读取 GitHub Copilot Premium 请求/积分剩余额度与重置日期',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 GitHub 设备码一键授权，或直接粘贴 GitHub OAuth Token (gho_/ghu_)',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const urls = getCopilotUrls(creds.enterpriseUrl || '');
            let token = String(creds.accessToken || '').trim();
            let base = String(creds.copilotBase || urls.copilotBase).replace(/\/+$/, '');
            const expAt = Number(creds.expiresAt || 0);
            if ((!token || (expAt > 0 && Date.now() >= expAt)) && creds.refreshToken) {
                const exchanged = await exchangeCopilotToken((o) => transport.requestJson(account, o), creds.refreshToken, creds.enterpriseUrl || '');
                token = exchanged.accessToken;
                base = exchanged.copilotBase || base;
            }
            if (!token) {
                throw new Error('GitHub Copilot 账号缺少可用令牌，请重新授权或刷新凭据');
            }
            const upstreamModel = String(req.upstreamModel || req.model || 'gpt-4.1').replace(/^(?:github-copilot|copilot)\//i, '').trim();
            const wantResponses = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object';
            const body = wantResponses
                ? sanitizeNativeResponsesBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true })
                : { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true };
            const { isAgentCall, isVision } = detectInitiatorAndVision(body, wantResponses);
            const headers = {
                ...buildCopilotClientHeaders(),
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                'Openai-Intent': 'conversation-edits',
                'X-Initiator': isAgentCall ? 'agent' : 'user',
                ...(isVision ? { 'Copilot-Vision-Request': 'true' } : {}),
            };
            return {
                method: 'POST',
                url: `${base}${wantResponses ? '/responses' : '/chat/completions'}`,
                headers,
                body,
                upstreamProtocol: wantResponses ? 'openai-responses' : 'openai-chat',
            };
        },

        classifyUpstreamError: classifyCopilotError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            const creds = account.credentials || {};
            if (!creds.refreshToken) {
                throw new Error('GitHub Copilot 账号缺少 GitHub OAuth Token (refreshToken)，无法自动续期');
            }
            const exchanged = await exchangeCopilotToken((o) => transport.requestJson(account, o), creds.refreshToken, creds.enterpriseUrl || '');
            return {
                ...creds,
                accessToken: exchanged.accessToken,
                expiresAt: exchanged.expiresAt,
                copilotBase: exchanged.copilotBase,
                lastRefreshAt: Date.now(),
            };
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            const urls = getCopilotUrls(creds.enterpriseUrl || '');
            let token = String(creds.accessToken || '').trim();
            let base = String(creds.copilotBase || urls.copilotBase).replace(/\/+$/, '');
            if ((!token || (Number(creds.expiresAt || 0) > 0 && Date.now() >= Number(creds.expiresAt))) && creds.refreshToken) {
                const exchanged = await exchangeCopilotToken((o) => transport.requestJson(account, o), creds.refreshToken, creds.enterpriseUrl || '');
                token = exchanged.accessToken;
                base = exchanged.copilotBase || base;
            }
            if (!token) return COPILOT_DEFAULT_MODELS;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${base}/models`,
                headers: {
                    ...buildCopilotClientHeaders(),
                    Accept: 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`GitHub Copilot 模型同步失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
            const out = [];
            for (const m of list) {
                if (!m || typeof m !== 'object') continue;
                const id = String(m.id || '').trim();
                if (!id) continue;
                if (m.model_picker_enabled === false && m.capabilities?.type !== 'chat') continue;
                if (m.capabilities?.type && m.capabilities.type !== 'chat') continue;
                const limits = m.capabilities?.limits || {};
                const supports = m.capabilities?.supports || {};
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m.name || id),
                    aliases: [`github-copilot/${id}`, `copilot/${id}`],
                    capabilities: {
                        chat: true,
                        vision: supports.vision === true,
                        tools: supports.tool_calls !== false,
                        reasoning: supports.thinking === true || /^(o\d|claude-(?:opus|sonnet)|gpt-5|gemini-2\.5|gemini-3|deepseek-r)/i.test(id),
                        protocols: ['chat', 'responses', 'messages'],
                        maxInputTokens: Number(limits.max_prompt_tokens || limits.max_context_window_tokens) || 128000,
                        maxOutputTokens: Number(limits.max_output_tokens) || 32768,
                    },
                });
            }
            return out.length > 0 ? out : COPILOT_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            if (activityId !== 'get_balance') {
                return { ok: false, message: `未知活动: ${activityId}` };
            }
            const creds = account.credentials || {};
            const oauthToken = String(creds.refreshToken || '').trim();
            if (!oauthToken) {
                return { ok: false, message: '缺少 GitHub OAuth Token，无法查询 Copilot 配额' };
            }
            const urls = getCopilotUrls(creds.enterpriseUrl || '');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: urls.userUrl,
                headers: {
                    ...buildCopilotClientHeaders(),
                    Accept: 'application/json',
                    Authorization: `token ${oauthToken}`,
                },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
                return { ok: false, message: `查询 GitHub Copilot 配额失败 (HTTP ${res.status})` };
            }
            const parsed = parseCopilotUsage(res.data);
            return {
                ok: true,
                message: parsed.message,
                quotaUpdate: parsed.quotaUpdate,
                ...(parsed.login ? { credentialPatch: { login: parsed.login } } : {}),
                data: res.data,
            };
        },
    };
}
