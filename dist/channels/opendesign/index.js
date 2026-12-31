// Open Design Cloud (open-design.ai) first-class ZYAPI channel pod.
// Auth: CLI Device Authorization (POST https://amr-api.open-design.ai/api/v1/cli/device-authorizations)
//       returns controlKey (vela_ctrl_...) + runtimeKey (sk-amr-...). Also accepts pasting keys directly.
// Upstream: https://amr-link.open-design.ai/v1/chat/completions (OpenAI Chat) + /api/v1/media (Image/Video).
// Quota: 5-hour & 7-day Design Plan windows + USD wallet balance via /api/v1/workspaces/:id/billing/preflight.

import os from 'node:os';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const OPENDESIGN_CONTROL_BASE = 'https://amr-api.open-design.ai';
export const OPENDESIGN_LINK_BASE = 'https://amr-link.open-design.ai/v1';
export const OPENDESIGN_MEDIA_BASE = 'https://amr-link.open-design.ai/api/v1/media';
export const OPENDESIGN_CLI_VERSION = '0.1.4';
export function getOpenDesignCliVersion() {
    return getDynamicClientVersion('opendesign', OPENDESIGN_CLI_VERSION);
}
export function getOpenDesignUa() {
    return `opencode-opendesign-auth/${getOpenDesignCliVersion()}`;
}

const OPENDESIGN_OUTPUT_CAP = Object.freeze({
    'glm-5.3-flash': 131072,
    'gemini-3.8-flash': 65536,
});

export const OPENDESIGN_DEFAULT_MODELS = [
    ['claude-haiku-5.5', 'Claude Haiku 5.5', 1000000, 132000, true, true],
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 1048000, 232000, true, true],
    ['deepseek-v4.1-flash-eco', 'DeepSeek V4.1 Flash Eco', 1048000, 232000, true, true],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro', 1048000, 232000, false, true],
    ['glm-5.3-flash', 'GLM 5.3 Flash', 1048000, 131072, true, true],
    ['glm-5.3-flashx', 'GLM 5.3 FlashX', 1000000, 232000, true, true],
    ['gpt-6-luna', 'GPT-6 Luna', 1050000, 304000, true, false],
    ['kimi-k2.7-code', 'Kimi K2.7 Code', 262000, 262000, true, true],
    ['mimo-v2.6-pro', 'MiMo V2.6 Pro', 1048000, 232000, true, true],
    ['mimo-v2.6-flash', 'MiMo V2.6 Flash', 1048000, 232000, true, true],
].map(([id, displayName, maxInputTokens, maxOutputTokens, vision, reasoning]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`opendesign/${id}`],
    capabilities: {
        chat: true,
        vision,
        tools: true,
        reasoning,
        protocols: ['chat', 'messages', 'responses'],
        maxInputTokens,
        maxOutputTokens,
    },
}));

export function parseOpenDesignAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let runtimeKey = String(src.runtimeKey || src.apiKey || '').trim();
    let controlKey = String(src.controlKey || '').trim();
    let workspaceId = String(src.workspaceId || '').trim();
    let email = String(src.email || '').trim();

    for (const c of [src.sessionJson, src.session_json, src.token, src.apiKey]) {
        if (typeof c !== 'string' || !c.trim()) continue;
        const t = c.trim();
        if (t.startsWith('{')) {
            try {
                const p = JSON.parse(t);
                if (!runtimeKey) runtimeKey = String(p.runtimeKey || p.access || p.apiKey || p.key || '').trim();
                if (!controlKey) controlKey = String(p.controlKey || p.control || p.refresh || '').trim();
                if (!workspaceId) workspaceId = String(p.workspaceId || p.workspace?.id || '').trim();
                if (!email) email = String(p.email || p.user?.email || '').trim();
            } catch {}
        } else if (t.startsWith('vela_ctrl_') && !controlKey) {
            controlKey = t;
        } else if (t.startsWith('sk-amr-') && !runtimeKey) {
            runtimeKey = t;
        }
    }
    if (runtimeKey.startsWith('vela_ctrl_') && !controlKey) {
        controlKey = runtimeKey;
        runtimeKey = '';
    }
    return {
        hasCredential: Boolean(runtimeKey || controlKey),
        credentials: {
            ...(runtimeKey ? { runtimeKey } : {}),
            ...(controlKey ? { controlKey } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(email ? { email } : {}),
        },
        email,
    };
}

