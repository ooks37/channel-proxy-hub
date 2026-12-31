// BAILU AI (白鹿 bailucode.com) first-class ZYAPI channel pod.
// Auth: API Key (sk-...) + optional 白鹿通行证 Portal Cookie (auto-fetches/creates sk- key, reads wallet quota & daily checkin).
// Upstream: Multi-protocol gateway at https://bailucode.com/openapi/v1
//           (OpenAI Chat /chat/completions, Anthropic Messages /messages, OpenAI Responses /responses, Embeddings /embeddings).

import { openAiChatToAnthropicBody, sanitizeNativeResponsesBody, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const BAILUCODE_DEFAULT_BASE_URL = 'https://bailucode.com/openapi/v1';
export const BAILUCODE_PORTAL_URL = 'https://bailucode.com/auth/';
export const BAILUCODE_KEYS_API = 'https://bailucode.com/api/api_keys';
export const BAILUCODE_AUTH_API = 'https://bailucode.com/api/auth';
export function getBailuUa() {
    return `magpie-bailucode/${getDynamicClientVersion('bailucode', '1.0.0')}`;
}

export const BAILUCODE_DEFAULT_MODELS = [
    ['claude-sonnet-4-6', 'Claude Sonnet 4.6 (白鹿)', true, true, 200000, 65536],
    ['claude-opus-4-6', 'Claude Opus 4.6 (白鹿)', true, true, 200000, 65536],
    ['gpt-5.2', 'GPT-5.2 (白鹿)', true, true, 262144, 65536],
    ['deepseek-v4', 'DeepSeek V4 (白鹿)', true, false, 262144, 65536],
    ['gemini-2.5-pro', 'Gemini 2.5 Pro (白鹿)', true, true, 1000000, 65536],
    ['glm-5', 'GLM-5 (白鹿)', true, false, 200000, 65536],
].map(([id, displayName, reasoning, vision, maxInputTokens, maxOutputTokens]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [`bailucode/${id}`],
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

export function normalizeBailuBaseUrl(raw) {
    let val = String(raw || '').trim();
    if (!val) return BAILUCODE_DEFAULT_BASE_URL;
    if (!/^https?:\/\//i.test(val)) val = `https://${val}`;
    val = val.replace(/\/+$/, '');
    if (/\/openapi\/v1$/i.test(val) || /\/v1$/i.test(val)) return val;
    if (/\/openapi$/i.test(val)) return `${val}/v1`;
    try {
        const u = new URL(val);
        if (u.pathname === '' || u.pathname === '/') return `${u.origin}/openapi/v1`;
    } catch {
        return BAILUCODE_DEFAULT_BASE_URL;
    }
    return val;
}

export function parseBailuCodeAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let apiKey = String(src.apiKey || src.api_key || '').trim();
    let cookieHeader = String(src.cookieHeader || src.cookie || '').trim();
    let baseUrl = String(src.baseUrl || src.endpoint || '').trim();
    let email = String(src.email || '').trim();

    for (const c of [src.sessionJson, src.session_json, src.token, src.apiKey]) {
        if (typeof c !== 'string' || !c.trim()) continue;
        const t = c.trim();
        if (t.startsWith('{')) {
            try {
                const p = JSON.parse(t);
                if (!apiKey) apiKey = String(p.apiKey || p.key || p.api_key || '').trim();
                if (!cookieHeader) cookieHeader = String(p.cookie || p.cookieHeader || '').trim();
                if (!baseUrl) baseUrl = String(p.baseUrl || p.baseURL || '').trim();
                if (!email) email = String(p.email || '').trim();
            } catch {}
        } else if (/^sk-/i.test(t) && !apiKey) {
            apiKey = t;
        } else if (t.includes('=') && t.includes(';') && !cookieHeader) {
            cookieHeader = t;
        }
    }
    return {
        hasCredential: Boolean(apiKey || cookieHeader),
        credentials: {
            ...(apiKey ? { apiKey } : {}),
            ...(cookieHeader ? { cookieHeader } : {}),
            ...(email ? { email } : {}),
            baseUrl: normalizeBailuBaseUrl(baseUrl),
        },
        email,
    };
}

function extractBalancedJson(html, marker) {
    const at = typeof html === 'string' ? html.indexOf(marker) : -1;
    if (at < 0) return null;
    const start = html.indexOf('{', at + marker.length - 1);
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < html.length; i++) {
        const ch = html[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(start, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

export function extractBailuWallet(html) {
    if (typeof html !== 'string') return null;
    const m = html.match(/<script\b[^>]*\bid=(["'])wl-boot-data\1[^>]*>([\s\S]*?)<\/script>/i);
    if (m) {
        try {
            const boot = JSON.parse(m[2].trim());
            if (boot?.state && typeof boot.state === 'object') {
                return {
                    wallet: boot.state,
                    tokensPerCredit: Number(boot.tokensPerCredit) > 0 ? Number(boot.tokensPerCredit) : 1000,
                };
            }
        } catch {}
    }
    const legacy = extractBalancedJson(html, 'var S = ');
    return legacy ? { wallet: legacy, tokensPerCredit: 1000 } : null;
}

async function ensureBailuApiKey(doRequest, creds) {
    if (creds.apiKey) return String(creds.apiKey).trim();
    const cookie = String(creds.cookieHeader || '').trim();
    if (!cookie) throw new Error('白鹿 BAILU 账号缺少 API Key (sk-...) 或通行证 Cookie');
    const res = await doRequest({
        method: 'POST',
        url: BAILUCODE_KEYS_API,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie, 'User-Agent': getBailuUa() },
        body: { action: 'get_keys' },
        timeoutMs: 18_000,
    });
    const keys = Array.isArray(res.data?.keys) ? res.data.keys : [];
    const usable = keys.find((k) => typeof k?.api_key_full === 'string' && k.api_key_full.startsWith('sk-') && (k.is_active === 1 || k.is_active === true));
    if (usable?.api_key_full) return usable.api_key_full;
    const createRes = await doRequest({
        method: 'POST',
        url: BAILUCODE_KEYS_API,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie, 'User-Agent': getBailuUa() },
        body: { action: 'create_key', key_name: 'zyapi' },
        timeoutMs: 18_000,
    });
    const created = createRes.data?.key?.api_key_full || createRes.data?.api_key_full || createRes.data?.keys?.[0]?.api_key_full;
    if (!created) throw new Error(`白鹿自动获取/创建 API Key 失败 (HTTP ${createRes.status})`);
    return String(created);
}

function classifyBailuError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /invalid.?api.?key|unauthorized|expired/.test(lower)) return 'token_expired';
    if (status === 429 || /quota|insufficient|credit|balance|额度不足|余额不足|rate.?limit/.test(lower)) return 'quota_limited';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createBailuCodeChannel(transport) {
    return {
        meta: {
            id: 'bailucode',
            name: '白鹿 BAILU',
            edition: '国内版',
            region: 'cn',
            description: '白鹿 Open Platform（bailucode.com）：单 Key 原生支持 OpenAI Chat / Anthropic Messages / Responses / Embeddings，配通行证 Cookie 可查额度与签到',
            defaultEndpoint: BAILUCODE_DEFAULT_BASE_URL,
            defaultMaxConcurrency: 4,
            defaultCheckinCron: '14 9 * * *',
            defaultModels: BAILUCODE_DEFAULT_MODELS,
            loginModes: [
                { id: 'token', label: '粘贴白鹿 API Key (sk-…) 与可选通行证 Cookie', description: '粘贴 bailucode.com API Key 直接推理；附加白鹿通行证 Cookie 可自动读取/创建 Key、查询通行证额度与签到' },
            ],
            authFields: [
                { key: 'apiKey', label: 'BAILU API Key (sk-…)', type: 'password', required: false },
                { key: 'cookieHeader', label: '白鹿通行证 Cookie（可选）', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '白鹿每日签到',
                    description: '使用白鹿通行证 Cookie 尝试领取每日编码签到额度',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询白鹿通行证额度',
                    description: '读取白鹿通行证 API 平台 Token 额度、积分与定向包余量',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                token: true,
                tokenHint: '粘贴白鹿 API Key (sk-...)，可选附带白鹿通行证 Cookie 以解锁余额查询与每日签到',
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const apiKey = await ensureBailuApiKey((o) => transport.requestJson(account, o), creds);
            const baseUrl = normalizeBailuBaseUrl(creds.baseUrl);
            const upstreamModel = String(req.upstreamModel || req.model || 'claude-sonnet-4-6').replace(/^bailucode\//i, '').trim();

            if (req.protocol === 'embeddings') {
                return {
                    method: 'POST',
                    url: `${baseUrl}/embeddings`,
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: { ...(req.rawBody || req.body || {}), model: upstreamModel },
                    upstreamProtocol: 'openai-chat',
                };
            }
            if (req.rawProtocol === 'anthropic') {
                const body = req.rawBody && typeof req.rawBody === 'object'
                    ? sanitizeThirdPartyAnthropicBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true })
                    : openAiChatToAnthropicBody({ ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true }, upstreamModel);
                return {
                    method: 'POST',
                    url: `${baseUrl}/messages`,
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${apiKey}`,
                        'x-api-key': apiKey,
                        'anthropic-version': '2023-06-01',
                    },
                    body,
                    upstreamProtocol: 'anthropic-messages',
                };
            }
            if (req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object') {
                return {
                    method: 'POST',
                    url: `${baseUrl}/responses`,
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: sanitizeNativeResponsesBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true }),
                    upstreamProtocol: 'openai-responses',
                };
            }
            return {
                method: 'POST',
                url: `${baseUrl}/chat/completions`,
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                body: { ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true },
                upstreamProtocol: 'openai-chat',
            };
        },

        classifyUpstreamError: classifyBailuError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 5 * 60_000 : 60_000;
        },

        async syncModels(account) {
            const creds = account.credentials || {};
            const apiKey = await ensureBailuApiKey((o) => transport.requestJson(account, o), creds).catch(() => '');
            if (!apiKey) return BAILUCODE_DEFAULT_MODELS;
            const baseUrl = normalizeBailuBaseUrl(creds.baseUrl);
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${baseUrl}/models`,
                headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`白鹿 BAILU 模型同步失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : [];
            const out = list
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => {
                    const id = m.id.trim();
                    return {
                        modelId: id,
                        upstreamId: id,
                        displayName: String(m.name || m.display_name || id),
                        aliases: [`bailucode/${id}`],
                        capabilities: {
                            chat: true,
                            vision: /claude|gpt-4|gpt-5|gemini|qwen.*vl|vision/i.test(id),
                            tools: true,
                            reasoning: /claude|o\d|gpt-5|deepseek|gemini-2\.5|glm-5|kimi/i.test(id),
                            protocols: ['chat', 'messages', 'responses'],
                            maxInputTokens: Number(m.context_length || m.context_window || m.max_context_tokens) || 262144,
                            maxOutputTokens: Number(m.max_output_tokens || m.max_tokens) || 65536,
                        },
                    };
                });
            return out.length > 0 ? out : BAILUCODE_DEFAULT_MODELS;
        },

        async executeActivity(account, activityId) {
            const creds = account.credentials || {};
            const cookie = String(creds.cookieHeader || '').trim();
            if (!cookie) {
                return {
                    ok: true,
                    skipped: true,
                    message: '白鹿通行证余额/签到需要配置门户 Cookie（纯 API Key 仅支持模型推理）',
                    ...(activityId === 'get_balance' ? { quotaUpdate: { remainKnown: false, planName: 'API Key 模式' } } : {}),
                };
            }
            if (activityId === 'checkin') {
                const res = await transport.requestJson(account, {
                    method: 'POST',
                    url: BAILUCODE_AUTH_API,
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie, 'User-Agent': getBailuUa() },
                    body: { action: 'claim_daily_checkin' },
                    timeoutMs: 15_000,
                });
                const msg = String(res.data?.message || res.data?.msg || '').trim();
                if (res.status >= 200 && res.status < 300 && res.data?.success) {
                    return { ok: true, message: `白鹿每日签到成功${msg ? `：${msg}` : ''}` };
                }
                if (/已签到|已领取|重复|already/i.test(msg)) {
                    return { ok: true, alreadyDone: true, message: `白鹿今日已签到${msg ? `（${msg}）` : ''}` };
                }
                if (/人机验证|captcha|cloudflare/i.test(msg) || res.status === 403) {
                    return { ok: true, skipped: true, message: `白鹿签到需人机验证，请在浏览器访问 ${BAILUCODE_PORTAL_URL} 完成签到` };
                }
                return { ok: false, message: `白鹿签到失败 (HTTP ${res.status}): ${msg || String(res.rawText || '').slice(0, 140)}` };
            }
            if (activityId === 'get_balance') {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: BAILUCODE_PORTAL_URL,
                    headers: {
                        Cookie: cookie,
                        'User-Agent': getBailuUa(),
                        Accept: 'text/html,application/xhtml+xml',
                        'Accept-Language': 'zh-CN,zh;q=0.9',
                    },
                    timeoutMs: 18_000,
                });
                if (res.status === 403) {
                    return { ok: false, message: '白鹿门户返回 HTTP 403（可能触发 Cloudflare 验证，请切换出口 IP 或直连）' };
                }
                if (res.status >= 300 && res.status < 400) {
                    return { ok: false, message: '白鹿通行证 Cookie 已过期，请重新粘贴' };
                }
                const parsed = extractBailuWallet(res.rawText || '');
                if (!parsed) {
                    return { ok: false, message: '未在白鹿门户页面解析到通行证额度数据（Cookie 可能失效）' };
                }
                const S = parsed.wallet;
                const used = Number(S?.api_used ?? S?.used_tokens ?? 0);
                const quota = Number(S?.api_quota ?? S?.quota_tokens ?? 0);
                const remain = quota > 0 ? Math.max(0, quota - used) : null;
                const packages = [];
                if (quota > 0) {
                    packages.push({ name: 'API 平台 Token 额度', remain, total: quota, used });
                }
                for (const pack of Array.isArray(S?.packs) ? S.packs : []) {
                    const tot = Number(pack?.q);
                    const u = Number(pack?.u);
                    if (Number.isFinite(tot) && tot > 0 && Number.isFinite(u)) {
                        packages.push({ name: `${pack?.id || '定向'} 定向包`, remain: Math.max(0, tot - u), total: tot, used: u });
                    }
                }
                let keyPatch = {};
                if (!creds.apiKey) {
                    const k = await ensureBailuApiKey((o) => transport.requestJson(account, o), creds).catch(() => '');
                    if (k) keyPatch = { apiKey: k };
                }
                return {
                    ok: true,
                    message: remain != null ? `白鹿通行证剩余 ${remain.toLocaleString('en-US')} / ${quota.toLocaleString('en-US')} Tokens` : '白鹿通行证会话正常',
                    quotaUpdate: {
                        remainKnown: remain != null,
                        remain,
                        total: quota > 0 ? quota : null,
                        used: quota > 0 ? used : null,
                        planName: String(S?.plan_name || '白鹿通行证'),
                        packages,
                    },
                    ...(keyPatch.apiKey ? { credentialPatch: keyPatch } : {}),
                };
            }
            return { ok: false, message: `未知活动: ${activityId}` };
        },
    };
}
