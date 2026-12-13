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
/**
 * Converts Anthropic `/v1/messages` request body into canonical OpenAI Chat Completions body.
 * Supports system blocks, multimodal images, tool_use / tool_result, thinking budget, and stop_sequences.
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
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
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
            .filter((t) => t && typeof t === 'object' && t.name)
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
            if (item.type === 'compaction_trigger' || item.type === 'context_compaction')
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
                if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output' || item.type === 'tool_search_output') {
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
                const rawArgs = item.type === 'custom_tool_call' ? item.input : item.arguments;
                pendingAssistantToolCalls.push({
                    id: String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                    type: 'function',
                    function: {
                        name: String(item.name || (item.type === 'custom_tool_call' ? 'custom_tool' : '')),
                        arguments: typeof rawArgs === 'string'
                            ? rawArgs
                            : JSON.stringify(rawArgs ?? {}),
                    },
                });
                continue;
            }
            flushToolCalls();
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
        out.text = body.text;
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
    if (!isCompactionRequest && Array.isArray(body.tools) && body.tools.length > 0) {
        const mappedTools = body.tools
            .filter((t) => t && typeof t === 'object')
            .map((t) => {
            if (t.function)
                return t;
            if (t.type === 'function') {
                return {
                    type: 'function',
                    function: {
                        name: String(t.name || ''),
                        description: t.description ? String(t.description) : undefined,
                        parameters: t.parameters ?? { type: 'object', properties: {} },
                        ...(t.strict !== undefined ? { strict: t.strict } : {}),
                    },
                };
            }
            // Preserve built-in non-function tools (e.g. web_search_preview, file_search)
            return t;
        });
        if (mappedTools.length > 0)
            out.tools = mappedTools;
    }
    if (!isCompactionRequest && body.tool_choice !== undefined) {
        if (body.tool_choice &&
            typeof body.tool_choice === 'object' &&
            body.tool_choice.type === 'function' &&
            typeof body.tool_choice.name === 'string' &&
            !body.tool_choice.function) {
            out.tool_choice = {
                type: 'function',
                function: { name: body.tool_choice.name },
            };
        }
        else {
            out.tool_choice = body.tool_choice;
        }
    }
    return out;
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
            .filter((t) => t && typeof t === 'object')
            .map((t) => {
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
/** Fast, zero-dependency token estimator for Claude Code `/v1/messages/count_tokens` */
export function estimateAnthropicInputTokens(body) {
    let cjkChars = 0;
    let otherChars = 0;
    let imageCount = 0;
    const countText = (s) => {
        for (let i = 0; i < s.length; i++) {
            const code = s.charCodeAt(i);
            if (code >= 0x4e00 && code <= 0x9fff)
                cjkChars++;
            else
                otherChars++;
        }
    };
    const walk = (node) => {
        if (typeof node === 'string') {
            countText(node);
        }
        else if (Array.isArray(node)) {
            for (const item of node)
                walk(item);
        }
        else if (node && typeof node === 'object') {
            const obj = node;
            if (obj.type === 'image' || obj.type === 'image_url') {
                imageCount++;
                return;
            }
            for (const v of Object.values(obj))
                walk(v);
        }
    };
    walk(body.system);
    walk(body.messages);
    walk(body.tools);
    const textTokens = Math.ceil(cjkChars * 0.72 + otherChars * 0.28);
    const messageOverhead = Array.isArray(body.messages) ? body.messages.length * 4 + 8 : 8;
    return Math.max(1, textTokens + messageOverhead + imageCount * 1600);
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
export function sanitizeThirdPartyAnthropicBody(rawBody) {
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody))
        return rawBody;
    const body = { ...rawBody };
    delete body.context_management;
    delete body.output_config;
    delete body.container;
    delete body.mcp_servers;
    delete body.service_tier;
    delete body.speed;
    if (body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
        const th = { ...body.thinking };
        delete th.display;
        if (String(th.type || "").toLowerCase() === "adaptive") {
            const curMax = Number(body.max_tokens);
            const safeMax = Number.isFinite(curMax) && curMax > 0 ? curMax : 16384;
            const budget = Math.min(10240, Math.max(1024, Math.floor(safeMax / 2)));
            th.type = "enabled";
            if (!Number.isFinite(Number(th.budget_tokens)) || Number(th.budget_tokens) <= 0) {
                th.budget_tokens = budget;
            }
            if (safeMax <= Number(th.budget_tokens)) {
                body.max_tokens = Number(th.budget_tokens) + 4096;
            }
            delete body.temperature;
            delete body.top_p;
            delete body.top_k;
        }
        if (String(th.type || "").toLowerCase() === "enabled" && th.budget_tokens !== undefined) {
            const rawBudget = Number(th.budget_tokens);
            if (Number.isFinite(rawBudget) && rawBudget > 32000) {
                th.budget_tokens = 32000;
            }
            const curMax = Number(body.max_tokens);
            if (Number.isFinite(Number(th.budget_tokens)) && Number(th.budget_tokens) > 0 && (!Number.isFinite(curMax) || curMax <= Number(th.budget_tokens))) {
                body.max_tokens = Number(th.budget_tokens) + 4096;
            }
        }
        body.thinking = th;
    }
    if (Array.isArray(body.system)) {
        body.system = body.system.map(cleanAnthropicBlock);
    }
    if (Array.isArray(body.tools)) {
        body.tools = body.tools.map((tool) => {
            if (!tool || typeof tool !== "object")
                return tool;
            const copy = { ...tool };
            delete copy.defer_loading;
            delete copy.input_examples;
            delete copy.allowed_callers;
            if (copy.cache_control && typeof copy.cache_control === "object") {
                copy.cache_control = cleanCacheControl(copy.cache_control);
            }
            return copy;
        });
    }
    if (Array.isArray(body.messages)) {
        const toBlocks = (c) => {
            if (Array.isArray(c)) return c.map(cleanAnthropicBlock).filter(Boolean);
            if (typeof c === "string" && c.length > 0) return [{ type: "text", text: c }];
            return [];
        };
        const normalized = [];
        for (const rawMsg of body.messages) {
            if (!rawMsg || typeof rawMsg !== "object")
                continue;
            const rawRole = String(rawMsg.role || "").trim().toLowerCase();
            if (!rawRole)
                continue;
            const role = (rawRole === "system" || rawRole === "developer") ? "user" : rawRole;
            const msg = Array.isArray(rawMsg.content)
                ? { ...rawMsg, role, content: rawMsg.content.map(cleanAnthropicBlock) }
                : { ...rawMsg, role };
            const prev = normalized[normalized.length - 1];
            if (prev && prev.role === role && role === "user") {
                const merged = [...toBlocks(prev.content), ...toBlocks(msg.content)];
                if (merged.length > 0) {
                    normalized[normalized.length - 1] = { ...prev, content: merged };
                }
            } else {
                normalized.push(msg);
            }
        }
        body.messages = normalized;
    }
    return body;
}

