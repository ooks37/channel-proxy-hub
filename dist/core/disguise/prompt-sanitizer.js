import crypto from 'node:crypto';
const META_KEY = 'prompt_sanitizer_rules';
const MAX_PATTERN_LEN = 512;
function compileRule(rule) {
    if (!rule.isRegex || !rule.pattern)
        return { ...rule };
    try {
        const flags = rule.flags?.includes('g') ? rule.flags : `${rule.flags || ''}g`;
        return { ...rule, compiledRegex: new RegExp(rule.pattern, flags) };
    }
    catch {
        return { ...rule };
    }
}
export class PromptSanitizer {
    db;
    rules = [];
    constructor(db) {
        this.db = db;
        this.reload();
    }
    reload() {
        const row = this.db
            .prepare('SELECT value FROM app_meta WHERE key = ?')
            .get(META_KEY);
        if (!row?.value) {
            this.rules = [];
            return [];
        }
        try {
            const parsed = JSON.parse(row.value);
            this.rules = Array.isArray(parsed) ? parsed.map(compileRule) : [];
        }
        catch {
            this.rules = [];
        }
        return this.listRules();
    }
    listRules() {
        return this.rules.map(({ compiledRegex: _re, ...r }) => ({
            ...r,
            roles: [...r.roles],
            channels: [...r.channels],
        }));
    }
    saveRules(input) {
        const normalized = [];
        for (const r of input) {
            const pattern = String(r.pattern ?? '');
            if (!pattern)
                continue;
            if (pattern.length > MAX_PATTERN_LEN) {
                throw new Error(`脱敏规则模式长度不能超过 ${MAX_PATTERN_LEN} 字符`);
            }
            const isRegex = Boolean(r.isRegex);
            const flags = typeof r.flags === 'string' ? r.flags.replace(/[^gimsu]/g, '') || 'gi' : 'gi';
            if (normalized.length >= 200) {
                throw new Error('脱敏规则最多支持 200 条');
            }
            if (isRegex) {
                // Validate regex syntax & block catastrophic nested-quantifier ReDoS patterns
                new RegExp(pattern, flags);
                if (/\([^()]*[+*][^()]*\)[+*{]/.test(pattern)) {
                    throw new Error(`正则表达式存在回溯拒绝服务 (ReDoS) 风险，请简化嵌套量词: ${pattern.slice(0, 60)}`);
                }
            }
            const roles = Array.isArray(r.roles)
                ? Array.from(new Set(r.roles
                    .map((x) => {
                    const s = String(x).trim().toLowerCase();
                    return s === 'developer' ? 'system' : s;
                })
                    .filter((x) => ['system', 'user', 'assistant', 'tool'].includes(x))))
                : [];
            const channels = Array.isArray(r.channels) ? r.channels.map(String) : [];
            normalized.push({
                id: String(r.id || `san-${crypto.randomBytes(4).toString('hex')}`),
                name: String(r.name || '未命名脱敏规则').trim(),
                enabled: r.enabled !== false,
                pattern,
                replacement: String(r.replacement ?? ''),
                isRegex,
                flags: isRegex ? flags : undefined,
                roles,
                channels,
            });
        }
        this.db
            .prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
            .run(META_KEY, JSON.stringify(normalized));
        this.rules = normalized.map(compileRule);
        return this.listRules();
    }
    applyToText(text, role, channelId) {
        const effectiveRole = String(role || '').trim().toLowerCase() === 'developer' ? 'system' : role;
        let out = text;
        let hits = 0;
        for (const rule of this.rules) {
            if (!rule.enabled || !rule.pattern)
                continue;
            if (rule.channels.length > 0 &&
                !rule.channels.includes('*') &&
                !rule.channels.includes('all') &&
                !rule.channels.includes(channelId))
                continue;
            if (rule.roles.length > 0 && !rule.roles.includes(effectiveRole))
                continue;
            if (rule.isRegex) {
                const re = rule.compiledRegex;
                if (!re)
                    continue;
                try {
                    re.lastIndex = 0;
                    const next = out.replace(re, rule.replacement);
                    if (next !== out) {
                        hits++;
                        out = next;
                    }
                }
                catch {
                    // ignore runtime error
                }
            }
            else if (out.includes(rule.pattern)) {
                out = out.split(rule.pattern).join(rule.replacement);
                hits++;
            }
        }
        return { text: out, hits };
    }
    /** Non-destructively clones & sanitizes canonical chat body for a specific target channel */
    sanitizeChatBody(body, channelId) {
        if (this.rules.length === 0 || !this.rules.some((r) => r.enabled)) {
            return { body, hitCount: 0 };
        }
        let totalHits = 0;
        const cloned = { ...body };
        if (typeof cloned.system === 'string') {
            const r = this.applyToText(cloned.system, 'system', channelId);
            cloned.system = r.text;
            totalHits += r.hits;
        }
        else if (Array.isArray(cloned.system)) {
            cloned.system = cloned.system.map((blk) => {
                if (blk && typeof blk === 'object' && typeof blk.text === 'string') {
                    const r = this.applyToText(blk.text, 'system', channelId);
                    totalHits += r.hits;
                    return { ...blk, text: r.text };
                }
                return blk;
            });
        }
        if (Array.isArray(cloned.messages)) {
            cloned.messages = cloned.messages.map((rawMsg) => {
                if (!rawMsg || typeof rawMsg !== 'object')
                    return rawMsg;
                const msg = { ...rawMsg };
                const rawRole = String(msg.role || 'user').toLowerCase();
                const role = rawRole === 'system' || rawRole === 'developer'
                    ? 'system'
                    : rawRole === 'assistant'
                        ? 'assistant'
                        : rawRole === 'tool'
                            ? 'tool'
                            : 'user';
                if (typeof msg.content === 'string') {
                    const r = this.applyToText(msg.content, role, channelId);
                    msg.content = r.text;
                    totalHits += r.hits;
                }
                else if (Array.isArray(msg.content)) {
                    msg.content = msg.content.map((part) => {
                        if (part && typeof part === 'object' && typeof part.text === 'string') {
                            const r = this.applyToText(part.text, role, channelId);
                            totalHits += r.hits;
                            return { ...part, text: r.text };
                        }
                        return part;
                    });
                }
                if (typeof msg.reasoning_content === 'string') {
                    const r = this.applyToText(msg.reasoning_content, role, channelId);
                    msg.reasoning_content = r.text;
                    totalHits += r.hits;
                    if (r.hits > 0 && 'thinking_signature' in msg) {
                        delete msg.thinking_signature;
                    }
                }
                if (role === 'assistant' && Array.isArray(msg.tool_calls)) {
                    const sanitizeJsonValue = (val) => {
                        if (typeof val === 'string') {
                            const r = this.applyToText(val, role, channelId);
                            totalHits += r.hits;
                            return r.text;
                        }
                        if (Array.isArray(val)) {
                            return val.map(sanitizeJsonValue);
                        }
                        if (val && typeof val === 'object') {
                            const outObj = {};
                            for (const [k, v] of Object.entries(val)) {
                                outObj[k] = sanitizeJsonValue(v);
                            }
                            return outObj;
                        }
                        return val;
                    };
                    msg.tool_calls = msg.tool_calls.map((tc) => {
                        if (!tc || typeof tc !== 'object')
                            return tc;
                        const copy = { ...tc };
                        if (copy.function && typeof copy.function === 'object' && typeof copy.function.arguments === 'string') {
                            const fn = { ...copy.function };
                            const rawArgs = String(fn.arguments);
                            try {
                                const parsed = JSON.parse(rawArgs);
                                const hitsBefore = totalHits;
                                const cleaned = sanitizeJsonValue(parsed);
                                if (totalHits > hitsBefore) {
                                    fn.arguments = JSON.stringify(cleaned);
                                }
                            }
                            catch {
                                const r = this.applyToText(rawArgs, role, channelId);
                                fn.arguments = r.text;
                                totalHits += r.hits;
                            }
                            copy.function = fn;
                        }
                        return copy;
                    });
                }
                return msg;
            });
        }
        return { body: cloned, hitCount: totalHits };
    }
    /** Non-destructively sanitizes native Anthropic Messages or OpenAI Responses request bodies */
    sanitizeNativeBody(body, channelId, protocol) {
        if (!body || typeof body !== 'object' || Array.isArray(body) || this.rules.length === 0 || !this.rules.some((r) => r.enabled)) {
            return { body, hitCount: 0 };
        }
        let totalHits = 0;
        const mapRole = (raw) => {
            const s = String(raw || 'user').toLowerCase();
            return s === 'system' || s === 'developer' ? 'system' : s === 'assistant' ? 'assistant' : s === 'tool' ? 'tool' : 'user';
        };
        const sanitizeJson = (val, role) => {
            if (typeof val === 'string') {
                const r = this.applyToText(val, role, channelId);
                totalHits += r.hits;
                return r.text;
            }
            if (Array.isArray(val))
                return val.map((x) => sanitizeJson(x, role));
            if (val && typeof val === 'object') {
                const outObj = {};
                for (const [k, v] of Object.entries(val))
                    outObj[k] = sanitizeJson(v, role);
                return outObj;
            }
            return val;
        };
        const sanitizeJsonString = (raw, role) => {
            try {
                const parsed = JSON.parse(raw);
                const before = totalHits;
                const cleaned = sanitizeJson(parsed, role);
                return totalHits > before ? JSON.stringify(cleaned) : raw;
            }
            catch {
                const r = this.applyToText(raw, role, channelId);
                totalHits += r.hits;
                return r.text;
            }
        };
        const sanitizeBlocks = (val, role) => {
            if (typeof val === 'string') {
                const r = this.applyToText(val, role, channelId);
                totalHits += r.hits;
                return r.text;
            }
            if (!Array.isArray(val))
                return val;
            const outBlocks = [];
            let droppedThinkingFallback = '';
            for (const blk of val) {
                if (!blk || typeof blk !== 'object') {
                    outBlocks.push(blk);
                    continue;
                }
                const copy = { ...blk };
                if (typeof copy.text === 'string') {
                    const r = this.applyToText(copy.text, role, channelId);
                    copy.text = r.text;
                    totalHits += r.hits;
                }
                if (typeof copy.thinking === 'string') {
                    const r = this.applyToText(copy.thinking, role, channelId);
                    copy.thinking = r.text;
                    totalHits += r.hits;
                    if (r.hits > 0 && (copy.type === 'thinking' || 'signature' in copy)) {
                        // Modifying a signed Anthropic thinking block invalidates its signature (400 error if sent unsigned);
                        // omit the invalidated thinking block rather than sending an unsigned thinking block!
                        droppedThinkingFallback = r.text;
                        continue;
                    }
                }
                if (copy.type === 'tool_use' && copy.input !== undefined) {
                    const before = totalHits;
                    const cleaned = sanitizeJson(copy.input, 'assistant');
                    if (totalHits > before)
                        copy.input = cleaned;
                }
                if (copy.type === 'tool_result' && copy.content !== undefined) {
                    copy.content = sanitizeBlocks(copy.content, 'tool');
                }
                outBlocks.push(copy);
            }
            if (outBlocks.length === 0 && droppedThinkingFallback) {
                outBlocks.push({ type: 'text', text: droppedThinkingFallback });
            }
            return outBlocks;
        };
        const cloned = { ...body };
        if (protocol === 'anthropic') {
            if (cloned.system !== undefined) {
                cloned.system = sanitizeBlocks(cloned.system, 'system');
            }
            if (Array.isArray(cloned.messages)) {
                cloned.messages = cloned.messages.map((m) => {
                    if (!m || typeof m !== 'object')
                        return m;
                    const role = mapRole(m.role);
                    return { ...m, ...(m.content !== undefined ? { content: sanitizeBlocks(m.content, role) } : {}) };
                });
            }
        }
        else if (protocol === 'responses') {
            if (typeof cloned.instructions === 'string') {
                const r = this.applyToText(cloned.instructions, 'system', channelId);
                cloned.instructions = r.text;
                totalHits += r.hits;
            }
            if (typeof cloned.input === 'string') {
                const r = this.applyToText(cloned.input, 'user', channelId);
                cloned.input = r.text;
                totalHits += r.hits;
            }
            else if (Array.isArray(cloned.input)) {
                cloned.input = cloned.input.map((item) => {
                    if (!item || typeof item !== 'object')
                        return item;
                    const copy = { ...item };
                    const role = mapRole(copy.role);
                    if (copy.content !== undefined) {
                        copy.content = sanitizeBlocks(copy.content, role);
                    }
                    if (copy.type === 'function_call' && typeof copy.arguments === 'string') {
                        copy.arguments = sanitizeJsonString(copy.arguments, 'assistant');
                    }
                    if (copy.type === 'custom_tool_call' && typeof copy.input === 'string') {
                        const r = this.applyToText(copy.input, 'assistant', channelId);
                        copy.input = r.text;
                        totalHits += r.hits;
                    }
                    if ((copy.type === 'function_call_output' || copy.type === 'custom_tool_call_output') && copy.output !== undefined) {
                        copy.output = sanitizeBlocks(copy.output, 'tool');
                    }
                    return copy;
                });
            }
        }
        return totalHits > 0 ? { body: cloned, hitCount: totalHits } : { body, hitCount: 0 };
    }
}
//# sourceMappingURL=prompt-sanitizer.js.map