import crypto from 'node:crypto';

export class GatewayResponseCache {
    entries = new Map();
    generation = 0;
    hits = 0;
    misses = 0;
    stores = 0;
    buildKey({ protocol, model, requestedModel, suffixReasoningEffort, upstreamHint, allowedChannelsKey, budgetScope, body }) {
        const stablePayload = {
            protocol,
            budgetScope,
            model: String(model || '').trim().toLowerCase(),
            requestedModel: requestedModel ? String(requestedModel).trim().toLowerCase() : null,
            suffixReasoningEffort: suffixReasoningEffort ? String(suffixReasoningEffort).trim().toLowerCase() : null,
            upstreamHint: String(upstreamHint || ''),
            allowedChannelsKey: String(allowedChannelsKey || '*'),
            messages: body?.messages ?? null,
            input: body?.input ?? null,
            system: body?.system ?? null,
            instructions: body?.instructions ?? null,
            temperature: body?.temperature ?? null,
            top_p: body?.top_p ?? null,
            top_k: body?.top_k ?? null,
            n: body?.n ?? null,
            seed: body?.seed ?? null,
            presence_penalty: body?.presence_penalty ?? null,
            frequency_penalty: body?.frequency_penalty ?? null,
            logprobs: body?.logprobs ?? null,
            top_logprobs: body?.top_logprobs ?? null,
            max_tokens: body?.max_completion_tokens ?? body?.max_tokens ?? body?.max_output_tokens ?? null,
            stop: body?.stop ?? body?.stop_sequences ?? null,
            reasoning_effort: body?.reasoning_effort ?? body?.reasoning ?? body?.thinking ?? null,
            response_format: body?.response_format ?? null,
            output_config: body?.output_config ?? null,
            text: body?.text ?? null,
        };
        return crypto.createHash('sha256').update(JSON.stringify(stablePayload)).digest('hex');
    }
    isCacheable({ protocol, isImageReq, isTest, clientWantsStream, rawBody, headers, settings }) {
        if (!settings?.responseCacheEnabled)
            return false;
        if (isTest || isImageReq || clientWantsStream)
            return false;
        if (!['openai', 'anthropic', 'responses'].includes(protocol))
            return false;
        const bypass = String(headers?.['x-cph-cache-bypass'] || headers?.['cache-control'] || '').toLowerCase();
        if (bypass.includes('no-cache') || bypass.includes('no-store') || bypass === '1' || bypass === 'true')
            return false;
        if (Array.isArray(rawBody?.tools) && rawBody.tools.length > 0)
            return false;
        const temp = rawBody?.temperature;
        if (temp !== undefined && temp !== null && Number.isFinite(Number(temp)) && Number(temp) > 0.3)
            return false;
        return true;
    }
    get(key, now = Date.now()) {
        const hit = this.entries.get(key);
        if (!hit) {
            this.misses++;
            return null;
        }
        if (hit.expiresAt <= now) {
            this.entries.delete(key);
            this.misses++;
            return null;
        }
        // refresh LRU position
        this.entries.delete(key);
        this.entries.set(key, hit);
        this.hits++;
        return hit;
    }
    set(key, value, { ttlSec = 300, maxEntries = 256 } = {}, now = Date.now()) {
        const safeTtlMs = Math.max(10_000, Math.min(86400_000, Number(ttlSec || 300) * 1000));
        const safeMax = Math.max(16, Math.min(2048, Number(maxEntries || 256)));
        if (this.entries.has(key))
            this.entries.delete(key);
        while (this.entries.size >= safeMax) {
            const oldestKey = this.entries.keys().next().value;
            if (!oldestKey)
                break;
            this.entries.delete(oldestKey);
        }
        this.entries.set(key, {
            ...value,
            storedAt: now,
            expiresAt: now + safeTtlMs,
        });
        this.stores++;
    }
    clear() {
        const count = this.entries.size;
        this.generation++;
        this.entries.clear();
        return count;
    }
    getStats(now = Date.now()) {
        for (const [k, v] of this.entries.entries()) {
            if (v.expiresAt <= now)
                this.entries.delete(k);
        }
        const totalLookups = this.hits + this.misses;
        return {
            size: this.entries.size,
            hits: this.hits,
            misses: this.misses,
            stores: this.stores,
            hitRate: totalLookups > 0 ? Math.round((this.hits / totalLookups) * 1000) / 1000 : 0,
        };
    }
}
