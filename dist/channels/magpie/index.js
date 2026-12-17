// Magpie (https://usemagpie.ai) local-gateway first-class ZYAPI channel pod.
//
// Magpie runs a local LLM gateway (default http://127.0.0.1:3425) fronting every
// subscription / API key / routing group configured inside magpie behind one
// OpenAI Chat, OpenAI Responses, Anthropic Messages and Gemini surface. This pod
// treats that gateway as a provider: it speaks all three hub protocols natively
// (Path C passthrough when client protocol matches, Path B translation otherwise),
// syncs the live model catalog from GET /v1/models and reports subscription
// windows / balances from GET /v1/magpie/quotas + /v1/magpie/accounts.

import { openAiChatToAnthropicBody, sanitizeNativeResponsesBody, sanitizeThirdPartyAnthropicBeta } from '../../core/protocol/canonical.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { openAiChatToResponsesBody } from '../codex/body.js';
import {
    MAGPIE_DEFAULT_BASE_URL,
    MAGPIE_DEFAULT_PORT,
    MAGPIE_ACCOUNT_HEADER,
    MAGPIE_LIMIT_RESET_HEADER,
    MAGPIE_PROTOCOL_VALUES,
    MAGPIE_SESSION_HEADER,
    assertSafeMagpieBaseUrl,
    buildMagpieModelAliases,
    isLoopbackHostname,
    normalizeMagpieBaseUrl,
    resolveMagpieDefaultBaseUrl,
    resolveMagpiePort,
    resolveMagpieProtocol,
} from './config.js';

export {
    MAGPIE_DEFAULT_BASE_URL,
    MAGPIE_DEFAULT_PORT,
    MAGPIE_ACCOUNT_HEADER,
    MAGPIE_LIMIT_RESET_HEADER,
    MAGPIE_PROTOCOL_VALUES,
    MAGPIE_SESSION_HEADER,
    assertSafeMagpieBaseUrl,
    buildMagpieImportLink,
    buildMagpieModelAliases,
    buildMagpieProviderPluginSource,
    isLoopbackHostname,
    magpiePluginPackageJson,
    normalizeMagpieBaseUrl,
    resolveMagpieDefaultBaseUrl,
    resolveMagpiePort,
    resolveMagpieProtocol,
} from './config.js';

export const MAGPIE_DEFAULT_MODELS = [];

function isTestAllowLocal(env = process.env) {
    return Boolean(env?.VITEST || env?.NODE_ENV === 'test' || env?.ALLOW_LOCAL_UPSTREAM === 'true');
}

/**
 * Validate + normalize Magpie account credentials from manual input, JSON paste,
 * remote login token form, PATCH updates and portable import bundles.
 */
export function parseMagpieCredentialsInput(rawInput, env = process.env) {
    let raw = rawInput;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) {
            raw = {};
        }
        else if (s.startsWith('{')) {
            try {
                raw = JSON.parse(s);
            }
            catch {
                throw new Error('Magpie 凭据 JSON 格式无效');
            }
        }
        else if (/^https?:\/\//i.test(s)) {
            raw = { baseUrl: s };
        }
        else {
            raw = { apiKey: s };
        }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Magpie 凭据格式无效');
    }
    const pickStr = (...keys) => {
        for (const k of keys) {
            const v = raw[k];
            if (typeof v === 'string' && v.trim())
                return v.trim();
        }
        return '';
    };
    const rawBase = pickStr('baseUrl', 'endpoint', 'url', 'gatewayUrl', 'gateway_url', 'base_url') || resolveMagpieDefaultBaseUrl(env);
    let baseUrl;
    try {
        baseUrl = normalizeMagpieBaseUrl(rawBase, env);
    }
    catch (err) {
        throw new Error(err?.message || 'Magpie 网关地址无效');
    }
    const u = new URL(baseUrl);
    const loopback = isLoopbackHostname(u.hostname);
    if (loopback) {
        const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        // In production only the configured magpie gateway port is permitted on
        // loopback; tests / explicit ALLOW_LOCAL_UPSTREAM may use mock ports.
        if (!isTestAllowLocal(env) && port !== resolveMagpiePort(undefined, env)) {
            throw new Error(`本机 Magpie 网关仅允许端口 ${resolveMagpiePort(undefined, env)}（收到 ${port}）；如网关端口不同请设置 MAGPIE_GATEWAY_PORT=${port}`);
        }
    }
    else {
        if (u.protocol !== 'https:') {
            throw new Error('非本机 Magpie 网关必须使用 https');
        }
    }
    const rawApiKey = pickStr('apiKey', 'key', 'token', 'accessKey', 'authorization').replace(/^Bearer\s+/i, '').trim();
    let apiKey = rawApiKey;
    const appId = pickStr('appId', 'app_id', 'agent', 'caller', 'clientId');
    if (appId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(appId)) {
        throw new Error('Magpie appId 仅支持字母、数字、点、下划线、连字符（最长 63 字符）');
    }
    if (!apiKey && appId) {
        apiKey = `magpie-${appId}`;
    }
    else if (appId && loopback && apiKey === 'magpie-zyapi') {
        // Keep the stored key in sync with the caller's chosen appId (local gateway
        // accepts any key; these names only drive magpie's Usage attribution).
        apiKey = `magpie-${appId}`;
    }
    if (!apiKey && loopback) {
        // The local gateway accepts any key on this machine; name our calls so
        // magpie's Usage page counts them under ZYAPI.
        apiKey = 'magpie-zyapi';
    }
    if (!apiKey && !loopback) {
        throw new Error('非本机 Magpie 网关必须填写网关 Key（在 Magpie 设置 → 网络共享 中创建）');
    }
    const rawPin = pickStr('pin', 'accountPin', 'account');
    const pin = rawPin || undefined;
    if (pin && !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[^/\s]+$/.test(pin)) {
        throw new Error('Magpie pin 格式应为 <provider>/<account-id>（来自 /v1/magpie/accounts）');
    }
    let upstreamProtocol = pickStr('upstreamProtocol', 'protocol').toLowerCase() || 'auto';
    if (!MAGPIE_PROTOCOL_VALUES.includes(upstreamProtocol)) {
        upstreamProtocol = 'auto';
    }
    const session = pickStr('session', 'magpieSession', 'sessionId');
    const credentials = {
        baseUrl,
        apiKey,
        upstreamProtocol,
        ...(appId ? { appId } : {}),
        ...(pin ? { pin } : {}),
        ...(session ? { session } : {}),
    };
    return { credentials, baseUrl, loopback, hasApiKey: Boolean(apiKey) };
}

