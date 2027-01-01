import crypto from 'node:crypto';
import { openCodePlan, isOpenCodeFreeModel, readCustomCatalog } from './providers.js';
import { isOfficialAnthropicEndpoint, openAiChatToAnthropicBody, openAiChatToGeminiBody, sanitizeNativeResponsesBody, sanitizeThirdPartyAnthropicBeta, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { buildGeminiVeoRequest, buildMultipartFormData, decodeVeoVideoId, openAiQualityToGeminiImageSize, openAiSizeToGeminiAspectRatio, parseBase64DataUrl } from '../../core/protocol/multipart.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { isPoolOrConcurrencyRateLimitText, parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';

function isOfficialOpenAiEndpoint(url) {
    return /^https:\/\/api\.openai\.com(?:\/|$)/i.test(String(url || '').trim());
}

function isGoogleGeminiEndpoint(url) {
    return /^https:\/\/generativelanguage\.googleapis\.com(?:\/|$)/i.test(String(url || '').trim());
}

const multiKeyCursors = new Map();
const multiKeyCooldowns = new Map();
const multiKeyInFlight = new Map();
const multiKeyMetrics = new Map();
const endpointLatencyMap = new Map();
const LATENCY_PRUNE_TTL_MS = 120 * 60_000;
const CUSTOM_API_POOL_SATURATION_RE = /resource\s+pool(?:\s+instance)?\s+(?:tpm|rpm)\s+exhausted|overloaded_error|server\s+(?:is\s+)?(?:busy|overloaded)|service\s+(?:temporarily\s+)?overloaded|capacity\s+exceeded/i;

export function isCustomApiPoolSaturationError(status, errText) {
    if (Number(status) === 529)
        return true;
    return CUSTOM_API_POOL_SATURATION_RE.test(String(errText || ''));
}

function normCustomKeyModel(model) {
    return String(model || '').trim().toLowerCase();
}

export function acquireCustomApiKeySlot(accountId, rawKey) {
    const accId = String(accountId || '').trim();
    const k = String(rawKey || '').trim();
    if (!accId || !k)
        return null;
    const mapKey = `${accId}::${hashApiKey(k)}`;
    multiKeyInFlight.set(mapKey, (multiKeyInFlight.get(mapKey) ?? 0) + 1);
    return mapKey;
}

export function releaseCustomApiKeySlot(slotKey) {
    if (!slotKey)
        return;
    const cur = multiKeyInFlight.get(slotKey) ?? 0;
    if (cur <= 1) {
        multiKeyInFlight.delete(slotKey);
    }
    else {
        multiKeyInFlight.set(slotKey, cur - 1);
    }
}

function getKeyCooldownUntil(accId, fp, model = '') {
    const globalUntil = Number(multiKeyCooldowns.get(`${accId}::${fp}`) ?? 0);
    const m = normCustomKeyModel(model);
    if (!m)
        return globalUntil;
    const modelUntil = Number(multiKeyCooldowns.get(`${accId}::${fp}::${m}`) ?? 0);
    return Math.max(globalUntil, modelUntil);
}
let lastPrune = 0;
function pruneCustomApiRuntimeMaps(now = Date.now()) {
    if (now >= lastPrune && now - lastPrune < 60_000) return;
    lastPrune = now;
    if (multiKeyCooldowns.size > 256) {
        for (const [k, until] of multiKeyCooldowns.entries()) {
            if (until <= now)
                multiKeyCooldowns.delete(k);
        }
    }
    if (endpointLatencyMap.size > 256) {
        for (const [k, entry] of endpointLatencyMap.entries()) {
            if (!entry || now - entry.updatedAt > LATENCY_PRUNE_TTL_MS)
                endpointLatencyMap.delete(k);
        }
    }
    if (multiKeyCursors.size > 1024) {
        for (const k of Array.from(multiKeyCursors.keys()).slice(0, 256)) {
            multiKeyCursors.delete(k);
        }
    }
    if (multiKeyMetrics.size > 2048) {
        const today = bjDayKey(now);
        for (const [k, m] of multiKeyMetrics.entries()) {
            if (!m || (m.todayDay !== today && now - (m.lastUsedAt || 0) > LATENCY_PRUNE_TTL_MS)) {
                multiKeyMetrics.delete(k);
            }
            if (multiKeyMetrics.size <= 1536) break;
        }
    }
}

export function parseCustomApiKeys(raw) {
    const s = String(raw || '').trim();
    if (!s)
        return [];
    const parts = s
        .split(/[\r\n,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    return Array.from(new Set(parts));
}

export function getCustomApiKeyCount(account) {
    return parseCustomApiKeys(account?.credentials?.apiKey || account?.credentials?.accessToken).length;
}

export function getCustomApiWeight(account) {
    const raw = Number(account?.credentials?.weight ?? 10);
    if (!Number.isFinite(raw))
        return 10;
    return Math.min(100, Math.max(1, Math.round(raw)));
}

export function recordCustomApiLatency(accountId, sampleMs) {
    pruneCustomApiRuntimeMaps();
    if (!accountId || !Number.isFinite(sampleMs) || sampleMs <= 0)
        return;
    const ms = Math.max(1, Math.round(sampleMs));
    const prev = endpointLatencyMap.get(accountId);
    const emaMs = prev ? Math.round(prev.emaMs * 0.7 + ms * 0.3) : ms;
    endpointLatencyMap.set(accountId, {
        emaMs,
        lastMs: ms,
        samples: (prev?.samples ?? 0) + 1,
        updatedAt: Date.now(),
    });
}

const LATENCY_TTL_MS = 60 * 60_000;
function bjDayKey(now = Date.now()) {
    return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}
function hashApiKey(key) {
    return crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 12);
}
export function hashCustomApiKey(key) {
    return hashApiKey(key);
}
export function normalizeKeyProfile(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const pm = p.proxyMode === 'bound' || p.proxyMode === 'direct' ? p.proxyMode : 'inherit';
    const pid = pm === 'bound' && p.proxyId ? String(p.proxyId).trim() : null;
    const rawW = Number(p.weight ?? 10);
    const weight = Number.isFinite(rawW) ? Math.min(100, Math.max(1, Math.round(rawW))) : 10;
    const rawLim = p.dailyReqLimit === '' || p.dailyReqLimit == null ? null : Number(p.dailyReqLimit);
    const dailyReqLimit = rawLim != null && Number.isFinite(rawLim) && rawLim > 0 ? Math.round(rawLim) : null;
    return {
        label: String(p.label || '').trim().slice(0, 48),
        enabled: p.enabled !== false,
        proxyMode: pm,
        proxyId: pid,
        weight,
        dailyReqLimit,
    };
}
export function getCustomApiKeyProfiles(account) {
    const raw = account?.credentials?._keyProfiles;
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [fp, val] of Object.entries(raw)) {
            const cleanFp = String(fp || '').trim().toLowerCase();
            if (cleanFp) out[cleanFp] = normalizeKeyProfile(val);
        }
    }
    return out;
}
export function getCustomApiKeyProfile(account, keyOrFp) {
    const s = String(keyOrFp || '').trim();
    if (!s) return normalizeKeyProfile(null);
    const profiles = account?.credentials?._keyProfiles;
    const fp = /^[a-f0-9]{12}$/i.test(s) && profiles?.[s.toLowerCase()] ? s.toLowerCase() : hashApiKey(s);
    return normalizeKeyProfile(profiles?.[fp] ?? profiles?.[fp.toUpperCase()]);
}
export function resolveCustomApiTransportAccount(account, keyOrFp) {
    if (!account) return account;
    const s = String(keyOrFp || '').trim();
    if (!s) return account;
    const fp = /^[a-f0-9]{12}$/i.test(s) && account?.credentials?._keyProfiles?.[s.toLowerCase()] ? s.toLowerCase() : hashApiKey(s);
    const profile = normalizeKeyProfile(account.credentials?._keyProfiles?.[fp] ?? account.credentials?._keyProfiles?.[fp.toUpperCase()]);
    if (profile.proxyMode === 'bound') {
        return {
            ...account,
            id: `${account.id}::key:${fp}`,
            proxyMode: 'bound',
            proxyId: profile.proxyId || null,
            _keyProxyOverride: true,
            _keyFingerprint: fp,
        };
    }
    if (profile.proxyMode === 'direct') {
        return {
            ...account,
            id: `${account.id}::key:${fp}`,
            proxyMode: 'direct',
            proxyId: null,
            _keyProxyOverride: true,
            _keyFingerprint: fp,
        };
    }
    return account;
}
export function parseCustomApiStructuredKeys(rawText) {
    const lines = String(rawText || '').split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const out = [];
    const seen = new Set();
    for (const line of lines) {
        if (line.includes('|') || line.includes('\t')) {
            const cols = line.split(/[|\t]/).map((c) => c.trim());
            const key = cols[0] || '';
            if (!key || seen.has(key)) continue;
            seen.add(key);
            const label = cols[1] || '';
            const proxySpec = cols[2] || '';
            const weight = cols[3] && Number.isFinite(Number(cols[3])) ? Math.min(100, Math.max(1, Math.round(Number(cols[3])))) : null;
            const dailyReqLimit = cols[4] && Number.isFinite(Number(cols[4])) && Number(cols[4]) > 0 ? Math.round(Number(cols[4])) : null;
            out.push({ key, label, proxySpec, weight, dailyReqLimit });
        } else {
            for (const part of line.split(/[,，;；]+/).map((x) => x.trim()).filter(Boolean)) {
                if (seen.has(part)) continue;
                seen.add(part);
                out.push({ key: part, label: '', proxySpec: '', weight: null, dailyReqLimit: null });
            }
        }
    }
    return out;
}

export function getCustomApiLatencyMs(accountId) {
    const entry = endpointLatencyMap.get(accountId);
    if (!entry)
        return null;
    if (Date.now() - entry.updatedAt > LATENCY_TTL_MS) {
        return null;
    }
    return entry.emaMs;
}

export function getCustomApiLatencySnapshot(accountId) {
    return endpointLatencyMap.get(accountId) ?? null;
}

const multiKeySwrr = new Map();
// One eligibility calculation for routing, rotation, explicit selection and the
// admin panel. Parse the profile map once per pool instead of once per key.
function customApiKeyPool(account, model = '', now = Date.now()) {
    const keys = parseCustomApiKeys(account?.credentials?.apiKey || account?.credentials?.accessToken);
    const profiles = getCustomApiKeyProfiles(account);
    const accId = String(account?.id || 'default');
    const today = bjDayKey(now);
    return keys.map((key, index) => {
        const fp = hashApiKey(key);
        const profile = profiles[fp] || normalizeKeyProfile(null);
        const mapKey = `${accId}::${fp}`;
        const metrics = multiKeyMetrics.get(mapKey);
        const todayRequests = metrics?.todayDay === today ? metrics.todayRequests : 0;
        const inFlight = multiKeyInFlight.get(mapKey) ?? 0;
        const dailyLimited = Boolean(profile.dailyReqLimit && todayRequests + inFlight >= profile.dailyReqLimit);
        const until = getKeyCooldownUntil(accId, fp, model);
        const inCooldown = until > now;
        const healthy = profile.enabled && !inCooldown && !dailyLimited;
        return { key, index, fp, profile, until, inCooldown, dailyLimited, healthy, inFlight,
            metrics, todayRequests, lastLatencyMs: metrics?.lastLatencyMs ?? null };
    });
}

