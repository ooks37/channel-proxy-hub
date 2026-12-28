// Factory Droid (factory.ai) first-class ZYAPI channel pod.
// Auth: WorkOS Device Code OAuth (client_01HNM792M5G5G1A2THWPXKFMXB) + refresh_token,
//       or direct Factory API Key (fk-...). Supports US (api.factory.ai) and EU (api.eu.factory.ai).
// Upstream: Multi-protocol routes:
//           - Anthropic Claude -> /api/llm/a/v1/messages
//           - OpenAI Responses -> /api/llm/o/v1/responses
//           - OpenAI Chat      -> /api/llm/o/v1/chat/completions
// Quota: 5h/7d/30d Standard + Droid Core limits & Extra Usage cents via GET /api/billing/limits.

import { openAiChatToAnthropicBody, sanitizeThirdPartyAnthropicBody, sanitizeNativeResponsesBody } from '../../core/protocol/canonical.js';
import { openAiChatToResponsesBody } from '../codex/body.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const FACTORY_API_US = 'https://api.factory.ai';
export const FACTORY_API_EU = 'https://api.eu.factory.ai';
export const FACTORY_WORKOS_BASE = 'https://api.workos.com/user_management';
export const FACTORY_WORKOS_CLIENT_ID = 'client_01HNM792M5G5G1A2THWPXKFMXB';
export const FACTORY_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const FACTORY_DEFAULT_VERSION = '1.39.0';

export function getFactoryVersion() {
    return getDynamicClientVersion('factory', FACTORY_DEFAULT_VERSION);
}

// [id, displayName, wire ('anthropic' | 'responses' | 'chat'), upstreamProvider, ctx, out, vision]
const FACTORY_MODEL_SPECS = [
    ['claude-opus-4-6', 'Claude Opus 4.6 (Factory)', 'anthropic', 'anthropic', 200000, 64000, true],
    ['claude-sonnet-4-6', 'Claude Sonnet 4.6 (Factory)', 'anthropic', 'anthropic', 200000, 64000, true],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5 (Factory)', 'anthropic', 'anthropic', 200000, 64000, true],
    ['gpt-5.2-codex', 'GPT-5.2 Codex (Factory)', 'responses', 'openai', 272000, 128000, true],
    ['gpt-5.2', 'GPT-5.2 (Factory)', 'responses', 'openai', 272000, 128000, true],
    ['gpt-5.1', 'GPT-5.1 (Factory)', 'responses', 'openai', 272000, 128000, true],
    ['glm-5.3', 'GLM-5.3 (Factory Core)', 'chat', 'fireworks', 200000, 32768, false],
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash (Factory Core)', 'chat', 'fireworks', 200000, 32768, false],
    ['kimi-k3.1-pro', 'Kimi K3.1 Pro (Factory Core)', 'chat', 'fireworks', 262144, 32768, true],
    ['minimax-m3.1-flash', 'MiniMax M3.1 Flash (Factory Core)', 'chat', 'fireworks', 204800, 32768, false],
];

const FACTORY_SPEC_MAP = new Map(FACTORY_MODEL_SPECS.map((s) => [s[0], s]));