function magpieBearer(creds) {
    const key = String(creds?.apiKey || '').trim().replace(/^Bearer\s+/i, '');
    const appId = String(creds?.appId || '').trim();
    if (appId && (!key || key === 'magpie-zyapi')) {
        return `magpie-${appId}`;
    }
    return key || (appId ? `magpie-${appId}` : 'magpie-zyapi');
}

export function buildMagpieHeaders(creds, protocol, clientHeaders = {}) {
    const baseUrl = normalizeMagpieBaseUrl(creds?.baseUrl);
    const bearer = magpieBearer(creds);
    const headers = {
        'Content-Type': 'application/json',
        Accept: protocol === 'anthropic-messages' || protocol === 'openai-responses' ? 'text/event-stream, application/json' : 'application/json',
        'User-Agent': 'ZYAPI/1.0 (magpie)',
    };
    headers.Authorization = `Bearer ${bearer}`;
    if (protocol === 'anthropic-messages') {
        headers['x-api-key'] = bearer;
        headers['anthropic-version'] = '2023-06-01';
        const beta = sanitizeThirdPartyAnthropicBeta(clientHeaders?.['anthropic-beta']);
        if (beta)
            headers['anthropic-beta'] = beta;
    }
    const session = String(clientHeaders?.['x-magpie-session'] || clientHeaders?.['x-session-id'] || clientHeaders?.['x-claude-code-session-id'] || clientHeaders?.['x-codex-session-id'] || clientHeaders?.['x-session-affinity'] || creds?.session || '').trim();
    if (session)
        headers[MAGPIE_SESSION_HEADER] = session.slice(0, 200);
    const pin = String(creds?.pin || clientHeaders?.['x-magpie-account'] || '').trim();
    if (pin)
        headers[MAGPIE_ACCOUNT_HEADER] = pin;
    return headers;
}

export function buildMagpieUrl(baseUrl, protocol = 'openai-chat', isImageReq = false, imageEdit = false) {
    const root = normalizeMagpieBaseUrl(baseUrl);
    if (isImageReq) {
        return `${root}/v1/images/${imageEdit ? 'edits' : 'generations'}`;
    }
    if (protocol === 'anthropic-messages')
        return `${root}/v1/messages`;
    if (protocol === 'openai-responses')
        return `${root}/v1/responses`;
    return `${root}/v1/chat/completions`;
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default')
        return '';
    if (s === 'none' || s === 'off' || s === 'disabled')
        return 'none';
    if (s === 'max')
        return 'high';
    if (s === 'minimal' || s === 'low' || s === 'medium' || s === 'high' || s === 'xhigh')
        return s;
    return s;
}

function applyAnthropicEffortToNative(anthBody, req) {
    if (!req.applyReasoningOverrideToRaw || !anthBody || typeof anthBody !== 'object')
        return anthBody;
    const effRaw = req.body?.reasoning_effort;
    const sEff = typeof effRaw === 'string' ? effRaw.trim().toLowerCase() : '';
    if (!sEff)
        return anthBody;
    if (sEff === 'none' || sEff === 'off' || sEff === 'disabled') {
        anthBody.thinking = { type: 'disabled' };
        return anthBody;
    }
    const budgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32768, max: 32768 };
    const budget = budgetMap[sEff] ?? 10240;
    anthBody.thinking = { type: 'enabled', budget_tokens: budget };
    delete anthBody.temperature;
    delete anthBody.top_p;
    delete anthBody.top_k;
    if (anthBody.tool_choice && typeof anthBody.tool_choice === 'object' && (anthBody.tool_choice.type === 'any' || anthBody.tool_choice.type === 'tool')) {
        anthBody.tool_choice = { type: 'auto' };
    }
    const curMax = Number(anthBody.max_tokens ?? 0);
    if (!Number.isFinite(curMax) || curMax <= budget) {
        anthBody.max_tokens = budget + 4096;
    }
    return anthBody;
}

