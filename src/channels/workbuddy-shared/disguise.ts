import type { AccountRecord } from '../../types/channel.js';
import { generateTraceIds } from '../../core/disguise/fingerprint-store.js';

export const WB_CHAT_UA = 'WorkBuddy/5.5.4 WorkBuddy/5.5.4 CLI/2.137.1';
export const WB_DESKTOP_EVENT_UA = 'WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1';
export const WB_GROWTH_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
export const WB_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
export const WB_MP_UA =
  'Mozilla/5.0 (Linux; Android 14; MicroMessenger/8.0.49 WeChat/0.8.0 MiniProgramEnv/android; wkbrowser xweb)';

export const WB_IDE_VERSION = '5.5.4';
export const WB_CN_CHAT_ORIGIN = 'https://copilot.tencent.com';
export const WB_CN_BILLING_ORIGIN = 'https://www.codebuddy.cn';
export const WB_CN_WEB_ORIGIN = 'https://www.workbuddy.cn';
export const WB_INTL_ORIGIN = 'https://www.workbuddy.ai';

export function getWorkBuddyToken(account: Pick<AccountRecord, 'credentials'>): string {
  return String(
    account.credentials.accessToken ||
      account.credentials.access_token ||
      account.credentials.apiKey ||
      ''
  ).trim();
}

export function buildWorkBuddyChatHeaders(
  account: Pick<AccountRecord, 'credentials' | 'fingerprint'>,
  edition: 'cn' | 'intl'
): Record<string, string> {
  const token = getWorkBuddyToken(account);
  const trace = generateTraceIds();
  const origin =
    edition === 'cn'
      ? String(account.credentials.chatEndpoint || WB_CN_CHAT_ORIGIN).replace(/\/+$/, '')
      : String(account.credentials.endpoint || WB_INTL_ORIGIN).replace(/\/+$/, '');
  const domain =
    String(account.credentials.domain || '').trim() ||
    (edition === 'intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': WB_CHAT_UA,
    Authorization: `Bearer ${token}`,
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': WB_IDE_VERSION,
    'X-Product': 'SaaS',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Private-Data': 'true',
    'X-Conversation-ID': trace.conversationId,
    'X-Conversation-Request-ID': trace.requestId,
    'X-Root-Request-ID': trace.requestId,
    'X-Conversation-Message-ID': trace.messageId,
    'X-Request-ID': trace.messageId,
    'X-Trace-ID': trace.traceId,
    traceparent: trace.traceparent,
    b3: trace.b3,
    'X-B3-TraceId': trace.traceId,
    'X-B3-SpanId': trace.spanId,
    'X-B3-Sampled': '1',
    'Accept-Language': edition === 'cn' ? 'zh-CN' : 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'X-Domain': domain,
    Origin: origin,
    Referer: `${origin}/`,
  };
  return headers;
}

export function buildWorkBuddyBillingHeaders(
  account: Pick<AccountRecord, 'credentials'>,
  edition: 'cn' | 'intl',
  includeWhitelist = false
): Record<string, string> {
  const token = getWorkBuddyToken(account);
  const uid = String(account.credentials.uid || account.credentials.userId || '').trim();
  const enterpriseId = String(account.credentials.enterpriseId || '').trim();
  const domain =
    String(account.credentials.domain || '').trim() ||
    (edition === 'cn' ? 'www.codebuddy.cn' : 'www.workbuddy.ai');

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'X-User-Id': uid,
    'X-Domain': domain,
    'User-Agent': WB_DESKTOP_EVENT_UA,
  };
  if (enterpriseId) {
    headers['X-Enterprise-Id'] = enterpriseId;
    headers['X-Tenant-Id'] = enterpriseId;
  }
  if (includeWhitelist) {
    headers['X-IDE-Type'] = 'WorkBuddy';
    headers['X-IDE-Name'] = 'WorkBuddy';
    headers['X-IDE-Version'] = WB_IDE_VERSION;
    headers['X-Product'] = 'WorkBuddy';
  }
  return headers;
}

export function classifyWorkBuddyError(
  status: number,
  body: unknown
): 'quota_limited' | 'token_expired' | 'content_blocked' | 'fatal' {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code = obj.code;
  const codeNum = typeof code === 'number' ? code : Number(code);
  const isWaf = codeNum === -117 || code === '11-128';
  if (status === 429 || codeNum === 6004) return 'quota_limited';
  if (status === 401 || status === 403) return 'token_expired';
  if (isWaf) return 'content_blocked';
  return 'fatal';
}
