import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const KIMI_WORK_BASE = (process.env.KIMI_WORK_BASE || 'https://agent-gw.kimi.com/coding/v1').replace(/\/+$/, '');
export const KIMI_WORK_CONFIG_URL = 'https://www.kimi.com/apiv2/kimi.gateway.config.v1.ConfigService/DescribeKimiWorkConfig';
export const KIMI_WORK_MEMBER_URL = 'https://www.kimi.com/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats';
export const KIMI_WORK_REFRESH_URL = 'https://auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken';

export const KIMI_CODE_CLI_VERSION = '1.52.0';
export const KIMI_DAIMON_VERSION = '0.6.10';
export const KIMI_DESKTOP_VERSION = '3.2.20';
export const KIMI_AUTH_VERSION = '3.2.17';
export const KIMI_SPEED_HEADER = 'X-Kimi-Model-Speed';

export const KIMI_WORK_DEFAULT_MODELS = [
    { modelId: 'k3d1-agent', upstreamId: 'k3d1-agent', displayName: 'Kimi Work · K3.1 Pro', aliases: ['kimi-work/k3d1-agent', 'kimi-k3.1-pro'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 32768, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max', description: 'Complex tasks and professional work, all-around flagship (1M)' } },
    { modelId: 'k3d1-agent-fast', upstreamId: 'k3d1-agent-fast', displayName: 'Kimi Work · K3.1 Pro Fast', aliases: ['kimi-work/k3d1-agent-fast'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 32768, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max', credits: 'x2', description: 'K3.1 Pro Fast 极速路由（消耗 2x+ 额度）' } },
    { modelId: 'k3-agent', upstreamId: 'k3-agent', displayName: 'Kimi Work · K3 Agent', aliases: ['kimi-work/k3-agent', 'k3', 'k3-agent-ultra', 'k3-agent-swarm'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 32768, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max', description: 'Chat & Agent, flagship all-rounder (1M)' } },
    { modelId: 'k2d8-preview', upstreamId: 'k2d8-preview', displayName: 'Kimi Work · K2.8 Preview', aliases: ['kimi-work/k2d8-preview', 'k2d6-agent'], capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: 1000000, maxOutputTokens: 32768, reasoningEfforts: ['low', 'high', 'max'], defaultEffort: 'max', description: 'Well-rounded and efficient for everyday tasks (1M)' } },
];

export function getKimiDesktopVersion() {
    return getDynamicClientVersion('kimiWork', getDynamicClientVersion('kimiWorkDesktop', KIMI_DESKTOP_VERSION));
}

export function getKimiCodeCliVersion() {
    return getDynamicClientVersion('kimiCodeCli', KIMI_CODE_CLI_VERSION);
}

export function resolveKimiWorkDeviceId(account, creds = {}) {
    const explicit = String(creds.deviceId || account?.fingerprint?.deviceId || '').trim();
    if (explicit) return explicit;
    return crypto.createHash('sha256').update(`kimi-dev:${account?.id || creds.workToken || 'default'}`).digest('hex').slice(0, 32);
}

export function buildKimiWorkGatewayHeaders(deviceId = '', deviceName = '') {
    const cliVer = getKimiCodeCliVersion();
    const cleanAscii = (v, fb = 'DESKTOP-KIMI') => String(v ?? '').replace(/[^\x20-\x7e]/g, '').trim() || fb;
    return {
        'User-Agent': `kimi-code-cli/${cliVer}`,
        ...(deviceId ? { 'X-Msh-Device-Id': deviceId } : {}),
        'X-Msh-Device-Model': 'Windows 10.0.26100 x64',
        'X-Msh-Device-Name': cleanAscii(deviceName, 'DESKTOP-KIMI'),
        'X-Msh-Os-Version': '10.0.26100',
        'X-Msh-Platform': 'kimi-code-cli',
        'X-Msh-Version': cliVer,
        'X-Msh-Daimon-Version': KIMI_DAIMON_VERSION,
    };
}

export function buildKimiWebApiHeaders() {
    return {
        'User-Agent': `kimi-code-cli/${getKimiCodeCliVersion()}`,
        'x-msh-platform': 'windows',
        'x-msh-version': getKimiDesktopVersion(),
        'R-Timezone': 'Asia/Shanghai',
        'Connect-Protocol-Version': '1',
    };
}

export function buildKimiRefreshHeaders() {
    const ver = getKimiDesktopVersion();
    return {
        ...buildKimiWebApiHeaders(),
        'x-msh-version': ver,
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) kimi-desktop/${ver} Chrome/150.0.7871.250 Electron/43.7.3 Safari/537.36`,
        'X-Language': 'zh-CN',
    };
}

export function decodeJwtExpiryMs(token) {
    try {
        const part = String(token || '').split('.')[1];
        if (!part) return 0;
        const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        return Number(claims?.exp) > 0 ? Number(claims.exp) * 1000 : 0;
    } catch {
        return 0;
    }
}

export function parseKimiWorkSessionInput(input = {}) {
    let rawObj = {};
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('{')) {
            try {
                rawObj = JSON.parse(trimmed);
            } catch {
                rawObj = { workToken: trimmed };
            }
        } else {
            rawObj = { workToken: trimmed };
        }
    } else if (input && typeof input === 'object') {
        const jsonSrc = (typeof input.sessionJson === 'string' && input.sessionJson.trim())
            ? input.sessionJson.trim()
            : (typeof input.workToken === 'string' && input.workToken.trim().startsWith('{') ? input.workToken.trim() : '');
        if (jsonSrc) {
            const inner = parseKimiWorkSessionInput(jsonSrc);
            rawObj = { ...inner.credentials };
            for (const [k, v] of Object.entries(input)) {
                if (k === 'sessionJson') continue;
                if (k === 'workToken' && typeof v === 'string' && v.trim().startsWith('{')) continue;
                if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '')) {
                    rawObj[k] = v;
                }
            }
        } else {
            rawObj = { ...input };
        }
    }

    // Support direct paste of Kimi desktop daimon/config.json ({ credentials: { kimiCode: { apiKey }, kimiWeb: { accessToken, refreshToken, userId } } })
    const kimiCode = rawObj.credentials?.kimiCode || rawObj.kimiCode || {};
    const kimiWeb = rawObj.credentials?.kimiWeb || rawObj.kimiWeb || {};

    const workToken = String(
        rawObj.workToken || rawObj.work_token || kimiCode.apiKey || rawObj.apiKey || rawObj.accessToken || '',
    ).replace(/^bearer\s+/i, '').trim();
    const webAccessToken = String(
        rawObj.webAccessToken || rawObj.web_access_token || kimiWeb.accessToken || '',
    ).replace(/^bearer\s+/i, '').trim();
    const webRefreshToken = String(
        rawObj.webRefreshToken || rawObj.web_refresh_token || rawObj.refreshToken || kimiWeb.refreshToken || '',
    ).replace(/^bearer\s+/i, '').trim();
    const userId = String(rawObj.userId || rawObj.uid || kimiWeb.userId || '').trim();
    const deviceId = String(rawObj.deviceId || rawObj.device_id || '').trim();
    const webExpiresAt = Number(rawObj.webExpiresAt || rawObj.expiresAt) || decodeJwtExpiryMs(webAccessToken) || 0;

    const credentials = {
        ...(workToken ? { workToken } : {}),
        ...(webAccessToken ? { webAccessToken } : {}),
        ...(webRefreshToken ? { webRefreshToken } : {}),
        ...(userId ? { userId } : {}),
        ...(deviceId ? { deviceId } : {}),
        ...(webExpiresAt ? { webExpiresAt } : {}),
    };
    return { credentials, userId };
}

// ── Moonshot-flavored JSON Schema Sanitizer (prevents 400 on Zod $ref+type / anyOf+type / untyped enum) ──
const isPlainObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const MAP_KEYS = ['properties', '$defs', 'definitions', 'dependentSchemas', 'patternProperties'];
const SUB_KEYS = ['items', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf', 'prefixItems', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema'];

function eachSchemaNode(node, fn) {
    if (Array.isArray(node)) { for (const v of node) eachSchemaNode(v, fn); return; }
    if (!isPlainObj(node)) return;
    fn(node);
    for (const k of MAP_KEYS) if (isPlainObj(node[k])) for (const v of Object.values(node[k])) eachSchemaNode(v, fn);
    for (const k of SUB_KEYS) if (k in node) eachSchemaNode(node[k], fn);
}

function resolveRefTarget(root, ref) {
    if (typeof ref !== 'string' || (ref !== '#' && !ref.startsWith('#/'))) return undefined;
    let cur = root;
    for (let tok of ref.split('/').slice(1)) {
        tok = tok.replace(/~1/g, '/').replace(/~0/g, '~');
        try { tok = decodeURIComponent(tok); } catch { /* ignore */ }
        if (!isPlainObj(cur) && !Array.isArray(cur)) return undefined;
        if (!Object.hasOwn(cur, tok)) return undefined;
        cur = cur[tok];
    }
    return cur;
}

function inferEnumType(vals) {
    let t;
    let hasNull = false;
    for (const v of vals) {
        if (v === null) { hasNull = true; continue; }
        const vt = typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
        if (!['string', 'boolean', 'integer', 'number'].includes(vt)) return undefined;
        if (t === undefined || t === vt) t = vt;
        else if ((t === 'integer' && vt === 'number') || (t === 'number' && vt === 'integer')) t = 'number';
        else return undefined;
    }
    if (!t) return undefined;
    return hasNull ? [t, 'null'] : t;
}

export function sanitizeMoonshotToolsBody(body) {
    if (!isPlainObj(body) || !Array.isArray(body.tools) || body.tools.length === 0) return body;
    const cloned = structuredClone(body);
    for (const tool of cloned.tools) {
        const root = tool?.function?.parameters;
        if (!isPlainObj(root)) continue;
        eachSchemaNode(root, (s) => {
            if ('$ref' in s && 'type' in s) {
                const target = resolveRefTarget(root, s.$ref);
                if (isPlainObj(target) && !JSON.stringify(target).includes('"$ref"')) {
                    const own = { ...s };
                    delete own.$ref;
                    for (const k of Object.keys(s)) delete s[k];
                    Object.assign(s, structuredClone(target), own);
                } else {
                    delete s.type;
                }
            }
            if (Array.isArray(s.anyOf) && 'type' in s) delete s.type;
        });
        eachSchemaNode(root, (s) => {
            if ('type' in s) return;
            if (Array.isArray(s.enum) || 'const' in s) {
                const t = inferEnumType(Array.isArray(s.enum) ? s.enum : [s.const]);
                if (t !== undefined) s.type = t;
            }
        });
    }
    return cloned;
}

export function isKimiSpentQuotaBody(body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    return /resource_exhausted|usage limit|billing cycle|insufficient balance|quota/i.test(text);
}

export function classifyKimiWorkUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const low = text.toLowerCase();
    if (status === 401 || /invalid_authentication|unauthorized|token.*expired/i.test(low)) return 'token_expired';
    if (status === 529) return 'concurrency_limited';
    if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|违规|敏感/i.test(low)) return 'content_blocked';
    if (status === 402 || (status === 403 && !isContextLengthError(status, low) && isKimiSpentQuotaBody(text))) return 'quota_limited';
    if (status === 403) return 'token_expired';
    if (status === 429 || (!isContextLengthError(status, low) && /rate.?limit|too many requests/i.test(low))) return 'quota_limited';
    if (!isContextLengthError(status, low) && isKimiSpentQuotaBody(text)) return 'quota_limited';
    if (status === 404 || /model.?not.?found/i.test(low)) return 'fatal';
    if (status >= 500 || status === 408 || status === 0) return 'transient';
    return 'fatal';
}

export function getKimiWorkCooldownMs(status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body || '');
    const retryAfter = Number(headers?.['retry-after'] || headers?.['Retry-After'] || 0);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        return Math.min(30 * 60_000, Math.max(5_000, Math.round(retryAfter * 1000)));
    }
    const cls = classifyKimiWorkUpstreamError(status, body);
    if (cls === 'quota_limited') {
        return (status === 402 || isKimiSpentQuotaBody(text)) ? 30 * 60_000 : 90_000;
    }
    if (cls === 'token_expired') return 5 * 60_000;
    if (cls === 'transient') return 20_000;
    return 15_000;
}

export function parseKimiWorkConfigModels(payload = {}) {
    const pick = (o, a, b) => (isPlainObj(o) ? (o[a] ?? o[b]) : undefined);
    const list = [
        ...(Array.isArray(pick(payload, 'models', 'models')) ? pick(payload, 'models', 'models') : []),
        ...(Array.isArray(pick(payload, 'moreModels', 'more_models')) ? pick(payload, 'moreModels', 'more_models') : []),
    ];
    const out = [];
    const seen = new Set();
    for (const m of list) {
        const rp = pick(m, 'requestParams', 'request_params');
        const display = pick(m, 'display', 'display');
        const daimon = pick(m, 'daimonModelConfig', 'daimon_model_config');
        const id = String(pick(rp, 'modelId', 'model_id') || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const displayName = String(pick(display, 'displayName', 'display_name') || id).trim();
        const desc = String(pick(display, 'description', 'description') || '').trim();
        const capList = Array.isArray(daimon?.capabilities) ? daimon.capabilities.map((x) => String(x).toLowerCase()) : [];
        const maxIn = Number(daimon?.maxContextSize ?? rp?.contextLength ?? 1000000);
        const maxOut = Number(rp?.maxTokens ?? 32768);
        const efforts = Array.isArray(daimon?.supportEfforts) && daimon.supportEfforts.length > 0
            ? daimon.supportEfforts.map((x) => String(x).toLowerCase())
            : undefined;
        const defaultEffort = typeof daimon?.defaultEffort === 'string' && daimon.defaultEffort.trim()
            ? daimon.defaultEffort.trim().toLowerCase()
            : undefined;
        const legacyIds = Array.isArray(pick(m, 'legacyIds', 'legacy_ids'))
            ? pick(m, 'legacyIds', 'legacy_ids').map((x) => String(x || '').trim()).filter((x) => x && x !== id)
            : [];
        const baseCaps = {
            chat: true,
            vision: capList.length ? capList.some((c) => c.includes('image') || c.includes('vision')) : true,
            reasoning: capList.length ? capList.some((c) => c.includes('think') || c.includes('reason')) : true,
            tools: true,
            ...(Number.isFinite(maxIn) && maxIn > 0 ? { maxInputTokens: maxIn } : {}),
            ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
            ...(efforts ? { reasoningEfforts: efforts } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
            ...(desc ? { description: desc } : {}),
            syncedAt: Date.now(),
        };
        out.push({
            modelId: id,
            upstreamId: id,
            displayName: `Kimi Work · ${displayName}`,
            aliases: Array.from(new Set([`kimi-work/${id}`, ...legacyIds])),
            capabilities: baseCaps,
        });
        const speeds = pick(m, 'speedOptions', 'speed_options');
        if (Array.isArray(speeds) && speeds.some((x) => pick(x, 'speedValue', 'speed_value') === 'fast' && x.available !== false)) {
            const fastId = `${id}-fast`;
            if (!seen.has(fastId)) {
                seen.add(fastId);
                out.push({
                    modelId: fastId,
                    upstreamId: fastId,
                    displayName: `Kimi Work · ${displayName} Fast`,
                    aliases: [`kimi-work/${fastId}`],
                    capabilities: { ...baseCaps, credits: 'x2', description: `${displayName} Fast 极速路由（消耗 2x+ 额度）` },
                });
            }
        }
    }
    return out;
}

export function createKimiWorkChannel(transport) {
    return {
        meta: {
            id: 'kimi-work',
            name: 'Kimi Work',
            shortName: 'Kimi Work',
            region: 'cn',
            badge: 'agent-gw.kimi.com',
            description: '月之暗面 Kimi 桌面办公版独立专区：kimi-code-cli/0.36.0 + X-Msh-* 桌面设备伪装、Moonshot JSON Schema 工具自动兼容清洗、Fast 极速路由头、403 用尽转限流容错与月度共享额度监控',
            defaultEndpoint: KIMI_WORK_BASE,
            defaultMaxConcurrency: 1,
            defaultCheckinCron: '40 9 * * *',
            defaultClaimCron: '45 9 * * *',
            loginModes: [
                { id: 'token', label: '导入 Kimi 桌面 config.json 或 Work Token', description: '粘贴本机 Kimi Desktop daimon/config.json 内容（自动提取 Work Key + 会员续期票据）或直接填写 Work Token' },
            ],
            authFields: [
                { key: 'sessionJson', label: 'Kimi 桌面 daimon/config.json 或 Work Token', type: 'textarea', required: true },
                { key: 'webRefreshToken', label: 'Kimi Web RefreshToken（可选，用于自动续期额度查询）', type: 'password', required: false },
                { key: 'deviceId', label: 'X-Msh-Device-Id（可选，来自桌面端 device_id）', type: 'text', required: false },
            ],
            activities: [
                { id: 'get_balance', name: 'Kimi 会员月度共享额度与网关探活', description: '调用 MembershipService/GetSubscriptionStats 查询月度共享使用率及 Code 占比，并校验 agent-gw 通道', category: 'quota', supportsBatch: true },
            ],
            defaultModels: KIMI_WORK_DEFAULT_MODELS,
        },

        prepareChatRequest(account, req) {
            const { credentials: creds } = parseKimiWorkSessionInput(account.credentials || {});
            if (!creds.workToken) {
                throw new Error('Kimi Work 账号缺少 Work Token，请粘贴 Kimi 桌面 config.json 或 Work Key');
            }
            let targetModel = String(req.upstreamModel || req.model || 'k3d1-agent').trim();
            if (targetModel.toLowerCase().startsWith('kimi-work/')) targetModel = targetModel.slice('kimi-work/'.length);
            const rawBody = { ...(req.body || {}) };
            let useFast = false;
            if (targetModel.endsWith('-fast')) {
                targetModel = targetModel.slice(0, -5);
                useFast = true;
            }
            if (rawBody.service_tier === 'priority' || rawBody.service_tier === 'fast') {
                delete rawBody.service_tier;
                useFast = true;
            }
            rawBody.model = targetModel;
            if (rawBody.max_tokens === undefined && rawBody.max_completion_tokens !== undefined) {
                rawBody.max_tokens = rawBody.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'metadata', 'prompt_cache_key', 'output_config', 'context_management', 'thinking']) {
                delete rawBody[drop];
            }
            if (rawBody.reasoning && typeof rawBody.reasoning === 'object') {
                if (rawBody.reasoning_effort === undefined && typeof rawBody.reasoning.effort === 'string' && rawBody.reasoning.effort.trim()) {
                    rawBody.reasoning_effort = rawBody.reasoning.effort.trim();
                }
                delete rawBody.reasoning;
            }
            if (typeof rawBody.reasoning_effort === 'string') {
                const eff = rawBody.reasoning_effort.trim().toLowerCase();
                if (!eff || eff === 'auto' || eff === 'default') {
                    delete rawBody.reasoning_effort;
                }
                else if (eff === 'none' || eff === 'off' || eff === 'disabled' || eff === 'minimal' || eff === 'low') {
                    rawBody.reasoning_effort = 'low';
                }
                else if (eff === 'medium' || eff === 'high') {
                    rawBody.reasoning_effort = 'high';
                }
                else if (eff === 'xhigh' || eff === 'max') {
                    rawBody.reasoning_effort = 'max';
                }
            }
            if (rawBody.temperature !== undefined) {
                rawBody.temperature = 1;
                delete rawBody.top_p;
            }
            if (Array.isArray(rawBody.messages)) {
                const roleFixed = rawBody.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                rawBody.messages = sanitizeToolHistory(roleFixed).messages;
            }
            const cleanBody = sanitizeMoonshotToolsBody(rawBody);
            const deviceId = resolveKimiWorkDeviceId(account, creds);
            const deviceName = String(account?.fingerprint?.deviceName || '').trim();
            const headers = {
                'Content-Type': 'application/json',
                Accept: req.stream ? 'text/event-stream' : 'application/json',
                Authorization: `Bearer ${creds.workToken}`,
                ...buildKimiWorkGatewayHeaders(deviceId, deviceName),
                ...(useFast ? { [KIMI_SPEED_HEADER]: 'fast' } : {}),
            };
            return {
                url: `${KIMI_WORK_BASE}/chat/completions`,
                method: 'POST',
                headers,
                body: cleanBody,
                upstreamProtocol: 'openai-chat',
                disguiseReport: `KimiWork kimi-code-cli/${getKimiCodeCliVersion()} (daimon=${KIMI_DAIMON_VERSION}${useFast ? ', speed=fast' : ''}, model=${targetModel})`,
            };
        },

        classifyUpstreamError(status, body) {
            return classifyKimiWorkUpstreamError(status, body);
        },

        getUpstreamCooldownMs(status, body, headers) {
            return getKimiWorkCooldownMs(status, body, headers);
        },

        async refreshCredentials(account) {
            const { credentials: creds } = parseKimiWorkSessionInput(account.credentials || {});
            if (!creds.webRefreshToken) {
                return null;
            }
            const res = await transport.requestJson(account, {
                method: 'POST',
                url: KIMI_WORK_REFRESH_URL,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    ...buildKimiRefreshHeaders(),
                },
                body: { refresh_token: creds.webRefreshToken },
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`Kimi 会员票据续期失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 160)}`);
            }
            const access = String(res.data?.access_token ?? res.data?.accessToken ?? '').trim();
            const refresh = String(res.data?.refresh_token ?? res.data?.refreshToken ?? creds.webRefreshToken).trim();
            if (!access) throw new Error('Kimi 续期响应缺少 access_token');
            const webExpiresAt = decodeJwtExpiryMs(access) || (Date.now() + 30 * 60_000);
            return {
                credentials: {
                    ...account.credentials,
                    webAccessToken: access,
                    webRefreshToken: refresh,
                    webExpiresAt,
                    refreshedAt: Date.now(),
                },
                expiresAt: webExpiresAt,
            };
        },

        async syncModels(account) {
            const { credentials: creds } = parseKimiWorkSessionInput(account.credentials || {});
            const tasks = [
                transport.requestJson(account, {
                    method: 'POST',
                    url: KIMI_WORK_CONFIG_URL,
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                        ...(creds.webAccessToken ? { Authorization: `Bearer ${creds.webAccessToken}` } : {}),
                        ...buildKimiWebApiHeaders(),
                    },
                    body: {},
                    timeoutMs: 15_000,
                }).catch(() => null),
            ];
            if (creds.workToken) {
                tasks.push(
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${KIMI_WORK_BASE}/models`,
                        headers: {
                            Accept: 'application/json',
                            Authorization: `Bearer ${creds.workToken}`,
                            ...buildKimiWorkGatewayHeaders(resolveKimiWorkDeviceId(account, creds), account?.fingerprint?.deviceName || ''),
                        },
                        timeoutMs: 15_000,
                    }).catch(() => null),
                );
            }
            const [cfgRes, gwRes] = await Promise.all(tasks);
            const out = [];
            const seen = new Set();
            if (cfgRes && cfgRes.status >= 200 && cfgRes.status < 300) {
                for (const m of parseKimiWorkConfigModels(cfgRes.data)) {
                    if (!seen.has(m.modelId)) { seen.add(m.modelId); out.push(m); }
                }
            }
            if (gwRes && gwRes.status >= 200 && gwRes.status < 300 && Array.isArray(gwRes.data?.data)) {
                for (const m of gwRes.data.data) {
                    const id = String(m?.id || '').trim();
                    if (!id || seen.has(id)) continue;
                    seen.add(id);
                    out.push({
                        modelId: id,
                        upstreamId: id,
                        displayName: `Kimi Work · ${m.display_name || id}`,
                        aliases: [`kimi-work/${id}`],
                        capabilities: { chat: true, vision: true, reasoning: true, tools: true, maxInputTokens: Number(m?.context_length) || 1000000, maxOutputTokens: 32768, syncedAt: Date.now() },
                    });
                }
            }
            return out.length > 0 ? out : KIMI_WORK_DEFAULT_MODELS;
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance') {
                return { success: false, message: `Kimi Work 不支持动作: ${activityId}` };
            }
            const { credentials: creds } = parseKimiWorkSessionInput(account.credentials || {});
            let webAccessToken = creds.webAccessToken || '';
            const needsRefresh = Boolean(
                creds.webRefreshToken && (!webAccessToken || (creds.webExpiresAt && creds.webExpiresAt - Date.now() < 60_000)),
            );
            const tryRefreshWebToken = async () => {
                if (!creds.webRefreshToken) return '';
                try {
                    const r = await transport.requestJson(account, {
                        method: 'POST',
                        url: KIMI_WORK_REFRESH_URL,
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            ...buildKimiRefreshHeaders(),
                        },
                        body: { refresh_token: creds.webRefreshToken },
                        timeoutMs: 15_000,
                    });
                    if (r.status >= 200 && r.status < 300) {
                        const tok = String(r.data?.access_token ?? r.data?.accessToken ?? '').trim();
                        if (tok) return tok;
                    }
                } catch {}
                return '';
            };
            if (needsRefresh) {
                const fresh = await tryRefreshWebToken();
                if (fresh) webAccessToken = fresh;
            }
            const fetchMember = (tok) => transport.requestJson(account, {
                method: 'POST',
                url: KIMI_WORK_MEMBER_URL,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: `Bearer ${tok}`,
                    ...buildKimiWebApiHeaders(),
                },
                body: {},
                timeoutMs: 15_000,
            }).catch((err) => ({ status: 0, error: err?.message }));

            let [gwRes, subRes] = await Promise.all([
                creds.workToken
                    ? transport.requestJson(account, {
                        method: 'GET',
                        url: `${KIMI_WORK_BASE}/models`,
                        headers: {
                            Accept: 'application/json',
                            Authorization: `Bearer ${creds.workToken}`,
                            ...buildKimiWorkGatewayHeaders(resolveKimiWorkDeviceId(account, creds), account?.fingerprint?.deviceName || ''),
                        },
                        timeoutMs: 15_000,
                    }).catch((err) => ({ status: 0, error: err?.message }))
                    : Promise.resolve(null),
                webAccessToken ? fetchMember(webAccessToken) : Promise.resolve(null),
            ]);
            if (subRes && subRes.status === 401 && creds.webRefreshToken && !needsRefresh) {
                const fresh = await tryRefreshWebToken();
                if (fresh) {
                    webAccessToken = fresh;
                    subRes = await fetchMember(fresh);
                }
            }

            const gwOk = Boolean(gwRes && gwRes.status >= 200 && gwRes.status < 300);
            const subOk = Boolean(subRes && subRes.status >= 200 && subRes.status < 300);
            if (!gwOk && !subOk) {
                return {
                    success: false,
                    message: `Kimi Work 探活失败：网关 HTTP ${gwRes?.status ?? '-'}，会员接口 HTTP ${subRes?.status ?? '-'}`,
                };
            }
            const bal = subOk ? (subRes.data?.subscriptionBalance ?? subRes.data?.subscription_balance) : null;
            const usedRatio = bal ? Number(bal.amountUsedRatio ?? bal.amount_used_ratio ?? 0) : NaN;
            const codeRatio = bal ? Number(bal.kimiCodeUsedRatio ?? bal.kimi_code_used_ratio) : NaN;
            const remainPct = Number.isFinite(usedRatio) ? Math.max(0, Math.round((1 - usedRatio) * 10000) / 100) : null;
            const usedPct = Number.isFinite(usedRatio) ? Math.min(100, Math.round(usedRatio * 10000) / 100) : null;
            const modelsCount = gwOk && Array.isArray(gwRes.data?.data) ? gwRes.data.data.length : 0;

            return {
                success: true,
                message: `Kimi Work 通道正常${usedPct !== null ? ` · 本月共享额度已用 ${usedPct}%（剩 ${remainPct}%）` : ''}${Number.isFinite(codeRatio) ? ` · Code 占 ${Math.round(codeRatio * 10000) / 100}%` : ''}${gwOk ? ` · 网关 ${modelsCount} 模型就绪` : ''}`,
                rewardSummary: remainPct !== null ? `剩 ${remainPct}%` : `${modelsCount} 模型就绪`,
                quotaUpdate: remainPct !== null
                    ? { remainKnown: true, remain: remainPct, remainCredits: remainPct, total: 100, used: usedPct, planName: 'Kimi 月度共享额度', updatedAt: Date.now() }
                    : { remainKnown: false, planName: 'Kimi Work', updatedAt: Date.now() },
                data: { modelsCount, subscriptionBalance: bal },
            };
        },
    };
}