export function prepareMagpieRequest(account, req) {
    const creds = account?.credentials || {};
    const baseUrl = normalizeMagpieBaseUrl(creds.baseUrl || creds.endpoint || MAGPIE_DEFAULT_BASE_URL);
    const loopback = isLoopbackHostname(new URL(baseUrl).hostname);
    const isImageReq = req.protocol === 'images' || req.protocol === 'images-edits';
    const model = String(req.upstreamModel || req.model || req.body?.model || '').trim().replace(/^magpie\//i, '');
    const upstreamProto = resolveMagpieProtocol(model, creds.upstreamProtocol, req.rawProtocol);
    const headers = buildMagpieHeaders(creds, isImageReq ? 'openai-chat' : upstreamProto, req.clientHeaders);
    // A local gateway is always reached directly on loopback — never through a
    // remote proxy (which would break SSRF loopback locality and add latency).
    const transportAccount = loopback
        ? { ...account, proxyMode: 'direct', proxyId: null }
        : undefined;

    if (isImageReq) {
        const body = { ...(req.body && typeof req.body === 'object' ? req.body : {}), model };
        delete body.stream;
        return {
            url: buildMagpieUrl(baseUrl, 'openai-chat', true, req.protocol === 'images-edits'),
            method: 'POST',
            headers,
            body,
            disguiseReport: `Magpie 本地网关 [Images → ${model}]`,
            upstreamProtocol: 'openai-chat',
            ...(transportAccount ? { transportAccount } : {}),
        };
    }

    if (upstreamProto === 'anthropic-messages') {
        const useNative = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
        let anthBody = useNative
            ? { ...req.rawBody, model, stream: Boolean(req.stream) }
            : { ...openAiChatToAnthropicBody({ ...req.body, model }, model), stream: Boolean(req.stream) };
        if (useNative)
            applyAnthropicEffortToNative(anthBody, req);
        return {
            url: buildMagpieUrl(baseUrl, 'anthropic-messages'),
            method: 'POST',
            headers,
            body: anthBody,
            disguiseReport: `Magpie 本地网关 [Anthropic Messages${useNative ? ' 原生透传' : ''} → ${model}]`,
            upstreamProtocol: 'anthropic-messages',
            ...(transportAccount ? { transportAccount } : {}),
        };
    }

    if (upstreamProto === 'openai-responses') {
        const useNative = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
        let respBody;
        if (useNative) {
            respBody = sanitizeNativeResponsesBody(req.rawBody, {
                allowNativeCompactionTrigger: false,
                stripPreviousResponseId: Boolean(req.isFailoverAttempt || !req.stickyHit),
            });
            respBody.model = model;
            respBody.stream = Boolean(req.stream);
            if (req.applyReasoningOverrideToRaw) {
                const normEff = normalizeOpenAiReasoningEffort(req.body?.reasoning_effort);
                if (normEff === 'none') {
                    delete respBody.reasoning;
                }
                else if (normEff) {
                    respBody.reasoning = { ...(typeof respBody.reasoning === 'object' && respBody.reasoning ? respBody.reasoning : {}), effort: normEff };
                }
            }
        }
        else {
            respBody = openAiChatToResponsesBody(req.body, model, req.stream);
        }
        return {
            url: buildMagpieUrl(baseUrl, 'openai-responses'),
            method: 'POST',
            headers,
            body: respBody,
            disguiseReport: `Magpie 本地网关 [OpenAI Responses${useNative ? ' 原生透传' : ''} → ${model}]`,
            upstreamProtocol: 'openai-responses',
            ...(transportAccount ? { transportAccount } : {}),
        };
    }

    const body = { ...req.body, model, stream: Boolean(req.stream) };
    if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
    }
    for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'context_management', 'thinking']) {
        delete body[drop];
    }
    if (req.rawProtocol && req.rawProtocol !== 'openai') {
        delete body.metadata;
    }
    if (Array.isArray(body.messages)) {
        body.messages = sanitizeToolHistory(body.messages).messages.map((m) => {
            if (m && typeof m === 'object' && ('thinking_signature' in m || '_redacted_thinking' in m || '_thinking_blocks' in m)) {
                const copy = { ...m };
                delete copy.thinking_signature;
                delete copy._redacted_thinking;
                delete copy._thinking_blocks;
                return copy;
            }
            return m;
        });
    }
    if (body.reasoning && typeof body.reasoning === 'object') {
        const eff = body.reasoning.effort;
        if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
            body.reasoning_effort = eff.trim();
        }
        delete body.reasoning;
    }
    if (body.reasoning_effort !== undefined) {
        const normEff = normalizeOpenAiReasoningEffort(body.reasoning_effort);
        if (normEff)
            body.reasoning_effort = normEff;
        else
            delete body.reasoning_effort;
    }
    if (req.stream && !body.stream_options) {
        body.stream_options = { include_usage: true };
    }
    return {
        url: buildMagpieUrl(baseUrl, 'openai-chat'),
        method: 'POST',
        headers,
        body,
        disguiseReport: `Magpie 本地网关 [OpenAI Chat → ${model}]`,
        upstreamProtocol: 'openai-chat',
        ...(transportAccount ? { transportAccount } : {}),
    };
}

export function classifyMagpieUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401)
        return 'token_expired';
    if (status === 402)
        return 'quota_limited';
    if (status === 403) {
        if (/shared on the local network|another machine|gateway key|held to a budget|quota|limit|budget/.test(lower))
            return 'quota_limited';
        return 'token_expired';
    }
    if (status === 408 || status === 504)
        return 'transient';
    if (status === 529)
        return 'concurrency_limited';
    if (status === 429) {
        if (/concurren|too many (?:requests|in flight)|in flight|busy|overloaded|rate.?limit|slower/.test(lower) && !/budget|quota|held|credit|balance/.test(lower))
            return 'concurrency_limited';
        return 'quota_limited';
    }
    if (/content.?policy|content.?filter|safety|guardrail|moderation|blocked by|cyber_policy|bio_policy|invalid_prompt|responsible/.test(lower))
        return 'content_blocked';
    if (isContextLengthError(status, lower) || /context.?length|too many tokens|maximum context|prompt is too long|input is too long/.test(lower))
        return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422)
        return 'fatal';
    if (status >= 500)
        return 'upstream_error';
    return 'transient';
}

export function magpieCooldownMs(status, body, headers) {
    const rawReset = headers?.[MAGPIE_LIMIT_RESET_HEADER];
    if (rawReset) {
        const ts = Date.parse(String(Array.isArray(rawReset) ? rawReset[0] : rawReset));
        if (Number.isFinite(ts)) {
            const delta = ts - Date.now();
            if (delta > 1000)
                return Math.min(delta + 3000, 7 * 86400_000);
        }
    }
    const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
    if (parsed != null)
        return Math.min(parsed, 7 * 86400_000);
    if (status === 429)
        return 10 * 60_000;
    if (status === 403 || status === 401)
        return 5 * 60_000;
    return 30_000;
}

