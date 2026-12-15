import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { getWorkBuddyUid } from './disguise.js';
export const DEFAULT_SYSTEM_PROMPT = '你是一个得力助手';
export const NEUTRAL_SYSTEM_PROMPT = 'You are a helpful assistant.';
export function normalizeWorkBuddyOutbound(rawBody, account, degraded = false) {
    const next = { ...rawBody };
    const notes = [];
    // 1. History tool pairing & orphan cleanup
    if (Array.isArray(next.messages)) {
        const sanitized = sanitizeToolHistory(next.messages);
        next.messages = sanitized.messages;
        if (sanitized.repairedCount > 0) {
            notes.push(`tool 历史修复 ${sanitized.repairedCount} 处`);
        }
    }
    // 2. Normalize developer -> system (prevent HTTP 400 code=11128)
    let rolesNormalized = 0;
    if (Array.isArray(next.messages)) {
        next.messages = next.messages.map((msg) => {
            const role = typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : '';
            if (role === 'developer') {
                rolesNormalized++;
                return { ...msg, role: 'system' };
            }
            return { ...msg };
        });
    }
    if (rolesNormalized > 0) {
        notes.push(`developer→system ${rolesNormalized} 条`);
    }
    // 3. Hoist & merge system/developer messages to index 0, and apply neutral system prompt on WAF degraded retry
    if (Array.isArray(next.messages)) {
        const msgs = next.messages;
        const sysParts = [];
        const nonSys = [];
        for (const m of msgs) {
            if (m.role === 'system') {
                let txt = '';
                if (typeof m.content === 'string') {
                    txt = m.content;
                }
                else if (Array.isArray(m.content)) {
                    txt = m.content
                        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
                        .filter(Boolean)
                        .join('\n');
                }
                else if (m.content != null) {
                    txt = JSON.stringify(m.content);
                }
                if (txt.trim())
                    sysParts.push(txt);
            }
            else {
                nonSys.push(m);
            }
        }
        const leadingContent = degraded
            ? NEUTRAL_SYSTEM_PROMPT
            : sysParts.length > 0
                ? sysParts.join('\n\n')
                : DEFAULT_SYSTEM_PROMPT;
        next.messages = [{ role: 'system', content: leadingContent }, ...nonSys];
        if (degraded) {
            notes.push('WAF 降级：system 已换中性副本');
        }
    }
    // 4. Normalize tool_choice object -> string (prevent Go struct unmarshal 400 code=11101)
    if (next.tool_choice !== undefined) {
        const tc = next.tool_choice;
        if (tc === 'none' || (typeof tc === 'object' && tc !== null && tc.type === 'none')) {
            delete next.tool_choice;
            delete next.tools;
            delete next.functions;
            notes.push('tool_choice=none 已同步移除 tools');
        }
        else if (typeof tc === 'object' && tc !== null) {
            const obj = tc;
            if (obj.type === 'auto' || obj.type === 'required') {
                next.tool_choice = obj.type;
                notes.push('tool_choice 归一为字符串');
            }
            else if (obj.type === 'any') {
                next.tool_choice = 'required';
                notes.push('tool_choice=any 归一为 required');
            }
            else if ((obj.type === 'function' || obj.type === 'tool') &&
                typeof (obj.function?.name ?? obj.name) === 'string') {
                next.tool_choice = String(obj.function?.name ?? obj.name);
                notes.push('tool_choice 归一为函数名字符串');
            }
            else {
                next.tool_choice = 'auto';
                notes.push('tool_choice 未知对象归一为 auto');
            }
        }
    }
    // 5. Wrap string image_url into { url: ... } object form
    let imageWrapped = 0;
    if (Array.isArray(next.messages)) {
        for (const msg of next.messages) {
            if (Array.isArray(msg.content)) {
                msg.content = msg.content.map((part) => {
                    if (part &&
                        typeof part === 'object' &&
                        part.type === 'image_url' &&
                        typeof part.image_url === 'string') {
                        imageWrapped++;
                        return { ...part, image_url: { url: part.image_url } };
                    }
                    return part;
                });
            }
        }
    }
    if (imageWrapped > 0) {
        notes.push(`image_url 补对象形态 ${imageWrapped} 处`);
    }
    // 6. Translate max_completion_tokens -> max_tokens & strip unsupported fields
    if (next.max_completion_tokens !== undefined) {
        if (next.max_tokens === undefined) {
            next.max_tokens = next.max_completion_tokens;
        }
        delete next.max_completion_tokens;
        notes.push('max_completion_tokens→max_tokens');
    }
    delete next.text;
    delete next.metadata;
    delete next.output_config;
    delete next.context_management;
    if (/\bkimi\b/i.test(String(next.model || ''))) {
        next.temperature = 1;
        delete next.top_p;
    }
    // 6b. Normalize reasoning_effort (supports off/disabled -> none to cleanly turn off thinking)
    if (next.reasoning && typeof next.reasoning === 'object') {
        if (next.reasoning_effort === undefined) {
            const eff = String(next.reasoning.effort || '').trim();
            if (eff)
                next.reasoning_effort = eff;
        }
        delete next.reasoning;
    }
    if (typeof next.reasoning_effort === 'string') {
        const rawEff = next.reasoning_effort.trim().toLowerCase();
        if (!rawEff || rawEff === 'auto' || rawEff === 'default') {
            delete next.reasoning_effort;
            delete next.thinking;
        }
        else if (rawEff === 'off' || rawEff === 'disabled' || rawEff === 'none') {
            next.reasoning_effort = 'none';
            delete next.thinking;
            notes.push('深度思考=关闭(none)');
        }
        else {
            const effNorm = rawEff === 'minimal' ? 'low' : rawEff;
            next.reasoning_effort = effNorm;
            delete next.thinking;
            notes.push(`深度思考=${effNorm}`);
        }
    }
    else if (next.thinking !== undefined) {
        delete next.thinking;
    }
    // 7. Ensure stream_options.include_usage when streaming
    if (next.stream === true) {
        const existingOpt = next.stream_options && typeof next.stream_options === 'object'
            ? next.stream_options
            : {};
        next.stream_options = { ...existingOpt, include_usage: true };
    }
    // 8. Inject account-UID isolated prompt_cache_key based on original conversation prefix (system + first user msg)
    const uid = getWorkBuddyUid(account) || account.id.slice(-8);
    const rawMsgs = Array.isArray(rawBody.messages) ? rawBody.messages : [];
    const prefixSeed = rawMsgs.slice(0, 2);
    const baseKey = typeof next.prompt_cache_key === 'string' && next.prompt_cache_key.trim()
        ? crypto.createHash('sha256').update(next.prompt_cache_key.trim()).digest('hex').slice(0, 16)
        : crypto
            .createHash('sha256')
            .update(String(next.model || 'wb') + '|' + JSON.stringify(prefixSeed))
            .digest('hex')
            .slice(0, 16);
    next.prompt_cache_key = `${uid}:${baseKey}${degraded ? ':deg' : ''}`;
    return { body: next, report: notes.join('；') };
}