export function pickCustomApiKey(account, opts = {}) {
    const items = customApiKeyPool(account, opts.model);
    const total = items.length;
    if (!total && opts.keyIndex == null && !opts.keyFingerprint)
        return { key: '', index: 0, fingerprint: '', label: '', total: 0, enabledCount: 0, healthyRemaining: 0, profile: normalizeKeyProfile(null) };
    const accId = String(account?.id || 'default');
    const healthyItems = items.filter(it => it.healthy);
    const enabledCount = items.filter(it => it.profile.enabled).length;
    const strategy = String(account?.credentials?.keyStrategy || 'round-robin').trim().toLowerCase();
    let chosen;
    if (opts.keyFingerprint || opts.keyIndex != null) {
        // A resource must follow its creating key even if the pool is reordered.
        chosen = opts.keyFingerprint ? items.find(it => it.fp === opts.keyFingerprint)
            : Number.isInteger(opts.keyIndex) ? items[opts.keyIndex] : null;
        if (!chosen)
            throw Object.assign(new Error('指定的 API Key 不存在'), { statusCode: 400, code: 'CUSTOM_KEY_UNAVAILABLE' });
        if (!chosen.healthy)
            throw Object.assign(new Error('指定的 API Key 已停用、处于冷却或达到日限'), { statusCode: 429, code: 'CUSTOM_KEY_UNAVAILABLE' });
    } else if (!healthyItems.length) {
        throw Object.assign(new Error('该端点没有可用的 API Key，请检查停用、冷却和日限状态'), { statusCode: 429, code: 'CUSTOM_KEY_UNAVAILABLE' });
    } else if (strategy === 'priority') {
        // Primary/standby explicitly prefers the first eligible key.
        chosen = healthyItems[0];
    } else {
        const minInFlight = healthyItems.reduce((n, it) => Math.min(n, it.inFlight), Infinity);
        const candidateItems = healthyItems.filter(it => it.inFlight === minInFlight);
        if (strategy === 'random') {
            chosen = candidateItems[Math.floor(Math.random() * candidateItems.length)];
        } else if (strategy === 'least-latency') {
            const unprobed = candidateItems.find((it) => it.lastLatencyMs == null);
            if (unprobed) {
                chosen = unprobed;
            } else {
                chosen = candidateItems.reduce((best, cur) => (cur.lastLatencyMs < best.lastLatencyMs ? cur : best), candidateItems[0]);
            }
        } else if (strategy === 'weighted-rr') {
            let state = multiKeySwrr.get(accId);
            if (!state) { state = new Map(); multiKeySwrr.set(accId, state); }
            let totalW = 0;
            let best = candidateItems[0];
            let bestScore = -Infinity;
            for (const it of candidateItems) {
                const w = Math.max(1, it.profile.weight || 10);
                totalW += w;
                const next = (state.get(it.fp) || 0) + w;
                state.set(it.fp, next);
                if (next > bestScore) { bestScore = next; best = it; }
            }
            state.set(best.fp, (state.get(best.fp) || 0) - totalW);
            chosen = best;
        } else {
            const cursor = multiKeyCursors.get(accId) ?? 0;
            const start = cursor % total;
            chosen = candidateItems.find((it) => it.index >= start) ?? candidateItems[0];
            multiKeyCursors.set(accId, (chosen.index + 1) % total);
        }
    }
    return {
        key: chosen.key, index: chosen.index, fingerprint: chosen.fp, label: chosen.profile.label,
        total, enabledCount, healthyRemaining: healthyItems.length - 1, profile: chosen.profile,
    };
}

export function customApiKeyReadyAt(account, upstreamModel, now = Date.now()) {
    const model = resolveCustomApiMappedModel(account, upstreamModel);
    const pool = customApiKeyPool(account, model, now);
    if (!pool.length) return openCodePlan(account?.credentials?.baseUrl) ? Infinity : 0;
    let earliest = Infinity;
    for (const item of pool) {
        if (item.healthy) return 0;
        if (item.profile.enabled && !item.dailyLimited) earliest = Math.min(earliest, item.until);
    }
    return earliest;
}

export function countHealthyCustomApiKeys(account, model = '') {
    return customApiKeyPool(account, model).filter(it => it.healthy).length;
}

function maskSingleCustomKey(key) {
    const s = String(key || '').trim();
    if (!s) return '***';
    if (s.length <= 8) return s.slice(0, 2) + '***' + s.slice(-2);
    return s.slice(0, 5) + '…' + s.slice(-4);
}

function resolveRawKeyArg(accountOrId, keyOrIndex) {
    if (typeof keyOrIndex === 'string' && keyOrIndex.trim()) {
        return keyOrIndex.trim();
    }
    if (Number.isInteger(keyOrIndex) && keyOrIndex >= 0 && typeof accountOrId === 'object' && accountOrId) {
        const keys = parseCustomApiKeys(accountOrId?.credentials?.apiKey || accountOrId?.credentials?.accessToken);
        return keys[keyOrIndex] || '';
    }
    return '';
}

export function pickSpecificCustomApiKey(account, keyIndex = 0, model = '') {
    return pickCustomApiKey(account, { keyIndex: Number(keyIndex), model });
}

export function recordCustomApiKeyResult(accountOrId, keyOrIndex, info = {}) {
    const accId = typeof accountOrId === 'string' ? accountOrId.trim() : String(accountOrId?.id || '').trim();
    if (!accId) return;
    const rawKey = resolveRawKeyArg(accountOrId, keyOrIndex);
    if (!rawKey) return;
    pruneCustomApiRuntimeMaps();
    const mapKey = `${accId}::${hashApiKey(rawKey)}`;
    const now = Date.now();
    const today = bjDayKey(now);
    const prev = multiKeyMetrics.get(mapKey) || {
        successCount: 0,
        failCount: 0,
        todayDay: today,
        todayRequests: 0,
        todayTokens: 0,
        totalTokens: 0,
        lastLatencyMs: null,
        lastStatus: null,
        lastError: null,
        lastUsedAt: null,
    };
    if (prev.todayDay !== today) {
        prev.todayDay = today;
        prev.todayRequests = 0;
        prev.todayTokens = 0;
    }
    const ok = Boolean(info.ok);
    const lat = Number(info.latencyMs || 0);
    const toks = Math.max(0, Math.round(Number(info.tokens || 0) || 0));
    if (info.countUsage !== false) {
        prev.todayRequests += 1;
        if (toks > 0) {
            prev.todayTokens += toks;
            prev.totalTokens = Number(prev.totalTokens || 0) + toks;
        }
    }
    if (ok) {
        prev.successCount += 1;
        prev.lastLatencyMs = Number.isFinite(lat) && lat > 0 ? Math.round(lat) : prev.lastLatencyMs;
        prev.lastStatus = Number(info.statusCode || 200);
        prev.lastError = null;
        multiKeyCooldowns.delete(mapKey);
        const mNorm = normCustomKeyModel(info.model);
        if (mNorm) {
            multiKeyCooldowns.delete(`${mapKey}::${mNorm}`);
        }
    } else {
        prev.failCount += 1;
        if (info.statusCode != null) prev.lastStatus = Number(info.statusCode);
        if (info.errorMsg) prev.lastError = String(info.errorMsg).replaceAll(rawKey, '***').slice(0, 180);
        if (Number.isFinite(lat) && lat > 0) prev.lastLatencyMs = Math.round(lat);
    }
    prev.lastUsedAt = now;
    multiKeyMetrics.set(mapKey, prev);
}

export function markCustomApiKeyFailed(accountOrId, keyOrIndex, cooldownMs = 60_000, reason = '', statusCode = null, model = '', countUsage = true) {
    const accId = typeof accountOrId === 'string' ? accountOrId.trim() : String(accountOrId?.id || '').trim();
    if (!accId)
        return;
    const rawKey = resolveRawKeyArg(accountOrId, keyOrIndex);
    if (!rawKey)
        return;
    pruneCustomApiRuntimeMaps();
    const fp = hashApiKey(rawKey);
    const mNorm = normCustomKeyModel(model);
    const isModelScopedRateLimit = Boolean(mNorm && (Number(statusCode) === 429 || Number(statusCode) === 529));
    const mapKey = isModelScopedRateLimit ? `${accId}::${fp}::${mNorm}` : `${accId}::${fp}`;
    multiKeyCooldowns.set(mapKey, Date.now() + Math.max(3_000, cooldownMs));
    recordCustomApiKeyResult(accId, rawKey, { ok: false, statusCode, errorMsg: reason, countUsage });
}

export function clearCustomApiKeyCooldowns(accountId, removeAccount = false) {
    const prefix = `${accountId}::`;
    for (const k of multiKeyCooldowns.keys()) {
        if (k.startsWith(prefix))
            multiKeyCooldowns.delete(k);
    }
    if (removeAccount) {
        multiKeyCursors.delete(accountId);
        multiKeySwrr.delete(accountId);
        endpointLatencyMap.delete(accountId);
        for (const k of multiKeyInFlight.keys()) {
            if (k.startsWith(prefix))
                multiKeyInFlight.delete(k);
        }
        for (const k of multiKeyMetrics.keys()) {
            if (k.startsWith(prefix))
                multiKeyMetrics.delete(k);
        }
    }
}

export function clearSingleCustomApiKeyCooldown(accountOrId, fpOrKeyOrIndex) {
    const accId = typeof accountOrId === 'string' ? accountOrId.trim() : String(accountOrId?.id || '').trim();
    if (!accId) return false;
    let fp = '';
    if (typeof fpOrKeyOrIndex === 'string' && /^[a-f0-9]{12}$/i.test(fpOrKeyOrIndex.trim())) {
        fp = fpOrKeyOrIndex.trim().toLowerCase();
    } else {
        const rawKey = resolveRawKeyArg(accountOrId, fpOrKeyOrIndex);
        if (rawKey) fp = hashApiKey(rawKey);
    }
    if (!fp) return false;
    const mapKey = `${accId}::${fp}`;
    let existed = multiKeyCooldowns.delete(mapKey);
    const modelPrefix = `${mapKey}::`;
    for (const k of Array.from(multiKeyCooldowns.keys())) {
        if (k.startsWith(modelPrefix)) {
            multiKeyCooldowns.delete(k);
            existed = true;
        }
    }
    const m = multiKeyMetrics.get(mapKey);
    if (m) {
        m.lastError = null;
        multiKeyMetrics.set(mapKey, m);
    }
    return existed;
}

export function getCustomApiKeyPoolStatus(account, proxyMap = null) {
    const now = Date.now();
    const today = bjDayKey(now);
    const epProxyObj = account?.proxyMode === 'bound' && account?.proxyId && proxyMap ? proxyMap.get(account.proxyId) : null;
    const epProxyLabel = account?.proxyMode === 'bound' ? (epProxyObj ? epProxyObj.label : '已删代理') : '直连';
    return customApiKeyPool(account, '', now).map(item => {
        const { key, index, fp, profile, until, inCooldown, dailyLimited, inFlight, healthy, todayRequests, metrics: m } = item;
        const todayTokens = m?.todayDay === today ? m.todayTokens : 0;
        const effectiveProxyMode = profile.proxyMode === 'inherit' ? (account?.proxyMode === 'bound' ? 'bound' : 'direct') : profile.proxyMode;
        const effectiveProxyId = profile.proxyMode === 'inherit' ? (account?.proxyId || null) : (profile.proxyMode === 'bound' ? profile.proxyId : null);
        let proxyLabel = `继承 (${epProxyLabel})`;
        if (profile.proxyMode === 'direct') proxyLabel = '强制直连';
        else if (profile.proxyMode === 'bound') {
            const pObj = proxyMap && profile.proxyId ? proxyMap.get(profile.proxyId) : null;
            proxyLabel = pObj ? pObj.label : (profile.proxyId ? '已删代理' : '未选代理');
        }
        return {
            index,
            maskedKey: maskSingleCustomKey(key),
            fingerprint: fp,
            label: profile.label,
            enabled: profile.enabled,
            weight: profile.weight,
            dailyReqLimit: profile.dailyReqLimit,
            proxyMode: profile.proxyMode,
            proxyId: profile.proxyId,
            effectiveProxyMode,
            effectiveProxyId,
            proxyLabel,
            healthy,
            inFlight,
            inCooldown,
            dailyLimited,
            cooldownUntil: inCooldown ? until : null,
            cooldownRemainingSec: inCooldown ? Math.max(1, Math.ceil((until - now) / 1000)) : 0,
            successCount: Number(m?.successCount ?? 0),
            failCount: Number(m?.failCount ?? 0),
            todayRequests,
            todayTokens,
            totalTokens: Number(m?.totalTokens ?? 0),
            lastLatencyMs: m?.lastLatencyMs ?? null,
            lastStatus: m?.lastStatus ?? null,
            lastError: m?.lastError ?? null,
            lastUsedAt: m?.lastUsedAt ?? null,
        };
    });
}