function parseIsoTimeMs(raw) {
    if (raw == null)
        return null;
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0)
            return null;
        return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    const s = String(raw).trim();
    if (!s)
        return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n < 1e11 ? n * 1000 : n;
    }
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Map magpie's GET /v1/models rows (chat list plus optional media kind rows)
 * into hub models. `rows` is the bare `data` array.
 */
export function normalizeMagpieModels(rows, opts = {}) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(rows) ? rows : []) {
        if (!raw || typeof raw !== 'object')
            continue;
        const id = String(raw.id || raw.model || '').trim();
        if (!id)
            continue;
        const key = id.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        const ownedBy = String(raw.owned_by || raw.provider || '').trim();
        const kind = String(raw.kind || opts.defaultKind || 'chat').trim().toLowerCase();
        const isMedia = kind && kind !== 'chat';
        const levelsRaw = [
            ...(Array.isArray(raw.supported_reasoning_levels) ? raw.supported_reasoning_levels : []),
            ...(Array.isArray(raw.reasoning_levels) ? raw.reasoning_levels : []),
        ];
        const efforts = Array.from(new Set(levelsRaw
            .map((lv) => (typeof lv === 'string' ? lv : lv?.effort))
            .map((s) => String(s || '').trim().toLowerCase())
            .filter((s) => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(s))));
        const modalities = raw.modalities && typeof raw.modalities === 'object' ? raw.modalities : null;
        const inputMods = Array.isArray(modalities?.input) ? modalities.input.map((x) => String(x).toLowerCase()) : [];
        const contextWindow = Number(raw.context_window ?? raw.context_length ?? raw.limit?.context ?? 0);
        const maxOutput = Number(raw.max_output_tokens ?? raw.max_tokens ?? raw.limit?.output ?? 0);
        const vision = inputMods.includes('image');
        const modelId = id;
        const displayName = String(raw.display_name || raw.name || id);
        const capabilities = {
            chat: !isMedia,
            vision: isMedia ? false : (Boolean(vision) || (raw.modalities == null && !isMedia ? false : vision)),
            tools: !isMedia,
            reasoning: !isMedia && (Boolean(raw.reasoning) || efforts.length > 0),
            protocols: ['chat', 'responses', 'messages'],
            ...(inputMods.length > 0 ? { inputModalities: inputMods } : {}),
            ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { maxInputTokens: contextWindow } : {}),
            ...(Number.isFinite(maxOutput) && maxOutput > 0 ? { maxOutputTokens: maxOutput } : {}),
            ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
            ...(isMedia ? { magpieKind: kind, imageGeneration: kind === 'image' || kind === 'video' ? true : undefined } : {}),
            ...(ownedBy ? { magpieProvider: ownedBy } : {}),
            ...(raw.magpie_protocol ? { magpieProtocol: String(raw.magpie_protocol) } : {}),
        };
        // Strip undefined keys so capabilities round-trips cleanly through JSON.
        for (const k of Object.keys(capabilities)) {
            if (capabilities[k] === undefined)
                delete capabilities[k];
        }
        out.push({
            modelId,
            upstreamId: id,
            displayName,
            aliases: buildMagpieModelAliases(ownedBy, id),
            capabilities,
        });
    }
    return out;
}

/**
 * Build a hub quotaUpdate from magpie /v1/magpie/quotas (Quota[]), optionally
 * narrowed to one account pin and enriched with /v1/magpie/accounts?models=1.
 */
