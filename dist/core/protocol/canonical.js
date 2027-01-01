import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../disguise/history-sanitizer.js';
function textFromAnthropicContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return content == null ? '' : String(content);
    return content
        .map((b) => {
        if (typeof b === 'string')
            return b;
        if (b?.type === 'text' && typeof b.text === 'string')
            return b.text;
        if (typeof b?.content === 'string')
            return b.content;
        return '';
    })
        .filter(Boolean)
        .join('\n');
}
function mapAnthropicToolChoiceToOpenAi(choice) {
    if (!choice)
        return undefined;
    if (typeof choice === 'string')
        return choice;
    if (typeof choice === 'object') {
        const obj = choice;
        if (obj.type === 'auto')
            return 'auto';
        if (obj.type === 'any')
            return 'required';
        if (obj.type === 'none')
            return 'none';
        if (obj.type === 'tool' && obj.name) {
            return { type: 'function', function: { name: String(obj.name) } };
        }
    }
    return undefined;
}
function mapOpenAiToolChoiceToAnthropic(choice) {
    if (!choice)
        return undefined;
    if (choice === 'auto')
        return { type: 'auto' };
    if (choice === 'required')
        return { type: 'any' };
    if (choice === 'none')
        return { type: 'none' };
    if (typeof choice === 'object') {
        const obj = choice;
        if (obj.type === 'function' && obj.function?.name) {
            return { type: 'tool', name: String(obj.function.name) };
        }
        if (obj.type === 'auto' || obj.type === 'any' || obj.type === 'tool' || obj.type === 'none') {
            return obj;
        }
    }
    return undefined;
}
function isAnthropicServerOnlyTool(t) {
    if (!t || typeof t !== 'object')
        return false;
    const rawType = typeof t.type === 'string' ? t.type.trim().toLowerCase() : '';
    if (!rawType || rawType === 'custom' || rawType === 'function')
        return false;
    return !t.input_schema;
}
const RESPONSES_UNSUPPORTED_CHAT_TOOL_TYPES = new Set([
    'web_search',
    'web_search_preview',
    'web_search_preview_2025_03_11',
    'web_search_2025_08_26',
    'file_search',
    'code_interpreter',
    'computer_use_preview',
    'image_generation',
    'tool_search',
    'mcp',
    'local_shell',
    'shell',
]);
function buildCustomToolDescription(t) {
    const base = typeof t?.description === 'string' ? t.description.trim() : '';
    const fmt = t?.format && typeof t.format === 'object' ? t.format : null;
    if (!fmt)
        return base || undefined;
    const syntax = typeof fmt.syntax === 'string' && fmt.syntax.trim() ? fmt.syntax.trim() : '';
    const def = typeof fmt.definition === 'string' && fmt.definition.trim() ? fmt.definition.trim() : '';
    const hintParts = [];
    if (base)
        hintParts.push(base);
    if (fmt.type === 'grammar' && def) {
        hintParts.push(`Pass the complete raw tool input string in the "input" field${syntax ? ` (${syntax} grammar)` : ''}:\n${def.slice(0, 2000)}`);
    }
    else if (fmt.type === 'text') {
        hintParts.push('Pass the complete raw text input in the "input" field.');
    }
    return hintParts.join('\n\n') || undefined;
}
function buildCustomToolFunctionSpec(t) {
    const name = String(t?.name || 'custom_tool').trim() || 'custom_tool';
    return {
        type: 'function',
        function: {
            name,
            description: buildCustomToolDescription(t),
            parameters: {
                type: 'object',
                properties: {
                    input: {
                        type: 'string',
                        description: `Raw input string for ${name}`,
                    },
                },
                required: ['input'],
                additionalProperties: false,
            },
        },
    };
}
function wrapCustomToolCallArgs(rawInput) {
    if (typeof rawInput === 'string') {
        const trimmed = rawInput.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.input === 'string') {
                    return trimmed;
                }
            }
            catch {
                // raw non-JSON patch/text payload — wrap below
            }
        }
        return JSON.stringify({ input: rawInput });
    }
    if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) && typeof rawInput.input === 'string') {
        return JSON.stringify(rawInput);
    }
    return JSON.stringify({ input: rawInput == null ? '' : JSON.stringify(rawInput) });
}
function collectResponsesToolSpecs(rawBody) {
    const specs = [];
    if (!rawBody || typeof rawBody !== 'object')
        return specs;
    const walk = (list) => {
        if (!Array.isArray(list))
            return;
        for (const t of list) {
            if (!t || typeof t !== 'object')
                continue;
            const rawType = String(t.type || '').trim().toLowerCase();
            if (rawType === 'namespace' && Array.isArray(t.tools)) {
                walk(t.tools);
                continue;
            }
            specs.push(t);
        }
    };
    if (Array.isArray(rawBody.tools))
        walk(rawBody.tools);
    if (Array.isArray(rawBody.input)) {
        for (const item of rawBody.input) {
            if (item && typeof item === 'object' && item.type === 'additional_tools' && Array.isArray(item.tools)) {
                walk(item.tools);
            }
        }
    }
    return specs;
}
export function extractResponsesCustomToolNames(rawBody) {
    const names = new Set();
    for (const t of collectResponsesToolSpecs(rawBody)) {
        if (String(t.type || '').trim().toLowerCase() === 'custom' && typeof t.name === 'string' && t.name.trim()) {
            names.add(t.name.trim());
        }
    }
    return names;
}
export function unwrapResponsesCustomToolInput(rawArgs) {
    if (typeof rawArgs !== 'string') {
        if (rawArgs && typeof rawArgs === 'object' && typeof rawArgs.input === 'string')
            return rawArgs.input;
        return rawArgs == null ? '' : String(rawArgs);
    }
    const trimmed = rawArgs.trim();
    if (!trimmed)
        return '';
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                if (typeof parsed.input === 'string')
                    return parsed.input;
                if (typeof parsed.patch === 'string')
                    return parsed.patch;
                if (typeof parsed.raw === 'string')
                    return parsed.raw;
            }
        }
        catch {
            // already raw text (e.g. from native custom_tool_call upstream)
        }
    }
    return rawArgs;
}
export const ANTHROPIC_COMPACTION_REPLAY_PREFIX = '[Compacted Context Summary from Previous Turns]\n\n';
export function applyAnthropicCompactionReplayToMessages(rawMessages) {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0)
        return [];
    let lastCompactIdx = -1;
    for (let i = rawMessages.length - 1; i >= 0; i--) {
        const m = rawMessages[i];
        if (!m || typeof m !== 'object' || !Array.isArray(m.content))
            continue;
        if (m.content.some((b) => b && typeof b === 'object' && b.type === 'compaction' && typeof b.content === 'string' && b.content.trim())) {
            lastCompactIdx = i;
            break;
        }
    }
    if (lastCompactIdx <= 0)
        return rawMessages;
    return rawMessages.slice(lastCompactIdx);
}
export function extractAnthropicCompactionConfig(rawBody) {
    const edits = rawBody?.context_management?.edits;
    if (!Array.isArray(edits) || edits.length === 0)
        return null;
    for (const edit of edits) {
        if (!edit || typeof edit !== 'object')
            continue;
        const t = String(edit.type || '').trim().toLowerCase();
        if (t === 'compact_20260112' || t.startsWith('compact_')) {
            const rawVal = Number(edit.trigger?.value);
            const triggerTokens = Number.isFinite(rawVal) && rawVal > 0 ? Math.max(1, Math.round(rawVal)) : 150_000;
            return {
                type: String(edit.type || 'compact_20260112'),
                triggerTokens,
                pauseAfterCompaction: Boolean(edit.pause_after_compaction),
                instructions: typeof edit.instructions === 'string' && edit.instructions.trim() ? edit.instructions.trim() : '',
            };
        }
    }
    return null;
}
function estimateTextBlockTokensFast(val) {
    if (typeof val === 'string') {
        if (!val)
            return 0;
        if (val.length > 256 && (val.startsWith('data:image/') || val.startsWith('data:application/pdf')))
            return 1200;
        let cjk = 0;
        const step = val.length > 16384 ? Math.ceil(val.length / 4096) : 1;
        let sampled = 0;
        for (let i = 0; i < val.length; i += step) {
            const c = val.charCodeAt(i);
            if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af))
                cjk++;
            sampled++;
        }
        const ratio = sampled > 0 ? cjk / sampled : 0;
        return Math.ceil(val.length * (ratio * 0.68 + (1 - ratio) * 0.27));
    }
    if (Array.isArray(val)) {
        let sum = 0;
        for (const item of val)
            sum += estimateTextBlockTokensFast(item);
        return sum;
    }
    if (val && typeof val === 'object') {
        if (val.type === 'image' || val.type === 'image_url')
            return 1200;
        if (val.type === 'document') {
            if (typeof val.source?.data === 'string' && val.source?.type === 'text')
                return estimateTextBlockTokensFast(val.source.data);
            return 1600;
        }
        if (val.type === 'text' && typeof val.text === 'string')
            return estimateTextBlockTokensFast(val.text);
        if (val.type === 'thinking' && typeof val.thinking === 'string')
            return estimateTextBlockTokensFast(val.thinking);
        if (val.type === 'compaction' && typeof val.content === 'string')
            return estimateTextBlockTokensFast(val.content);
        if (val.type === 'tool_result')
            return 8 + estimateTextBlockTokensFast(val.content);
        if (val.type === 'tool_use') {
            const inp = typeof val.input === 'string' ? val.input : JSON.stringify(val.input ?? {});
            return 8 + estimateTextBlockTokensFast(String(val.name || '')) + estimateTextBlockTokensFast(inp);
        }
        if (typeof val.text === 'string')
            return estimateTextBlockTokensFast(val.text);
        if (typeof val.content === 'string' || Array.isArray(val.content))
            return estimateTextBlockTokensFast(val.content);
    }
    return 0;
}
/**
 * Applies non-destructive Anthropic `context_management` pre-edits (`clear_tool_uses_20250919`,
 * `clear_thinking_20251015`) for non-official-Anthropic upstreams and computes exact `applied_edits`
 * metadata expected by Claude Code.
 */
