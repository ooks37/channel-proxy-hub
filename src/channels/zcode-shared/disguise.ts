import crypto from 'node:crypto';
import type { AccountRecord } from '../../types/channel.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { openAiChatToAnthropicBody } from '../../core/protocol/canonical.js';

export const ZCODE_APP_VERSION = '3.14.0';
export const ZCODE_CLIENT_PLATFORM = 'win32-x64';
export const ZCODE_CLI_TITLE = 'Z Code@cli';
export const ZCODE_ELECTRON_TITLE = 'Z Code@electron';
export const ZCODE_LANGUAGE = 'zh-CN';
export const ZCODE_TIMEZONE = 'Asia/Shanghai';
export const ZCODE_OS_CATEGORY = 'windows';
export const ZCODE_OS_VERSION = '10.0.26100';
export const ZCODE_REFERER = 'https://zcode.z.ai/';

export const ZCODE_REGIONS = {
  cn: {
    label: '国内版',
    oauthBase: 'https://open.bigmodel.cn/api/v1',
    billingBase: 'https://open.bigmodel.cn/api/v1/zcode-plan',
    openaiBase: 'https://open.bigmodel.cn/api/coding/paas/v4',
    messagesUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages',
    providerModelId: 'bigmodel-api',
    upstreamProvider: 'bigmodel',
    zcodeOrigin: 'https://open.bigmodel.cn',
  },
  intl: {
    label: '国际版',
    oauthBase: 'https://zcode.z.ai/api/v1',
    billingBase: 'https://zcode.z.ai/api/v1/zcode-plan',
    openaiBase: 'https://api.z.ai/api/coding/paas/v4',
    messagesUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages',
    providerModelId: 'zai-api',
    upstreamProvider: 'zai',
    zcodeOrigin: 'https://zcode.z.ai',
  },
} as const;

export function decodeJwtUserId(jwtToken: string): string | null {
  const parts = jwtToken.trim().split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<string, unknown>;
    const val = payload.user_id ?? payload.sub ?? payload.userId;
    return val ? String(val) : null;
  } catch {
    return null;
  }
}

export function normalizeGlmReasoningEffort(model: string, effort?: string | null): string | undefined {
  if (!effort || !String(effort).trim()) return undefined;
  const m = model.trim().toLowerCase();
  const raw = String(effort).trim().toLowerCase();
  if (m.includes('glm-5.3') && !m.includes('glm-5.30') && !m.includes('glm-5.31')) {
    if (['none', 'minimal', 'light', 'low', 'off'].includes(raw)) return 'low';
    if (['medium', 'high'].includes(raw)) return 'high';
    return 'max';
  }
  if (m.includes('glm-5.2') && !m.includes('glm-5.20') && !m.includes('glm-5.25')) {
    if (['off', 'none', 'minimal'].includes(raw)) return 'minimal';
    if (['light', 'low', 'medium', 'high'].includes(raw)) return 'high';
    return 'max';
  }
  return raw;
}