export function magpieQuotaUpdateFromApi(quotasData, accountsData, opts = {}) {
    const quotaList = Array.isArray(quotasData)
        ? quotasData
        : Array.isArray(quotasData?.data)
            ? quotasData.data
            : [];
    const accountList = Array.isArray(accountsData)
        ? accountsData
        : Array.isArray(accountsData?.data)
            ? accountsData.data
            : [];
    const pinFilter = String(opts.pin || '').trim();
    const accountsOn = accountList.filter((a) => a && a.on !== false && a.pin);
    const providers = new Set();
    for (const q of quotaList) {
        if (pinFilter && q?.pin && q.pin !== pinFilter)
            continue;
        if (q?.provider)
            providers.add(String(q.provider));
    }
    for (const a of accountList) {
        if (pinFilter && a?.pin && a.pin !== pinFilter)
            continue;
        if (a?.provider)
            providers.add(String(a.provider));
    }
    const packages = [];
    let minRemain = null;
    let maxUsed = null;
    let balanceCount = 0;
    let firstBalance = null;
    const parts = [];
    const now = Date.now();
    for (const q of quotaList) {
        if (!q || typeof q !== 'object')
            continue;
        if (pinFilter && q.pin && q.pin !== pinFilter)
            continue;
        const provider = String(q.provider || '');
        const label = String(q.alias || q.seat || q.plan || q.name || q.user || '').trim();
        const prefix = [provider, label].filter(Boolean).join(' ');
        const isPaid = q.kind === 'subscription' || q.kind === 'plan';
        if (q.error)
            parts.push(`${prefix || '账户'} 读取失败`);
        const windows = Array.isArray(q.windows) ? q.windows : [];
        for (const w of windows) {
            if (!w || typeof w !== 'object')
                continue;
            const wName = String(w.name || '窗口').trim();
            const lane = w.lane ? ` ${w.lane}` : '';
            const pkgName = `${prefix}${prefix && wName ? ' · ' : ''}${wName}${lane}`;
            const resetsAt = parseIsoTimeMs(w.resetsAt) ?? parseIsoTimeMs(w.runsOutAt) ?? null;
            if (w.unlimited && typeof w.used !== 'number' && typeof w.remaining !== 'number') {
                packages.push({
                    name: pkgName,
                    remain: null,
                    total: null,
                    used: null,
                    isPaid,
                    unlimited: true,
                    ...(resetsAt ? { expiresAt: resetsAt } : {}),
                });
                continue;
            }
            const hasShare = typeof w.used === 'number' || typeof w.remaining === 'number';
            if (hasShare && !w.text) {
                const used = typeof w.used === 'number' ? Math.max(0, Math.min(100, w.used)) : Math.max(0, 100 - Number(w.remaining || 0));
                const remaining = typeof w.remaining === 'number' ? Math.max(0, Math.min(100, w.remaining)) : Math.max(0, 100 - used);
                minRemain = minRemain == null ? remaining : Math.min(minRemain, remaining);
                maxUsed = maxUsed == null ? used : Math.max(maxUsed, used);
                packages.push({
                    name: pkgName,
                    remain: Math.round(remaining * 10) / 10,
                    total: 100,
                    used: Math.round(used * 10) / 10,
                    isPaid,
                    unit: '%',
                    ...(resetsAt ? { expiresAt: resetsAt } : {}),
                });
                continue;
            }
            if (typeof w.balance === 'number' && Number.isFinite(w.balance)) {
                balanceCount++;
                if (firstBalance == null)
                    firstBalance = w.balance;
                packages.push({
                    name: `${pkgName} 余额`,
                    remain: w.balance,
                    total: w.balance,
                    used: 0,
                    isPaid: true,
                    ...(w.unit ? { unit: String(w.unit) } : {}),
                    ...(resetsAt ? { expiresAt: resetsAt } : {}),
                });
                continue;
            }
            const display = String(w.display || '').trim();
            if (display) {
                parts.push(`${pkgName}: ${display}`);
                packages.push({
                    name: `${pkgName}${display ? ` · ${display}` : ''}`,
                    remain: null,
                    total: null,
                    used: null,
                    isPaid,
                    text: true,
                    ...(resetsAt ? { expiresAt: resetsAt } : {}),
                });
                continue;
            }
            // Text-only / unreadable window: still surface it without inventing a share.
            if (w.text || typeof w.used !== 'number') {
                packages.push({
                    name: pkgName,
                    remain: null,
                    total: null,
                    used: null,
                    isPaid,
                    text: true,
                    ...(resetsAt ? { expiresAt: resetsAt } : {}),
                });
            }
        }
        if (q.balance && !windows.some((w) => typeof w.balance === 'number')) {
            const m = String(q.balance).replace(/[^0-9.-]/g, '');
            const num = Number(m);
            if (m && Number.isFinite(num)) {
                balanceCount++;
                if (firstBalance == null)
                    firstBalance = num;
                packages.push({
                    name: `${prefix || provider || '账户'} 余额`,
                    remain: num,
                    total: num,
                    used: 0,
                    isPaid: true,
                    unit: String(q.balance).replace(/[0-9.,\s-]/g, '').slice(0, 8),
                });
            }
            parts.push(`${prefix || provider || '账户'} 余额 ${q.balance}`);
        }
        const ps = parts.length;
        if (q.until) {
            const untilMs = parseIsoTimeMs(q.until);
            if (untilMs && ps === parts.length)
                parts.push(`${prefix || '账户'} 套餐至 ${new Date(untilMs + 8 * 3600_000).toISOString().slice(0, 10)}`);
        }
    }
    const onCount = pinFilter
        ? accountList.filter((a) => a && a.pin === pinFilter).length
        : accountsOn.length;
    const planName = `Magpie 网关 · ${providers.size} 提供商 · ${accountList.length} 账户${onCount ? `（${onCount} 启用）` : ''}`;
    const remainKnown = minRemain != null || firstBalance != null;
    const remain = minRemain != null ? minRemain : firstBalance;
    const quotaUpdate = {
        planName,
        remainKnown,
        remain,
        ...(remainKnown ? { remainCredits: remain } : {}),
        ...(minRemain != null ? { total: 100, used: maxUsed ?? (100 - minRemain) } : (firstBalance != null ? { total: null, used: 0 } : {})),
        ...(packages.length > 0 ? { packages } : {}),
    };
    if (!quotaList.length) {
        delete quotaUpdate.remainKnown;
        delete quotaUpdate.remain;
        delete quotaUpdate.remainCredits;
    }
    const summaryBits = [];
    if (minRemain != null)
        summaryBits.push(`最低剩余 ${minRemain.toFixed(1)}%`);
    if (firstBalance != null && balanceCount > 0)
        summaryBits.push(`余额 ${firstBalance}`);
    if (parts.length > 0)
        summaryBits.push(parts.slice(0, 6).join('；'));
    if (!quotaList.length)
        summaryBits.push('Magpie 未报告任何订阅额度（可能只配置了 API Key 或账户尚未读取）');
    void now;
    return {
        quotaUpdate,
        planName,
        providers: Array.from(providers),
        accountsTotal: accountList.length,
        accountsOn: onCount,
        summary: summaryBits.join(' · '),
    };
}

function magpieAuthFetchJson(url, headers, timeoutMs = 3000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    return fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'ZYAPI/1.0 (magpie)', ...(headers || {}) },
        redirect: 'error',
        signal: ctrl.signal,
    }).then(async (res) => {
        const rawText = await res.text();
        let data = null;
        try {
            data = rawText.trim() ? JSON.parse(rawText) : null;
        }
        catch {
            data = null;
        }
        return { status: res.status, headers: res.headers, data, rawText };
    }).finally(() => clearTimeout(timer));
}

/**
 * Probe a magpie gateway directly (used by the plugin settings panel, runtime
 * status route and tests). Validates the base URL first; never follows redirects.
 */
