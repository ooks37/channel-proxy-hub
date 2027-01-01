// Codex backend request-body construction.
// The ChatGPT Codex backend speaks the OpenAI Responses API with a few
// Codex-CLI-specific quirks (documented in docs/codex-chatgpt-protocol.md).

import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';

const CODEX_DROP_KEYS = ['temperature', 'top_p', 'max_output_tokens', 'metadata', 'user', 'previous_response_id', 'stream_options'];

function contentText(content) {
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        return content
            .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
            .join('');
    }
    return '';
}

/** Convert a canonical OpenAI chat body into a Responses API body (chat → responses). */
export function openAiChatToResponsesBody(chatBody, model, stream = true) {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const input = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            const txt = contentText(m.content);
            if (txt.trim())
                sysParts.push(txt);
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
            const txt = contentText(m.content);
            if (txt)
                parts.push({ type: 'output_text', text: txt });
            if (parts.length > 0)
                input.push({ type: 'message', role: 'assistant', content: parts });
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
        if (content.length > 0)
            input.push({ type: 'message', role: 'user', content });
    }
    if (input.length === 0)
        input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] });
    const out = { model, input, stream: Boolean(stream) };
    if (sysParts.length > 0)
        out.instructions = sysParts.join('\n\n');
    const tools = [];
    if (Array.isArray(chatBody?.tools) && chatBody.tools.length > 0) {
        for (const t of chatBody.tools) {
            if (t?.type === 'function' && t.function) {
                tools.push({
                    type: 'function',
                    name: t.function.name,
                    description: t.function.description || '',
                    parameters: t.function.parameters || { type: 'object', properties: {} },
                    ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
                });
            }
            else if (t && typeof t === 'object') {
                tools.push(t);
            }
        }
    }
    if (chatBody?.web_search_options && typeof chatBody.web_search_options === 'object' && !tools.some((t) => String(t?.type || '').startsWith('web_search'))) {
        tools.push({ type: 'web_search' });
    }
    if (tools.length > 0)
        out.tools = tools;
    if (chatBody?.tool_choice !== undefined) {
        const tc = chatBody.tool_choice;
        if (tc && typeof tc === 'object' && tc.type === 'function' && tc.function?.name)
            out.tool_choice = { type: 'function', name: String(tc.function.name) };
        else
            out.tool_choice = tc;
    }
    const eff = String(chatBody?.reasoning_effort || chatBody?.reasoning?.effort || '').trim().toLowerCase();
    if (eff && eff !== 'none')
        out.reasoning = { effort: eff };
    return out;
}

/** Stable UUID-shaped id derived from a seed (session/thread ids must stay constant in one conversation). */
export function codexStableUuid(seed) {
    const h = crypto.createHash('sha256').update(String(seed || 'codex')).digest();
    const b = Buffer.from(h.subarray(0, 16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = b.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeEffort(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (!v)
        return '';
    if (v === 'minimal' || v === 'none')
        return 'low';
    if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(v))
        return v;
    return '';
}

function normalizeServiceTier(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (!v)
        return '';
    if (v === 'fast')
        return 'priority';
    if (['priority', 'default', 'auto', 'flex'].includes(v))
        return v;
    return '';
}

function normalizeReasoningSummary(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (['auto', 'concise', 'detailed', 'none'].includes(v))
        return v;
    return 'auto';
}

/**
 * Final Codex backend body transformation:
 *  - instructions → developer message at input[0]
 *  - drop unsupported fields
 *  - force store:false / stream:true / tool_choice:auto
 *  - include reasoning.encrypted_content
 *  - prompt_cache_key + client_metadata
 */
export function toCodexBackendBody(responsesBody, opts = {}) {
    const body = responsesBody && typeof responsesBody === 'object' ? JSON.parse(JSON.stringify(responsesBody)) : {};
    for (const k of CODEX_DROP_KEYS)
        delete body[k];
    let input = body.input;
    if (typeof input === 'string') {
        input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
    }
    if (!Array.isArray(input) || input.length === 0) {
        input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] }];
    }
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
        input.unshift({
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: body.instructions.trim() }],
        });
    }
    // Auto-heal existing Codex rollouts poisoned by pre-v1.39.7 synthetic 20-hex rs_ IDs
    // paired with real encrypted_content (OpenAI binds ciphertext cryptographically to the
    // authentic ~50-hex upstream item_id and returns 400 invalid_encrypted_content on mismatch).
    for (const item of input) {
        if (item && typeof item === 'object' && item.type === 'reasoning' &&
            typeof item.id === 'string' && /^rs_[0-9a-f]{20}$/.test(item.id) &&
            typeof item.encrypted_content === 'string') {
            delete item.encrypted_content;
        }
    }
    delete body.instructions;
    body.input = input;
    body.store = false;
    body.stream = true;
    body.tool_choice = 'auto';
    if (typeof body.parallel_tool_calls !== 'boolean')
        body.parallel_tool_calls = true;
    const include = new Set(Array.isArray(body.include) ? body.include.map(String) : []);
    include.add('reasoning.encrypted_content');
    body.include = [...include];
    const effort = normalizeEffort(opts.effort || body.reasoning?.effort) || 'medium';
    const summary = normalizeReasoningSummary(opts.reasoningSummary ?? body.reasoning?.summary);
    const reasoningContext = typeof body.reasoning?.context === 'string' && body.reasoning.context.trim()
        ? body.reasoning.context.trim()
        : '';
    body.reasoning = { effort, summary, ...(reasoningContext ? { context: reasoningContext } : {}) };
    const serviceTier = normalizeServiceTier(opts.serviceTier ?? body.service_tier);
    if (serviceTier)
        body.service_tier = serviceTier;
    else
        delete body.service_tier;
    if (typeof body.model !== 'string' || !body.model)
        body.model = opts.model || '';
    const sessionId = opts.sessionId || codexStableUuid('codex-session');
    const threadId = opts.threadId || codexStableUuid(`codex-thread:${sessionId}`);
    body.prompt_cache_key = sessionId;
    body.client_metadata = {
        'x-codex-installation-id': opts.installationId || '',
        session_id: sessionId,
        thread_id: threadId,
        'x-codex-window-id': `${threadId}:0`,
    };
    return { body, sessionId, threadId };
}