export async function initOpenDesignDeviceLogin(doRequest) {
    const host = os.hostname() || 'zyapi-host';
    const res = await doRequest({
        method: 'POST',
        url: `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': getOpenDesignUa(),
        },
        body: { cliVersion: getOpenDesignCliVersion(), host, profile: 'prod' },
        timeoutMs: 20_000,
    });
    const d = res.data || {};
    if (res.status < 200 || res.status >= 300 || !d.deviceId || !d.deviceSecret) {
        throw new Error(`Open Design 发起设备授权失败 (HTTP ${res.status}): ${String(d.message || d.error || res.rawText || '').slice(0, 180)}`);
    }
    return {
        deviceId: String(d.deviceId),
        deviceSecret: String(d.deviceSecret),
        userCode: String(d.userCode || ''),
        authUrl: String(d.activationUrl || 'https://open-design.ai'),
        intervalMs: Math.max(2, Number(d.pollIntervalSeconds) || 2) * 1000,
        expiresAt: Date.parse(String(d.expiresAt || '')) || (Date.now() + 10 * 60_000),
    };
}

export async function pollOpenDesignDeviceLogin(doRequest, { deviceId, deviceSecret }) {
    const res = await doRequest({
        method: 'POST',
        url: `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations/${encodeURIComponent(deviceId)}/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': getOpenDesignUa(),
        },
        body: { deviceSecret: String(deviceSecret || '') },
        timeoutMs: 18_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    if (b.runtimeKey || b.controlKey) {
        return {
            status: 'approved',
            runtimeKey: String(b.runtimeKey || ''),
            controlKey: String(b.controlKey || ''),
            email: String(b.user?.email || ''),
            uid: String(b.user?.id || ''),
        };
    }
    const status = String(b.status || '').toLowerCase();
    if (res.status === 404 || ['expired', 'canceled', 'cancelled', 'denied', 'rejected'].includes(status)) {
        return { status: status === 'expired' ? 'expired' : 'failed', error: `Open Design 设备授权已结束 (${status || res.status})` };
    }
    if (res.status === 401) {
        return { status: 'failed', error: 'Open Design 设备密钥已失效，请重新发起授权' };
    }
    return { status: 'pending' };
}

function classifyOpenDesignError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /unauthorized|invalid.?key|expired/.test(lower)) return 'token_expired';
    if (status === 429 || /quota|credit|allowance|rate.?limit|subscription_inactive/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createOpenDesignChannel(transport) {
    return {
        meta: {
            id: 'opendesign',
            name: 'Open Design Cloud',
            edition: 'Design Plan',
            region: 'intl',
            description: 'Open Design Cloud（open-design.ai）CLI 设备码直连：Claude Haiku 5.5 / DeepSeek V4.1 / GLM 5.3 / GPT-6 Luna / MiMo V2.6 + 5h/7d 额度与钱包余额',
            defaultEndpoint: OPENDESIGN_LINK_BASE,
            defaultMaxConcurrency: 4,
            defaultModels: OPENDESIGN_DEFAULT_MODELS,
            loginModes: [
                { id: 'poll', label: 'Open Design CLI 设备码授权（推荐）', description: '发起 CLI 设备授权，浏览器确认后自动拿到 runtimeKey 与 controlKey，同时支持推理与 5h/7d 额度读取' },
                { id: 'token', label: '粘贴 sk-amr-… / vela_ctrl_… Key', description: '粘贴 runtimeKey、controlKey 或完整 JSON 直接入库' },
            ],
            authFields: [
                { key: 'runtimeKey', label: 'Runtime Key (sk-amr-…)', type: 'password', required: true },
                { key: 'controlKey', label: 'Control Key (vela_ctrl_…，可选)', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '查询 Design Plan 额度与余额',
                    description: '读取 Open Design 5 小时/7 天信用窗口与美元钱包余额',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: '支持 Open Design CLI 设备码一键授权，或直接粘贴 sk-amr-... / vela_ctrl_... Key',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const key = String(creds.runtimeKey || creds.controlKey || '').trim();
            if (!key) throw new Error('Open Design 账号缺少 runtimeKey (sk-amr-...)');
            const upstreamModel = String(req.upstreamModel || req.model || 'deepseek-v4.1-flash').replace(/^opendesign\//i, '').trim();
            const body = { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true };
            const cap = OPENDESIGN_OUTPUT_CAP[upstreamModel];
            if (cap) {
                if (typeof body.max_tokens === 'number' && body.max_tokens > cap) body.max_tokens = cap;
                if (typeof body.max_completion_tokens === 'number' && body.max_completion_tokens > cap) body.max_completion_tokens = cap;
            }
            const headers = {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
                'User-Agent': getOpenDesignUa(),
                ...(creds.workspaceId ? { 'X-Workspace-Id': String(creds.workspaceId) } : {}),
            };
            return {
                method: 'POST',
                url: `${OPENDESIGN_LINK_BASE}/chat/completions`,
                headers,
                body,
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyOpenDesignError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 10 * 60_000 : 60_000;
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            const key = String(creds.runtimeKey || creds.controlKey || '').trim();
            if (!key) return OPENDESIGN_DEFAULT_MODELS;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${OPENDESIGN_LINK_BASE}/models`,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${key}`,
                    'User-Agent': getOpenDesignUa(),
                    ...(creds.workspaceId ? { 'X-Workspace-Id': String(creds.workspaceId) } : {}),
                },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`Open Design 模型同步失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const out = list
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => {
                    const id = m.id.trim();
                    const meta = m.metadata || {};
                    const cap = OPENDESIGN_OUTPUT_CAP[id];
                    const rawOut = Number(meta.context_budget) || 65536;
                    const inMods = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
                    return {
                        modelId: id,
                        upstreamId: id,
                        displayName: String(m.name || id),
                        aliases: [`opendesign/${id}`],
                        capabilities: {
                            chat: true,
                            vision: inMods.includes('image'),
                            tools: true,
                            reasoning: meta.capability === 'advanced' || /deepseek|glm|kimi|mimo|claude/i.test(id),
                            protocols: ['chat', 'messages', 'responses'],
                            maxInputTokens: Number(meta.context_limit) || 200000,
                            maxOutputTokens: cap ? Math.min(rawOut, cap) : rawOut,
                        },
                    };
                });
            return out.length > 0 ? out : OPENDESIGN_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            if (activityId !== 'get_balance') return { ok: false, message: `未知活动: ${activityId}` };
            const creds = account.credentials || {};
            const controlKey = String(creds.controlKey || '').trim();
            if (!controlKey) {
                return {
                    ok: true,
                    message: 'Open Design API Key 模式（完整 5h/7d 额度需使用 CLI 设备码登录或提供 vela_ctrl_ 控制键）',
                    quotaUpdate: { remainKnown: false, planName: 'API Key 模式' },
                };
            }
            const headers = {
                Accept: 'application/json',
                Authorization: `Bearer ${controlKey}`,
                'User-Agent': getOpenDesignUa(),
                ...(creds.workspaceId ? { 'X-Workspace-Id': String(creds.workspaceId) } : {}),
            };
            let wsId = String(creds.workspaceId || '').trim();
            if (!wsId) {
                const wsRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${OPENDESIGN_CONTROL_BASE}/api/v1/workspaces/current`,
                    headers,
                    timeoutMs: 15_000,
                });
                if (wsRes.status < 200 || wsRes.status >= 300) {
                    return { ok: false, message: `读取 Open Design 工作区失败 (HTTP ${wsRes.status})` };
                }
                wsId = String(wsRes.data?.activeWorkspaceId || wsRes.data?.workspaceId || '').trim();
            }
            if (!wsId) return { ok: false, message: 'Open Design 账号无可用工作区' };
            const preRes = await transport.requestJson(account, {
                method: 'GET',
                url: `${OPENDESIGN_CONTROL_BASE}/api/v1/workspaces/${encodeURIComponent(wsId)}/billing/preflight`,
                headers,
                timeoutMs: 15_000,
            });
            if (preRes.status < 200 || preRes.status >= 300) {
                return { ok: false, message: `读取 Open Design Design Plan 额度失败 (HTTP ${preRes.status})` };
            }
            const d = preRes.data || {};
            const windows = Array.isArray(d.codingPlan?.windows) ? d.codingPlan.windows : [];
            const packages = [];
            const parts = [];
            let maxUsedPct = null;
            for (const w of windows) {
                const u = Number(w?.usedCredits);
                const l = Number(w?.limitCredits);
                if (!Number.isFinite(u) || !Number.isFinite(l) || l <= 0) continue;
                const pct = Math.min(100, Math.max(0, Math.round((u / l) * 100)));
                maxUsedPct = maxUsedPct == null ? pct : Math.max(maxUsedPct, pct);
                const secs = Number(w?.durationSeconds) || 0;
                const label = secs >= 86400 ? `${Math.round(secs / 86400)}天窗口` : (secs >= 3600 ? `${Math.round(secs / 3600)}小时窗口` : '周期窗口');
                const expMs = Date.parse(String(w?.resetsAt || '')) || null;
                parts.push(`${label} ${Math.max(0, l - u)}/${l}`);
                packages.push({ name: label, remain: Math.max(0, l - u), total: l, used: u, ...(expMs ? { expiryAt: expMs } : {}) });
            }
            const balUsd = Number(d.balanceUsd);
            if (Number.isFinite(balUsd)) parts.push(`钱包 $${balUsd.toFixed(2)}`);
            return {
                ok: true,
                message: `Open Design 正常 · ${parts.join(' · ') || 'Design Plan 就绪'}`,
                quotaUpdate: {
                    remainKnown: maxUsedPct != null || Number.isFinite(balUsd),
                    remain: maxUsedPct != null ? 100 - maxUsedPct : (Number.isFinite(balUsd) ? balUsd : null),
                    total: maxUsedPct != null ? 100 : null,
                    used: maxUsedPct != null ? maxUsedPct : null,
                    planName: d.codingPlan?.eligible === false ? 'Wallet' : 'Design Plan',
                    packages,
                    nearestExpiryAt: packages.find((p) => p.expiryAt)?.expiryAt ?? null,
                },
                ...(wsId !== creds.workspaceId ? { credentialPatch: { workspaceId: wsId } } : {}),
            };
        },
    };
}
