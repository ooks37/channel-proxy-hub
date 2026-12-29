/**
 * Context-Window-Aware Smart Routing helpers:
 * - Parse client context suffixes like `[1m]`, `[200k]`, `[300k]` (e.g. Claude Code `model[1m]`)
 * - Fast (<1ms) multi-protocol input token estimation (OpenAI / Anthropic / Responses, base64-safe)
 * - Context-length error detection & numeric ceiling extraction
 * - Runtime ContextLimitLearner (6h TTL) so unknown/optimistic windows self-heal after 1 hit
 */

const CONTEXT_SUFFIX_RE = /\[(\d+(?:\.\d+)?)\s*([km])\](?=$|:)/i;

export function parseContextSuffix(rawModel) {
    const s = String(rawModel || '').trim();
    const m = s.match(CONTEXT_SUFFIX_RE);
    if (!m) return null;
    const baseModel = (s.slice(0, m.index) + s.slice(m.index + m[0].length)).trim();
    if (!baseModel) return null;
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = m[2].toLowerCase();
    const tokens = Math.round(num * (unit === 'm' ? 1_000_000 : 1_000));
    return {
        baseModel,
        requestedContextTokens: tokens,
        tag: m[0],
    };
}

function estimateStringTokens(str) {
    if (!str || typeof str !== 'string') return 0;
    const len = str.length;
    if (len === 0) return 0;
    // Skip inline base64 image/binary data URLs — counted separately as image tiles
    if (len > 256 && (str.startsWith('data:image/') || str.startsWith('data:audio/') || str.startsWith('data:application/pdf'))) {
        return 1200;
    }
    // Pure base64 blob guard (> 2048 chars with no whitespace)
    if (len > 2048 && !/\s/.test(str.slice(0, 256)) && /^[A-Za-z0-9+/=_-]+$/.test(str.slice(0, 128))) {
        return 1200;
    }
    // Sample stride for very large strings so estimation always stays < 0.5ms
    const step = len > 32768 ? Math.ceil(len / 8192) : 1;
    let cjk = 0;
    let sampled = 0;
    for (let i = 0; i < len; i += step) {
        const code = str.charCodeAt(i);
        if (code >= 0x2e80 && code <= 0x9fff) cjk++;
        else if (code >= 0xac00 && code <= 0xd7af) cjk++;
        sampled++;
    }
    const cjkRatio = sampled > 0 ? cjk / sampled : 0;
    // CJK averages ~0.68 tok/char, ASCII/code averages ~0.27 tok/char
    const avgTokPerChar = cjkRatio * 0.68 + (1 - cjkRatio) * 0.27;
    return Math.ceil(len * avgTokPerChar);
}

function estimateAnyValueTokens(val, depth = 0) {
    if (val == null || depth > 8) return 0;
    if (typeof val === 'string') return estimateStringTokens(val);
    if (typeof val === 'number' || typeof val === 'boolean') return 2;
    if (Array.isArray(val)) {
        let sum = 0;
        for (let i = 0; i < val.length; i++) {
            sum += estimateAnyValueTokens(val[i], depth + 1);
        }
        return sum;
    }
    if (typeof val === 'object') {
        // Explicit Anthropic/OpenAI image block shortcuts
        if (val.type === 'image' || val.type === 'image_url' || val.type === 'input_image') {
            return 1200;
        }
        if (val.type === 'redacted_thinking') {
            return 32;
        }
        let sum = 4;
        for (const [k, v] of Object.entries(val)) {
            if (k === 'signature' && typeof v === 'string') {
                continue;
            }
            if (k === 'data' && typeof v === 'string' && v.length > 512) {
                sum += 1200;
                continue;
            }
            sum += Math.ceil(k.length * 0.3) + estimateAnyValueTokens(v, depth + 1);
        }
        return sum;
    }
    return 0;
}

export function estimateInboundInputTokens(protocol, rawBody, canonicalBody) {
    const rb = rawBody && typeof rawBody === 'object' ? rawBody : {};
    const cb = canonicalBody && typeof canonicalBody === 'object' ? canonicalBody : {};
    let total = 0;
    if (protocol === 'anthropic') {
        if (rb.system) total += estimateAnyValueTokens(rb.system);
        if (Array.isArray(rb.messages)) {
            // Honor Anthropic compaction replay semantics: only messages from the last compaction block onward count toward active context
            let startIdx = 0;
            for (let i = rb.messages.length - 1; i >= 0; i--) {
                const m = rb.messages[i];
                if (m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b && b.type === 'compaction' && typeof b.content === 'string' && b.content.trim())) {
                    startIdx = i;
                    break;
                }
            }
            total += estimateAnyValueTokens(startIdx > 0 ? rb.messages.slice(startIdx) : rb.messages);
        }
        else if (Array.isArray(cb.messages)) total += estimateAnyValueTokens(cb.messages);
        if (Array.isArray(rb.tools)) total += estimateAnyValueTokens(rb.tools);
    } else if (protocol === 'responses') {
        if (rb.instructions) total += estimateAnyValueTokens(rb.instructions);
        if (rb.input !== undefined) total += estimateAnyValueTokens(rb.input);
        else if (Array.isArray(cb.messages)) total += estimateAnyValueTokens(cb.messages);
        if (Array.isArray(rb.tools)) total += estimateAnyValueTokens(rb.tools);
    } else {
        if (Array.isArray(rb.messages)) total += estimateAnyValueTokens(rb.messages);
        else if (Array.isArray(cb.messages)) total += estimateAnyValueTokens(cb.messages);
        if (Array.isArray(rb.tools)) total += estimateAnyValueTokens(rb.tools);
        if (Array.isArray(rb.functions)) total += estimateAnyValueTokens(rb.functions);
    }
    const rawOut = Number(rb.max_output_tokens ?? rb.max_completion_tokens ?? rb.max_tokens ?? cb.max_tokens ?? 0);
    const requestedMaxOutputTokens = Number.isFinite(rawOut) && rawOut > 0 ? Math.round(rawOut) : 4096;
    return {
        estInputTokens: Math.max(0, Math.round(total)),
        requestedMaxOutputTokens,
    };
}