const HOP_BY_HOP_HEADERS = new Set([
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'upgrade',
    'te',
    'trailer',
]);

export function parseModelMapping(raw) {
    const map = new Map();
    const s = String(raw || '').trim();
    if (!s)
        return map;
    if (s.startsWith('{')) {
        try {
            const obj = JSON.parse(s);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                for (const [k, v] of Object.entries(obj)) {
                    const kk = String(k || '').trim();
                    const vv = String(v || '').trim();
                    if (kk && vv)
                        map.set(kk.toLowerCase(), vv);
                }
                return map;
            }
        }
        catch {
            // fall through to key=value syntax
        }
    }
    for (const part of s.split(/[,;\r\n]+/)) {
        const trimmed = part.trim();
        if (!trimmed)
            continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0)
            continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (k && v)
            map.set(k.toLowerCase(), v);
    }
    return map;
}

export function parseSupportedModels(raw) {
    const s = String(raw || '').trim();
    if (!s)
        return [];
    return s
        .split(/[,，;\r\n]+/)
        .map((x) => x.trim())
        .filter(Boolean);
}

function globMatch(pattern, value) {
    const p = pattern.toLowerCase();
    const v = value.toLowerCase();
    if (p === '*' || p === v)
        return true;
    if (!p.includes('*'))
        return false;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(v);
}

/**
 * Evaluates whether a custom-api account supports a given model name.
 * Returns 'exact' (mapping or literal match), 'glob' (pattern match like deepseek-*),
 * 'discovered' (synced in this endpoint's /models catalog), 'wildcard' (catch-all), or false.
 */
export function matchCustomApiAccountModel(account, modelName) {
    const target = String(modelName || '').trim();
    if (!target)
        return 'wildcard';
    if (openCodePlan(account?.credentials?.baseUrl) && isOpenCodeFreeModel(resolveCustomApiMappedModel(account, target)))
        return false;
    const lowTarget = target.toLowerCase();
    const supported = parseSupportedModels(account?.credentials?.supportedModels);
    const mapping = parseModelMapping(account?.credentials?.modelMapping);
    if (mapping.has(lowTarget))
        return 'exact';
    for (const aliasPat of mapping.keys()) {
        if (aliasPat.includes('*') && globMatch(aliasPat, target)) {
            return aliasPat === '*' ? 'wildcard' : 'glob';
        }
    }
    if (supported.length > 0) {
        let matchedGlob = false;
        let matchedWildcard = false;
        for (const pat of supported) {
            const lowPat = pat.toLowerCase();
            if (lowPat === lowTarget)
                return 'exact';
            if (globMatch(pat, target)) {
                if (pat === '*')
                    matchedWildcard = true;
                else
                    matchedGlob = true;
            }
        }
        if (matchedGlob)
            return 'glob';
        if (!matchedWildcard)
            return false;
    }
    const discovered = Array.isArray(account?.credentials?._discoveredModels) ? account.credentials._discoveredModels : [];
    if (discovered.some((d) => String(d || '').trim().toLowerCase() === lowTarget)) {
        return 'discovered';
    }
    // An explicit '*' opts into passthrough. A synced catalog (including an
    // empty one) must never turn a different endpoint into a fallback.
    if (!supported.length && (Array.isArray(account?.credentials?._discoveredModels) || mapping.size))
        return false;
    return 'wildcard';
}

// A blank legacy endpoint is not a declaration of support for an arbitrary
// global model. Direct requests and explicitly selected endpoints are separate.
export function hasCustomApiModelRules(account) {
    const c = account?.credentials;
    return Array.isArray(c?._discoveredModels) || parseSupportedModels(c?.supportedModels).length > 0 || parseModelMapping(c?.modelMapping).size > 0;
}

export function getCustomApiMatchTier(account, modelName) {
    const m = matchCustomApiAccountModel(account, modelName);
    if (m === 'exact') return 0;
    if (m === 'glob') return 1;
    if (m === 'discovered') return 2;
    if (m === 'wildcard') return 3;
    return 99;
}

export function extractCustomApiSeedModels(account) {
    const out = [];
    const seen = new Set();
    const add = (id, displayName, upstreamId) => {
        const clean = String(id || '').trim();
        if (!clean || clean.includes('*') || seen.has(clean.toLowerCase()))
            return;
        seen.add(clean.toLowerCase());
        out.push({
            modelId: clean,
            upstreamId: upstreamId || clean,
            displayName: displayName || clean,
            aliases: [],
            capabilities: inferCapabilitiesFromRemoteModel({ id: upstreamId || clean }),
        });
    };
    for (const pat of parseSupportedModels(account?.credentials?.supportedModels)) {
        add(pat, pat, pat);
    }
    for (const [aliasKey, targetId] of parseModelMapping(account?.credentials?.modelMapping).entries()) {
        add(aliasKey, `${aliasKey} → ${targetId}`, aliasKey);
    }
    return out;
}

export function customApiModelCatalog(a) {
    const filter = parseSupportedModels(a.credentials?.supportedModels);
    const check = filter.length || openCodePlan(a.credentials?.baseUrl);
    return [...new Set([
        ...extractCustomApiSeedModels(a).map(m => m.modelId),
        ...(Array.isArray(a.credentials?._discoveredModels) ? a.credentials._discoveredModels : []),
    ])].filter(id => typeof id === 'string' && id.trim() && !id.includes('*') && (!check || matchCustomApiAccountModel(a, id)))
        .map(id => ({ modelId: id, mappedModel: resolveCustomApiMappedModel(a, id) }));
}

export function resolveCustomApiMappedModel(account, requestedModel) {
    const rawReq = String(requestedModel || '').trim();
    const lowReq = rawReq.toLowerCase();
    const mapping = parseModelMapping(account?.credentials?.modelMapping);
    const exactHit = mapping.get(lowReq);
    if (exactHit)
        return exactHit;
    for (const [aliasPat, targetTpl] of mapping.entries()) {
        if (!aliasPat.includes('*'))
            continue;
        const starIdx = aliasPat.indexOf('*');
        const pre = aliasPat.slice(0, starIdx);
        const post = aliasPat.slice(starIdx + 1);
        if (lowReq.startsWith(pre) && lowReq.endsWith(post) && lowReq.length >= pre.length + post.length) {
            const captured = rawReq.slice(pre.length, post.length ? rawReq.length - post.length : undefined);
            return targetTpl.includes('*') ? targetTpl.replace('*', captured) : targetTpl;
        }
    }
    return requestedModel;
}

const CUSTOM_API_KIND_SUFFIX_MAP = {
    'openai-chat': '/chat/completions',
    'anthropic-messages': '/messages',
    'openai-responses': '/responses',
    images: '/images/generations',
    'images-edits': '/images/edits',
    'images-variations': '/images/variations',
    'audio-speech': '/audio/speech',
    'audio-transcriptions': '/audio/transcriptions',
    'audio-translations': '/audio/translations',
    embeddings: '/embeddings',
    moderations: '/moderations',
    rerank: '/rerank',
    videos: '/videos',
    'videos-generations': '/videos/generations',
    files: '/files',
    'responses-resource': '/responses',
    models: '/models',
};
const CUSTOM_API_STRIP_SUFFIXES = [
    '/chat/completions',
    '/messages',
    '/responses',
    '/images/generations',
    '/images/edits',
    '/images/variations',
    '/audio/speech',
    '/audio/transcriptions',
    '/audio/translations',
    '/embeddings',
    '/moderations',
    '/rerank',
    '/videos/generations',
    '/videos',
    '/files',
    '/models',
];
const CUSTOM_API_NON_CHAT_PROTOCOLS = new Set([
    'images',
    'images-edits',
    'images-variations',
    'audio-speech',
    'audio-transcriptions',
    'audio-translations',
    'embeddings',
    'moderations',
    'rerank',
    'videos',
    'videos-generations',
    'files',
    'responses-resource',
]);

export function buildCustomApiUrl(rawBaseUrl, kind, model = '', stream = false, subpath = '') {
    const trimmed = String(rawBaseUrl || '').trim();
    if (!trimmed) {
        throw new Error('自定义 API 端点缺少 Base URL，请先在账号设置中填写接口地址');
    }
    const rawOverride = trimmed.endsWith('#');
    const withoutHash = rawOverride ? trimmed.slice(0, -1) : trimmed;
    const isGem = kind === 'google-gemini' || kind === 'google-gemini-predict' || kind === 'google-gemini-predict-lro' || kind === 'google-gemini-operation';
    const cleanModel = encodeURIComponent(String(model || '').trim().replace(/^models\//i, ''));
    let subPathPart = '';
    let subQueryPart = '';
    if (typeof subpath === 'string' && subpath) {
        const qIdx = subpath.indexOf('?');
        if (qIdx >= 0) {
            subPathPart = subpath.slice(0, qIdx);
            subQueryPart = subpath.slice(qIdx + 1);
        }
        else {
            subPathPart = subpath;
        }
        if (subPathPart && !subPathPart.startsWith('/'))
            subPathPart = `/${subPathPart}`;
    }
    const gemSuffix = kind === 'google-gemini-predict'
        ? `/models/${cleanModel}:predict`
        : kind === 'google-gemini-predict-lro'
            ? `/models/${cleanModel}:predictLongRunning`
            : kind === 'google-gemini-operation'
                ? subPathPart
                : kind === 'google-gemini'
                    ? (stream ? `/models/${cleanModel}:streamGenerateContent` : `/models/${cleanModel}:generateContent`)
                    : '';
    const mergeSearch = (baseSearch, extraQuery) => {
        if (!extraQuery)
            return baseSearch;
        if (!baseSearch)
            return `?${extraQuery}`;
        return `${baseSearch}&${extraQuery}`;
    };
    const baseSuffix = isGem ? gemSuffix : `${CUSTOM_API_KIND_SUFFIX_MAP[kind] || '/chat/completions'}${subPathPart}`;
    let parsed;
    try {
        parsed = new URL(withoutHash);
    }
    catch {
        const clean = withoutHash.replace(/\/+$/, '');
        if (rawOverride && kind !== 'models')
            return clean;
        const verPref = /\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(clean) ? clean : (isGem ? `${clean}/v1beta` : `${clean}/v1`);
        const qs = isGem && kind === 'google-gemini' && stream ? '?alt=sse' : (subQueryPart ? `?${subQueryPart}` : '');
        return `${verPref}${baseSuffix}${qs}`;
    }
    const search = mergeSearch(parsed.search || '', subQueryPart);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (rawOverride && kind !== 'models' && !subPathPart) {
        return `${parsed.origin}${pathname}${search}`;
    }
    let rootPath = pathname.replace(/\/models\/[^/]+:(?:(?:stream)?generateContent|predict(?:LongRunning)?)$/i, '');
    for (const suf of CUSTOM_API_STRIP_SUFFIXES) {
        if (rootPath.toLowerCase().endsWith(suf)) {
            if (!subPathPart && CUSTOM_API_KIND_SUFFIX_MAP[kind] === suf) {
                return `${parsed.origin}${pathname}${search}`;
            }
            rootPath = rootPath.slice(0, -suf.length).replace(/\/+$/, '');
            break;
        }
    }
    const hasVersion = /\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(rootPath);
    const prefix = hasVersion ? rootPath : (isGem ? `${rootPath}/v1beta` : `${rootPath}/v1`);
    if (isGem) {
        const q = kind === 'google-gemini' && stream
            ? (search ? (search.includes('alt=') ? search : `${search}&alt=sse`) : '?alt=sse')
            : search;
        return `${parsed.origin}${prefix}${gemSuffix}${q}`;
    }
    return `${parsed.origin}${prefix}${baseSuffix}${search}`;
}

export function parseCustomHeaders(raw) {
    const out = {};
    const s = String(raw || '').trim();
    if (!s) return out;
    if (s.startsWith('{')) {
        try {
            const parsed = JSON.parse(s);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed)) {
                    const key = String(k || '').trim();
                    const val = v == null ? '' : String(v).trim();
                    if (key && val) out[key] = val;
                }
                return out;
            }
        } catch {
            // fall through to Key: Value line parser
        }
    }
    for (const line of s.split(/[\r\n]+/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const colon = trimmed.indexOf(':');
        if (colon <= 0) continue;
        const key = trimmed.slice(0, colon).trim();
        const val = trimmed.slice(colon + 1).trim();
        if (key && val && /^[A-Za-z0-9-]+$/.test(key)) {
            out[key] = val;
        }
    }
    return out;
}

