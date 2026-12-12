import crypto from 'node:crypto';
import type { AccountRecord } from '../../types/channel.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { getWorkBuddyUid } from './disguise.js';

export const DEFAULT_SYSTEM_PROMPT = '你是一个得力助手';
export const NEUTRAL_SYSTEM_PROMPT = 'You are a helpful assistant.';

export interface WorkBuddyNormalizeResult {
  body: Record<string, unknown>;
  report: string;
}

export function normalizeWorkBuddyOutbound(
  rawBody: Record<string, unknown>,
  account: Pick<AccountRecord, 'id' | 'credentials'>,
  degraded = false
): WorkBuddyNormalizeResult {
  const next: Record<string, unknown> = { ...rawBody };
  const notes: string[] = [];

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
    next.messages = (next.messages as Record<string, unknown>[]).map((msg) => {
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
    const msgs = next.messages as Record<string, unknown>[];
    const sysParts: string[] = [];
    const nonSys: Record<string, unknown>[] = [];
    for (const m of msgs) {
      if (m.role === 'system') {
        const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
        if (txt.trim()) sysParts.push(txt);
      } else {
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
    if (tc === 'none' || (typeof tc === 'object' && tc !== null && (tc as any).type === 'none')) {
      delete next.tool_choice;
      delete next.tools;
      delete next.functions;
      notes.push('tool_choice=none 已同步移除 tools');
    } else if (typeof tc === 'object' && tc !== null) {
      const obj = tc as Record<string, unknown>;
      if (obj.type === 'auto' || obj.type === 'required') {
        next.tool_choice = obj.type;
        notes.push('tool_choice 归一为字符串');
      } else if (
        obj.type === 'function' &&
        typeof obj.function === 'object' &&
        obj.function !== null &&
        typeof (obj.function as any).name === 'string'
      ) {
        next.tool_choice = (obj.function as any).name;
        notes.push('tool_choice 归一为函数名字符串');
      }
    }
  }

  // 5. Wrap string image_url into { url: ... } object form
  let imageWrapped = 0;
  if (Array.isArray(next.messages)) {
    for (const msg of next.messages as Record<string, unknown>[]) {
      if (Array.isArray(msg.content)) {
        msg.content = (msg.content as unknown[]).map((part) => {
          if (
            part &&
            typeof part === 'object' &&
            (part as any).type === 'image_url' &&
            typeof (part as any).image_url === 'string'
          ) {
            imageWrapped++;
            return { ...(part as any), image_url: { url: (part as any).image_url } };
          }
          return part;
        });
      }
    }
  }
  if (imageWrapped > 0) {
    notes.push(`image_url 补对象形态 ${imageWrapped} 处`);
  }

  // 6. Translate max_completion_tokens -> max_tokens
  if (next.max_completion_tokens !== undefined) {
    if (next.max_tokens === undefined) {
      next.max_tokens = next.max_completion_tokens;
    }
    delete next.max_completion_tokens;
    notes.push('max_completion_tokens→max_tokens');
  }

  // 6b. Normalize reasoning_effort (supports off/disabled -> none to cleanly turn off thinking)
  if (next.reasoning && typeof next.reasoning === 'object' && next.reasoning_effort === undefined) {
    const eff = String((next.reasoning as Record<string, unknown>).effort || '').trim();
    if (eff) next.reasoning_effort = eff;
  }
  if (typeof next.reasoning_effort === 'string') {
    const rawEff = next.reasoning_effort.trim().toLowerCase();
    if (!rawEff || rawEff === 'auto' || rawEff === 'default') {
      delete next.reasoning_effort;
    } else if (rawEff === 'off' || rawEff === 'disabled' || rawEff === 'none') {
      next.reasoning_effort = 'none';
      notes.push('深度思考=关闭(none)');
    } else {
      next.reasoning_effort = rawEff;
      notes.push(`深度思考=${rawEff}`);
    }
  }

  // 7. Ensure stream_options.include_usage when streaming
  if (next.stream === true) {
    const existingOpt =
      next.stream_options && typeof next.stream_options === 'object'
        ? (next.stream_options as Record<string, unknown>)
        : {};
    next.stream_options = { ...existingOpt, include_usage: true };
  }

  // 8. Inject account-UID isolated prompt_cache_key based on original conversation prefix (system + first user msg)
  const uid = getWorkBuddyUid(account) || account.id.slice(-8);
  const rawMsgs = Array.isArray(rawBody.messages) ? (rawBody.messages as Record<string, unknown>[]) : [];
  const prefixSeed = rawMsgs.slice(0, 2);
  const baseKey =
    typeof next.prompt_cache_key === 'string' && next.prompt_cache_key.trim()
      ? crypto.createHash('sha256').update(next.prompt_cache_key.trim()).digest('hex').slice(0, 16)
      : crypto
          .createHash('sha256')
          .update(String(next.model || 'wb') + '|' + JSON.stringify(prefixSeed))
          .digest('hex')
          .slice(0, 16);
  next.prompt_cache_key = `${uid}:${baseKey}${degraded ? ':deg' : ''}`;

  return { body: next, report: notes.join('；') };
}