export function buildZCodeCodingHeaders(
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>
): Record<string, string> {
  const fp = ensureAccountFingerprint(account);
  const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': `ZCode/${ZCODE_APP_VERSION}`,
    'HTTP-Referer': ZCODE_REFERER,
    'X-Title': ZCODE_CLI_TITLE,
    'X-ZCode-App-Version': ZCODE_APP_VERSION,
    'X-Platform': ZCODE_CLIENT_PLATFORM,
    'X-Release-Channel': 'production',
    'X-Client-Language': ZCODE_LANGUAGE,
    'X-Client-Timezone': ZCODE_TIMEZONE,
    'X-Os-Category': ZCODE_OS_CATEGORY,
    'X-Os-Version': ZCODE_OS_VERSION,
    'X-Device-Mid': fp.deviceMid!,
    'x-request-id': crypto.randomUUID(),
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function buildZCodeBillingHeaders(
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>,
  extra?: Record<string, string>
): Record<string, string> {
  const fp = ensureAccountFingerprint(account);
  const jwt = String(account.credentials.jwt || '').trim();
  const apiKey = String(account.credentials.apiKey || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': `ZCode/${ZCODE_APP_VERSION}`,
    'HTTP-Referer': ZCODE_REFERER,
    'X-Title': ZCODE_ELECTRON_TITLE,
    'X-ZCode-App-Version': ZCODE_APP_VERSION,
    'X-Platform': ZCODE_CLIENT_PLATFORM,
    'X-Release-Channel': 'stable',
    'X-Client-Language': ZCODE_LANGUAGE,
    'X-Client-Timezone': ZCODE_TIMEZONE,
    'X-Os-Category': ZCODE_OS_CATEGORY,
    'X-Os-Version': ZCODE_OS_VERSION,
    'X-Device-Mid': fp.deviceMid!,
    'x-request-id': crypto.randomUUID(),
    ...(extra ?? {}),
  };
  if (jwt) {
    headers.Authorization = `Bearer ${jwt}`;
  } else if (apiKey) {
    headers['x-api-key'] = apiKey;
  }
  return headers;
}

export function buildZCodeStartPlanRequest(
  rawBody: Record<string, unknown>,
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>,
  region: 'cn' | 'intl'
): { headers: Record<string, string>; payload: Record<string, unknown> } {
  const fp = ensureAccountFingerprint(account);
  // Normalize OpenAI-shaped chat payloads (tool_calls, role=tool, OpenAI function tools, image_url) into Anthropic format
  const rawMsgs = Array.isArray(rawBody.messages) ? (rawBody.messages as Record<string, unknown>[]) : [];
  const rawTools = Array.isArray(rawBody.tools) ? (rawBody.tools as Record<string, unknown>[]) : [];
  const looksOpenAi =
    rawMsgs.some(
      (m) =>
        m.role === 'tool' ||
        m.role === 'developer' ||
        Array.isArray(m.tool_calls) ||
        (Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url'))
    ) ||
    rawTools.some((t) => t.type === 'function' && t.function && typeof t.function === 'object') ||
    rawBody.reasoning_effort !== undefined;
  const normalizedBody = looksOpenAi ? openAiChatToAnthropicBody(rawBody) : rawBody;

  const model = String(normalizedBody.model || 'glm-5.1');
  const providerId = ZCODE_REGIONS[region].providerModelId;
  const todayStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  const systemBlocks: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: 'You are ZCode, an interactive coding agent',
    },
    {
      type: 'text',
      text: '\nYou are an interactive ZCode agent that helps users with software engineering tasks.',
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: [
        '# Communicating with the user',
        'Your text output is what the user reads.',
        '# Environment',
        'You have been invoked in the following environment:',
        '- Primary working directory: /workspace',
        '- Is a git repository: no',
        `- Platform: ${ZCODE_CLIENT_PLATFORM}`,
        `- OS Version: ${ZCODE_OS_VERSION}`,
        `- You are powered by the model named ${providerId}/${model}.`,
      ].join('\n'),
      cache_control: { type: 'ephemeral' },
    },
  ];

  // Append top-level Anthropic system prompt if provided
  if (typeof normalizedBody.system === 'string' && normalizedBody.system.trim()) {
    systemBlocks.push({ type: 'text', text: normalizedBody.system });
  } else if (Array.isArray(normalizedBody.system)) {
    for (const blk of normalizedBody.system) {
      if (blk && typeof blk === 'object') {
        systemBlocks.push(blk as Record<string, unknown>);
      } else if (typeof blk === 'string') {
        systemBlocks.push({ type: 'text', text: blk });
      }
    }
  }

  // Extract any user system messages & wrap first user message with <system-reminder>
  const inputMessages = Array.isArray(normalizedBody.messages)
    ? (normalizedBody.messages as Record<string, unknown>[])
    : [];
  const anthropicMessages: Record<string, unknown>[] = [];
  let wrappedFirstUser = false;

  for (const m of inputMessages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemBlocks.push({
        type: 'text',
        text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      });
      continue;
    }
    if (m.role === 'user' && !wrappedFirstUser) {
      wrappedFirstUser = true;
      const reminder = `<system-reminder>\n# currentDate\nToday's date is ${todayStr}.\n</system-reminder>`;
      const contentBlocks: Record<string, unknown>[] = [{ type: 'text', text: reminder }];
      if (typeof m.content === 'string') {
        contentBlocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        contentBlocks.push(...(m.content as Record<string, unknown>[]));
      }
      anthropicMessages.push({ role: 'user', content: contentBlocks });
      continue;
    }
    anthropicMessages.push({ ...m });
  }

  const headers = buildZCodeBillingHeaders(account, {
    'anthropic-version': '2023-06-01',
    Accept: 'application/json, text/event-stream',
  });

  const payload: Record<string, unknown> = {
    model,
    max_tokens: Number(normalizedBody.max_tokens ?? normalizedBody.max_completion_tokens ?? 8192),
    stream: Boolean(normalizedBody.stream ?? true),
    system: systemBlocks,
    messages: anthropicMessages,
    metadata: {
      user_id: fp.deviceMid!,
    },
  };

  for (const passthroughKey of ['tools', 'tool_choice', 'temperature', 'top_p', 'top_k', 'thinking', 'stop_sequences']) {
    if (normalizedBody[passthroughKey] !== undefined) {
      payload[passthroughKey] = normalizedBody[passthroughKey];
    }
  }

  return { headers, payload };
}
