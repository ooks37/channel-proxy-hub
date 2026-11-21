export interface SanitizeHistoryResult {
  messages: Record<string, unknown>[];
  repairedCount: number;
}

/**
 * Ensures every tool response references a preceding assistant tool_call,
 * reorders misplaced tool responses directly after their issuing assistant message,
 * drops orphan tool responses, and fills blank tool function names.
 */
export function sanitizeToolHistory(rawMessages: unknown[]): SanitizeHistoryResult {
  if (!Array.isArray(rawMessages)) {
    return { messages: [], repairedCount: 0 };
  }

  const messages = rawMessages
    .filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object')
    .map((m) => ({ ...m }));

  let repairedCount = 0;
  const knownCallIds = new Set<string>();
  const toolResponsesById = new Map<string, Record<string, unknown>>();
  const nonToolMessages: Record<string, unknown>[] = [];

  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const cleanedCalls = (msg.tool_calls as Record<string, unknown>[]).map((tc, idx) => {
        const copy = { ...tc };
        const id = typeof copy.id === 'string' && copy.id.trim() ? copy.id.trim() : `call_auto_${idx}`;
        if (id !== copy.id) {
          copy.id = id;
          repairedCount++;
        }
        knownCallIds.add(id);
        if (copy.function && typeof copy.function === 'object') {
          const fn = { ...(copy.function as Record<string, unknown>) };
          if (!fn.name || String(fn.name).trim() === '') {
            fn.name = 'unknown_tool';
            repairedCount++;
          }
          copy.function = fn;
        }
        return copy;
      });
      msg.tool_calls = cleanedCalls;
      nonToolMessages.push(msg);
      continue;
    }

    if (msg.role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
      if (!callId || !knownCallIds.has(callId)) {
        repairedCount++;
        continue;
      }
      toolResponsesById.set(callId, msg);
      continue;
    }

    nonToolMessages.push(msg);
  }

  const ordered: Record<string, unknown>[] = [];
  for (const msg of nonToolMessages) {
    ordered.push(msg);
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls as Record<string, unknown>[]) {
        const id = String(tc.id || '');
        const resp = toolResponsesById.get(id);
        if (resp) {
          ordered.push(resp);
          toolResponsesById.delete(id);
        }
      }
    }
  }

  return { messages: ordered, repairedCount };
}