export function applyAnthropicContextManagementPreEdits(rawBody, options = {}) {
    if (!rawBody || typeof rawBody !== 'object' || !Array.isArray(rawBody.messages)) {
        return { body: rawBody, appliedEdits: [] };
    }
    const edits = rawBody.context_management?.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
        return { body: rawBody, appliedEdits: [] };
    }
    let messages = rawBody.messages.map((m) => (m && typeof m === 'object'
        ? { ...m, ...(Array.isArray(m.content) ? { content: m.content.map((b) => (b && typeof b === 'object' ? { ...b } : b)) } : {}) }
        : m));
    const appliedEdits = [];
    const estTotalInput = Number(options.estimatedInputTokens || 0) || estimateAnthropicInputTokens(rawBody);
    // 1. clear_thinking_20251015
    const clearThinkingEdit = edits.find((e) => e && typeof e === 'object' && String(e.type || '').toLowerCase() === 'clear_thinking_20251015');
    if (clearThinkingEdit) {
        const keepSpec = clearThinkingEdit.keep;
        const keepAll = keepSpec === 'all' || String(keepSpec?.type || '').toLowerCase() === 'all';
        if (!keepAll) {
            const keepTurnsRaw = typeof keepSpec === 'number'
                ? keepSpec
                : Number(keepSpec?.value ?? 1);
            const keepTurns = Number.isFinite(keepTurnsRaw) && keepTurnsRaw >= 0 ? Math.trunc(keepTurnsRaw) : 1;
            const assistantThinkingIdxs = [];
            for (let i = 0; i < messages.length; i++) {
                const m = messages[i];
                if (m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking')) {
                    assistantThinkingIdxs.push(i);
                }
            }
            const cutCount = Math.max(0, assistantThinkingIdxs.length - keepTurns);
            if (cutCount > 0) {
                let clearedTurns = 0;
                let clearedTokens = 0;
                for (let k = 0; k < cutCount; k++) {
                    const idx = assistantThinkingIdxs[k];
                    const m = messages[idx];
                    const keptBlocks = [];
                    let removedHere = false;
                    for (const blk of m.content) {
                        if (blk?.type === 'thinking' || blk?.type === 'redacted_thinking') {
                            clearedTokens += blk.type === 'thinking' ? estimateTextBlockTokensFast(blk.thinking || '') : 128;
                            removedHere = true;
                        }
                        else {
                            keptBlocks.push(blk);
                        }
                    }
                    if (removedHere) {
                        clearedTurns++;
                        m.content = keptBlocks.length > 0 ? keptBlocks : [{ type: 'text', text: ' ' }];
                    }
                }
                if (clearedTurns > 0) {
                    appliedEdits.push({
                        type: 'clear_thinking_20251015',
                        cleared_thinking_turns: clearedTurns,
                        cleared_input_tokens: clearedTokens,
                    });
                }
            }
        }
    }
    // 2. clear_tool_uses_20250919
    const clearToolEdit = edits.find((e) => e && typeof e === 'object' && String(e.type || '').toLowerCase() === 'clear_tool_uses_20250919');
    if (clearToolEdit) {
        const excludeSet = new Set(Array.isArray(clearToolEdit.exclude_tools) ? clearToolEdit.exclude_tools.map((x) => String(x || '').trim()).filter(Boolean) : []);
        const toolNameById = new Map();
        const toolResultRefs = [];
        for (let mi = 0; mi < messages.length; mi++) {
            const m = messages[mi];
            if (!m || !Array.isArray(m.content))
                continue;
            for (let bi = 0; bi < m.content.length; bi++) {
                const blk = m.content[bi];
                if (!blk || typeof blk !== 'object')
                    continue;
                if (blk.type === 'tool_use' && blk.id && blk.name) {
                    toolNameById.set(String(blk.id), String(blk.name));
                }
                else if (blk.type === 'tool_result') {
                    const toolName = toolNameById.get(String(blk.tool_use_id || '')) || '';
                    toolResultRefs.push({ mi, bi, blk, toolName, toolUseId: String(blk.tool_use_id || '') });
                }
            }
        }
        const trigType = String(clearToolEdit.trigger?.type || 'input_tokens').toLowerCase();
        const trigVal = Number(clearToolEdit.trigger?.value ?? (trigType === 'tool_uses' ? 20 : 100_000));
        const shouldTrigger = trigType === 'tool_uses'
            ? toolResultRefs.length >= trigVal
            : estTotalInput >= trigVal;
        if (shouldTrigger && toolResultRefs.length > 0) {
            const keepCountRaw = Number(clearToolEdit.keep?.value ?? 3);
            const keepCount = Number.isFinite(keepCountRaw) && keepCountRaw >= 0 ? Math.trunc(keepCountRaw) : 3;
            const clearAtLeastRaw = Number(clearToolEdit.clear_at_least?.value ?? 0);
            const clearAtLeast = Number.isFinite(clearAtLeastRaw) && clearAtLeastRaw > 0 ? Math.trunc(clearAtLeastRaw) : 0;
            const clearable = toolResultRefs
                .slice(0, Math.max(0, toolResultRefs.length - keepCount))
                .filter((ref) => !excludeSet.has(ref.toolName));
            let estCleared = 0;
            const clearedIds = new Set();
            const candidates = [];
            for (const ref of clearable) {
                const curTok = estimateTextBlockTokensFast(ref.blk.content);
                if (curTok <= 12)
                    continue;
                const saved = Math.max(0, curTok - 6);
                estCleared += saved;
                candidates.push({ ...ref, saved });
                if (ref.toolUseId)
                    clearedIds.add(ref.toolUseId);
            }
            if (candidates.length > 0 && estCleared >= clearAtLeast) {
                for (const c of candidates) {
                    c.blk.content = '[tool result cleared by context management]';
                }
                if (clearToolEdit.clear_tool_inputs && clearedIds.size > 0) {
                    for (const m of messages) {
                        if (m?.role !== 'assistant' || !Array.isArray(m.content))
                            continue;
                        for (const blk of m.content) {
                            if (blk?.type === 'tool_use' && clearedIds.has(String(blk.id || ''))) {
                                estCleared += Math.max(0, estimateTextBlockTokensFast(JSON.stringify(blk.input ?? {})) - 4);
                                blk.input = {};
                            }
                        }
                    }
                }
                appliedEdits.push({
                    type: 'clear_tool_uses_20250919',
                    cleared_tool_uses: candidates.length,
                    cleared_input_tokens: estCleared,
                });
            }
        }
    }
    if (appliedEdits.length === 0) {
        return { body: rawBody, appliedEdits: [] };
    }
    return {
        body: { ...rawBody, messages },
        appliedEdits,
    };
}
/**
 * Builds a clean, tool-free, image-free canonical OpenAI Chat request to perform Anthropic
 * `compact_20260112` server-side compaction across any upstream channel.
 */
export function buildAnthropicCompactionChatBody(rawBody, instructions = '') {
    const messages = [];
    if (typeof rawBody?.system === 'string' && rawBody.system.trim()) {
        messages.push({ role: 'system', content: rawBody.system });
    }
    else if (Array.isArray(rawBody?.system)) {
        const sysText = rawBody.system
            .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
            .filter(Boolean)
            .join('\n\n');
        if (sysText)
            messages.push({ role: 'system', content: sysText });
    }
    const rawMessages = applyAnthropicCompactionReplayToMessages(Array.isArray(rawBody?.messages) ? rawBody.messages : []);
    for (const m of rawMessages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user').toLowerCase() === 'assistant' ? 'assistant' : 'user';
        if (typeof m.content === 'string') {
            if (m.content.trim())
                messages.push({ role, content: m.content });
            continue;
        }
        if (!Array.isArray(m.content))
            continue;
        const parts = [];
        for (const blk of m.content) {
            if (!blk || typeof blk !== 'object')
                continue;
            if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
                parts.push(blk.text);
            }
            else if (blk.type === 'compaction' && typeof blk.content === 'string' && blk.content.trim()) {
                parts.push(`${ANTHROPIC_COMPACTION_REPLAY_PREFIX}${blk.content.trim()}`);
            }
            else if (blk.type === 'tool_use') {
                const argsStr = typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {});
                parts.push(`[Tool call: ${String(blk.name || 'tool')}] ${argsStr.slice(0, 1500)}`);
            }
            else if (blk.type === 'tool_result') {
                const rawRes = stringifyCompactionToolOutput(blk.content);
                parts.push(`[Tool output${blk.is_error ? ' ERROR' : ''}] ${rawRes.slice(0, 3000)}`);
            }
            else if (blk.type === 'image') {
                parts.push('[image omitted during compaction]');
            }
            else if (blk.type === 'document') {
                const docTitle = blk.title ? ` (${blk.title})` : '';
                parts.push(blk.source?.type === 'text' && typeof blk.source.data === 'string'
                    ? `[Document${docTitle}] ${blk.source.data.slice(0, 2000)}`
                    : `[document${docTitle} omitted during compaction]`);
            }
        }
        if (parts.length > 0) {
            messages.push({ role, content: parts.join('\n') });
        }
    }
    const instrText = typeof instructions === 'string'
        ? instructions.trim()
        : (typeof instructions?.instructions === 'string' ? instructions.instructions.trim() : '');
    const prompt = instrText
        ? `${COMPACTION_TRIGGER_PROMPT}\n\nAdditional compaction instructions:\n${instrText}`
        : COMPACTION_TRIGGER_PROMPT;
    const normalized = normalizeFlattenedCompactionMessages([...messages, { role: 'user', content: prompt }]);
    return {
        model: rawBody?.model,
        messages: normalized,
        max_tokens: Math.min(8192, Math.max(2048, Number(rawBody?.max_tokens || 4096))),
        stream: Boolean(rawBody?.stream),
    };
}
/**
 * Builds the post-compaction Anthropic request body when `pause_after_compaction` is false:
 * replaces compacted history with the new summary while keeping the final user turn intact.
 */