export function buildCustomApiHeaders(account, upstreamProto, clientHeaders, keyOverride, stream = false) {
    const apiKey = keyOverride !== undefined
        ? String(keyOverride || '').trim()
        : pickCustomApiKey(account).key;
    const authStyle = String(account?.credentials?.authStyle || 'auto').trim().toLowerCase();
    const defaultUa = upstreamProto === 'anthropic-messages'
        ? 'Anthropic/JS 1.19.0'
        : upstreamProto === 'google-gemini'
            ? 'google-genai-sdk/3.7.0 gl-node/24.22.1'
            : 'OpenAI/JS 7.72.0';
    const headers = {
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        'User-Agent': defaultUa,
    };
    if (apiKey) {
        if (authStyle === 'x-goog-api-key' || (authStyle === 'auto' && upstreamProto === 'google-gemini')) {
            headers['x-goog-api-key'] = apiKey;
        }
        else if (authStyle === 'x-api-key' || (authStyle === 'auto' && upstreamProto === 'anthropic-messages')) {
            headers['x-api-key'] = apiKey;
        }
        else if (authStyle === 'raw') {
            headers.Authorization = apiKey;
        }
        else {
            headers.Authorization = apiKey.toLowerCase().startsWith('bearer ') ? apiKey : `Bearer ${apiKey}`;
        }
    }
    if (upstreamProto === 'anthropic-messages') {
        headers['anthropic-version'] = '2023-06-01';
        if (clientHeaders?.['anthropic-beta']) {
            const ep = account?.credentials?.baseUrl || account?.credentials?.endpoint || '';
            if (isOfficialAnthropicEndpoint(ep)) {
                headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
            }
            else {
                const safeBeta = sanitizeThirdPartyAnthropicBeta(clientHeaders['anthropic-beta']);
                if (safeBeta) {
                    headers['anthropic-beta'] = safeBeta;
                }
            }
        }
    }
    const parsedCustom = parseCustomHeaders(account?.credentials?.customHeaders);
    for (const [key, val] of Object.entries(parsedCustom)) {
        if (key && val && !HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
            const lowKey = key.toLowerCase();
            for (const existingKey of Object.keys(headers)) {
                if (existingKey.toLowerCase() === lowKey)
                    delete headers[existingKey];
            }
            headers[key] = val;
        }
    }
    return headers;
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default')
        return '';
    if (s === 'none' || s === 'off' || s === 'disabled')
        return 'none';
    if (s === 'minimal' || s === 'low' || s === 'medium' || s === 'high' || s === 'xhigh' || s === 'max')
        return s;
    return s;
}

function openAiChatToResponsesBody(chatBody, model, stream) {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const input = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string') {
                if (m.content.trim())
                    sysParts.push(m.content);
            }
            else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim())
                    sysParts.push(txt);
            }
            continue;
        }
        if (role === 'tool') {
            input.push({
                type: 'function_call_output',
                call_id: String(m.tool_call_id || `call_${crypto.randomBytes(4).toString('hex')}`),
                output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
            });
            continue;
        }
        if (role === 'assistant') {
            const parts = [];
            if (typeof m.content === 'string' && m.content) {
                parts.push({ type: 'output_text', text: m.content });
            }
            else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) {
                        parts.push({ type: 'output_text', text: p.text });
                    }
                }
            }
            if (parts.length > 0) {
                input.push({ type: 'message', role: 'assistant', content: parts });
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    input.push({
                        type: 'function_call',
                        call_id: String(tc.id || `call_${crypto.randomBytes(4).toString('hex')}`),
                        name: String(tc.function?.name || 'tool'),
                        arguments: typeof tc.function?.arguments === 'string'
                            ? tc.function.arguments
                            : JSON.stringify(tc.function?.arguments ?? {}),
                    });
                }
            }
            continue;
        }
        // user message
        const content = [];
        if (typeof m.content === 'string') {
            content.push({ type: 'input_text', text: m.content });
        }
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (p?.type === 'text' && typeof p.text === 'string') {
                    content.push({ type: 'input_text', text: p.text });
                }
                else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    if (imgUrl)
                        content.push({ type: 'input_image', image_url: String(imgUrl) });
                }
            }
        }
        if (content.length > 0) {
            input.push({ type: 'message', role: 'user', content });
        }
    }
    if (input.length === 0) {
        input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] });
    }
    const out = {
        model,
        input,
        stream: Boolean(stream),
    };
    if (sysParts.length > 0)
        out.instructions = sysParts.join('\n\n');
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0)
            out.max_output_tokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null)
        out.temperature = chatBody.temperature;
    if (chatBody.top_p != null)
        out.top_p = chatBody.top_p;
    const eff = normalizeOpenAiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    if (eff && eff !== 'none') {
        out.reasoning = { effort: eff, summary: 'auto' };
    }
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
        out.tools = chatBody.tools.map((t) => {
            if (t?.type === 'function' && t.function) {
                return {
                    type: 'function',
                    name: t.function.name,
                    description: t.function.description || '',
                    parameters: t.function.parameters || { type: 'object', properties: {} },
                    ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
                };
            }
            return t;
        });
    }
    if (chatBody.tool_choice !== undefined) {
        if (chatBody.tool_choice &&
            typeof chatBody.tool_choice === 'object' &&
            chatBody.tool_choice.type === 'function' &&
            chatBody.tool_choice.function?.name) {
            out.tool_choice = { type: 'function', name: String(chatBody.tool_choice.function.name) };
        }
        else {
            out.tool_choice = chatBody.tool_choice;
        }
    }
    if (typeof chatBody.parallel_tool_calls === 'boolean')
        out.parallel_tool_calls = chatBody.parallel_tool_calls;
    if (typeof chatBody.prompt_cache_key === 'string' && chatBody.prompt_cache_key.trim())
        out.prompt_cache_key = chatBody.prompt_cache_key;
    if (typeof chatBody.previous_response_id === 'string' && chatBody.previous_response_id.trim())
        out.previous_response_id = chatBody.previous_response_id;
    if (chatBody.text && typeof chatBody.text === 'object') {
        out.text = chatBody.text;
    }
    else if (chatBody.response_format && typeof chatBody.response_format === 'object') {
        out.text = { format: chatBody.response_format };
    }
    return out;
}

function inferCapabilitiesFromRemoteModel(m) {
    const id = String(m?.id || m?.model || '').trim();
    const low = id.toLowerCase();
    const maxInput = Number(m?.context_length ?? m?.max_input_tokens ?? m?.context_window ?? m?.input_token_limit ?? 0) || undefined;
    const maxOutput = Number(m?.max_output_tokens ?? m?.max_completion_tokens ?? m?.output_token_limit ?? 0) || undefined;
    const outModalities = Array.isArray(m?.architecture?.output_modalities)
        ? m.architecture.output_modalities.map((x) => String(x || '').toLowerCase())
        : [];
    const isVideo = /^(?:sora|veo|kling|runway|luma|seedance|cogvideo|hailuo|vidu|pixverse|pika|gen-[34]|ltx-video|skyreels)|(?:minimax|hunyuan|step|grok|jimeng|wanx?|mochi|allegro)[-_./].*video|^wan[-_.]?2\.[12]/i.test(low) || outModalities.includes('video');
    const isImageOnly = !isVideo && /dall-e|gpt-image|flux|sdxl|sd-?3|stable-diffusion|imagen|kolors|cogview|image-gen|recraft|ideogram|seedream|seededit|jimeng(?!.*video)|wanx(?!.*video)|qwen-image|z-image|grok-.*image|grok-imagine|midjourney|hidream|hunyuan-image|step-1x|playground-v/i.test(low);
    const isChatAndImage = !isVideo && (/gemini.*image|nano-banana|gpt-4o-image|gpt-4o-all/i.test(low) || outModalities.includes('image'));
    const isImageEdit = (isImageOnly || isChatAndImage) && /gpt-image|dall-e-2|image-edit|kontext|flux-.*edit|gemini.*image|nano-banana|gpt-4o-image|qwen-image-edit|seededit|step-1x-edit|bagel/i.test(low);
    const isAudioOnly = /^(?:tts-|whisper|gpt-4o-(?:mini-)?transcribe|gpt-4o-mini-tts)/i.test(low);
    const isEmbedding = /embedding|^bge-|^text-embedding/i.test(low);
    const isModeration = /moderation/i.test(low);
    const isRerank = /rerank/i.test(low);
    const isNonChatDedicated = (isImageOnly && !isChatAndImage) || isAudioOnly || isEmbedding || isVideo || isModeration || isRerank;
    const isReasoning = !isNonChatDedicated && /o1|o3|o4|reasoner|r1|thinking|qwq|claude-3-7|claude-sonnet-4|claude-opus-4|gemini-2\.5|gemini-3|glm-5|gpt-5|gpt-6/i.test(low);
    const isVision = !isNonChatDedicated && (/vision|4o|4\.1|4\.5|gpt-5|gpt-6|claude-3|claude-sonnet|claude-opus|gemini|qvq|vl/i.test(low) ||
        Boolean(m?.architecture?.input_modalities?.includes?.('image')));
    return {
        chat: !isNonChatDedicated,
        tools: !isNonChatDedicated,
        vision: isVision,
        reasoning: isReasoning,
        ...(isImageOnly || isChatAndImage ? { image: true, imageGeneration: true } : {}),
        ...(isImageEdit ? { imageEditing: true } : {}),
        ...(isAudioOnly || /audio/i.test(low) ? { audio: true } : {}),
        ...(isEmbedding ? { embedding: true } : {}),
        ...(isVideo ? { video: true, videoGeneration: true } : {}),
        ...(isModeration ? { moderation: true } : {}),
        ...(isRerank ? { rerank: true } : {}),
        ...(maxInput ? { maxInputTokens: maxInput } : {}),
        ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
        syncedAt: Date.now(),
    };
}