export function isContextLengthError(statusCode, errText) {
    const s = String(errText || '');
    if (statusCode === 413) return true;
    if (![400, 422, 413, 500].includes(Number(statusCode))) return false;
    return /context_length_exceeded|context_window_exceeded|prompt_too_long|context.?window|maximum context length|prompt is too long|input is too long|too many (?:input )?tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|token|input|64\s*kb)|max_tokens_exceeded|maximum.*tokens.*exceeded|request(?: entity)? too large|payload too large|token limit|上下文(?:长度)?超|输入(?:长度|过长|token).*超|超过最大(?:上下文|长度|token)/i.test(s);
}

export function parseContextLimitFromError(errText) {
    const s = String(errText || '');
    if (!s) return null;
    const patterns = [
        /maximum context length (?:is|of)\s*(\d[\d,]*(?:\.\d+)?)\s*([km])?\s*tokens?/i,
        /prompt is too long[^0-9]*\d[\d,]*(?:\.\d+)?\s*(?:[km])?\s*(?:tokens?)?\s*>\s*(\d[\d,]*(?:\.\d+)?)\s*([km])?/i,
        /(?:max(?:imum)?|limit|window)\s*(?:is|of|:|=|<=?)?\s*(\d[\d,]*(?:\.\d+)?)\s*([km])?\s*tokens?/i,
        /exceeds?\s*(?:the\s*)?(\d[\d,]*(?:\.\d+)?)\s*([km])?\s*(?:token|context)/i,
        /最大(?:上下文|长度|输入)[^0-9]*(\d[\d,]*(?:\.\d+)?)\s*([km])?/i,
        /(\d+(?:\.\d+)?)\s*([km])\s*(?:context|tokens?)/i,
    ];
    for (const re of patterns) {
        const m = s.match(re);
        if (!m) continue;
        const num = Number(String(m[1] || '').replace(/,/g, ''));
        if (!Number.isFinite(num) || num <= 0) continue;
        const unit = String(m[2] || '').toLowerCase();
        const mult = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
        const val = Math.round(num * mult);
        if (val >= 8_000 && val <= 10_000_000) return val;
    }
    return null;
}

export function computeSafeInputBudget(maxInputTokens, requestedMaxOutputTokens = 4096) {
    const cap = Number(maxInputTokens || 0);
    if (!Number.isFinite(cap) || cap <= 0) return null;
    const safetyRatioCap = Math.floor(cap * 0.92);
    // Reserve the requested output even for large generations (e.g. 100K on 512K).
    const outReserve = Math.max(1, Number(requestedMaxOutputTokens || 4096));
    return Math.max(0, Math.min(safetyRatioCap, cap - outReserve));
}

export class ContextLimitLearner {
    ttlMs;
    map = new Map();
    constructor(ttlMs = 6 * 3600_000) {
        this.ttlMs = ttlMs;
    }
    makeKey(channelId, upstreamModel, accountId = '') {
        const cid = String(channelId || '').trim().toLowerCase();
        const aid = cid === 'custom-api' && accountId ? `:${String(accountId).trim()}` : '';
        return `${cid}${aid}::${String(upstreamModel || '').trim().toLowerCase()}`;
    }
    recordOverflow(channelId, upstreamModel, estInputTokens, errText = '', accountId = '') {
        const key = this.makeKey(channelId, upstreamModel, accountId);
        if (!channelId || !upstreamModel) return null;
        const parsed = parseContextLimitFromError(errText);
        const inferred = parsed || (Number.isFinite(estInputTokens) && estInputTokens > 16_000 ? Math.floor(estInputTokens * 0.92) : null);
        if (!inferred || inferred < 8_000) return null;
        const now = Date.now();
        if (this.map.size > 512) {
            for (const [k, v] of this.map.entries()) {
                if (v.expiresAt <= now) this.map.delete(k);
            }
        }
        const prev = this.map.get(key);
        const nextLimit = prev && prev.expiresAt > now ? Math.min(prev.limit, inferred) : inferred;
        this.map.set(key, {
            channelId,
            ...(channelId === 'custom-api' && accountId ? { accountId } : {}),
            upstreamModel,
            limit: nextLimit,
            maxInputTokens: nextLimit,
            source: parsed ? 'upstream-error' : 'estimated',
            updatedAt: now,
            expiresAt: now + this.ttlMs,
        });
        return nextLimit;
    }
    getLearnedLimit(channelId, upstreamModel, accountId = '') {
        const key = this.makeKey(channelId, upstreamModel, accountId);
        const hit = this.map.get(key);
        if (!hit) return null;
        if (hit.expiresAt <= Date.now()) {
            this.map.delete(key);
            return null;
        }
        return hit.limit;
    }
    listAll() {
        const now = Date.now();
        const out = [];
        for (const [k, v] of this.map.entries()) {
            if (v.expiresAt <= now) this.map.delete(k);
            else out.push({ ...v, maxInputTokens: v.limit, ttlMs: Math.max(0, v.expiresAt - now) });
        }
        return out;
    }
    clear() {
        this.map.clear();
    }
}