export function buildAnthropicPostCompactionBody(rawBody, summaryText) {
    const rawMessages = Array.isArray(rawBody?.messages) ? rawBody.messages : [];
    const lastMsg = rawMessages[rawMessages.length - 1];
    const nextMessages = [
        {
            role: 'user',
            content: [{ type: 'text', text: `${ANTHROPIC_COMPACTION_REPLAY_PREFIX}${String(summaryText || '').trim() || 'Context compacted.'}` }],
        },
    ];
    if (lastMsg && lastMsg.role === 'user') {
        const lastBlocks = Array.isArray(lastMsg.content)
            ? lastMsg.content
            : typeof lastMsg.content === 'string' && lastMsg.content
                ? [{ type: 'text', text: lastMsg.content }]
                : [];
        const hasToolResult = lastBlocks.some((b) => b?.type === 'tool_result');
        if (!hasToolResult && lastBlocks.length > 0) {
            nextMessages[0].content.push(...lastBlocks);
        }
        else if (hasToolResult) {
            // Convert trailing tool_result blocks to plain text summary context so no orphan tool_use_id exists
            const flatText = lastBlocks
                .map((b) => (b?.type === 'tool_result'
                ? `[Recent tool result${b.is_error ? ' ERROR' : ''}] ${textFromAnthropicContent(b.content)}`
                : b?.type === 'text' ? String(b.text || '') : ''))
                .filter(Boolean)
                .join('\n\n');
            if (flatText)
                nextMessages[0].content.push({ type: 'text', text: flatText });
        }
    }
    const copy = { ...rawBody, messages: nextMessages };
    delete copy.context_management;
    return copy;
}
/**
 * Converts Anthropic `/v1/messages` request body into canonical OpenAI Chat Completions body.
 * Supports system blocks, multimodal images, documents, compaction replay, tool_use / tool_result, thinking budget, and stop_sequences.
 */
export function anthropicBodyToOpenAiChat(body) {
    const messages = [];
    if (typeof body.system === 'string' && body.system.trim()) {
        messages.push({ role: 'system', content: body.system });
    }
    else if (Array.isArray(body.system)) {
        const sysText = body.system
            .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
            .filter(Boolean)
            .join('\n\n');
        if (sysText)
            messages.push({ role: 'system', content: sysText });
    }
    const rawMessages = applyAnthropicCompactionReplayToMessages(Array.isArray(body.messages) ? body.messages : []);
    for (const m of rawMessages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (typeof m.content === 'string') {
            messages.push({ role, content: m.content });
            continue;
        }
        if (!Array.isArray(m.content)) {
            messages.push({ role, content: m.content == null ? '' : String(m.content) });
            continue;
        }
        if (role === 'assistant') {
            const textParts = [];
            const thinkingParts = [];
            const thinkingBlocks = [];
            const redactedThinking = [];
            let thinkingSignature = '';
            const toolCalls = [];
            for (const blk of m.content) {
                if (!blk || typeof blk !== 'object')
                    continue;
                if (blk.type === 'text' && typeof blk.text === 'string') {
                    textParts.push(blk.text);
                }
                else if (blk.type === 'compaction' && typeof blk.content === 'string' && blk.content.trim()) {
                    textParts.push(`${ANTHROPIC_COMPACTION_REPLAY_PREFIX}${blk.content.trim()}`);
                }
                else if (blk.type === 'thinking' && typeof blk.thinking === 'string') {
                    thinkingParts.push(blk.thinking);
                    const sig = typeof blk.signature === 'string' && blk.signature.trim() ? blk.signature.trim() : '';
                    if (sig) {
                        thinkingSignature = sig;
                    }
                    thinkingBlocks.push({ thinking: blk.thinking, ...(sig ? { signature: sig } : {}) });
                }
                else if (blk.type === 'redacted_thinking' && typeof blk.data === 'string') {
                    redactedThinking.push(blk.data);
                }
                else if (blk.type === 'tool_use') {
                    toolCalls.push({
                        id: String(blk.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                        type: 'function',
                        function: {
                            name: String(blk.name || ''),
                            arguments: typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {}),
                        },
                    });
                }
                else if (blk.type === 'server_tool_use') {
                    const argsStr = typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {});
                    textParts.push(`[Server tool call: ${String(blk.name || 'server_tool')}] ${argsStr}`);
                }
                else if (blk.type === 'web_search_tool_result') {
                    const summary = textFromAnthropicContent(blk.content);
                    if (summary)
                        textParts.push(`[Web search result] ${summary}`);
                }
            }
            const outMsg = {
                role: 'assistant',
                content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
            };
            if (thinkingParts.length > 0) {
                outMsg.reasoning_content = thinkingParts.join('\n');
                if (thinkingSignature && thinkingParts.length === 1) {
                    outMsg.thinking_signature = thinkingSignature;
                }
                else if (thinkingBlocks.length > 1 && thinkingBlocks.some((b) => b.signature)) {
                    outMsg._thinking_blocks = thinkingBlocks;
                }
            }
            if (redactedThinking.length > 0) {
                outMsg._redacted_thinking = redactedThinking;
            }
            if (toolCalls.length > 0) {
                outMsg.tool_calls = toolCalls;
            }
            messages.push(outMsg);
            continue;
        }
        // User turn: emit ALL tool_result blocks as role:'tool' BEFORE any user text/image parts
        // (OpenAI Chat API requires role:'tool' messages to immediately follow assistant.tool_calls)
        const toolResultMsgs = [];
        const userParts = [];
        let hasImage = false;
        const pushAnthropicImage = (src) => {
            if (!src)
                return;
            if (src.type === 'base64' && src.data) {
                hasImage = true;
                const mt = src.media_type || 'image/png';
                userParts.push({
                    type: 'image_url',
                    image_url: { url: `data:${mt};base64,${src.data}` },
                });
            }
            else if (src.type === 'url' && src.url) {
                hasImage = true;
                userParts.push({
                    type: 'image_url',
                    image_url: { url: String(src.url) },
                });
            }
        };
        for (const blk of m.content) {
            if (!blk || typeof blk !== 'object')
                continue;
            if (blk.type === 'tool_result') {
                if (Array.isArray(blk.content)) {
                    for (const sub of blk.content) {
                        if (sub?.type === 'image' && sub.source) {
                            pushAnthropicImage(sub.source);
                        }
                    }
                }
                const rawToolText = textFromAnthropicContent(blk.content);
                toolResultMsgs.push({
                    role: 'tool',
                    tool_call_id: String(blk.tool_use_id || ''),
                    content: blk.is_error ? `[ERROR] ${rawToolText}` : rawToolText,
                });
            }
            else if (blk.type === 'text' && typeof blk.text === 'string') {
                userParts.push({ type: 'text', text: blk.text });
            }
            else if (blk.type === 'image' && blk.source) {
                pushAnthropicImage(blk.source);
            }
            else if (blk.type === 'document' && blk.source) {
                const title = blk.title ? ` "${blk.title}"` : '';
                if (blk.source.type === 'text' && typeof blk.source.data === 'string') {
                    userParts.push({ type: 'text', text: `[Document${title}]\n${blk.source.data}` });
                }
                else if (blk.source.type === 'content' && Array.isArray(blk.source.content)) {
                    const docTxt = textFromAnthropicContent(blk.source.content);
                    if (docTxt)
                        userParts.push({ type: 'text', text: `[Document${title}]\n${docTxt}` });
                }
                else if (blk.source.type === 'url' && blk.source.url) {
                    userParts.push({ type: 'text', text: `[Document${title}: ${blk.source.url}]` });
                }
                else {
                    const mt = blk.source.media_type || 'application/pdf';
                    userParts.push({ type: 'text', text: `[Attached ${mt} document${title}]` });
                }
            }
            else if (blk.type === 'compaction' && typeof blk.content === 'string' && blk.content.trim()) {
                userParts.push({ type: 'text', text: `${ANTHROPIC_COMPACTION_REPLAY_PREFIX}${blk.content.trim()}` });
            }
        }
        for (const tr of toolResultMsgs) {
            messages.push(tr);
        }
        if (userParts.length > 0) {
            messages.push({
                role: 'user',
                content: hasImage ? userParts : userParts.map((p) => p.text).join('\n'),
            });
        }
    }
    const out = {
        model: body.model,
        messages,
        stream: Boolean(body.stream),
    };
    if (body.max_tokens != null)
        out.max_tokens = Number(body.max_tokens);
    if (body.temperature != null)
        out.temperature = Number(body.temperature);
    if (body.top_p != null)
        out.top_p = Number(body.top_p);
    if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
        out.stop = body.stop_sequences;
    }
    if (body.metadata && typeof body.metadata === 'object') {
        out.metadata = body.metadata;
    }
    if (Array.isArray(body.tools) && body.tools.length > 0) {
        const mappedTools = body.tools
            .filter((t) => t && typeof t === 'object' && t.name && !isAnthropicServerOnlyTool(t))
            .map((t) => ({
            type: 'function',
            function: {
                name: String(t.name),
                description: t.description ? String(t.description) : undefined,
                parameters: t.input_schema ?? { type: 'object', properties: {} },
            },
        }));
        if (mappedTools.length > 0)
            out.tools = mappedTools;
    }
    const tc = mapAnthropicToolChoiceToOpenAi(body.tool_choice);
    if (tc !== undefined)
        out.tool_choice = tc;
    if (body.thinking && typeof body.thinking === 'object') {
        const th = body.thinking;
        if (th.type === 'enabled') {
            const budget = Number(th.budget_tokens ?? 8192);
            out.reasoning_effort = budget >= 28000 ? 'max' : budget >= 20000 ? 'xhigh' : budget >= 12000 ? 'high' : budget >= 4000 ? 'medium' : 'low';
        }
        else if (th.type === 'adaptive') {
            const eff = typeof body.output_config?.effort === 'string' ? body.output_config.effort.trim().toLowerCase() : '';
            out.reasoning_effort = eff || 'high';
        }
        else if (th.type === 'disabled') {
            out.reasoning_effort = 'none';
        }
    }
    else if (typeof body.output_config?.effort === 'string' && body.output_config.effort.trim()) {
        out.reasoning_effort = body.output_config.effort.trim().toLowerCase();
    }
    return out;
}
export const CPH_COMPACTION_PREFIX = 'cph_cmp_v1:';
const COMPACTION_TRIGGER_PROMPT = [
    'You are performing a CONTEXT CHECKPOINT COMPACTION.',
    'Write a concise, high-signal handoff summary of the conversation above so you can seamlessly resume the active task on the next turn without losing progress.',
    '',
    'Include:',
    '1. Current active user request, goals, and any governing rules or constraints.',
    '2. Completed and verified work (exact file paths, commands run, key findings, values, and commit SHAs).',
    '3. What has already been reported to the user (so you do not repeat it).',
    '4. Current state, open issues, and concrete immediate next steps.',
    '',
    'Do NOT call any tools. Do NOT add greetings or filler preamble. Output only the structured handoff summary.',
].join('\n');
const COMPACTION_REPLAY_PREFIX = 'Another instance of the coding agent worked on this task earlier and produced the following compacted context handoff summary. Continue naturally from this state without repeating already-completed work:\n\n';
export function hasResponsesCompactionTrigger(body) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.input))
        return false;
    return body.input.some((item) => Boolean(item && typeof item === 'object' && (item.type === 'compaction_trigger' || item.type === 'context_compaction')));
}
export function encodeCompactionCapsule(summaryText) {
    const clean = String(summaryText || '').trim() || 'Context compacted.';
    return `${CPH_COMPACTION_PREFIX}${Buffer.from(clean, 'utf8').toString('base64')}`;
}
export function decodeCompactionCapsule(encryptedContent) {
    if (typeof encryptedContent !== 'string' || !encryptedContent.startsWith(CPH_COMPACTION_PREFIX))
        return null;
    const raw = encryptedContent.slice(CPH_COMPACTION_PREFIX.length).trim();
    if (!raw)
        return null;
    try {
        return Buffer.from(raw, 'base64').toString('utf8');
    }
    catch {
        return null;
    }
}
function stringifyCompactionToolOutput(rawOutput) {
    if (typeof rawOutput === 'string')
        return rawOutput;
    if (Array.isArray(rawOutput)) {
        return rawOutput
            .map((p) => {
            if (typeof p === 'string')
                return p;
            if (p?.type === 'input_text' || p?.type === 'output_text' || p?.type === 'text')
                return String(p.text ?? '');
            if (p?.type === 'input_image' || p?.type === 'image_url' || p?.type === 'image')
                return '[image omitted during compaction]';
            try {
                return JSON.stringify(p);
            }
            catch {
                return String(p ?? '');
            }
        })
            .filter(Boolean)
            .join('\n');
    }
    if (rawOutput == null)
        return '';
    try {
        return JSON.stringify(rawOutput);
    }
    catch {
        return String(rawOutput);
    }
}
function normalizeFlattenedCompactionMessages(rawMessages) {
    const sysParts = [];
    const turns = [];
    for (const m of rawMessages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = m.role === 'developer' ? 'system' : String(m.role || 'user');
        const text = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
                ? m.content.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '[image omitted during compaction]')).join('\n')
                : m.content == null
                    ? ''
                    : String(m.content);
        if (!text.trim())
            continue;
        if (role === 'system') {
            sysParts.push(text);
            continue;
        }
        const normalizedRole = role === 'assistant' ? 'assistant' : 'user';
        const prev = turns[turns.length - 1];
        if (prev && prev.role === normalizedRole) {
            prev.content = `${prev.content}\n\n${text}`;
        }
        else {
            turns.push({ role: normalizedRole, content: text });
        }
    }
    const out = [];
    if (sysParts.length > 0) {
        out.push({ role: 'system', content: sysParts.join('\n\n') });
    }
    for (const t of turns)
        out.push(t);
    return out;
}
/**
 * Converts OpenAI Responses API (`/v1/responses`, used by Codex CLI) into canonical OpenAI Chat body.
 */