export function createCustomApiChannel(transport) {
    // An explicit key probe can recheck a cooled key. Background discovery uses eligible keys only.
    const fetchModelsWithKeyRotation = async (account, upstreamProto, baseUrl, timeoutMs, probeKey) => {
        const pool = probeKey ? null : customApiKeyPool(account);
        const probeKeys = probeKey ? [probeKey] : pool.length ? pool.filter(item => item.healthy).map(item => item.key) : [''];
        if (!probeKeys.length) throw new Error('所有 Key 已停用、处于冷却或达到日限');
        const modelsBase = upstreamProto === 'google-gemini' && !/\/v\d/i.test(String(baseUrl || '')) ? `${String(baseUrl || '').replace(/\/+$/, '')}/v1beta` : baseUrl;
        const candidateUrls = [buildCustomApiUrl(modelsBase, 'models')];
        if (String(baseUrl || '').trim().endsWith('#')) {
            const rawClean = String(baseUrl).trim().slice(0, -1).replace(/\/+$/, '');
            if (rawClean && !rawClean.toLowerCase().endsWith('/models')) {
                try {
                    const u = new URL(rawClean);
                    const rootModels = `${u.origin}/v1/models${u.search || ''}`;
                    if (!candidateUrls.includes(rootModels)) candidateUrls.push(rootModels);
                } catch {}
            }
        }
        const authStyle = String(account?.credentials?.authStyle || 'auto').trim().toLowerCase();
        let headers;
        let transportAccount;
        const defaultAuthStyle = authStyle === 'auto'
            ? (upstreamProto === 'anthropic-messages' ? 'x-api-key' : upstreamProto === 'google-gemini' ? 'x-goog-api-key' : 'bearer')
            : authStyle;
        let detectedAuthStyle;
        let res = null;
        for (const modelsUrl of candidateUrls) {
            for (let ki = 0; ki < probeKeys.length; ki++) {
                detectedAuthStyle = defaultAuthStyle;
                const effAcc = resolveCustomApiTransportAccount(account, probeKeys[ki]);
                transportAccount = effAcc;
                const candidateHeaders = buildCustomApiHeaders(account, upstreamProto, undefined, probeKeys[ki]);
                res = await transport.requestJson(effAcc, {
                    method: 'GET',
                    url: modelsUrl,
                    headers: candidateHeaders,
                    timeoutMs,
                });
                headers = candidateHeaders;
                if ((res.status === 401 || res.status === 403) && authStyle === 'auto' && upstreamProto === 'anthropic-messages' && probeKeys[ki]) {
                    const bearerHeaders = buildCustomApiHeaders({ ...account, credentials: { ...(account.credentials || {}), authStyle: 'bearer' } }, 'openai-chat', undefined, probeKeys[ki]);
                    const retryRes = await transport.requestJson(effAcc, {
                        method: 'GET',
                        url: modelsUrl,
                        headers: bearerHeaders,
                        timeoutMs,
                    });
                    if (retryRes.status !== 401 && retryRes.status !== 403) {
                        res = retryRes;
                        headers = bearerHeaders;
                        detectedAuthStyle = 'bearer';
                    }
                }
                if (res.status === 429 && isCustomApiPoolSaturationError(res.status, res.data?.error?.message || res.rawText))
                    break;
                if (res.status !== 401 && res.status !== 403 && res.status !== 429)
                    break;
            }
            if (res && res.status >= 200 && res.status < 300)
                break;
        }
        return { res, headers, detectedAuthStyle, transportAccount };
    };
    return {
        // Key diagnostics share URL building, per-key egress, auth fallback
        // and response validation with normal endpoint discovery.
        async probeModelKey(account, key) {
            if (!getCustomApiKeyProfile(account, key).enabled)
                return { ok: false, skipped: true, error: '已停用，跳过探测' };
            const { baseUrl, endpoint, upstreamProtocol } = account.credentials;
            const url = baseUrl || endpoint;
            const proto = upstreamProtocol === 'auto' ? 'openai-chat' : upstreamProtocol || 'openai-chat';
            const start = Date.now();
            let statusCode;
            let error;
            let proxyFailed = false;
            try {
                const { res } = await fetchModelsWithKeyRotation(account, proto, url, 12_000, key);
                statusCode = res.status;
                const latencyMs = Math.max(1, Date.now() - start);
                if (statusCode === 404 || statusCode === 405 || (openCodePlan(url) && statusCode >= 200 && statusCode < 300)) {
                    const modelsEndpointUnsupported = statusCode === 404 || statusCode === 405;
                    if (!modelsEndpointUnsupported) readCustomCatalog(res.data, url);
                    return { ok: false, catalogOnly: true, modelsEndpointUnsupported, statusCode, latencyMs,
                        error: (modelsEndpointUnsupported ? '上游没有模型目录' : 'OpenCode 目录无需鉴权') + '，请用对话验证 Key' };
                }
                if (statusCode >= 200 && statusCode < 300) {
                    readCustomCatalog(res.data, url);
                    recordCustomApiKeyResult(account, key, { ok: true, latencyMs, statusCode, countUsage: false });
                    return { ok: true, latencyMs, statusCode, error: null };
                }
                error = String(res.data?.error?.message || res.data?.message || 'HTTP ' + statusCode);
            } catch (err) {
                statusCode ??= 502;
                proxyFailed = ['EgressProxyUnreachableError', 'EgressProxyMissingError'].includes(err?.name);
                error = String(err?.message || err);
            }
            error = error.replaceAll(key, '***').slice(0, 140);
            const latencyMs = Math.max(1, Date.now() - start);
            const cooldown = proxyFailed ? 90_000 : statusCode === 429 ? 60_000 : [401, 402].includes(statusCode) ? 300_000 : 0;
            if (cooldown) markCustomApiKeyFailed(account, key, cooldown, error, statusCode, '', false);
            else recordCustomApiKeyResult(account, key, { ok: false, statusCode, latencyMs, errorMsg: error, countUsage: false });
            return { ok: false, statusCode, latencyMs, error };
        },
        meta: {
            id: 'custom-api',
            name: '自定义 API 直连',
            shortName: '自定义 API',
            region: 'global',
            badge: 'Custom Upstream',
            description: '自定义第三方/官方 API 直连专区：支持 OpenAI (/chat/completions)、Anthropic (/v1/messages)、OpenAI Responses (/v1/responses) 三协议无缝互转，多供应商接入、按模型通配/精准路由、模型映射与余额探活',
            defaultEndpoint: 'https://api.openai.com/v1',
            defaultMaxConcurrency: 10,
            defaultCheckinCron: '0 9 * * *',
            defaultClaimCron: '0 9 * * *',
            loginModes: [
                {
                    id: 'token',
                    label: '自定义 API 端点配置（直连 / 绑定代理）',
                    description: '填写 Base URL、API Key 与协议即可立即直连调用，支持多供应商共存、模型映射与自动同步模型列表',
                },
            ],
            authFields: [
                { key: 'baseUrl', label: 'Base URL / 接口地址', type: 'text', required: true, placeholder: '如 https://api.openai.com/v1 或 https://api.anthropic.com' },
                { key: 'apiKey', label: 'API Key / 多 Key 池（多个用逗号分隔可自动轮询）', type: 'password', required: true, placeholder: 'sk-...（支持填多个，逗号分隔自动轮询）' },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议格式',
                    type: 'select',
                    default: 'openai-chat',
                    options: [
                        { label: '全协议自动透传 (Chat / Responses / Messages / 生图 / 语音 / 视频)', value: 'auto' },
                        { label: 'OpenAI 兼容 (/chat/completions)', value: 'openai-chat' },
                        { label: 'Anthropic 原生 (/v1/messages)', value: 'anthropic-messages' },
                        { label: 'OpenAI Responses (/v1/responses)', value: 'openai-responses' },
                        { label: 'Google Gemini 原生 (/v1beta/models/*)', value: 'google-gemini' },
                    ],
                },
                {
                    key: 'authStyle',
                    label: '鉴权 Header 方式',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动适配（OpenAI 用 Bearer，Anthropic 用 x-api-key）', value: 'auto' },
                        { label: 'Authorization: Bearer <key>', value: 'bearer' },
                        { label: 'x-api-key: <key>', value: 'x-api-key' },
                        { label: 'Authorization: <key>（无 Bearer 前缀）', value: 'raw' },
                    ],
                },
                { key: 'supportedModels', label: '限定支持模型（逗号分隔，支持 * 通配，留空按同步目录，未配置且未同步时通配）', type: 'text', required: false, placeholder: '如 deepseek-* 或 gpt-4o, claude-sonnet-4-6（* = 所有模型）' },
                { key: 'modelMapping', label: '模型名映射（可选，格式 alias=upstream）', type: 'text', required: false, placeholder: '如 claude-sonnet-4-6=anthropic/claude-sonnet-4' },
                { key: 'customHeaders', label: '自定义请求头 JSON（可选）', type: 'text', required: false, placeholder: '{"HTTP-Referer":"https://example.com","X-Title":"MyApp"}' },
                { key: 'weight', label: '轮询权重（1-100，用于加权轮询，默认 10）', type: 'text', default: '10', required: false, placeholder: '10' },
                { key: 'balanceEndpoint', label: '自定义余额查询路径（可选，留空自动探测）', type: 'text', required: false, placeholder: '如 /user/balance 或完整 URL' },
                { key: 'timeoutMs', label: '单次上游超时上限 ms（可选，默认跟随全局）', type: 'text', required: false, placeholder: '如 90000' },
                { key: 'extraBodyJson', label: '默认请求体附加参数 JSON（可选，缺省填充）', type: 'text', required: false, placeholder: '{"temperature":0.7,"max_tokens":4096}' },
            ],
            activities: [
                {
                    id: 'probe_balance',
                    name: '探测连通性与余额',
                    description: '自动检测接口延迟、可用模型数，并自动兼容探测 DeepSeek / OpenRouter / Moonshot / 硅基流动 / OneAPI 余额',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: [],
        },
        prepareChatRequest(account, req) {
            const rawProto = String(account.credentials?.upstreamProtocol || 'openai-chat').trim();
            const isAutoProto = rawProto === 'auto';
            const baseUrl = account.credentials?.baseUrl || account.credentials?.endpoint;
            const upstreamProto = isAutoProto
                ? (isGoogleGeminiEndpoint(baseUrl)
                    ? 'google-gemini'
                    : req.rawProtocol === 'responses'
                        ? 'openai-responses'
                        : req.rawProtocol === 'anthropic'
                            ? 'anthropic-messages'
                            : 'openai-chat')
                : (rawProto === 'anthropic-messages' || rawProto === 'openai-responses' || rawProto === 'google-gemini'
                    ? rawProto
                    : 'openai-chat');
            const mappedModel = req.upstreamModel ? resolveCustomApiMappedModel(account, req.upstreamModel) : '';
            const plan = openCodePlan(baseUrl);
            if (plan && isOpenCodeFreeModel(mappedModel))
                throw Object.assign(new Error('该免费模型仅限 OpenCode 官方客户端'), { statusCode: 403, code: 'CUSTOM_KEY_UNAVAILABLE' });
            if (plan && !getCustomApiKeyCount(account))
                throw Object.assign(new Error('请为 OpenCode ' + plan + ' 配置 Console API Key'), { statusCode: 400, code: 'CUSTOM_KEY_UNAVAILABLE' });
            const isNonChat = CUSTOM_API_NON_CHAT_PROTOCOLS.has(req.protocol);
            const isImg = req.protocol === 'images' || req.protocol === 'images-edits' || req.protocol === 'images-variations';
            const isVid = req.protocol === 'videos' || req.protocol === 'videos-generations';
            const kind = isNonChat ? req.protocol : upstreamProto;
            const pickedKey = pickCustomApiKey(account, {
                model: mappedModel,
                keyIndex: req.keyIndex == null ? undefined : Number(req.keyIndex),
                keyFingerprint: req.keyFingerprint,
            });
            const transportAccount = resolveCustomApiTransportAccount(account, pickedKey.key);
            const rawExtraBody = String(account.credentials?.extraBodyJson || '').trim();
            const extraBodyMode = String(account.credentials?.extraBodyMode || 'default').trim().toLowerCase();
            const stripFieldList = String(account.credentials?.stripFields || '').split(/[,，;\r\n]+/).map((x) => x.trim()).filter(Boolean);
            let extraBodyDefaults = null;
            if (rawExtraBody) {
                try {
                    const parsedExtra = JSON.parse(rawExtraBody);
                    if (parsedExtra && typeof parsedExtra === 'object' && !Array.isArray(parsedExtra)) {
                        extraBodyDefaults = parsedExtra;
                    }
                } catch {}
            }
            const rawTimeoutMs = Number(account.credentials?.timeoutMs ?? 0);
            const timeoutMsOverride = Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 1000 && rawTimeoutMs <= 300000
                ? Math.round(rawTimeoutMs)
                : undefined;
            const applyExtraBody = (targetObj) => {
                if (!targetObj || typeof targetObj !== 'object')
                    return targetObj;
                for (const sf of stripFieldList) {
                    if (sf !== 'model' && sf !== 'messages' && sf !== 'input' && sf !== 'contents') {
                        delete targetObj[sf];
                    }
                }
                if (extraBodyDefaults) {
                    for (const [k, v] of Object.entries(extraBodyDefaults)) {
                        if (k === 'model' || k === 'messages' || k === 'input' || k === 'contents' || k === 'stream')
                            continue;
                        if (extraBodyMode === 'override' || targetObj[k] === undefined)
                            targetObj[k] = v;
                    }
                }
                return targetObj;
            };
            const lblPart = pickedKey.label ? `(${pickedKey.label})` : '';
            const keyTag = pickedKey.total > 1 ? ` · Key #${pickedKey.index + 1}/${pickedKey.total}${lblPart}` : (lblPart ? ` · ${pickedKey.label}` : '');
            const keyMeta = {
                resolvedModel: mappedModel,
                selectedKey: pickedKey.key,
                selectedKeyIndex: pickedKey.index,
                selectedKeyFingerprint: pickedKey.fingerprint || '',
                selectedKeyLabel: pickedKey.label || '',
                selectedKeyHasOwnProxy: Boolean(transportAccount && transportAccount._keyProxyOverride),
                transportAccount,
                totalKeys: pickedKey.total,
                healthyKeysRemaining: pickedKey.healthyRemaining,
            };
            // Gemini native image generation / editing / variations (/v1/images/*)
            if (isImg && upstreamProto === 'google-gemini') {
                const gemHeaders = buildCustomApiHeaders(account, 'google-gemini', req.clientHeaders, pickedKey.key, false);
                const aspectRatio = openAiSizeToGeminiAspectRatio(req.body?.size || req.body?.aspect_ratio);
                const imageSize = openAiQualityToGeminiImageSize(req.body?.quality, req.body?.image_size || req.body?.resolution);
                const outFmt = String(req.body?.output_format || '').trim().toLowerCase();
                const outputMimeType = outFmt === 'jpeg' || outFmt === 'jpg'
                    ? 'image/jpeg'
                    : outFmt === 'webp'
                        ? 'image/webp'
                        : outFmt === 'png'
                            ? 'image/png'
                            : undefined;
                if (req.protocol === 'images' && /^imagen/i.test(mappedModel)) {
                    const predUrl = buildCustomApiUrl(baseUrl, 'google-gemini-predict', mappedModel, false);
                    const sampleCount = Math.max(1, Math.min(4, Number(req.body?.n || 1) || 1));
                    return {
                        url: predUrl,
                        method: 'POST',
                        headers: gemHeaders,
                        body: {
                            instances: [{ prompt: String(req.body?.prompt || '') }],
                            parameters: {
                                sampleCount,
                                ...(aspectRatio ? { aspectRatio } : {}),
                                ...(imageSize ? { sampleImageSize: imageSize } : {}),
                                ...(outputMimeType ? { outputOptions: { mimeType: outputMimeType } } : {}),
                            },
                        },
                        disguiseReport: `自定义 API 直连 [Google Imagen → ${mappedModel}${keyTag}]`,
                        upstreamProtocol: 'google-gemini',
                        responseAdapter: 'gemini-imagen',
                        ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                        ...keyMeta,
                    };
                }
                const gemUrl = buildCustomApiUrl(baseUrl, 'google-gemini', mappedModel, false);
                const parts = [];
                if (req.protocol === 'images-edits' || req.protocol === 'images-variations') {
                    const mpFiles = Array.isArray(req.multipartParts)
                        ? req.multipartParts.filter((p) => p && p.isFile && p.buffer && (p.name === 'image' || p.name === 'image[]' || p.name === 'mask'))
                        : [];
                    if (mpFiles.length > 0) {
                        for (const f of mpFiles) {
                            parts.push({ inlineData: { mimeType: f.contentType || 'image/png', data: f.buffer.toString('base64') } });
                        }
                    }
                    else {
                        const rawImgs = Array.isArray(req.body?.image) ? req.body.image : (req.body?.image ? [req.body.image] : []);
                        for (const rawImg of rawImgs) {
                            const parsed = parseBase64DataUrl(rawImg);
                            if (parsed)
                                parts.push({ inlineData: parsed });
                        }
                    }
                }
                const fallbackPrompt = req.protocol === 'images-variations'
                    ? 'Create a high-quality artistic variation of this image while preserving its core subject and composition.'
                    : 'Generate an image';
                parts.push({ text: String(req.body?.prompt || fallbackPrompt) });
                const imageConfig = {
                    ...(aspectRatio ? { aspectRatio } : {}),
                    ...(imageSize ? { imageSize } : {}),
                };
                const candidateCount = Number(req.body?.n || 0);
                return {
                    url: gemUrl,
                    method: 'POST',
                    headers: gemHeaders,
                    body: {
                        contents: [{ role: 'user', parts }],
                        generationConfig: {
                            responseModalities: ['TEXT', 'IMAGE'],
                            ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
                            ...(Number.isFinite(candidateCount) && candidateCount > 1 ? { candidateCount: Math.min(4, Math.round(candidateCount)) } : {}),
                        },
                    },
                    disguiseReport: `自定义 API 直连 [Google Gemini Image → ${mappedModel}${keyTag}]`,
                    upstreamProtocol: 'google-gemini',
                    responseAdapter: 'gemini-inline-image',
                    ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                    ...keyMeta,
                };
            }
            // Google Gemini Veo native video generation / LRO polling / content download (/v1/videos*)
            if (isVid && upstreamProto === 'google-gemini') {
                const method = String(req.httpMethod || 'POST').toUpperCase();
                const gemHeaders = buildCustomApiHeaders(account, 'google-gemini', req.clientHeaders, pickedKey.key, false);
                const rawSub = String(req.upstreamSubpath || '').split('?')[0].replace(/^\/+/, '');
                if (method === 'POST' && !rawSub) {
                    const veoModel = mappedModel || 'veo-3.0-generate-001';
                    const veoUrl = buildCustomApiUrl(baseUrl, 'google-gemini-predict-lro', veoModel, false);
                    const veoBody = buildGeminiVeoRequest(req.body, req.multipartParts);
                    return {
                        url: veoUrl,
                        method: 'POST',
                        headers: gemHeaders,
                        body: veoBody,
                        disguiseReport: `自定义 API 直连 [Google Veo → ${veoModel}${keyTag}]`,
                        upstreamProtocol: 'google-gemini',
                        responseAdapter: 'gemini-veo-create',
                        veoMeta: {
                            model: veoModel,
                            seconds: req.body?.seconds ?? req.body?.duration,
                            size: req.body?.size,
                        },
                        ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                        ...keyMeta,
                    };
                }
                if (method === 'GET' && rawSub) {
                    const isContent = /\/content$/i.test(rawSub);
                    const videoId = rawSub.replace(/\/content$/i, '').split('/')[0];
                    const opName = decodeVeoVideoId(videoId);
                    if (opName) {
                        const opUrl = buildCustomApiUrl(baseUrl, 'google-gemini-operation', '', false, opName);
                        delete gemHeaders['Content-Type'];
                        gemHeaders.Accept = 'application/json';
                        return {
                            url: opUrl,
                            method: 'GET',
                            headers: gemHeaders,
                            body: undefined,
                            disguiseReport: `自定义 API 直连 [Google Veo ${isContent ? 'Content' : 'Status'} → ${videoId.slice(0, 18)}…${keyTag}]`,
                            upstreamProtocol: 'google-gemini',
                            responseAdapter: isContent ? 'gemini-veo-content' : 'gemini-veo-poll',
                            veoMeta: {
                                videoId,
                                operationName: opName,
                                model: mappedModel,
                            },
                            ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                            ...keyMeta,
                        };
                    }
                }
            }
            if (isNonChat) {
                const method = String(req.httpMethod || 'POST').toUpperCase();
                const nonChatUrl = buildCustomApiUrl(baseUrl, kind, mappedModel, false, req.upstreamSubpath || '');
                const wantsSse = Boolean(req.stream);
                const nonChatHeaders = buildCustomApiHeaders(account, 'openai-chat', req.clientHeaders, pickedKey.key, wantsSse);
                let outBody;
                if (method === 'GET' || method === 'DELETE') {
                    delete nonChatHeaders['Content-Type'];
                    nonChatHeaders.Accept = '*/*';
                    outBody = undefined;
                }
                else if (Array.isArray(req.multipartParts) && req.multipartParts.length > 0) {
                    const mp = buildMultipartFormData(req.multipartParts, mappedModel ? { model: mappedModel } : {});
                    nonChatHeaders['Content-Type'] = mp.contentType;
                    nonChatHeaders.Accept = wantsSse ? 'text/event-stream' : '*/*';
                    outBody = mp.body;
                }
                else {
                    if (req.protocol === 'audio-speech') {
                        nonChatHeaders.Accept = '*/*';
                    }
                    else if (wantsSse) {
                        nonChatHeaders.Accept = 'text/event-stream';
                    }
                    outBody = req.body && typeof req.body === 'object'
                        ? { ...req.body, ...(mappedModel ? { model: mappedModel } : {}) }
                        : req.body;
                }
                const protoTag = req.protocol === 'images' || req.protocol === 'images-edits' || req.protocol === 'images-variations'
                    ? 'Images'
                    : req.protocol.startsWith('audio-')
                        ? 'Audio'
                        : req.protocol === 'embeddings'
                            ? 'Embeddings'
                            : req.protocol === 'videos' || req.protocol === 'videos-generations'
                                ? 'Videos'
                                : req.protocol === 'files'
                                    ? 'Files'
                                    : req.protocol === 'responses-resource'
                                        ? 'Responses'
                                        : req.protocol;
                return {
                    url: nonChatUrl,
                    method,
                    headers: nonChatHeaders,
                    body: outBody,
                    disguiseReport: `自定义 API 直连 [${protoTag}${mappedModel ? ` → ${mappedModel}` : ''}${keyTag}]`,
                    upstreamProtocol: 'openai-chat',
                    rawPassthrough: true,
                    ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                    ...keyMeta,
                };
            }
            const url = buildCustomApiUrl(baseUrl, kind, mappedModel, Boolean(req.stream));
            const headers = buildCustomApiHeaders(account, upstreamProto, req.clientHeaders, pickedKey.key, !isImg && Boolean(req.stream));
            if (!isImg && upstreamProto === 'google-gemini') {
                const gemBody = applyExtraBody(openAiChatToGeminiBody({ ...req.body, model: mappedModel }, mappedModel));
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: gemBody,
                    disguiseReport: `自定义 API 直连 [Google Gemini → ${mappedModel}${keyTag}]`,
                    upstreamProtocol: 'google-gemini',
                    forceUpstreamStream: true,
                    ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                    ...keyMeta,
                };
            }
            if (upstreamProto === 'anthropic-messages') {
                const useNativeAnth = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                const rawAnthBase = useNativeAnth
                    ? (isOfficialAnthropicEndpoint(url)
                        ? { ...req.rawBody, model: mappedModel }
                        : sanitizeThirdPartyAnthropicBody({ ...req.rawBody, model: mappedModel }))
                    : openAiChatToAnthropicBody({ ...req.body, model: mappedModel }, mappedModel);
                const anthBody = applyExtraBody(rawAnthBase);
                anthBody.stream = Boolean(req.stream);
                if (useNativeAnth && req.applyReasoningOverrideToRaw) {
                    const effRaw = req.body?.reasoning_effort;
                    const sEff = typeof effRaw === 'string' ? effRaw.trim().toLowerCase() : '';
                    if (sEff === 'none' || sEff === 'off' || sEff === 'disabled') {
                        anthBody.thinking = { type: 'disabled' };
                    }
                    else if (sEff) {
                        const officialAnth = isOfficialAnthropicEndpoint(url);
                        const budgetMap = officialAnth
                            ? { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32768, max: 32768 }
                            : { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32000, max: 32000 };
                        const budget = budgetMap[sEff] ?? 10240;
                        anthBody.thinking = { type: 'enabled', budget_tokens: budget };
                        // Anthropic rejects temperature/top_p/top_k and forced tool_choice when extended thinking is enabled, and requires max_tokens > budget_tokens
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
                    }
                }
                if (!isOfficialAnthropicEndpoint(url) && anthBody.thinking && typeof anthBody.thinking === 'object' && anthBody.thinking.type === 'enabled') {
                    const b = Number(anthBody.thinking.budget_tokens);
                    if (Number.isFinite(b) && b > 32000) {
                        anthBody.thinking = { ...anthBody.thinking, budget_tokens: 32000 };
                    }
                }
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: anthBody,
                    disguiseReport: `自定义 API 直连 [Anthropic Messages${useNativeAnth ? ' 原生透传' : ''} → ${mappedModel}${keyTag}]`,
                    upstreamProtocol: 'anthropic-messages',
                    ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                    ...keyMeta,
                };
            }
            if (upstreamProto === 'openai-responses') {
                const useNativeResp = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                let respBody;
                if (useNativeResp) {
                    respBody = sanitizeNativeResponsesBody(req.rawBody, {
                        allowNativeCompactionTrigger: isOfficialOpenAiEndpoint(url),
                        stripPreviousResponseId: Boolean(req.isFailoverAttempt || !req.stickyHit),
                    });
                    respBody.model = mappedModel;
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
                    applyExtraBody(respBody);
                }
                else {
                    respBody = applyExtraBody(openAiChatToResponsesBody(req.body, mappedModel, req.stream));
                }
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: respBody,
                    disguiseReport: `自定义 API 直连 [OpenAI Responses${useNativeResp ? ' 原生透传' : ''} → ${mappedModel}${keyTag}]`,
                    upstreamProtocol: 'openai-responses',
                    ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                    ...keyMeta,
                };
            }
            const body = { ...req.body, model: mappedModel, stream: Boolean(req.stream) };
            delete body.text;
            delete body.context_management;
            if (req.rawProtocol && req.rawProtocol !== 'openai') {
                delete body.prompt_cache_key;
                delete body.output_config;
                if (req.rawProtocol === 'anthropic' || req.rawProtocol === 'responses') {
                    delete body.metadata;
                }
            }
            if (!isOfficialOpenAiEndpoint(url)) {
                if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                    body.max_tokens = body.max_completion_tokens;
                }
                delete body.max_completion_tokens;
            }
            if (Array.isArray(body.messages)) {
                const maybeRoleFixed = !isOfficialOpenAiEndpoint(url)
                    ? body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m))
                    : body.messages;
                body.messages = sanitizeToolHistory(maybeRoleFixed).messages.map((m) => {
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
            else if (!req.stream) {
                delete body.stream_options;
            }
            applyExtraBody(body);
            return {
                url,
                method: 'POST',
                headers,
                body,
                disguiseReport: `自定义 API 直连 [OpenAI Chat → ${mappedModel}${keyTag}]`,
                upstreamProtocol: 'openai-chat',
                ...(timeoutMsOverride ? { timeoutMsOverride } : {}),
                ...keyMeta,
            };
        },
        classifyUpstreamError(status, body) {
            if (status === 401)
                return 'token_expired';
            const txt = JSON.stringify(body || '').toLowerCase();
            if (status === 402)
                return 'quota_limited';
            if (status === 529)
                return 'concurrency_limited';
            if (status === 429) {
                const isHardQuota = /insufficient|exceeded your current quota|credit balance|billing|余额不足|积分不足|额度已用完|额度不足|quota.*exhaust/i.test(txt);
                if (!isHardQuota && (isCustomApiPoolSaturationError(status, txt) || isPoolOrConcurrencyRateLimitText(txt) || /\b(?:tpm|rpm|rate_limit_error|toomanyrequests|too many requests|concurrency)\b/i.test(txt))) {
                    return 'concurrency_limited';
                }
                return 'quota_limited';
            }
            if (status === 403) {
                if (txt.includes('insufficient') || txt.includes('quota') || txt.includes('balance') || txt.includes('余额') || txt.includes('额度') || txt.includes('credit')) {
                    return 'quota_limited';
                }
                // A permissions or plan refusal does not invalidate a key.
                return /invalid[_ ]api[_ ]key|api[_ ]key[_ ](?:expired|invalid)|key suspended/.test(txt) ? 'token_expired' : 'fatal';
            }
            if (status === 400 || status === 404 || status === 413 || status === 422) {
                if (txt.includes('api_key_invalid') || txt.includes('api key not valid') || txt.includes('invalid api key') || txt.includes('invalid_api_key') || txt.includes('api key expired') || txt.includes('api_key_expired') || txt.includes('expired api key') || txt.includes('key suspended')) {
                    return 'token_expired';
                }
                if (status === 400 && /content.?filter|content.?policy|safety|guardrail|moderation|datainspectionfailed|sensitive|违规|敏感/i.test(txt)) {
                    return 'content_blocked';
                }
                if (!isContextLengthError(status, txt) && (txt.includes('insufficient') || txt.includes('quota') || txt.includes('balance') || txt.includes('余额') || txt.includes('额度') || txt.includes('credit'))) {
                    return 'quota_limited';
                }
                return 'fatal';
            }
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null)
                return parsed;
            const txt = JSON.stringify(body || '').toLowerCase();
            if (status === 529 || isCustomApiPoolSaturationError(status, txt)) {
                return 12_000;
            }
            if (status === 429 && /\b(?:tpm|rpm|rate_limit_error|toomanyrequests|too many requests)\b/i.test(txt)) {
                return 8_000;
            }
            return undefined;
        },
        async executeActivity(activityId, account) {
            if (activityId !== 'probe_balance') {
                return { success: false, message: `自定义 API 专区不支持动作: ${activityId}` };
            }
            const baseUrl = String(account.credentials?.baseUrl || account.credentials?.endpoint || '').trim();
            if (!baseUrl) {
                return { success: false, message: '请先填写 Base URL / 接口地址' };
            }
            const rawProto = String(account.credentials?.upstreamProtocol || 'openai-chat').trim();
            const upstreamProto = rawProto === 'anthropic-messages' || rawProto === 'openai-responses' || rawProto === 'google-gemini' ? rawProto : 'openai-chat';
            let headers;
            let transportAccount;
            let catalog;
            const t0 = Date.now();
            // 1. Check /models connectivity & latency (rotate keys if pool has multiple keys and one hits 401/403)
            let modelsOk = false;
            let modelsCount = 0;
            let modelsStatus = 0;
            let modelsErr = '';
            let rotatedModelsList = [];
            let detectedAuthStyle = String(account?.credentials?.authStyle || 'auto').trim().toLowerCase();
            try {
                const rotated = await fetchModelsWithKeyRotation(account, upstreamProto, baseUrl, 15_000);
                headers = rotated.headers;
                transportAccount = rotated.transportAccount;
                if (rotated.detectedAuthStyle) detectedAuthStyle = rotated.detectedAuthStyle;
                const mRes = rotated.res;
                modelsStatus = mRes.status;
                if (mRes.status >= 200 && mRes.status < 300) {
                    catalog = readCustomCatalog(mRes.data, baseUrl);
                    modelsOk = true;
                    rotatedModelsList = catalog.models.map(m => m.id);
                    modelsCount = rotatedModelsList.length;
                }
                else if (mRes.status === 401 || mRes.status === 403) {
                    return {
                        success: false,
                        message: `鉴权失败 (HTTP ${mRes.status}): ${mRes.data?.error?.message || mRes.data?.message || String(mRes.rawText || '').slice(0, 120)}`,
                    };
                }
                else {
                    modelsErr = mRes.data?.error?.message || mRes.data?.message || `HTTP ${mRes.status}`;
                }
            }
            catch (err) {
                return { success: false, message: `模型目录探测失败：${err?.message || String(err)}`, data: { modelsStatus } };
            }
            const latencyMs = Math.max(1, Date.now() - t0);
            let sampleModels = [];
            if (modelsOk) {
                recordCustomApiLatency(account.id, latencyMs);
                try {
                    const rotatedData = Array.isArray(rotatedModelsList) ? rotatedModelsList : [];
                    sampleModels = rotatedData.slice(0, 20);
                } catch {}
            }

            if (catalog?.plan) {
                const hasKey = Boolean(getCustomApiKeyCount(account));
                const note = hasKey ? '尚未验证密钥与推理权限，请在端点内测试对话' : '请填写 Console API Key 后测试对话';
                return {
                    success: hasKey,
                    message: `OpenCode ${catalog.plan} 公开目录可读，已排除 ${catalog.excluded} 个仅限官方客户端的免费模型。${note}。`,
                    data: { latencyMs, modelsCount, modelsStatus, sampleModels, allModels: rotatedModelsList.slice(0, 300), detectedAuthStyle, catalogOnly: true },
                };
            }

            // 2. Keep billing queries on the same per-key egress as /models.
            let originRoot = baseUrl.replace(/#$/, '').split('?')[0].replace(/\/+$/, '');
            try {
                const u = new URL(originRoot);
                let p = u.pathname.replace(/\/+$/, '');
                p = p.replace(/\/(chat\/completions|messages|responses|images\/generations|images\/edits|models)$/i, '');
                p = p.replace(/\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i, '');
                if (u.hostname.toLowerCase().includes('openrouter') && p.toLowerCase() === '/api') {
                    p = '';
                }
                originRoot = `${u.origin}${p}`.replace(/\/+$/, '');
            }
            catch {
                originRoot = originRoot
                    .replace(/\/(chat\/completions|messages|responses|models)$/i, '')
                    .replace(/\/v\d+(?:beta\d*|alpha\d*)?$/i, '')
                    .replace(/\/+$/, '');
            }
            const customBal = String(account.credentials?.balanceEndpoint || '').trim();
            const candidates = [];
            if (customBal) {
                candidates.push({ kind: 'custom', url: /^https?:\/\//i.test(customBal) ? customBal : `${originRoot}/${customBal.replace(/^\/+/, '')}` });
            }
            else {
                const low = baseUrl.toLowerCase();
                if (low.includes('deepseek'))
                    candidates.push({ kind: 'deepseek', url: `${originRoot}/user/balance` });
                else if (low.includes('openrouter'))
                    candidates.push({ kind: 'openrouter', url: `${originRoot}/api/v1/auth/key` });
                else if (low.includes('moonshot'))
                    candidates.push({ kind: 'moonshot', url: `${originRoot}/v1/users/me/balance` });
                else if (low.includes('siliconflow'))
                    candidates.push({ kind: 'siliconflow', url: `${originRoot}/v1/user/info` });
                else
                    candidates.push({ kind: 'oneapi', url: `${originRoot}/v1/dashboard/billing/subscription` });
            }

            for (const c of candidates) {
                try {
                    const bRes = await transport.requestJson(transportAccount, {
                        method: 'GET',
                        url: c.url,
                        headers,
                        timeoutMs: 10_000,
                    });
                    if (bRes.status < 200 || bRes.status >= 300 || !bRes.data || typeof bRes.data !== 'object')
                        continue;
                    const d = bRes.data;
                    let remain = null;
                    let total = null;
                    let unit = 'USD';
                    if (Array.isArray(d.balance_infos) && d.balance_infos.length > 0) {
                        remain = Number(d.balance_infos[0].total_balance ?? 0);
                        unit = String(d.balance_infos[0].currency || 'CNY');
                    }
                    else if (d.data?.limit_remaining != null) {
                        remain = Number(d.data.limit_remaining);
                        total = d.data.limit != null ? Number(d.data.limit) : null;
                        unit = 'USD';
                    }
                    else if (d.data?.available_balance != null) {
                        remain = Number(d.data.available_balance);
                        unit = 'CNY';
                    }
                    else if (d.data?.totalBalance != null) {
                        remain = Number(d.data.totalBalance);
                        unit = 'CNY';
                    }
                    else if (d.hard_limit_usd != null) {
                        total = Number(d.hard_limit_usd);
                        remain = total;
                        unit = 'USD';
                        // OneAPI/NewAPI/OpenAI billing: subtract total_usage (in cents) from hard_limit_usd
                        try {
                            const endD = new Date();
                            const startD = new Date(endD.getTime() - 99 * 86400_000);
                            const fmt = (dt) => dt.toISOString().slice(0, 10);
                            const usageUrl = `${originRoot}/v1/dashboard/billing/usage?start_date=${fmt(startD)}&end_date=${fmt(endD)}`;
                            const uRes = await transport.requestJson(transportAccount, {
                                method: 'GET',
                                url: usageUrl,
                                headers,
                                timeoutMs: 8_000,
                            });
                            if (uRes.status >= 200 && uRes.status < 300 && uRes.data?.total_usage != null && Number.isFinite(Number(uRes.data.total_usage))) {
                                remain = Math.max(0, total - Number(uRes.data.total_usage) / 100);
                            }
                        }
                        catch {
                            // keep hard_limit_usd if usage endpoint unavailable
                        }
                    }
                    else if (d.balance != null && Number.isFinite(Number(d.balance))) {
                        remain = Number(d.balance);
                        unit = '点';
                    }
                    else if (d.total_available != null && Number.isFinite(Number(d.total_available))) {
                        remain = Number(d.total_available);
                        total = d.total_granted != null ? Number(d.total_granted) : null;
                        unit = 'USD';
                    }
                    else if (d.data?.balance != null && Number.isFinite(Number(d.data.balance))) {
                        remain = Number(d.data.balance);
                        unit = String(d.data.currency || 'USD');
                    }
                    else if (d.data?.credit_balance != null && Number.isFinite(Number(d.data.credit_balance))) {
                        remain = Number(d.data.credit_balance);
                        unit = 'USD';
                    }
                    else if (d.credits != null && Number.isFinite(Number(d.credits))) {
                        remain = Number(d.credits);
                        unit = '点';
                    }
                    if (remain !== null && Number.isFinite(remain)) {
                        const rounded = Math.round(remain * 100) / 100;
                        return {
                            success: true,
                            message: `连通正常 (${latencyMs}ms${modelsOk ? ` · ${modelsCount} 个模型` : ''})，剩余余额 ${rounded} ${unit}`,
                            rewardSummary: `${rounded} ${unit}`,
                            quotaUpdate: {
                                remain: rounded,
                                remainKnown: true,
                                total: total != null ? Math.round(total * 100) / 100 : null,
                                used: total != null ? Math.max(0, Math.round((total - rounded) * 100) / 100) : null,
                                remainCredits: rounded,
                                packages: [{ id: c.kind, name: `账户余额 (${unit})`, total: total ?? rounded, remain: rounded, used: 0, unit, expiresAt: null, isPaid: true }],
                                updatedAt: Date.now(),
                            },
                            data: { latencyMs, modelsCount, modelsStatus, sampleModels, allModels: rotatedModelsList.slice(0, 300), detectedAuthStyle, balance: d },
                        };
                    }
                }
                catch {
                    // ignore balance probe errors when connectivity already succeeded
                }
            }

            if (modelsOk) {
                return {
                    success: true,
                    message: `模型目录可读 (${latencyMs}ms · 探测到 ${modelsCount} 个模型；上游未公开余额接口)`,
                    rewardSummary: `${modelsCount} 模型 · ${latencyMs}ms`,
                    data: { latencyMs, modelsCount, modelsStatus, sampleModels, allModels: rotatedModelsList.slice(0, 300), detectedAuthStyle },
                };
            }
            const hasManualModels = parseSupportedModels(account?.credentials?.supportedModels).length > 0 ||
                (Array.isArray(account?.credentials?._discoveredModels) && account.credentials._discoveredModels.length > 0);
            if ((modelsStatus === 404 || modelsStatus === 405) && hasManualModels) {
                recordCustomApiLatency(account.id, latencyMs);
                return {
                    success: true,
                    message: `服务器可达 (${latencyMs}ms · 上游未开放 GET /models，已使用手动模型规则)`,
                    rewardSummary: `可达 · ${latencyMs}ms`,
                    data: { latencyMs, modelsCount: 0, modelsStatus, modelsEndpointUnsupported: true, sampleModels: [], allModels: [], detectedAuthStyle },
                };
            }
            return {
                success: false,
                message: `端点 /models 返回异常 (${modelsErr || `HTTP ${modelsStatus}`})，耗时 ${latencyMs}ms`,
                data: { latencyMs, modelsStatus, sampleModels: [] },
            };
        },
        async syncModels(account) {
            const baseUrl = String(account.credentials?.baseUrl || account.credentials?.endpoint || '').trim();
            if (!baseUrl) {
                throw new Error('自定义 API 端点缺少 Base URL，无法同步模型');
            }
            const rawProto = String(account.credentials?.upstreamProtocol || 'openai-chat').trim();
            const upstreamProto = rawProto === 'anthropic-messages' || rawProto === 'openai-responses' || rawProto === 'google-gemini' ? rawProto : 'openai-chat';
            const supportedFilter = parseSupportedModels(account.credentials?.supportedModels);
            const mapping = parseModelMapping(account.credentials?.modelMapping);
            const plan = openCodePlan(baseUrl);
            if (plan && !getCustomApiKeyCount(account)) throw new Error('OpenCode 公开目录不能验证权限，请先配置 Console API Key');
            const restricted = id => plan && isOpenCodeFreeModel(resolveCustomApiMappedModel(account, id));

            let list = [];
            try {
                const { res } = await fetchModelsWithKeyRotation(account, upstreamProto, baseUrl, 20_000);
                if (res.status === 401 || res.status === 403) {
                    throw Object.assign(new Error(`同步模型鉴权失败 (HTTP ${res.status})，请检查端点凭据和访问权限`), { statusCode: res.status });
                }
                if (res.status >= 200 && res.status < 300) {
                    list = [res.data?.data, res.data?.models, res.data].find(Array.isArray);
                    if (!list) throw Object.assign(new Error('远端 /models 未返回有效的模型列表'), { invalidCatalog: true });
                }
                else if (supportedFilter.length === 0 && mapping.size === 0) {
                    const prevDiscovered = Array.isArray(account?.credentials?._discoveredModels) ? account.credentials._discoveredModels : [];
                    if (prevDiscovered.length > 0) {
                        list = prevDiscovered.map((id) => ({ id }));
                    }
                    else {
                        throw new Error(`远端 /models 接口不可用 (HTTP ${res.status})，请在端点设置填写「限定支持模型」或手动添加模型`);
                    }
                }
            }
            catch (err) {
                if (err?.invalidCatalog || err?.statusCode === 401 || err?.statusCode === 403 || (supportedFilter.length === 0 && mapping.size === 0))
                    throw err;
            }

            const out = [];
            const seen = new Set();
            for (const m of list) {
                if (upstreamProto === 'google-gemini' && Array.isArray(m?.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent') && !m.supportedGenerationMethods.includes('predict'))
                    continue;
                const id = String(typeof m === 'string' ? m : m?.id || m?.model || m?.name || '').trim().replace(/^models\//i, '');
                if (!id || restricted(id) || seen.has(id.toLowerCase()))
                    continue;
                if (supportedFilter.length > 0 && !supportedFilter.some((pat) => globMatch(pat, id)))
                    continue;
                seen.add(id.toLowerCase());
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m?.display_name || m?.name || id),
                    aliases: [],
                    capabilities: inferCapabilitiesFromRemoteModel(m),
                });
            }
            if (list.length && !out.length && !supportedFilter.length && !mapping.size)
                throw new Error('远端 /models 没有可识别的模型 ID，已保留原目录');
            // Also materialize explicit non-wildcard supportedModels & mapping keys so users can click-test them immediately
            // Keep upstreamId equal to modelId so per-account modelMapping runs inside prepareChatRequest without breaking multi-endpoint routing
            for (const pat of supportedFilter) {
                if (pat.includes('*') || restricted(pat) || seen.has(pat.toLowerCase()))
                    continue;
                seen.add(pat.toLowerCase());
                out.push({
                    localSeed: true,
                    modelId: pat,
                    upstreamId: pat,
                    displayName: pat,
                    aliases: [],
                    capabilities: inferCapabilitiesFromRemoteModel({ id: pat }),
                });
            }
            for (const [aliasKey, targetId] of mapping.entries()) {
                if (aliasKey.includes('*') || restricted(aliasKey) || seen.has(aliasKey))
                    continue;
                seen.add(aliasKey);
                out.push({
                    localSeed: true,
                    modelId: aliasKey,
                    upstreamId: aliasKey,
                    displayName: `${aliasKey} → ${targetId}`,
                    aliases: [],
                    capabilities: inferCapabilitiesFromRemoteModel({ id: targetId }),
                });
            }
            return out;
        },
    };
}
