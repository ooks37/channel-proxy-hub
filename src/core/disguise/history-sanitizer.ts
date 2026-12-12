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

  let msgIdx = 0;
  for (const msg of messages) {
    msgIdx++;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const cleanedCalls = (msg.tool_calls as Record<string, unknown>[]).map((tc, idx) => {
        const copy = { ...tc };
        const id = typeof copy.id === 'string' && copy.id.trim() ? copy.id.trim() : `call_auto_${msgIdx}_${idx}`;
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
  for (let i = 0; i < nonToolMessages.length; i++) {
    const msg = nonToolMessages[i];
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const answeredCalls: Record<string, unknown>[] = [];
      const matchedResponses: Record<string, unknown>[] = [];
      for (const tc of msg.tool_calls as Record<string, unknown>[]) {
        const id = String(tc.id || '');
        const resp = toolResponsesById.get(id);
        if (resp) {
          answeredCalls.push(tc);
          matchedResponses.push(resp);
          toolResponsesById.delete(id);
        } else {
          // Drop dangling unanswered tool_call to prevent upstream HTTP 400
          repairedCount++;
        }
      }
      if (answeredCalls.length > 0) {
        msg.tool_calls = answeredCalls;
        ordered.push(msg, ...matchedResponses);
      } else {
        delete msg.tool_calls;
        if (msg.content !== undefined && msg.content !== null && String(msg.content).trim() !== '') {
          ordered.push(msg);
        }
      }
      continue;
    }
    ordered.push(msg);
  }

  return { messages: ordered, repairedCount };
}