export function responsesBodyToOpenAiChat(body) {
    const isCompactionRequest = hasResponsesCompactionTrigger(body);
    const messages = [];
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
        messages.push({ role: 'system', content: body.instructions });
    }
    const input = body.input;
    if (typeof input === 'string') {
        messages.push({ role: 'user', content: input });
    }
    else if (Array.isArray(input)) {
        let pendingAssistantToolCalls = [];
        let pendingToolImages = [];
        const flushToolCalls = () => {
            if (pendingAssistantToolCalls.length > 0) {
                const lastMsg = messages[messages.length - 1];
                if (lastMsg && lastMsg.role === 'assistant' && !Array.isArray(lastMsg.tool_calls)) {
                    lastMsg.tool_calls = [...pendingAssistantToolCalls];
                }
                else {
                    messages.push({
                        role: 'assistant',
                        content: null,
                        tool_calls: [...pendingAssistantToolCalls],
                    });
                }
                pendingAssistantToolCalls = [];
            }
        };
        const flushToolImages = () => {
            if (pendingToolImages.length > 0) {
                messages.push({
                    role: 'user',
                    content: [
                        { type: 'text', text: '[Tool call returned the following image(s)]' },
                        ...pendingToolImages,
                    ],
                });
                pendingToolImages = [];
            }
        };
        for (const item of input) {
            if (!item || typeof item !== 'object')
                continue;
            if (item.type === 'compaction_trigger' || item.type === 'context_compaction' || item.type === 'additional_tools')
                continue;
            if (item.type === 'reasoning')
                continue;
            if (item.type === 'compaction' || item.type === 'compaction_summary') {
                flushToolCalls();
                flushToolImages();
                const decoded = decodeCompactionCapsule(item.encrypted_content);
                if (decoded && decoded.trim()) {
                    messages.push({
                        role: 'user',
                        content: `${COMPACTION_REPLAY_PREFIX}${decoded.trim()}`,
                    });
                }
                continue;
            }
            if (isCompactionRequest) {
                if (item.type === 'function_call' || item.type === 'custom_tool_call') {
                    const toolName = String(item.name || item.type);
                    const rawArgs = item.type === 'custom_tool_call' ? item.input : item.arguments;
                    const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
                    messages.push({
                        role: 'assistant',
                        content: `[Tool call: ${toolName}] ${argsStr}`,
                    });
                    continue;
                }
                if (item.type === 'local_shell_call' || item.type === 'web_search_call' || item.type === 'tool_search_call') {
                    const detail = JSON.stringify(item.action ?? item.arguments ?? {}).slice(0, 1000);
                    messages.push({
                        role: 'assistant',
                        content: `[Tool call: ${item.type}] ${detail}`,
                    });
                    continue;
                }
                if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output' || item.type === 'local_shell_call_output' || item.type === 'tool_search_output') {
                    const outText = stringifyCompactionToolOutput(item.output);
                    messages.push({
                        role: 'user',
                        content: `[Tool output] ${outText}`,
                    });
                    continue;
                }
            }
            if (item.type === 'function_call' || item.type === 'custom_tool_call') {
                flushToolImages();
                const isCustom = item.type === 'custom_tool_call';
                const rawArgs = isCustom ? item.input : item.arguments;
                pendingAssistantToolCalls.push({
                    id: String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                    type: 'function',
                    function: {
                        name: String(item.name || (isCustom ? 'custom_tool' : '')),
                        arguments: isCustom
                            ? wrapCustomToolCallArgs(rawArgs)
                            : typeof rawArgs === 'string'
                                ? rawArgs
                                : JSON.stringify(rawArgs ?? {}),
                    },
                });
                continue;
            }
            flushToolCalls();
            if (item.type === 'local_shell_call' || item.type === 'web_search_call' || item.type === 'tool_search_call' || item.type === 'image_generation_call' || item.type === 'code_interpreter_call' || item.type === 'file_search_call' || item.type === 'mcp_call') {
                flushToolImages();
                if (item.type === 'image_generation_call') {
                    const summary = typeof item.revised_prompt === 'string' && item.revised_prompt.trim()
                        ? item.revised_prompt.trim().slice(0, 600)
                        : 'generated image';
                    messages.push({
                        role: 'assistant',
                        content: `[image_generation_call] ${summary}`,
                    });
                }
                else {
                    const detail = JSON.stringify(item.action ?? item.arguments ?? item.code ?? item.queries ?? {}).slice(0, 1500);
                    messages.push({
                        role: 'assistant',
                        content: `[${item.type}] ${detail}`,
                    });
                }
                continue;
            }
            if (item.type === 'local_shell_call_output' || item.type === 'tool_search_output') {
                flushToolImages();
                const outText = stringifyCompactionToolOutput(item.output);
                messages.push({
                    role: 'user',
                    content: `[${item.type}] ${outText}`,
                });
                continue;
            }
            if (item.type === 'item_reference')
                continue;
            if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
                let toolContent;
                if (typeof item.output === 'string') {
                    toolContent = item.output;
                }
                else if (Array.isArray(item.output)) {
                    const textParts = [];
                    let imgCount = 0;
                    for (const p of item.output) {
                        if (typeof p === 'string') {
                            textParts.push(p);
                        }
                        else if (p?.type === 'input_text' || p?.type === 'output_text' || p?.type === 'text') {
                            textParts.push(String(p.text ?? ''));
                        }
                        else if ((p?.type === 'input_image' || p?.type === 'image_url') && p.image_url) {
                            const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                            if (url) {
                                imgCount++;
                                const imgObj = { url: String(url) };
                                if (typeof p.detail === 'string' && p.detail.trim())
                                    imgObj.detail = p.detail.trim();
                                pendingToolImages.push({ type: 'image_url', image_url: imgObj });
                            }
                        }
                        else if (p?.type === 'image' && p.source) {
                            if (p.source.type === 'base64' && p.source.data) {
                                imgCount++;
                                const mt = p.source.media_type || 'image/png';
                                pendingToolImages.push({
                                    type: 'image_url',
                                    image_url: { url: `data:${mt};base64,${p.source.data}` },
                                });
                            }
                            else if (p.source.type === 'url' && p.source.url) {
                                imgCount++;
                                pendingToolImages.push({
                                    type: 'image_url',
                                    image_url: { url: String(p.source.url) },
                                });
                            }
                        }
                        else if (p != null) {
                            try {
                                textParts.push(JSON.stringify(p));
                            }
                            catch {
                                textParts.push(String(p));
                            }
                        }
                    }
                    const joined = textParts.filter(Boolean).join('\n');
                    toolContent = joined || (imgCount > 0 ? '[Image attached in the following user message]' : '');
                }
                else {
                    toolContent = JSON.stringify(item.output ?? '');
                }
                messages.push({
                    role: 'tool',
                    tool_call_id: String(item.call_id || ''),
                    content: toolContent,
                });
                continue;
            }
            flushToolImages();
            // Message item (type === 'message' or plain { role, content })
            const role = item.role === 'developer' ? 'system' : String(item.role || 'user');
            if (typeof item.content === 'string') {
                messages.push({ role, content: item.content });
            }
            else if (Array.isArray(item.content)) {
                const parts = [];
                let hasImg = false;
                for (const p of item.content) {
                    if (typeof p === 'string') {
                        parts.push({ type: 'text', text: p });
                    }
                    else if (p?.type === 'input_text' || p?.type === 'output_text' || p?.type === 'text') {
                        parts.push({ type: 'text', text: String(p.text ?? '') });
                    }
                    else if (p?.type === 'input_image' && p.image_url) {
                        if (isCompactionRequest) {
                            parts.push({ type: 'text', text: '[image omitted during compaction]' });
                        }
                        else {
                            hasImg = true;
                            const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                            if (url)
                                parts.push({ type: 'image_url', image_url: { url: String(url) } });
                        }
                    }
                    else if (p?.type === 'input_file') {
                        const fname = p.filename || p.file_id || 'attachment';
                        parts.push({ type: 'text', text: `[file: ${fname}${p.file_url ? ` (${p.file_url})` : ''}]` });
                    }
                }
                messages.push({
                    role,
                    content: hasImg ? parts : parts.map((p) => p.text).join('\n'),
                });
            }
        }
        flushToolCalls();
        flushToolImages();
    }
    const finalMessages = isCompactionRequest
        ? normalizeFlattenedCompactionMessages([...messages, { role: 'user', content: COMPACTION_TRIGGER_PROMPT }])
        : messages;
    const out = {
        model: body.model,
        messages: finalMessages,
        stream: Boolean(body.stream),
    };
    if (body.max_output_tokens != null)
        out.max_tokens = Number(body.max_output_tokens);
    if (body.temperature != null)
        out.temperature = Number(body.temperature);
    if (body.top_p != null)
        out.top_p = Number(body.top_p);
    if (body.prompt_cache_key)
        out.prompt_cache_key = body.prompt_cache_key;
    if (body.metadata)
        out.metadata = body.metadata;
    if (typeof body.parallel_tool_calls === 'boolean')
        out.parallel_tool_calls = body.parallel_tool_calls;
    if (body.text && typeof body.text === 'object') {
        if (body.text.format && typeof body.text.format === 'object' && !out.response_format) {
            const fmt = body.text.format;
            if (fmt.type === 'json_object') {
                out.response_format = { type: 'json_object' };
            }
            else if (fmt.type === 'json_schema') {
                out.response_format = {
                    type: 'json_schema',
                    json_schema: fmt.json_schema || {
                        name: fmt.name || 'response',
                        schema: fmt.schema || { type: 'object', properties: {} },
                        ...(fmt.strict !== undefined ? { strict: fmt.strict } : {}),
                    },
                };
            }
        }
    }
    if (body.reasoning && typeof body.reasoning === 'object') {
        const eff = body.reasoning.effort;
        if (typeof eff === 'string' && eff.trim())
            out.reasoning_effort = eff.trim();
    }
    else if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim()) {
        out.reasoning_effort = body.reasoning_effort.trim();
    }
    const allToolSpecs = collectResponsesToolSpecs(body);
    if (!isCompactionRequest && allToolSpecs.length > 0) {
        const mappedTools = [];
        const seenToolNames = new Set();
        const pushTool = (spec) => {
            const name = spec?.function?.name || spec?.name || '';
            if (name && seenToolNames.has(name))
                return;
            if (name)
                seenToolNames.add(name);
            mappedTools.push(spec);
        };
        for (const t of allToolSpecs) {
            if (!t || typeof t !== 'object')
                continue;
            const rawType = String(t.type || '').trim().toLowerCase();
            if (t.function && typeof t.function === 'object') {
                pushTool(t);
                continue;
            }
            if (rawType === 'function' && t.name) {
                pushTool({
                    type: 'function',
                    function: {
                        name: String(t.name),
                        description: t.description ? String(t.description) : undefined,
                        parameters: t.parameters ?? { type: 'object', properties: {} },
                        ...(t.strict !== undefined ? { strict: t.strict } : {}),
                    },
                });
                continue;
            }
            if (rawType === 'custom' && t.name) {
                pushTool(buildCustomToolFunctionSpec(t));
                continue;
            }
            if (RESPONSES_UNSUPPORTED_CHAT_TOOL_TYPES.has(rawType)) {
                continue;
            }
            if (t.name && t.parameters) {
                pushTool({
                    type: 'function',
                    function: {
                        name: String(t.name),
                        description: t.description ? String(t.description) : undefined,
                        parameters: t.parameters,
                    },
                });
            }
        }
        if (mappedTools.length > 0)
            out.tools = mappedTools;
    }
    if (!isCompactionRequest && body.tool_choice !== undefined) {
        if (body.tool_choice && typeof body.tool_choice === 'object') {
            const tcType = String(body.tool_choice.type || '').trim().toLowerCase();
            if ((tcType === 'function' || tcType === 'custom') &&
                typeof body.tool_choice.name === 'string' &&
                !body.tool_choice.function) {
                out.tool_choice = {
                    type: 'function',
                    function: { name: body.tool_choice.name },
                };
            }
            else if (tcType === 'allowed_tools') {
                const mode = String(body.tool_choice.mode || 'auto').trim().toLowerCase();
                out.tool_choice = ['auto', 'required', 'none'].includes(mode) ? mode : 'auto';
            }
            else if (tcType === 'function' && body.tool_choice.function?.name) {
                out.tool_choice = body.tool_choice;
            }
            else if (['auto', 'required', 'none'].includes(tcType)) {
                out.tool_choice = tcType;
            }
            else {
                out.tool_choice = 'auto';
            }
        }
        else {
            out.tool_choice = body.tool_choice;
        }
    }
    return out;
}
/**
 * Sanitizes a native OpenAI Responses API request before forwarding to a native `/v1/responses`
 * upstream (`custom-api`, `opencode`, `phanthy-work`).
 * - Decodes gateway-synthesized `cph_cmp_v1:` compaction capsules into replay user messages so
 *   upstream OpenAI/third-party Responses endpoints never 400 on our capsule format.
 * - Flattens `compaction_trigger` / `context_compaction` turns when upstream does not support
 *   OpenAI's private remote_compaction_v2 trigger item.
 * - Optionally strips `previous_response_id` on cross-account / cross-channel failover.
 */
