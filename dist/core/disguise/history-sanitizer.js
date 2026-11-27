/**
 * Ensures every tool response references a preceding assistant tool_call,
 * reorders misplaced tool responses directly after their issuing assistant message,
 * drops orphan tool responses, and fills blank tool function names.
 */
export function sanitizeToolHistory(rawMessages, options = {}) {
    if (!Array.isArray(rawMessages)) {
        return { messages: [], repairedCount: 0 };
    }
    const preserveAnthropicThinkingMeta = Boolean(options?.preserveAnthropicThinkingMeta);
    const messages = rawMessages
        .filter((m) => m !== null && typeof m === 'object')
        .map((m) => {
        const copy = { ...m };
        if (!preserveAnthropicThinkingMeta) {
            delete copy.thinking_signature;
            delete copy._redacted_thinking;
        }
        return copy;
    });
    let repairedCount = 0;
    const entries = [];
    const seenCallCounts = new Map();
    let msgIdx = 0;
    for (const msg of messages) {
        msgIdx++;
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            const turnCallIds = new Map();
            const cleanedCalls = msg.tool_calls.map((tc, idx) => {
                const copy = { ...tc };
                const rawId = typeof copy.id === 'string' && copy.id.trim() ? copy.id.trim() : `call_auto_${msgIdx}_${idx}`;
                const prevUses = seenCallCounts.get(rawId) || 0;
                seenCallCounts.set(rawId, prevUses + 1);
                const uniqueId = prevUses > 0 ? `${rawId}_t${prevUses + 1}` : rawId;
                if (uniqueId !== copy.id) {
                    copy.id = uniqueId;
                    repairedCount++;
                }
                if (copy.function && typeof copy.function === 'object') {
                    const fn = { ...copy.function };
                    if (!fn.name || String(fn.name).trim() === '') {
                        fn.name = 'unknown_tool';
                        repairedCount++;
                    }
                    copy.function = fn;
                }
                const list = turnCallIds.get(rawId) || [];
                list.push(uniqueId);
                turnCallIds.set(rawId, list);
                return copy;
            });
            msg.tool_calls = cleanedCalls;
            entries.push({ kind: 'assistant_tools', msg, turnCallIds, responsesByUniqueId: new Map() });
            continue;
        }
        if (msg.role === 'tool') {
            const rawCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
            if (!rawCallId) {
                repairedCount++;
                continue;
            }
            // Bind to the most recent preceding assistant turn that issued this call_id and hasn't been answered yet
            let matchedUniqueId = null;
            let matchedEntry = null;
            for (let j = entries.length - 1; j >= 0; j--) {
                const ent = entries[j];
                if (ent.kind !== 'assistant_tools')
                    continue;
                const candidates = ent.turnCallIds.get(rawCallId);
                if (!candidates)
                    continue;
                const unanswered = candidates.find((uid) => !ent.responsesByUniqueId.has(uid));
                if (unanswered) {
                    matchedUniqueId = unanswered;
                    matchedEntry = ent;
                    break;
                }
            }
            if (!matchedEntry || !matchedUniqueId) {
                repairedCount++;
                continue;
            }
            if (msg.tool_call_id !== matchedUniqueId) {
                msg.tool_call_id = matchedUniqueId;
                repairedCount++;
            }
            matchedEntry.responsesByUniqueId.set(matchedUniqueId, msg);
            continue;
        }
        entries.push({ kind: 'other', msg });
    }
    const ordered = [];
    for (const ent of entries) {
        if (ent.kind === 'assistant_tools') {
            const answeredCalls = [];
            const matchedResponses = [];
            for (const tc of ent.msg.tool_calls) {
                const id = String(tc.id || '');
                const resp = ent.responsesByUniqueId.get(id);
                if (resp) {
                    answeredCalls.push(tc);
                    matchedResponses.push(resp);
                }
                else {
                    // Drop dangling unanswered tool_call to prevent upstream HTTP 400
                    repairedCount++;
                }
            }
            if (answeredCalls.length > 0) {
                ent.msg.tool_calls = answeredCalls;
                ordered.push(ent.msg, ...matchedResponses);
            }
            else {
                delete ent.msg.tool_calls;
                if (ent.msg.content !== undefined && ent.msg.content !== null && String(ent.msg.content).trim() !== '') {
                    ordered.push(ent.msg);
                }
            }
            continue;
        }
        ordered.push(ent.msg);
    }
    return { messages: ordered, repairedCount };
}
//# sourceMappingURL=history-sanitizer.js.map