export const FACTORY_DEFAULT_MODELS = FACTORY_MODEL_SPECS.map(([id, displayName, _wire, _up, maxInputTokens, maxOutputTokens, vision]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`factory/${id}`],
    capabilities: {
        chat: true,
        vision,
        tools: true,
        reasoning: true,
        protocols: ['chat', 'messages', 'responses'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

function resolveFactoryBase(creds = {}) {
    const explicit = String(creds.baseUrl || creds.apiHost || '').trim().replace(/\/+$/, '');
    if (explicit && /^https?:\/\//i.test(explicit)) return explicit;
    return String(creds.region || '').toLowerCase() === 'eu' ? FACTORY_API_EU : FACTORY_API_US;
}

function buildFactoryHeaders(creds, extra = {}) {
    const ver = getFactoryVersion();
    const token = String(creds.apiKey || creds.accessToken || '').trim();
    const h = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Factory-Client': 'cli',
        'X-Client-Version': ver,
        'User-Agent': `factory-cli/${ver}`,
        ...extra,
    };
    if (!creds.apiKey && creds.orgId) {
        h['X-Factory-Org-Id'] = String(creds.orgId);
    }
    return h;
}

function inferFactoryWire(modelId) {
    const spec = FACTORY_SPEC_MAP.get(modelId);
    if (spec) return { wire: spec[2], provider: spec[3] };
    const lower = String(modelId || '').toLowerCase();
    if (lower.startsWith('claude-') || lower.includes('anthropic')) return { wire: 'anthropic', provider: 'anthropic' };
    if (/^(gpt-|o\d|codex)/.test(lower)) return { wire: 'responses', provider: 'openai' };
    return { wire: 'chat', provider: 'fireworks' };
}

export function parseFactoryAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let apiKey = String(src.apiKey || src.api_key || '').trim();
    let accessToken = String(src.accessToken || src.access_token || '').trim();
    let refreshToken = String(src.refreshToken || src.refresh_token || '').trim();
    let orgId = String(src.orgId || src.activeOrganizationId || '').trim();
    let region = String(src.region || '').trim().toLowerCase();
    let email = String(src.email || '').trim();

    const jsonText = [src.sessionJson, src.session_json, src.token, src.apiKey].find((x) => typeof x === 'string' && x.trim().startsWith('{'));
    if (jsonText) {
        try {
            const p = JSON.parse(jsonText.trim());
            if (!apiKey) apiKey = String(p.apiKey || p.key || '').trim();
            if (!accessToken) accessToken = String(p.access || p.accessToken || p.access_token || '').trim();
            if (!refreshToken) refreshToken = String(p.refresh || p.refreshToken || p.refresh_token || '').trim();
            if (!orgId) orgId = String(p.orgId || p.activeOrganizationId || p.organizationId || '').trim();
            if (!region) region = String(p.region || '').trim().toLowerCase();
            if (!email) email = String(p.email || '').trim();
        } catch {}
    }
    if (apiKey && !apiKey.startsWith('fk-') && refreshToken && !accessToken) {
        accessToken = apiKey;
        apiKey = '';
    }
    return {
        hasCredential: Boolean(apiKey || accessToken || refreshToken),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(accessToken ? { accessToken } : {}),
            ...(refreshToken ? { refreshToken } : {}),
            ...(orgId ? { orgId } : {}),
            ...(region === 'eu' ? { region: 'eu' } : {}),
            ...(email ? { email } : {}),
        },
        email,
    };
}

export async function initFactoryDeviceLogin(doRequest) {
    const res = await doRequest({
        method: 'POST',
        url: `${FACTORY_WORKOS_BASE}/authorize/device`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ client_id: FACTORY_WORKOS_CLIENT_ID }).toString(),
        timeoutMs: 18_000,
    });
    const dc = res.data || {};
    if (res.status < 200 || res.status >= 300 || !dc.device_code || !dc.user_code) {
        throw new Error(`Factory Droid 发起设备授权失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    return {
        deviceCode: String(dc.device_code),
        userCode: String(dc.user_code),
        authUrl: String(dc.verification_uri_complete || dc.verification_uri || 'https://app.factory.ai'),
        intervalMs: Math.max(3, Number(dc.interval) || 5) * 1000,
        expiresAt: Date.now() + Math.min(900, Math.max(60, Number(dc.expires_in) || 300)) * 1000,
    };
}

export async function pollFactoryDeviceLogin(doRequest, deviceCode) {
    const res = await doRequest({
        method: 'POST',
        url: `${FACTORY_WORKOS_BASE}/authenticate`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
            grant_type: FACTORY_DEVICE_GRANT,
            device_code: String(deviceCode || ''),
            client_id: FACTORY_WORKOS_CLIENT_ID,
        }).toString(),
        timeoutMs: 18_000,
    });
    const t = res.data && typeof res.data === 'object' ? res.data : {};
    if (t.error === 'authorization_pending') return { status: 'pending' };
    if (t.error === 'slow_down') return { status: 'slow_down' };
    if (t.error === 'expired_token') return { status: 'expired', error: 'Factory Droid 设备码已过期' };
    if (t.error === 'access_denied') return { status: 'failed', error: '用户拒绝了 Factory Droid 授权' };
    if (t.error) return { status: 'failed', error: `Factory 授权失败: ${t.error_description || t.error}` };
    if (res.status >= 500 || res.status === 429) return { status: 'pending' };
    if (!t.access_token) return { status: 'pending' };
    return {
        status: 'approved',
        accessToken: String(t.access_token),
        refreshToken: String(t.refresh_token || ''),
        email: String(t.user?.email || ''),
        orgId: String(t.organization_id || ''),
    };
}

export async function refreshFactoryCredentials(doRequest, creds = {}) {
    const refresh = String(creds.refreshToken || '').trim();
    if (!refresh) throw new Error('Factory Droid 缺少 refreshToken，无法自动续期');
    const res = await doRequest({
        method: 'POST',
        url: `${FACTORY_WORKOS_BASE}/authenticate`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refresh,
            client_id: FACTORY_WORKOS_CLIENT_ID,
            ...(creds.orgId ? { organization_id: String(creds.orgId) } : {}),
        }).toString(),
        timeoutMs: 20_000,
    });
    const t = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status < 200 || res.status >= 300 || !t.access_token) {
        const err = new Error(`Factory 令牌续期失败 (HTTP ${res.status}): ${t.error_description || t.error || String(res.rawText || '').slice(0, 160)}`);
        err.httpStatus = res.status;
        throw err;
    }
    return {
        ...creds,
        accessToken: String(t.access_token),
        refreshToken: String(t.refresh_token || refresh),
        ...(t.organization_id ? { orgId: String(t.organization_id) } : {}),
        lastRefreshAt: Date.now(),
    };
}

export async function fetchFactoryWhoami(doRequest, creds = {}) {
    const base = resolveFactoryBase(creds);
    const res = await doRequest({
        method: 'GET',
        url: `${base}/api/cli/whoami`,
        headers: buildFactoryHeaders(creds, { 'X-Factory-Whoami-Extended': 'true' }),
        timeoutMs: 12_000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') return null;
    const d = res.data;
    return {
        email: String(d.user?.email || d.email || '').trim(),
        orgId: String(d.orgId || d.organizationId || d.activeOrganizationId || '').trim(),
        region: String(d.region || '').toLowerCase() === 'eu' ? 'eu' : 'us',
        apiHost: String(d.apiUrl || d.apiHost || '').trim(),
    };
}

function classifyFactoryError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?token|expired/.test(lower)) return 'token_expired';
    if (status === 429 || /limit|quota|rate.?limit|credit|exhausted/.test(lower)) return 'quota_limited';
    if (/content_policy_rejected|usage policy|content.?policy/.test(lower)) return 'content_blocked';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createFactoryChannel(transport) {
    return {
        meta: {
            id: 'factory',
            name: 'Factory Droid',
            edition: 'Droid',
            region: 'intl',
            description: 'Factory Droid（factory.ai）订阅直连：WorkOS 设备码或 fk- Key，自动多协议分流 Anthropic / OpenAI Responses / Core 开源模型，含 5h/7d/30d 限额追踪',
            defaultEndpoint: FACTORY_API_US,
            defaultMaxConcurrency: 4,
            supportAutoRefresh: true,
            defaultModels: FACTORY_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'Factory WorkOS 设备码登录（推荐）', description: '调用 Factory Droid 官方 WorkOS 设备码授权，自动识别组织 ID 与美/欧区域并支持自动续期' },
                { id: 'token', label: '粘贴 Factory API Key (fk-…) / OAuth JSON', description: '粘贴 Factory API Key (fk-…) 或 WorkOS OAuth 凭据 JSON' },
            ],
            authFields: [
                { key: 'apiKey', label: 'Factory API Key (fk-…)', type: 'password', required: false },
                { key: 'refreshToken', label: 'WorkOS Refresh Token（可选）', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '查询 Factory 订阅限额',
                    description: '读取 Factory Standard (5h/7d/30d)、Droid Core 与 Extra Usage 余额',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 Factory WorkOS 设备码一键授权，或直接粘贴 Factory API Key (fk-...)',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            if (!creds.apiKey && !creds.accessToken) {
                throw new Error('Factory Droid 账号缺少 API Key (fk-...) 或 OAuth 访问令牌');
            }
            const base = resolveFactoryBase(creds);
            const upstreamModel = String(req.upstreamModel || req.model || 'claude-sonnet-4-6').replace(/^factory\//i, '').trim();
            const { wire, provider } = inferFactoryWire(upstreamModel);

            if (wire === 'anthropic') {
                const body = req.inboundProtocol === 'anthropic-messages' && req.rawBody && typeof req.rawBody === 'object'
                    ? sanitizeThirdPartyAnthropicBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true })
                    : openAiChatToAnthropicBody({ ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true }, upstreamModel);
                return {
                    method: 'POST',
                    url: `${base}/api/llm/a/v1/messages`,
                    headers: buildFactoryHeaders(creds, { 'anthropic-version': '2023-06-01', 'x-api-provider': provider }),
                    body,
                    upstreamProtocol: 'anthropic-messages',
                };
            }
            if (wire === 'responses') {
                const rawBody = req.inboundProtocol === 'openai-responses' && req.rawBody && typeof req.rawBody === 'object'
                    ? sanitizeNativeResponsesBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true })
                    : openAiChatToResponsesBody({ ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true }, upstreamModel);
                return {
                    method: 'POST',
                    url: `${base}/api/llm/o/v1/responses`,
                    headers: buildFactoryHeaders(creds, { 'x-api-provider': provider }),
                    body: rawBody,
                    upstreamProtocol: 'openai-responses',
                };
            }
            return {
                method: 'POST',
                url: `${base}/api/llm/o/v1/chat/completions`,
                headers: buildFactoryHeaders(creds, { 'x-api-provider': provider }),
                body: { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyFactoryError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 7 * 86400_000);
            return status === 429 ? 10 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            return refreshFactoryCredentials((o) => transport.requestJson(account, o), account.credentials || {});
        },

        async syncModels() {
            return FACTORY_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            if (activityId !== 'get_balance') return { ok: false, message: `未知活动: ${activityId}` };
            const creds = account.credentials || {};
            const base = resolveFactoryBase(creds);
            const who = await fetchFactoryWhoami((o) => transport.requestJson(account, o), creds).catch(() => null);
            const effCreds = { ...creds, ...(who?.orgId ? { orgId: who.orgId } : {}), ...(who?.region === 'eu' ? { region: 'eu' } : {}) };
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${resolveFactoryBase(effCreds)}/api/billing/limits`,
                headers: buildFactoryHeaders(effCreds),
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300 || !res.data) {
                return { ok: false, message: `查询 Factory 限额失败 (HTTP ${res.status})` };
            }
            const l = res.data;
            const packages = [];
            const parts = [];
            let maxUsed = null;
            const addPool = (pool, prefix) => {
                if (!pool || typeof pool !== 'object') return;
                for (const [w, label] of [[pool.fiveHour, '5小时'], [pool.weekly, '7天'], [pool.monthly, '30天']]) {
                    if (!w || typeof w !== 'object') continue;
                    const used = Math.min(100, Math.max(0, Math.round(Number(w.usedPercent ?? 0))));
                    const expMs = Date.parse(String(w.windowEnd || '')) || (Number(w.windowEnd) > 0 ? Number(w.windowEnd) : null);
                    packages.push({ name: `${prefix}${label}`, remain: 100 - used, total: 100, used, ...(expMs ? { expiryAt: expMs } : {}) });
                    parts.push(`${prefix}${label}已用 ${used}%`);
                    if (!prefix) maxUsed = maxUsed == null ? used : Math.max(maxUsed, used);
                }
            };
            addPool(l.limits?.standard, '');
            addPool(l.limits?.core, 'Core·');
            const cents = Number(l.extraUsageBalanceCents);
            if (Number.isFinite(cents) && cents > 0) {
                parts.push(`Extra $${(cents / 100).toFixed(2)}`);
            }
            const patch = {};
            if (who?.orgId && who.orgId !== creds.orgId) patch.orgId = who.orgId;
            if (who?.email && who.email !== creds.email) patch.email = who.email;
            if (who?.region === 'eu' && creds.region !== 'eu') patch.region = 'eu';
            return {
                ok: true,
                message: `Factory Droid 正常 · ${parts.join(' · ') || '订阅就绪'}`,
                quotaUpdate: {
                    remainKnown: maxUsed != null,
                    remain: maxUsed != null ? 100 - maxUsed : null,
                    total: maxUsed != null ? 100 : null,
                    used: maxUsed != null ? maxUsed : null,
                    planName: String(l.planName || l.plan || 'Factory Droid'),
                    packages,
                    nearestExpiryAt: packages.find((p) => p.expiryAt)?.expiryAt ?? null,
                },
                ...(Object.keys(patch).length > 0 ? { credentialPatch: patch } : {}),
            };
        },
    };
}