export function sanitizeNativeResponsesBody(rawBody, options = {}) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody))
        return rawBody;
    const allowNativeTrigger = Boolean(options?.allowNativeCompactionTrigger);
    const stripPrevId = Boolean(options?.stripPreviousResponseId);
    const isCompactionReq = hasResponsesCompactionTrigger(rawBody);
    if (isCompactionReq && !allowNativeTrigger) {
        const flatChat = responsesBodyToOpenAiChat(rawBody);
        const sysParts = [];
        const input = [];
        for (const m of flatChat.messages || []) {
            if (!m || typeof m !== 'object')
                continue;
            const role = String(m.role || 'user');
            const text = typeof m.content === 'string' ? m.content : '';
            if (!text.trim())
                continue;
            if (role === 'system' || role === 'developer') {
                sysParts.push(text);
            }
            else if (role === 'assistant') {
                input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
            }
            else {
                input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
            }
        }
        const out = {
            model: rawBody.model,
            input: input.length > 0 ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: COMPACTION_TRIGGER_PROMPT }] }],
            stream: Boolean(rawBody.stream),
        };
        if (sysParts.length > 0)
            out.instructions = sysParts.join('\n\n');
        if (rawBody.max_output_tokens != null)
            out.max_output_tokens = rawBody.max_output_tokens;
        if (rawBody.reasoning && typeof rawBody.reasoning === 'object')
            out.reasoning = rawBody.reasoning;
        return out;
    }
    const copy = { ...rawBody };
    if (stripPrevId || copy.store === false) {
        delete copy.previous_response_id;
    }
    if (Array.isArray(copy.input)) {
        let changed = false;
        const nextInput = [];
        for (const item of copy.input) {
            if (item &&
                typeof item === 'object' &&
                (item.type === 'compaction' || item.type === 'compaction_summary') &&
                typeof item.encrypted_content === 'string' &&
                item.encrypted_content.startsWith(CPH_COMPACTION_PREFIX)) {
                const decoded = decodeCompactionCapsule(item.encrypted_content);
                changed = true;
                if (decoded && decoded.trim()) {
                    nextInput.push({
                        type: 'message',
                        role: 'user',
                        content: [{ type: 'input_text', text: `${COMPACTION_REPLAY_PREFIX}${decoded.trim()}` }],
                    });
                }
                continue;
            }
            nextInput.push(item);
        }
        if (changed) {
            copy.input = nextInput;
        }
    }
    return copy;
}
/**
 * Converts canonical OpenAI Chat body into Anthropic `/v1/messages` request body
 * (used when forwarding OpenAI/Responses clients to Anthropic-speaking upstreams like ZCode start-plan).
 */