export async function probeMagpieGateway(input = {}, env = process.env) {
    const rawBase = input.baseUrl || resolveMagpieDefaultBaseUrl(env);
    let baseUrl;
    try {
        baseUrl = assertSafeMagpieBaseUrl(rawBase, env);
    }
    catch (err) {
        return { online: false, error: err?.message || '无效的 Magpie 网关地址', baseUrl: String(rawBase || '') };
    }
    const creds = {
        baseUrl,
        apiKey: String(input.apiKey || '').trim().replace(/^Bearer\s+/i, '') || (input.appId ? `magpie-${String(input.appId).trim()}` : 'magpie-zyapi'),
        appId: input.appId ? String(input.appId).trim() : undefined,
        pin: input.pin ? String(input.pin).trim() : undefined,
        session: input.session ? String(input.session).trim() : undefined,
    };
    if (!isLoopbackHostname(new URL(baseUrl).hostname) && !creds.apiKey) {
        return { online: false, error: '非本机 Magpie 网关必须提供网关 Key', baseUrl };
    }
    const headers = buildMagpieHeaders(creds, 'openai-chat');
    const timeoutMs = Math.max(500, Math.min(10000, Number(input.timeoutMs || 2500)));
    let hello = null;
    try {
        hello = await magpieAuthFetchJson(`${baseUrl}/api/hello`, headers, timeoutMs);
    }
    catch (err) {
        return { online: false, error: `无法连接 Magpie 网关 (${baseUrl}): ${err?.message || String(err)}`, baseUrl };
    }
    if (hello.status < 200 || hello.status >= 300 || !hello.data || String(hello.data?.name || '').toLowerCase() !== 'magpie') {
        return {
            online: false,
            error: hello.data?.name && hello.data.name !== 'magpie'
                ? `该地址不是 Magpie 网关（/api/hello 返回 name=${String(hello.data.name)}）`
                : `Magpie 网关探活失败 (HTTP ${hello.status})${hello.rawText ? `: ${hello.rawText.slice(0, 160)}` : ''}`,
            baseUrl,
            status: hello.status,
        };
    }
    const result = {
        online: true,
        baseUrl,
        name: String(hello.data.name),
        version: String(hello.data.version || ''),
        modelsCount: 0,
        modelsPreview: [],
        models: [],
        accounts: [],
        accountsCount: 0,
        accountsOn: 0,
        quotasOk: false,
        quotas: [],
        usage: null,
        error: null,
    };
    try {
        const modelsRes = await magpieAuthFetchJson(`${baseUrl}/v1/models`, headers, timeoutMs);
        if (modelsRes.status >= 200 && modelsRes.status < 300) {
            const list = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data : [];
            const rows = list.map((m) => ({
                id: String(m?.id || ''),
                displayName: String(m?.display_name || m?.name || m?.id || ''),
                provider: String(m?.owned_by || ''),
                kind: String(m?.kind || 'chat'),
                reasoningEfforts: [
                    ...(Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : []),
                    ...(Array.isArray(m?.reasoning_levels) ? m.reasoning_levels : []),
                ]
                    .map((lv) => String(typeof lv === 'string' ? lv : lv?.effort || '')).filter(Boolean),
                contextWindow: Number(m?.context_window || 0) || null,
                maxOutput: Number(m?.max_output_tokens || 0) || null,
                vision: Array.isArray(m?.modalities?.input) && m.modalities.input.map((x) => String(x).toLowerCase()).includes('image'),
            })).filter((m) => m.id);
            result.modelsCount = rows.length;
            result.modelsPreview = rows.slice(0, 5).map((m) => m.id);
            result.models = rows;
        }
    }
    catch {
        // best effort
    }
    try {
        // Media kinds (image/video/embedding/…) are optional extras for visibility.
        const allKindsRes = await magpieAuthFetchJson(`${baseUrl}/v1/models?kind=all`, headers, timeoutMs);
        if (allKindsRes.status >= 200 && allKindsRes.status < 300) {
            const list = Array.isArray(allKindsRes.data?.data) ? allKindsRes.data.data : [];
            const have = new Set(result.models.map((m) => m.id.toLowerCase()));
            for (const m of list) {
                const id = String(m?.id || '');
                if (!id || have.has(id.toLowerCase()))
                    continue;
                have.add(id.toLowerCase());
                result.models.push({
                    id,
                    displayName: String(m?.display_name || m?.name || id),
                    provider: String(m?.owned_by || ''),
                    kind: String(m?.kind || 'chat'),
                    reasoningEfforts: [],
                    contextWindow: Number(m?.context_window || 0) || null,
                    maxOutput: Number(m?.max_output_tokens || 0) || null,
                    vision: Array.isArray(m?.modalities?.input) && m.modalities.input.map((x) => String(x).toLowerCase()).includes('image'),
                });
            }
        }
    }
    catch {
        // best effort
    }
    try {
        const accRes = await magpieAuthFetchJson(`${baseUrl}/v1/magpie/accounts?models=1`, headers, timeoutMs);
        if (accRes.status >= 200 && accRes.status < 300 && Array.isArray(accRes.data?.data)) {
            const rows = accRes.data.data;
            result.accounts = rows.slice(0, 100).map((a) => ({
                provider: String(a.provider || ''),
                providerName: String(a.providerName || ''),
                pin: String(a.pin || ''),
                label: String(a.label || ''),
                kind: String(a.kind || ''),
                plan: String(a.plan || ''),
                on: Boolean(a.on),
                modelsCount: Array.isArray(a.models) ? a.models.length : 0,
            }));
            result.accountsCount = rows.length;
            result.accountsOn = rows.filter((a) => a && a.on).length;
        }
    }
    catch {
        // best effort
    }
    try {
        const qRes = await magpieAuthFetchJson(`${baseUrl}/v1/magpie/quotas`, headers, timeoutMs);
        if (qRes.status >= 200 && qRes.status < 300 && Array.isArray(qRes.data?.data)) {
            result.quotasOk = true;
            result.quotas = qRes.data.data.slice(0, 50);
        }
        else if (qRes.status === 403) {
            result.quotasError = String(qRes.data?.error?.message || qRes.rawText || '').slice(0, 240);
        }
    }
    catch {
        // best effort
    }
    try {
        const uRes = await magpieAuthFetchJson(`${baseUrl}/v1/magpie/usage?period=month`, headers, timeoutMs);
        if (uRes.status >= 200 && uRes.status < 300 && uRes.data && typeof uRes.data === 'object') {
            const d = uRes.data;
            result.usage = {
                calls: Number(d.calls ?? 0),
                errors: Number(d.errors ?? 0),
                input: Number(d.input ?? 0),
                output: Number(d.output ?? 0),
                cost: Number(d.cost ?? 0),
            };
        }
    }
    catch {
        // best effort
    }
    return result;
}