export function openAiChatToAnthropicBody(body) {
    const systemBlocks = [];
    const rawMessages = Array.isArray(body.messages)
        ? sanitizeToolHistory(body.messages, { preserveAnthropicThinkingMeta: true }).messages
        : [];
    const anthropicMessages = [];
    const pushMsg = (role, blocks) => {
        if (blocks.length === 0)
            return;
        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === role) {
            prev.content.push(...blocks);
        }
        else {
            anthropicMessages.push({ role, content: [...blocks] });
        }
    };
    for (const m of rawMessages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            const txt = typeof m.content === 'string' ? m.content : textFromAnthropicContent(m.content);
            if (txt.trim())
                systemBlocks.push({ type: 'text', text: txt });
            continue;
        }
        if (role === 'tool') {
            pushMsg('user', [
                {
                    type: 'tool_result',
                    tool_use_id: String(m.tool_call_id || ''),
                    content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
                },
            ]);
            continue;
        }
        if (role === 'assistant') {
            const blocks = [];
            if (Array.isArray(m._thinking_blocks) && m._thinking_blocks.length > 0) {
                for (const tb of m._thinking_blocks) {
                    if (tb && typeof tb.thinking === 'string' && tb.thinking.trim() && typeof tb.signature === 'string' && tb.signature.trim()) {
                        blocks.push({ type: 'thinking', thinking: tb.thinking, signature: tb.signature });
                    }
                }
            }
            else if (typeof m.reasoning_content === 'string' &&
                m.reasoning_content.trim() &&
                typeof m.thinking_signature === 'string' &&
                m.thinking_signature.trim()) {
                blocks.push({ type: 'thinking', thinking: m.reasoning_content, signature: m.thinking_signature });
            }
            if (Array.isArray(m._redacted_thinking)) {
                for (const rdata of m._redacted_thinking) {
                    if (typeof rdata === 'string' && rdata) {
                        blocks.push({ type: 'redacted_thinking', data: rdata });
                    }
                }
            }
            if (typeof m.content === 'string' && m.content) {
                blocks.push({ type: 'text', text: m.content });
            }
            else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && p.text)
                        blocks.push({ type: 'text', text: String(p.text) });
                }
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    const fn = tc.function || tc;
                    let parsedInput = {};
                    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
                        try {
                            const p = JSON.parse(fn.arguments);
                            parsedInput = p && typeof p === 'object' && !Array.isArray(p) ? p : { value: p };
                        }
                        catch {
                            parsedInput = { raw: fn.arguments };
                        }
                    }
                    else if (fn.arguments && typeof fn.arguments === 'object' && !Array.isArray(fn.arguments)) {
                        parsedInput = fn.arguments;
                    }
                    blocks.push({
                        type: 'tool_use',
                        id: String(tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`),
                        name: String(fn.name || ''),
                        input: parsedInput,
                    });
                }
            }
            if (blocks.length === 0)
                blocks.push({ type: 'text', text: ' ' });
            pushMsg('assistant', blocks);
            continue;
        }
        // User message
        const blocks = [];
        if (typeof m.content === 'string' && m.content) {
            blocks.push({ type: 'text', text: m.content });
        }
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (typeof p === 'string' && p) {
                    blocks.push({ type: 'text', text: p });
                }
                else if (p?.type === 'text' && p.text) {
                    blocks.push({ type: 'text', text: String(p.text) });
                }
                else if (p?.type === 'image_url') {
                    const url = typeof p.image_url === 'string' ? p.image_url : String(p.image_url?.url || '');
                    const dataMatch = url.match(/^data:([^;,]+)(?:;[^,]*?)?;base64,(.+)$/s);
                    if (dataMatch) {
                        blocks.push({
                            type: 'image',
                            source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] },
                        });
                    }
                    else if (url) {
                        blocks.push({ type: 'image', source: { type: 'url', url } });
                    }
                }
            }
        }
        pushMsg('user', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
    }
    const rawMaxTokens = Number(body.max_tokens ?? body.max_completion_tokens ?? 8192);
    const out = {
        model: body.model,
        max_tokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.trunc(rawMaxTokens) : 8192,
        stream: Boolean(body.stream ?? true),
        messages: anthropicMessages,
    };
    if (systemBlocks.length > 0)
        out.system = systemBlocks;
    if (body.temperature != null)
        out.temperature = Number(body.temperature);
    if (body.top_p != null)
        out.top_p = Number(body.top_p);
    if (Array.isArray(body.stop))
        out.stop_sequences = body.stop;
    else if (typeof body.stop === 'string')
        out.stop_sequences = [body.stop];
    if (Array.isArray(body.tools) && body.tools.length > 0) {
        const mappedTools = body.tools
            .filter((t) => t && typeof t === 'object' && !RESPONSES_UNSUPPORTED_CHAT_TOOL_TYPES.has(String(t.type || '').trim().toLowerCase()))
            .map((t) => {
            if (String(t.type || '').trim().toLowerCase() === 'custom' && t.name) {
                const spec = buildCustomToolFunctionSpec(t);
                return {
                    name: spec.function.name,
                    description: spec.function.description,
                    input_schema: spec.function.parameters,
                };
            }
            const fn = t.function || t;
            return {
                name: String(fn.name || ''),
                description: fn.description ? String(fn.description) : undefined,
                input_schema: fn.parameters ?? fn.input_schema ?? { type: 'object', properties: {} },
            };
        })
            .filter((t) => t.name);
        if (mappedTools.length > 0)
            out.tools = mappedTools;
    }
    const tc = mapOpenAiToolChoiceToAnthropic(body.tool_choice);
    if (tc !== undefined)
        out.tool_choice = tc;
    const rawEffort = typeof body.reasoning_effort === 'string'
        ? body.reasoning_effort.trim().toLowerCase()
        : typeof body.reasoning?.effort === 'string'
            ? body.reasoning.effort.trim().toLowerCase()
            : '';
    if (rawEffort) {
        if (['none', 'off', 'disabled'].includes(rawEffort)) {
            out.thinking = { type: 'disabled' };
        }
        else if (!['auto', 'default'].includes(rawEffort)) {
            const budgetMap = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 };
            const budget = budgetMap[rawEffort] ?? 8192;
            out.thinking = { type: 'enabled', budget_tokens: budget };
            delete out.temperature;
            delete out.top_p;
            // Anthropic rejects thinking=enabled combined with forced tool_choice (any/tool) with HTTP 400
            if (out.tool_choice && (out.tool_choice.type === 'any' || out.tool_choice.type === 'tool')) {
                out.tool_choice = { type: 'auto' };
            }
            if (out.max_tokens <= budget) {
                out.max_tokens = Math.min(budget + 4096, 65536);
            }
        }
    }
    return out;
}
export function normalizeInboundToCanonicalChat(protocol, body) {
    if (protocol === 'anthropic')
        return anthropicBodyToOpenAiChat(body);
    if (protocol === 'responses')
        return responsesBodyToOpenAiChat(body);
    return body;
}
/** Fast, zero-dependency, base64-safe token estimator for Claude Code `/v1/messages/count_tokens` */
export function estimateAnthropicInputTokens(body) {
    if (!body || typeof body !== 'object')
        return 1;
    let cjkChars = 0;
    let otherChars = 0;
    let mediaTokens = 0;
    const SKIP_KEYS = new Set(['type', 'id', 'tool_use_id', 'signature', 'cache_control', 'caller', 'media_type', 'is_error']);
    const countText = (s) => {
        if (!s)
            return;
        if (s.length > 256 && (s.startsWith('data:image/') || s.startsWith('data:audio/') || s.startsWith('data:application/pdf'))) {
            mediaTokens += 1200;
            return;
        }
        if (s.length > 2048 && !/\s/.test(s.slice(0, 256)) && /^[A-Za-z0-9+/=_-]+$/.test(s.slice(0, 128))) {
            mediaTokens += 1200;
            return;
        }
        const step = s.length > 32768 ? Math.ceil(s.length / 8192) : 1;
        for (let i = 0; i < s.length; i += step) {
            const code = s.charCodeAt(i);
            if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af))
                cjkChars += step;
            else
                otherChars += step;
        }
    };
    const walk = (node, depth = 0) => {
        if (node == null || depth > 12)
            return;
        if (typeof node === 'string') {
            countText(node);
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node)
                walk(item, depth + 1);
            return;
        }
        if (typeof node === 'object') {
            const obj = node;
            if (obj.type === 'image' || obj.type === 'image_url') {
                mediaTokens += 1200;
                return;
            }
            if (obj.type === 'document') {
                if (obj.source?.type === 'text' && typeof obj.source.data === 'string') {
                    countText(obj.source.data);
                }
                else if (obj.source?.type === 'content' && Array.isArray(obj.source.content)) {
                    walk(obj.source.content, depth + 1);
                }
                else {
                    mediaTokens += 1600;
                }
                return;
            }
            if (obj.type === 'redacted_thinking') {
                mediaTokens += 128;
                return;
            }
            for (const [k, v] of Object.entries(obj)) {
                if (SKIP_KEYS.has(k))
                    continue;
                if (k === 'data' && typeof v === 'string' && v.length > 512) {
                    mediaTokens += 1200;
                    continue;
                }
                walk(v, depth + 1);
            }
        }
    };
    const effectiveMsgs = applyAnthropicCompactionReplayToMessages(Array.isArray(body.messages) ? body.messages : []);
    walk(body.system);
    walk(effectiveMsgs);
    walk(body.tools);
    const textTokens = Math.ceil(cjkChars * 0.68 + otherChars * 0.27);
    const messageOverhead = effectiveMsgs.length * 4 + 8;
    return Math.max(1, textTokens + messageOverhead + mediaTokens);
}

const STANDARD_THIRD_PARTY_ANTHROPIC_BETAS = new Set([
    "prompt-caching-2024-07-31",
    "max-tokens-3-5-sonnet-2024-07-15",
    "token-efficient-tools-2025-02-19",
    "interleaved-thinking-2025-05-14",
    "fine-grained-tool-streaming-2025-05-14",
    "extended-cache-ttl-2025-04-11",
    "pdfs-2024-09-25",
    "output-128k-2025-02-19",
]);
export function isOfficialAnthropicEndpoint(urlOrBase) {
    const raw = String(urlOrBase || "").trim();
    if (!raw)
        return false;
    try {
        const u = new URL(raw);
        return u.hostname.toLowerCase() === "api.anthropic.com";
    }
    catch {
        return /^https?:\/\/api\.anthropic\.com(?:\/|$)/i.test(raw);
    }
}
export function sanitizeThirdPartyAnthropicBeta(rawBeta) {
    const raw = String(rawBeta || "").trim();
    if (!raw)
        return "";
    const kept = [];
    const seen = new Set();
    for (const part of raw.split(",")) {
        const tok = part.trim().toLowerCase();
        if (!tok || seen.has(tok))
            continue;
        if (STANDARD_THIRD_PARTY_ANTHROPIC_BETAS.has(tok)) {
            seen.add(tok);
            kept.push(tok);
        }
    }
    return kept.join(",");
}
function cleanCacheControl(cc) {
    if (!cc || typeof cc !== "object" || Array.isArray(cc))
        return cc;
    if (!("scope" in cc) && !("ttl" in cc))
        return cc;
    const copy = { ...cc };
    delete copy.scope;
    delete copy.ttl;
    return copy;
}
function cleanAnthropicBlock(blk) {
    if (!blk || typeof blk !== "object" || Array.isArray(blk))
        return blk;
    let changed = false;
    const copy = { ...blk };
    if (copy.cache_control && typeof copy.cache_control === "object") {
        const nextCc = cleanCacheControl(copy.cache_control);
        if (nextCc !== copy.cache_control) {
            copy.cache_control = nextCc;
            changed = true;
        }
    }
    if (copy.type === "tool_use" && "caller" in copy) {
        delete copy.caller;
        changed = true;
    }
    if (copy.type === "tool_result" && Array.isArray(copy.content)) {
        copy.content = copy.content.map(cleanAnthropicBlock);
        changed = true;
    }
    return changed ? copy : blk;
}
function capAnthropicCacheControlBreakpoints(body, maxBreakpoints = 4) {
    const refs = [];
    const scanArr = (arr) => {
        if (!Array.isArray(arr))
            return;
        for (const item of arr) {
            if (item && typeof item === 'object' && item.cache_control) {
                refs.push(item);
            }
        }
    };
    scanArr(body.system);
    scanArr(body.tools);
    if (Array.isArray(body.messages)) {
        for (const m of body.messages) {
            if (Array.isArray(m?.content))
                scanArr(m.content);
        }
    }
    if (refs.length <= maxBreakpoints)
        return;
    // Keep the most important breakpoints (last system, last tool, and latest message breakpoints)
    const excess = refs.length - maxBreakpoints;
    let dropped = 0;
    // Drop earliest message breakpoints first, then earliest tool/system breakpoints
    for (let i = 0; i < refs.length && dropped < excess; i++) {
        delete refs[i].cache_control;
        dropped++;
    }
}
export function sanitizeThirdPartyAnthropicBody(rawBody) {
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody))
        return rawBody;
    const body = { ...rawBody };
    const effortHint = typeof body.output_config?.effort === "string" ? body.output_config.effort.trim().toLowerCase() : "";
    delete body.context_management;
    delete body.output_config;
    delete body.container;
    delete body.mcp_servers;
    delete body.service_tier;
    delete body.speed;
    if (body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
        const th = { ...body.thinking };
        delete th.display;
        const thType = String(th.type || "").toLowerCase();
        if (thType === "adaptive") {
            const curMax = Number(body.max_tokens);
            const safeMax = Number.isFinite(curMax) && curMax > 0 ? curMax : 16384;
            const effortBudgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 16384, xhigh: 24576, max: 32000 };
            const defaultBudget = effortHint && effortBudgetMap[effortHint]
                ? effortBudgetMap[effortHint]
                : Math.min(10240, Math.max(1024, Math.floor(safeMax / 2)));
            th.type = "enabled";
            if (!Number.isFinite(Number(th.budget_tokens)) || Number(th.budget_tokens) <= 0) {
                th.budget_tokens = defaultBudget;
            }
        }
        if (String(th.type || "").toLowerCase() === "enabled") {
            const rawBudget = Number(th.budget_tokens);
            if (Number.isFinite(rawBudget) && rawBudget > 32000) {
                th.budget_tokens = 32000;
            }
            const effBudget = Number(th.budget_tokens);
            const curMax = Number(body.max_tokens);
            if (Number.isFinite(effBudget) && effBudget > 0 && (!Number.isFinite(curMax) || curMax <= effBudget)) {
                body.max_tokens = effBudget + 4096;
            }
            delete body.temperature;
            delete body.top_p;
            delete body.top_k;
            if (body.tool_choice && typeof body.tool_choice === "object" && (body.tool_choice.type === "any" || body.tool_choice.type === "tool")) {
                body.tool_choice = { type: "auto" };
            }
        }
        body.thinking = th;
    }
    if (Array.isArray(body.system)) {
        body.system = body.system.map(cleanAnthropicBlock);
    }
    if (Array.isArray(body.tools)) {
        body.tools = body.tools
            .filter((tool) => tool && typeof tool === "object" && !isAnthropicServerOnlyTool(tool))
            .map((tool) => {
            const copy = { ...tool };
            delete copy.defer_loading;
            delete copy.input_examples;
            delete copy.allowed_callers;
            delete copy.eager_input_streaming;
            delete copy.strict;
            if (copy.type === "custom" && copy.input_schema) {
                delete copy.type;
            }
            if (copy.cache_control && typeof copy.cache_control === "object") {
                copy.cache_control = cleanCacheControl(copy.cache_control);
            }
            return copy;
        });
        if (body.tools.length === 0) {
            delete body.tools;
            delete body.tool_choice;
        }
    }
    if (Array.isArray(body.messages)) {
        const cleanMsgBlocks = (blocks, role) => {
            const out = [];
            let droppedUnsignedThinking = "";
            for (const rawBlk of blocks) {
                if (!rawBlk || typeof rawBlk !== "object")
                    continue;
                const blk = cleanAnthropicBlock(rawBlk);
                if (blk.type === "thinking") {
                    const hasSig = typeof blk.signature === "string" && blk.signature.trim().length > 0;
                    if (!hasSig) {
                        if (typeof blk.thinking === "string" && blk.thinking.trim()) {
                            droppedUnsignedThinking = blk.thinking.trim();
                        }
                        continue;
                    }
                }
                if (blk.type === "compaction") {
                    const txt = typeof blk.content === "string" && blk.content.trim()
                        ? `${ANTHROPIC_COMPACTION_REPLAY_PREFIX}${blk.content.trim()}`
                        : "";
                    if (txt)
                        out.push({ type: "text", text: txt });
                    continue;
                }
                if (blk.type === "server_tool_use") {
                    const argsStr = typeof blk.input === "string" ? blk.input : JSON.stringify(blk.input ?? {});
                    out.push({ type: "text", text: `[Server tool call: ${String(blk.name || "server_tool")}] ${argsStr}` });
                    continue;
                }
                if (blk.type === "web_search_tool_result") {
                    const txt = textFromAnthropicContent(blk.content);
                    if (txt)
                        out.push({ type: "text", text: `[Web search result] ${txt}` });
                    continue;
                }
                out.push(blk);
            }
            if (out.length === 0 && role === "assistant") {
                out.push({ type: "text", text: droppedUnsignedThinking || " " });
            }
            return out;
        };
        const toBlocks = (c, role) => {
            if (Array.isArray(c))
                return cleanMsgBlocks(c, role);
            if (typeof c === "string" && c.length > 0)
                return [{ type: "text", text: c }];
            return [];
        };
        const replayed = applyAnthropicCompactionReplayToMessages(body.messages);
        const normalized = [];
        for (const rawMsg of replayed) {
            if (!rawMsg || typeof rawMsg !== "object")
                continue;
            const rawRole = String(rawMsg.role || "").trim().toLowerCase();
            if (!rawRole)
                continue;
            const role = (rawRole === "system" || rawRole === "developer") ? "user" : rawRole;
            const msg = Array.isArray(rawMsg.content)
                ? { ...rawMsg, role, content: cleanMsgBlocks(rawMsg.content, role) }
                : { ...rawMsg, role };
            if (Array.isArray(msg.content) && msg.content.length === 0)
                continue;
            const prev = normalized[normalized.length - 1];
            if (prev && prev.role === role && (role === "user" || role === "assistant")) {
                const merged = [...toBlocks(prev.content, role), ...toBlocks(msg.content, role)];
                if (merged.length > 0) {
                    normalized[normalized.length - 1] = { ...prev, content: merged };
                }
            }
            else {
                normalized.push(msg);
            }
        }
        // If compaction replay started with an assistant compaction summary message, convert it to a user message and merge with any adjacent user message
        if (normalized.length > 0 && normalized[0].role === "assistant") {
            const firstTxt = textFromAnthropicContent(normalized[0].content);
            if (firstTxt.startsWith(ANTHROPIC_COMPACTION_REPLAY_PREFIX)) {
                normalized[0] = { role: "user", content: [{ type: "text", text: firstTxt }] };
                if (normalized.length > 1 && normalized[1].role === "user") {
                    normalized[0] = {
                        role: "user",
                        content: [...toBlocks(normalized[0].content, "user"), ...toBlocks(normalized[1].content, "user")],
                    };
                    normalized.splice(1, 1);
                }
            }
        }
        body.messages = normalized;
    }
    capAnthropicCacheControlBreakpoints(body, 4);
    return body;
}

function normalizeGeminiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default') return '';
    if (s === 'none' || s === 'off' || s === 'disabled') return 'none';
    if (s === 'max') return 'high';
    if (s === 'minimal' || s === 'low' || s === 'medium' || s === 'high' || s === 'xhigh') return s;
    return s;
}

function sanitizeSchemaForGemini(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
        if (k === '$schema' || k === 'additionalProperties' || k === 'strict' || k === 'examples' || k === 'default' || k === '$id' || k === '$defs' || k === 'definitions') {
            continue;
        }
        if (k === 'type' && Array.isArray(v)) {
            const nonNull = v.filter((x) => x !== 'null');
            out.type = nonNull[0] || 'string';
            if (v.includes('null')) out.nullable = true;
            continue;
        }
        out[k] = sanitizeSchemaForGemini(v);
    }
    return out;
}

export function openAiChatToGeminiBody(chatBody, model = '') {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const contents = [];
    const callIdToName = new Map();

    const pushContent = (role, parts) => {
        if (!parts.length) return;
        const prev = contents[contents.length - 1];
        if (prev && prev.role === role) prev.parts.push(...parts);
        else contents.push({ role, parts: [...parts] });
    };

    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string' && m.content.trim()) sysParts.push(m.content);
            else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim()) sysParts.push(txt);
            }
            continue;
        }
        if (role === 'assistant') {
            const parts = [];
            if (typeof m.content === 'string' && m.content) parts.push({ text: m.content });
            else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) parts.push({ text: p.text });
                }
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    const name = String(tc.function?.name || tc.name || 'tool');
                    if (tc.id) callIdToName.set(String(tc.id), name);
                    let argsObj = {};
                    const rawArgs = tc.function?.arguments ?? tc.arguments;
                    if (typeof rawArgs === 'string' && rawArgs.trim()) {
                        try {
                            const parsed = JSON.parse(rawArgs);
                            argsObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
                        } catch { argsObj = { raw: rawArgs }; }
                    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                        argsObj = rawArgs;
                    }
                    parts.push({ functionCall: { name, args: argsObj } });
                }
            }
            pushContent('model', parts.length ? parts : [{ text: ' ' }]);
            continue;
        }
        if (role === 'tool') {
            const fnName = String(m.name || callIdToName.get(String(m.tool_call_id || '')) || 'tool');
            let respObj;
            if (typeof m.content === 'string') {
                try {
                    const parsed = JSON.parse(m.content);
                    respObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: m.content };
                } catch { respObj = { result: m.content }; }
            } else if (m.content && typeof m.content === 'object' && !Array.isArray(m.content)) {
                respObj = m.content;
            } else {
                respObj = { result: m.content ?? '' };
            }
            pushContent('user', [{ functionResponse: { name: fnName, response: respObj } }]);
            continue;
        }
        const parts = [];
        if (typeof m.content === 'string') parts.push({ text: m.content });
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (typeof p === 'string' && p) parts.push({ text: p });
                else if (p?.type === 'text' && typeof p.text === 'string') parts.push({ text: p.text });
                else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : String(p.image_url?.url || '');
                    const dm = imgUrl.match(/^data:([^;,]+)(?:;[^,]*?)?;base64,(.+)$/s);
                    if (dm) parts.push({ inlineData: { mimeType: dm[1], data: dm[2] } });
                    else if (imgUrl) parts.push({ fileData: { fileUri: imgUrl, mimeType: 'image/jpeg' } });
                }
            }
        }
        pushContent('user', parts.length ? parts : [{ text: ' ' }]);
    }

    if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: ' ' }] });

    const out = { contents };
    if (sysParts.length > 0) out.systemInstruction = { parts: [{ text: sysParts.join('\n\n') }] };
    const genCfg = {};
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0) genCfg.maxOutputTokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null) genCfg.temperature = chatBody.temperature;
    if (chatBody.top_p != null) genCfg.topP = chatBody.top_p;
    if (chatBody.stop != null) genCfg.stopSequences = Array.isArray(chatBody.stop) ? chatBody.stop.map(String) : [String(chatBody.stop)];
    const eff = normalizeGeminiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    const modelStr = String(model || chatBody.model || '').toLowerCase();
    const isGeminiProOr3 = /gemini-(?:2\.5-pro|3)/.test(modelStr);
    if (eff === 'none') {
        if (!isGeminiProOr3) genCfg.thinkingConfig = { thinkingBudget: 0 };
    } else if (eff) {
        const budgetMap = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576 };
        genCfg.thinkingConfig = { includeThoughts: true, thinkingBudget: budgetMap[eff] ?? 8192 };
    }
    const rawMods = Array.isArray(chatBody.modalities) ? chatBody.modalities : Array.isArray(chatBody.response_modalities) ? chatBody.response_modalities : null;
    if (rawMods && rawMods.length > 0) {
        const mappedMods = Array.from(new Set(rawMods.map((x) => String(x || '').trim().toUpperCase()).filter((x) => x === 'TEXT' || x === 'IMAGE' || x === 'AUDIO')));
        if (mappedMods.length > 0) genCfg.responseModalities = mappedMods;
    } else if (/(?:gemini.*image|nano-banana)/i.test(modelStr)) {
        genCfg.responseModalities = ['TEXT', 'IMAGE'];
    }
    const rawImgCfg = chatBody.image_config || chatBody.imageConfig;
    if (rawImgCfg && typeof rawImgCfg === 'object' && !Array.isArray(rawImgCfg)) {
        const imgCfg = {};
        if (rawImgCfg.aspectRatio || rawImgCfg.aspect_ratio) imgCfg.aspectRatio = String(rawImgCfg.aspectRatio || rawImgCfg.aspect_ratio);
        if (rawImgCfg.imageSize || rawImgCfg.image_size) imgCfg.imageSize = String(rawImgCfg.imageSize || rawImgCfg.image_size);
        if (Object.keys(imgCfg).length > 0) genCfg.imageConfig = imgCfg;
    }
    if (Object.keys(genCfg).length > 0) out.generationConfig = genCfg;
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
        const decls = [];
        let wantsGoogleSearch = false;
        for (const t of chatBody.tools) {
            const rawType = String(t?.type || '').trim().toLowerCase();
            if (rawType === 'web_search' || rawType === 'web_search_preview' || rawType === 'google_search') {
                wantsGoogleSearch = true;
                continue;
            }
            if (t?.type === 'function' && t.function?.name) {
                decls.push({
                    name: String(t.function.name),
                    description: String(t.function.description || ''),
                    parameters: sanitizeSchemaForGemini(t.function.parameters || { type: 'object', properties: {} }),
                });
            }
        }
        const gemTools = [];
        if (decls.length > 0) gemTools.push({ functionDeclarations: decls });
        if (wantsGoogleSearch) gemTools.push({ googleSearch: {} });
        if (gemTools.length > 0) out.tools = gemTools;
    } else if (chatBody.web_search_options && typeof chatBody.web_search_options === 'object') {
        out.tools = [{ googleSearch: {} }];
    }
    if (chatBody.tool_choice !== undefined && out.tools) {
        const tc = chatBody.tool_choice;
        if (tc === 'none') out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
        else if (tc === 'required' || (tc && typeof tc === 'object' && tc.type === 'any')) out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
        else if (tc === 'auto') out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
        else if (tc && typeof tc === 'object' && tc.type === 'function' && tc.function?.name) {
            out.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [String(tc.function.name)] } };
        }
    }
    return out;
}