function magpieTransportAccount(account, baseUrl) {
    // Loopback gateways are always local: never route 127.0.0.1 through an
    // external proxy binding.
    if (isLoopbackHostname(new URL(baseUrl).hostname)) {
        return { ...(account || {}), proxyMode: 'direct', proxyId: null };
    }
    return account;
}

export function createMagpieChannel(transport) {
    return {
        meta: {
            id: 'magpie',
            name: 'Magpie 本地网关插件',
            shortName: 'Magpie',
            region: 'global',
            badge: '127.0.0.1:3425',
            description: 'Magpie（usemagpie.ai）本地 LLM 网关独立插件舱：把本机或局域网已配置的订阅 / API Key / 路由组统一接入 ZYAPI。原样透传 OpenAI Chat / Responses / Anthropic Messages 与图像接口，自动从 /v1/models 同步模型目录，并从 /v1/magpie/quotas 与 /v1/magpie/accounts 汇总订阅窗口与余额；随舱内置 Magpie 提供者插件源码与一键导入链接。',
            defaultEndpoint: resolveMagpieDefaultBaseUrl(),
            defaultMaxConcurrency: 4,
            supportAutoRefresh: false,
            loginModes: [
                {
                    id: 'token',
                    label: 'Magpie 本地 / 局域网网关接入',
                    description: 'Magpie 默认监听 http://127.0.0.1:3425（或 ~/.config/magpie/settings.json 的 port）。本机接入 Key 可留空（自动记为 magpie-zyapi）；局域网共享来自其他主机时需填写 Magpie「网络与共享」创建的网关 Key 并使用 https 地址。',
                },
            ],
            authFields: [
                { key: 'baseUrl', label: 'Magpie 网关地址', type: 'text', required: false, placeholder: 'http://127.0.0.1:3425（默认）' },
                { key: 'apiKey', label: '网关 Key（本机可留空）', type: 'password', required: false, placeholder: '本机任意值；局域网共享时填 Magpie 网关 Key' },
                { key: 'appId', label: '应用标识 appId（可选）', type: 'text', required: false, placeholder: 'Usage 计数名，发送 Authorization: Bearer magpie-<appId>' },
                { key: 'pin', label: '固定账户 Pin（可选）', type: 'text', required: false, placeholder: '如 provider/account-id（X-Magpie-Account）' },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议适配',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动（Claude/Anthropic → Messages，其余 → Chat）', value: 'auto' },
                        { label: '固定 OpenAI Chat (/v1/chat/completions)', value: 'openai-chat' },
                        { label: '固定 Anthropic Messages (/v1/messages)', value: 'anthropic-messages' },
                        { label: '固定 OpenAI Responses (/v1/responses)', value: 'openai-responses' },
                    ],
                },
                { key: 'session', label: '默认会话标签（可选，X-Magpie-Session）', type: 'text', required: false, placeholder: '可选：用于 Magpie /v1/magpie/route 会话路由跟踪' },
            ],
            activities: [
                {
                    id: 'get_balance',
                    name: '网关状态与额度查询',
                    description: '探活 /api/hello 与 /v1/models，并汇总 /v1/magpie/quotas、/v1/magpie/accounts 的订阅窗口与余额',
                    category: 'quota',
                },
            ],
            defaultModels: MAGPIE_DEFAULT_MODELS.map((m) => ({ ...m })),
        },

        prepareChatRequest(account, req) {
            return prepareMagpieRequest(account, req);
        },
        classifyUpstreamError: classifyMagpieUpstreamError,
        getUpstreamCooldownMs: magpieCooldownMs,

        async syncModels(account) {
            const creds = account?.credentials || {};
            const baseUrl = normalizeMagpieBaseUrl(creds.baseUrl || creds.endpoint || MAGPIE_DEFAULT_BASE_URL);
            const headers = buildMagpieHeaders(creds, 'openai-chat');
            const effAccount = magpieTransportAccount(account, baseUrl);
            const modelsUrl = (kindQuery) => `${baseUrl}/v1/models${kindQuery ? `?kind=${kindQuery}` : ''}`;
            const fetchKind = async (kindQuery, pathOverride) => transport.requestJson(effAccount, {
                method: 'GET',
                url: pathOverride || modelsUrl(kindQuery),
                headers: { ...headers, Accept: 'application/json' },
                timeoutMs: 20_000,
            });
            const primary = await fetchKind('');
            if (primary.status === 401 || primary.status === 403) {
                throw new Error(`Magpie 网关鉴权失败 (HTTP ${primary.status}): 请检查网关 Key 或局域网共享设置`);
            }
            if (primary.status < 200 || primary.status >= 300) {
                throw new Error(`Magpie 网关 /v1/models 返回 HTTP ${primary.status}: ${String(primary.rawText || '').slice(0, 160)}`);
            }
            const primaryRows = Array.isArray(primary.data?.data) ? primary.data.data : Array.isArray(primary.data) ? primary.data : [];
            const models = normalizeMagpieModels(primaryRows, { defaultKind: 'chat' });
            // Media kinds (image/video/embedding/…) are best-effort extras so the hub
            // can route /v1/images/* to magpie's media endpoints too.
            try {
                // Use `kind=all` (a superset of chat + media); fall back to the
                // explicit media list for older gateways that only accept one kind.
                const allRes = await fetchKind('all');
                if (allRes.status >= 200 && allRes.status < 300) {
                    const extraRows = Array.isArray(allRes.data?.data) ? allRes.data.data : [];
                    for (const m of normalizeMagpieModels(extraRows, { defaultKind: 'chat' })) {
                        if (!models.some((x) => x.modelId.toLowerCase() === m.modelId.toLowerCase())) {
                            models.push(m);
                        }
                    }
                }
            }
            catch {
                // optional media catalog failure never breaks chat model sync
            }
            return models;
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance' && activityId !== 'probe_balance') {
                return { success: false, message: `Magpie 网关插件不支持动作: ${activityId}` };
            }
            const creds = account?.credentials || {};
            const baseUrl = normalizeMagpieBaseUrl(creds.baseUrl || creds.endpoint || MAGPIE_DEFAULT_BASE_URL);
            const headers = buildMagpieHeaders(creds, 'openai-chat');
            const effAccount = magpieTransportAccount(account, baseUrl);
            const reqJson = (path) => transport.requestJson(effAccount, {
                method: 'GET',
                url: `${baseUrl}${path}`,
                headers: { ...headers, Accept: 'application/json' },
                timeoutMs: 15_000,
            });
            let hello;
            try {
                hello = await reqJson('/api/hello');
            }
            catch (err) {
                return { success: false, message: `Magpie 网关未运行或无法连接 (${baseUrl}): ${err?.message || String(err)}` };
            }
            if (hello.status < 200 || hello.status >= 300 || String(hello.data?.name || '').toLowerCase() !== 'magpie') {
                return {
                    success: false,
                    message: `Magpie 网关探活失败 (${baseUrl}): HTTP ${hello.status}${hello.rawText ? ` · ${String(hello.rawText).slice(0, 140)}` : ''}`,
                };
            }
            const version = String(hello.data?.version || '');
            let modelsCount = 0;
            try {
                const mRes = await reqJson('/v1/models');
                if (mRes.status >= 200 && mRes.status < 300) {
                    modelsCount = Array.isArray(mRes.data?.data) ? mRes.data.data.length : 0;
                }
            }
            catch {
                // best effort
            }
            let quotasRes = null;
            let accountsRes = null;
            try {
                quotasRes = await reqJson('/v1/magpie/quotas');
            }
            catch {
                quotasRes = null;
            }
            try {
                accountsRes = await reqJson('/v1/magpie/accounts?models=1');
            }
            catch {
                accountsRes = null;
            }
            const updatedCredentials = {
                ...creds,
                gatewayName: 'magpie',
                gatewayVersion: version,
                gatewayModelsCount: String(modelsCount),
                gatewayProbedAt: String(Date.now()),
            };
            const updated = { updatedCredentials };
            const gatewayTag = `Magpie 网关 v${version || '?'} · ${modelsCount} 个模型`;
            if (!quotasRes || quotasRes.status === 403) {
                const errMsg = quotasRes?.data?.error?.message ? String(quotasRes.data.error.message) : '';
                const lanHint = /local network|another machine|gateway key/i.test(errMsg)
                    ? '；额度接口拒绝：非本机访问需在 Magpie 设置 → 网络与共享 开启「在局域网共享」并配置网关 Key'
                    : '';
                return {
                    success: true,
                    message: `${gatewayTag}${lanHint}`,
                    data: { gateway: { name: 'magpie', version }, modelsCount, quotasOk: false, accounts: accountsRes?.data?.data ?? [] },
                    ...updated,
                };
            }
            if (quotasRes.status < 200 || quotasRes.status >= 300) {
                return {
                    success: true,
                    message: `${gatewayTag} · 额度接口暂不可用 (HTTP ${quotasRes.status})`,
                    data: { gateway: { name: 'magpie', version }, modelsCount },
                    ...updated,
                };
            }
            const mapped = magpieQuotaUpdateFromApi(quotasRes.data, accountsRes?.data, { pin: creds.pin });
            let usageMsg = '';
            let usage = null;
            try {
                const uRes = await reqJson('/v1/magpie/usage?period=month');
                if (uRes.status >= 200 && uRes.status < 300 && uRes.data && typeof uRes.data === 'object') {
                    const calls = Number(uRes.data.calls ?? 0);
                    const cost = Number(uRes.data.cost ?? 0);
                    usage = { calls, input: Number(uRes.data.input ?? 0), output: Number(uRes.data.output ?? 0), cost };
                    if (calls > 0) {
                        usageMsg = ` · 本月 ${calls} 次调用${cost > 0 ? ` · $${cost.toFixed(2)}` : ''}`;
                    }
                }
            }
            catch {
                // optional
            }
            return {
                success: true,
                message: `${gatewayTag} · ${mapped.summary}${usageMsg}`,
                quotaUpdate: mapped.quotaUpdate,
                data: {
                    gateway: { name: 'magpie', version },
                    modelsCount,
                    quotas: quotasRes.data?.data ?? [],
                    accounts: accountsRes?.data?.data ?? [],
                    usage,
                },
                ...updated,
            };
        },
    };
}
