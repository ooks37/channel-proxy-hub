import crypto from 'node:crypto';
import type { AccountRecord, ProxyMode, ProxyRecord } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { openAiChatToAnthropicBody } from '../../core/protocol/canonical.js';
import { zcodeCaptchaPool } from './captcha-pool.js';

const ENV_ZCODE_APP_VERSION = (process.env.ZCODE_APP_VERSION || '').trim();
export const ZCODE_APP_VERSION = ENV_ZCODE_APP_VERSION || '4.0.0';
let dynamicZCodeAppVersion: string | null = null;

export function getEffectiveZCodeAppVersion(override?: string): string {
  const o = (override || '').trim();
  if (o && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(o)) return o;
  if (ENV_ZCODE_APP_VERSION) return ENV_ZCODE_APP_VERSION;
  return dynamicZCodeAppVersion || ZCODE_APP_VERSION;
}

export function setResolvedZCodeAppVersion(version: string): void {
  const v = version.trim();
  if (v && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(v)) {
    dynamicZCodeAppVersion = v;
  }
}
export const ZCODE_CLIENT_PLATFORM = 'win32-x64';
export const ZCODE_CLI_TITLE = 'Z Code@cli';
export const ZCODE_ELECTRON_TITLE = 'Z Code@electron';
export const ZCODE_LANGUAGE = 'zh-CN';
export const ZCODE_TIMEZONE = 'Asia/Shanghai';
export const ZCODE_OS_CATEGORY = 'windows';
export const ZCODE_OS_VERSION = '10.0.26100';
export const ZCODE_REFERER = 'https://zcode.z.ai';
export const ZCODE_AI_SDK_UA_SUFFIX = 'ai-sdk/anthropic/3.0.81';

// Control plane (OAuth CLI, event/report, billing preview/claim/balance, client/configs, agent/configs)
// is unified on https://zcode.z.ai for BOTH CN and Intl; only coding-plan inference & bizHost differ.
export const ZCODE_REGIONS = {
  cn: {
    label: '国内版',
    zcodeOrigin: 'https://zcode.z.ai',
    oauthBase: 'https://zcode.z.ai/api/v1',
    billingBase: 'https://zcode.z.ai/api/v1/zcode-plan',
    bizHost: 'https://bigmodel.cn',
    monitorBase: (process.env.ZCODE_MONITOR_BASE_URL || 'https://open.bigmodel.cn').replace(/\/+$/, ''),
    openaiBase: (process.env.ZCODE_OPENAI_BASE_URL || 'https://open.bigmodel.cn/api/coding/paas/v4').replace(/\/+$/, ''),
    messagesUrl: `${(process.env.ZCODE_PLAN_BASE_URL || 'https://zcode.z.ai/api/v1/zcode-plan').replace(/\/+$/, '')}/anthropic/v1/messages`,
    providerModelId: 'bigmodel-api',
    upstreamProvider: 'bigmodel',
  },
  intl: {
    label: '国际版',
    zcodeOrigin: 'https://zcode.z.ai',
    oauthBase: 'https://zcode.z.ai/api/v1',
    billingBase: 'https://zcode.z.ai/api/v1/zcode-plan',
    bizHost: 'https://api.z.ai',
    monitorBase: (process.env.ZCODE_INTL_MONITOR_BASE_URL || 'https://api.z.ai').replace(/\/+$/, ''),
    openaiBase: (process.env.ZCODE_INTL_OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4').replace(/\/+$/, ''),
    messagesUrl: `${(process.env.ZCODE_INTL_PLAN_BASE_URL || 'https://zcode.z.ai/api/v1/zcode-plan').replace(/\/+$/, '')}/anthropic/v1/messages`,
    providerModelId: 'zai-api',
    upstreamProvider: 'zai',
  },
} as const;

// ── Dynamic Endpoint Mapping (endpoint_mapping.rs) ──────────────────────────
const MAX_ENDPOINT_MAPPINGS = 256;
const endpointMappings: Record<'cn' | 'intl', Map<string, string>> = {
  cn: new Map(),
  intl: new Map(),
};

function normalizeRoutingKey(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    const port = u.port || '443';
    const pathname = u.pathname === '/' ? '/' : u.pathname.replace(/\/+$/, '') || '/';
    return `https://${host}:${port}${pathname}`;
  } catch {
    return null;
  }
}

function normalizeTargetOriginPath(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    const portPart = u.port ? `:${u.port}` : '';
    const pathname = u.pathname === '/' ? '/' : u.pathname.replace(/\/+$/, '') || '/';
    return `https://${host}${portPart}${pathname}`;
  } catch {
    return null;
  }
}

export function updateZCodeEndpointMapping(
  region: 'cn' | 'intl',
  entries: Array<{ from?: unknown; to?: unknown }>
): number {
  const next = new Map<string, string>();
  for (const item of entries) {
    if (next.size >= MAX_ENDPOINT_MAPPINGS) break;
    if (typeof item?.from !== 'string' || typeof item?.to !== 'string') continue;
    const key = normalizeRoutingKey(item.from);
    const target = normalizeTargetOriginPath(item.to);
    if (key && target) next.set(key, target);
  }
  endpointMappings[region] = next;
  return next.size;
}

export function applyZCodeEndpointMapping(region: 'cn' | 'intl', rawUrl: string): string {
  const disabled =
    region === 'cn'
      ? ['1', 'true', 'yes'].includes(String(process.env.ZCODE_DISABLE_ENDPOINT_MAPPING || '').toLowerCase())
      : ['1', 'true', 'yes'].includes(String(process.env.ZCODE_INTL_DISABLE_ENDPOINT_MAPPING || '').toLowerCase());
  if (disabled) return rawUrl;
  const map = endpointMappings[region];
  if (map.size === 0) return rawUrl;
  const key = normalizeRoutingKey(rawUrl);
  if (!key) return rawUrl;
  const mapped = map.get(key);
  if (!mapped) return rawUrl;
  try {
    const orig = new URL(rawUrl);
    if (orig.search) {
      return `${mapped}${mapped.includes('?') ? '&' : '?'}${orig.search.slice(1)}`;
    }
    return mapped;
  } catch {
    return mapped;
  }
}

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

export function isGlm53Model(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.includes('glm-5.3') && !m.includes('glm-5.30') && !m.includes('glm-5.31');
}

export function normalizeGlmReasoningEffort(model: string, effort?: string | null): string | undefined {
  if (!effort || !String(effort).trim()) return undefined;
  const m = model.trim().toLowerCase();
  const raw = String(effort).trim().toLowerCase();
  if (isGlm53Model(m)) {
    if (['none', 'minimal', 'light', 'low', 'off', 'disabled'].includes(raw)) return 'low';
    if (['medium', 'high'].includes(raw)) return 'high';
    return 'max';
  }
  if (m.includes('glm-5.2') && !m.includes('glm-5.20') && !m.includes('glm-5.25')) {
    if (['off', 'none', 'minimal', 'disabled'].includes(raw)) return 'minimal';
    if (['light', 'low', 'medium', 'high'].includes(raw)) return 'high';
    return 'max';
  }
  return raw;
}

export function buildZCodeIdentityHeaders(uaSuffix?: string): Record<string, string> {
  const ver = getEffectiveZCodeAppVersion();
  return {
    'HTTP-Referer': ZCODE_REFERER,
    'User-Agent': uaSuffix ? `ZCode/${ver} ${uaSuffix}` : `ZCode/${ver}`,
    'X-ZCode-App-Version': ver,
    'X-Title': ZCODE_CLI_TITLE,
    'X-Release-Channel': 'production',
    'X-Client-Language': 'unknown',
    'X-Client-Timezone': 'unknown',
    'X-ZCode-Agent': 'glm',
    'X-Platform': ZCODE_CLIENT_PLATFORM,
    'X-Os-Category': ZCODE_OS_CATEGORY,
  };
}

/** Exact coding-plan OpenAI inference headers (NEVER send X-Device-Mid / X-Os-Version on inference) */
export function buildZCodeCodingHeaders(
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>
): Record<string, string> {
  const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    ...buildZCodeIdentityHeaders(),
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

/** Billing/claim/preview/balance headers on https://zcode.z.ai (requires X-Device-Mid UUID v4) */
export function buildZCodeBillingHeaders(
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>,
  extra?: Record<string, string>,
  appVersionOverride?: string
): Record<string, string> {
  const fp = ensureAccountFingerprint(account);
  const jwt = String(account.credentials.jwt || '').trim();
  const isIntl = account.channelId === 'zcode-intl';
  const ver = getEffectiveZCodeAppVersion(appVersionOverride);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `ZCode/${ver}`,
    'HTTP-Referer': ZCODE_REFERER,
    'X-Title': ZCODE_ELECTRON_TITLE,
    'X-ZCode-App-Version': ver,
    'X-Platform': ZCODE_CLIENT_PLATFORM,
    'X-Release-Channel': 'stable',
    'X-Client-Language': isIntl ? 'en-US' : ZCODE_LANGUAGE,
    'X-Client-Timezone': isIntl ? 'America/Los_Angeles' : ZCODE_TIMEZONE,
    'X-Os-Category': ZCODE_OS_CATEGORY,
    'X-Os-Version': ZCODE_OS_VERSION,
    'X-Device-Mid': fp.deviceMid!,
    ...(extra ?? {}),
  };
  if (jwt) {
    headers.Authorization = `Bearer ${jwt}`;
  }
  return headers;
}

function stripCacheControlDeep(blocks: unknown): void {
  if (!Array.isArray(blocks)) return;
  for (const b of blocks) {
    if (b && typeof b === 'object' && 'cache_control' in (b as Record<string, unknown>)) {
      delete (b as Record<string, unknown>).cache_control;
    }
  }
}

const ZCODE_STABLE_SECTION_0 =
  '\nYou are an interactive ZCode agent that helps users with software engineering tasks.\n\n' +
  'IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. ' +
  'Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes.\n\n' +
  '# Harness\nYou operate inside the ZCode CLI harness with access to workspace tools and user instructions.';

const ZCODE_STABLE_SECTION_1 =
  '# ZCode Desktop Context\n\n' +
  '### Files & URLs\nReference files and symbols accurately when answering coding tasks.\n\n' +
  '### Inline Code Comments\nKeep edits focused, clean, and consistent with the existing codebase.';

const ZCODE_BEFORE_ENV =
  '# Communicating with the user\n\n' +
  'Your text output is what the user reads. Be concise, accurate, and direct.';

const ZCODE_AFTER_ENV =
  '# Context management\nWhen the conversation grows long, prioritize recent user requirements and relevant workspace context.';

/**
 * Exact 1:1 start-plan Anthropic Messages request builder (prevents 405 code=3012):
 * - Strictly 3 official system blocks:
 *   - Block 0: identity prefix (NO cache_control)
 *   - Block 1: stable prompt + merged custom client system instructions (cache_control breakpoint 1)
 *   - Block 2: "\n\n" + dynamic environment section (cache_control breakpoint 2)
 * - Prepends <system-reminder> currentDate user message at messages[0]
 * - Strips all cache_control from tools[] and messages[], places breakpoint 3 on last non-system message
 * - Serializes metadata.user_id as JSON string {"account_uuid":"","device_id":...,"session_id":""}
 * - Uses User-Agent: ZCode/{ver} ai-sdk/anthropic/3.0.81 and omits X-Device-Mid header
 */
export function buildZCodeStartPlanRequest(
  rawBody: Record<string, unknown>,
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>,
  region: 'cn' | 'intl',
  clientAnthropicBeta?: string
): { headers: Record<string, string>; payload: Record<string, unknown> } {
  const fp = ensureAccountFingerprint(account);
  const rawMsgs = Array.isArray(rawBody.messages) ? (rawBody.messages as Record<string, unknown>[]) : [];
  const rawTools = Array.isArray(rawBody.tools) ? (rawBody.tools as Record<string, unknown>[]) : [];
  const looksOpenAi =
    rawMsgs.some(
      (m) =>
        m.role === 'tool' ||
        m.role === 'developer' ||
        m.role === 'system' ||
        Array.isArray(m.tool_calls) ||
        (Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url'))
    ) ||
    rawTools.some((t) => t.type === 'function' && t.function && typeof t.function === 'object') ||
    rawBody.reasoning_effort !== undefined ||
    rawBody.stop !== undefined ||
    rawBody.max_completion_tokens !== undefined ||
    typeof rawBody.tool_choice === 'string' ||
    (typeof rawBody.tool_choice === 'object' && (rawBody.tool_choice as any)?.type === 'function');
  const normalizedBody = looksOpenAi ? openAiChatToAnthropicBody(rawBody) : { ...rawBody };

  const model = String(normalizedBody.model || 'glm-5.3');
  const providerId = ZCODE_REGIONS[region].providerModelId;
  const todayStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  const envSection = [
    '# Environment',
    'You have been invoked in the following environment:',
    '- Primary working directory: .',
    '- Is a git repository: no',
    '- Platform: win32',
    '- Shell: powershell.exe',
    '- OS Version: win32 x64',
    `- You are powered by the model named ${providerId}/${model}.`,
  ].join('\n');

  // Collect client top-level system and inline system/developer text into Block 1 (must keep system.length === 3!)
  const customSystemParts: string[] = [];
  if (typeof normalizedBody.system === 'string' && normalizedBody.system.trim()) {
    customSystemParts.push(normalizedBody.system.trim());
  } else if (Array.isArray(normalizedBody.system)) {
    for (const blk of normalizedBody.system) {
      if (blk && typeof blk === 'object' && typeof (blk as Record<string, unknown>).text === 'string') {
        const t = String((blk as Record<string, unknown>).text).trim();
        if (t) customSystemParts.push(t);
      } else if (typeof blk === 'string' && blk.trim()) {
        customSystemParts.push(blk.trim());
      }
    }
  }

  // Extract inline system/developer messages, deep-clone remaining messages, strip all cache_control
  const inputMessages = Array.isArray(normalizedBody.messages)
    ? (normalizedBody.messages as Record<string, unknown>[])
    : [];
  const anthropicMessages: Record<string, unknown>[] = [];

  for (const m of inputMessages) {
    if (m.role === 'system' || m.role === 'developer') {
      const txt = typeof m.content === 'string' ? m.content.trim() : JSON.stringify(m.content);
      if (txt) customSystemParts.push(txt);
      continue;
    }
    const clonedMsg: Record<string, unknown> = { ...m };
    if (Array.isArray(clonedMsg.content)) {
      clonedMsg.content = (clonedMsg.content as unknown[]).map((blk) => {
        if (blk && typeof blk === 'object') {
          const c = { ...(blk as Record<string, unknown>) };
          delete c.cache_control;
          return c;
        }
        return blk;
      });
    }
    anthropicMessages.push(clonedMsg);
  }

  const block1Base = `${ZCODE_STABLE_SECTION_0}\n\n${ZCODE_STABLE_SECTION_1}`;
  const block1Text =
    customSystemParts.length > 0 ? `${block1Base}\n\n${customSystemParts.join('\n\n')}` : block1Base;

  // Strictly 3 official system blocks: Block 0 has NO cache_control; Blocks 1 & 2 have ephemeral cache_control
  const systemBlocks: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: 'You are ZCode, an interactive coding agent',
    },
    {
      type: 'text',
      text: block1Text,
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: `\n\n${[ZCODE_BEFORE_ENV, envSection, ZCODE_AFTER_ENV].join('\n\n')}`,
      cache_control: { type: 'ephemeral' },
    },
  ];

  // Prepend exact contextPrefix user message at messages[0] when messages is non-empty
  if (anthropicMessages.length > 0) {
    anthropicMessages.unshift({
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            `<system-reminder>As you answer the user's questions, you can use the following context:\n` +
            `# currentDate\nToday's date is ${todayStr}.\n\n` +
            `      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.</system-reminder>`,
        },
      ],
    });
  }

  // Place breakpoint 4 on the last content block of the last non-system message
  for (let i = anthropicMessages.length - 1; i >= 0; i--) {
    const msg = anthropicMessages[i];
    if (msg.role === 'system') continue;
    if (typeof msg.content === 'string') {
      msg.content = [
        { type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } },
      ];
      break;
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const last = msg.content[msg.content.length - 1];
      if (last && typeof last === 'object') {
        (last as Record<string, unknown>).cache_control = { type: 'ephemeral' };
      }
      break;
    }
  }

  // Strip cache_control from all tools[]
  let cleanTools: unknown[] | undefined;
  if (Array.isArray(normalizedBody.tools)) {
    cleanTools = (normalizedBody.tools as unknown[]).map((t) => {
      if (t && typeof t === 'object') {
        const c = { ...(t as Record<string, unknown>) };
        delete c.cache_control;
        return c;
      }
      return t;
    });
    stripCacheControlDeep(cleanTools);
  }

  const jwt = String(account.credentials.jwt || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...buildZCodeIdentityHeaders(ZCODE_AI_SDK_UA_SUFFIX),
    'x-request-id': crypto.randomUUID(),
    'x-zcode-session-type': 'main',
    'x-zcode-trace-id': crypto.randomUUID(),
  };
  if (jwt) {
    headers.Authorization = `Bearer ${jwt}`;
  }
  if (clientAnthropicBeta && clientAnthropicBeta.trim()) {
    headers['anthropic-beta'] = clientAnthropicBeta.trim();
  }
  // Attach Aliyun captcha proof ONLY when required for this region (empty string triggers 3007!)
  if (zcodeCaptchaPool.isRequired(region)) {
    const tok = zcodeCaptchaPool.take(region);
    if (tok) {
      headers['x-aliyun-captcha-verify-param'] = tok.param;
      if (tok.region) {
        headers['x-aliyun-captcha-verify-region'] = tok.region;
      }
    }
  }

  const deviceMid = String(fp.deviceMid || '').trim();
  const userIdJson = JSON.stringify(
    deviceMid
      ? { account_uuid: '', device_id: deviceMid, session_id: '' }
      : { account_uuid: '', session_id: '' }
  );
  const existingMeta =
    normalizedBody.metadata && typeof normalizedBody.metadata === 'object'
      ? { ...(normalizedBody.metadata as Record<string, unknown>) }
      : {};
  existingMeta.user_id = userIdJson;

  let maxTokens = Number(normalizedBody.max_tokens ?? normalizedBody.max_completion_tokens ?? 8192);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = 8192;

  const payload: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    stream: Boolean(normalizedBody.stream ?? true),
    system: systemBlocks,
    messages: anthropicMessages,
    metadata: existingMeta,
  };

  if (cleanTools && cleanTools.length > 0) {
    payload.tools = cleanTools;
  }
  for (const passthroughKey of ['tool_choice', 'temperature', 'top_p', 'top_k', 'thinking', 'stop_sequences']) {
    if (normalizedBody[passthroughKey] !== undefined) {
      payload[passthroughKey] = normalizedBody[passthroughKey];
    }
  }

  // Handle explicit reasoning_effort disable for non-GLM-5.2/5.3 models on start-plan Anthropic endpoint
  const lowerModel = model.trim().toLowerCase();
  const isGlm52Or53 =
    isGlm53Model(lowerModel) ||
    (lowerModel.includes('glm-5.2') && !lowerModel.includes('glm-5.20') && !lowerModel.includes('glm-5.25'));
  if (!isGlm52Or53 && typeof rawBody.reasoning_effort === 'string') {
    const rawEff = rawBody.reasoning_effort.trim().toLowerCase();
    if (['none', 'off', 'disabled'].includes(rawEff)) {
      payload.thinking = { type: 'disabled' };
    }
  }

  // GLM-5.3 always-on thinking compatibility on start-plan Anthropic endpoint
  if (isGlm53Model(model)) {
    const rawEff =
      typeof rawBody.reasoning_effort === 'string'
        ? rawBody.reasoning_effort
        : (normalizedBody.output_config as any)?.effort;
    const rawOrigMax = Number(rawBody.max_tokens ?? rawBody.max_completion_tokens ?? 8192);
    const origMax = Number.isFinite(rawOrigMax) && rawOrigMax > 0 ? rawOrigMax : 8192;
    const eff = normalizeGlmReasoningEffort(model, rawEff) || (origMax < 1024 ? 'low' : undefined);
    if (eff) {
      const budget = eff === 'low' ? 8000 : eff === 'high' ? 16000 : 32000;
      payload.thinking = { type: 'enabled', budget_tokens: budget };
      payload.output_config = { effort: eff };
      delete payload.temperature;
      delete payload.top_p;
      delete payload.top_k;
      const baseMax = origMax < 1024 ? 1024 : origMax;
      payload.max_tokens = Math.min(baseMax + budget, 65536);
    }
  }

  return { headers, payload };
}

function unwrapBizEnvelope(data: any): any {
  if (!data || typeof data !== 'object') return data;
  const code = data.code ?? data.status;
  if (code !== undefined && code !== null && code !== '' && code !== 0 && code !== '0' && code !== 200 && code !== '200') {
    throw new Error(String(data.msg || data.message || `biz code=${code}`));
  }
  return data.data !== undefined ? data.data : data;
}

/**
 * Exact 1:1 replication of agent2api providers/zcode/coding_key.rs:
 * - Intl: POST https://api.z.ai/api/auth/z/login {"token": oauthAccessToken} -> Bearer biz_token
 * - CN: raw Authorization: {oauthAccessToken} (NO Bearer prefix) against https://bigmodel.cn
 * - GET /api/biz/customer/getCustomerInfo -> default org ("默认机构") & project ("默认项目")
 * - GET/POST .../api_keys -> find or create "zcode-api-key"
 * - GET .../api_keys/copy/{encodeURIComponent(apiKey)} -> secretKey -> `${apiKey}.${secret}`
 */
export async function resolveZCodeCodingKey(
  transport: AccountTransport,
  region: 'cn' | 'intl',
  proxyMode: ProxyMode,
  proxy: ProxyRecord | null,
  oauthAccessToken: string
): Promise<string> {
  const token = oauthAccessToken.trim();
  if (!token) throw new Error('缺少 ZCode OAuth access_token');
  const bizHost = ZCODE_REGIONS[region].bizHost;

  let bizToken = token;
  if (region === 'intl') {
    const loginRes = await transport.requestWithExplicitProxy<Record<string, any>>(proxyMode, proxy, {
      method: 'POST',
      url: `${bizHost}/api/auth/z/login`,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `ZCode/${ZCODE_APP_VERSION}`,
        'HTTP-Referer': ZCODE_REFERER,
      },
      body: { token },
      timeoutMs: 30_000,
    });
    if (loginRes.status < 200 || loginRes.status >= 300) {
      throw new Error(`Z.AI biz 登录失败 (HTTP ${loginRes.status})`);
    }
    const ld = unwrapBizEnvelope(loginRes.data);
    bizToken = String(ld?.access_token || ld?.accessToken || ld?.data?.access_token || '').trim();
    if (!bizToken) {
      throw new Error('Z.AI biz 登录未返回 access_token');
    }
  }

  const authHeader = region === 'intl' ? `Bearer ${bizToken}` : bizToken;
  const bizHeaders = {
    Authorization: authHeader,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': `ZCode/${ZCODE_APP_VERSION}`,
    'HTTP-Referer': ZCODE_REFERER,
  };

  // Step 2: Default org & project
  const custRes = await transport.requestWithExplicitProxy<Record<string, any>>(proxyMode, proxy, {
    method: 'GET',
    url: `${bizHost}/api/biz/customer/getCustomerInfo`,
    headers: bizHeaders,
    timeoutMs: 30_000,
  });
  if (custRes.status < 200 || custRes.status >= 300) {
    throw new Error(`获取默认机构/项目失败 (HTTP ${custRes.status})`);
  }
  const custData = unwrapBizEnvelope(custRes.data) ?? {};
  const orgs: Record<string, any>[] = Array.isArray(custData.organizations)
    ? custData.organizations
    : Array.isArray(custData.orgs)
    ? custData.orgs
    : [];
  const chosenOrg =
    orgs.find((o) => String(o.organizationName || o.name || '').includes('默认机构')) ?? orgs[0];
  const orgId = String(chosenOrg?.organizationId || chosenOrg?.id || chosenOrg?.orgId || '').trim();
  const projects: Record<string, any>[] = Array.isArray(chosenOrg?.projects) ? chosenOrg.projects : [];
  const chosenProj =
    projects.find((p) => String(p.projectName || p.name || '').includes('默认项目')) ?? projects[0];
  const projectId = String(chosenProj?.projectId || chosenProj?.id || '').trim();
  if (!orgId || !projectId) {
    throw new Error('无法从 getCustomerInfo 提取默认机构/项目 ID');
  }

  const keysUrl = `${bizHost}/api/biz/v1/organization/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/api_keys`;

  // Step 3: Find or create zcode-api-key
  let apiKey = '';
  try {
    const listRes = await transport.requestWithExplicitProxy<Record<string, any>>(proxyMode, proxy, {
      method: 'GET',
      url: keysUrl,
      headers: bizHeaders,
      timeoutMs: 30_000,
    });
    if (listRes.status >= 200 && listRes.status < 300) {
      const listData = unwrapBizEnvelope(listRes.data);
      const arr: Record<string, any>[] = Array.isArray(listData)
        ? listData
        : Array.isArray(listData?.list)
        ? listData.list
        : Array.isArray(listData?.rows)
        ? listData.rows
        : [];
      const found = arr.find((k) => String(k.name || '') === 'zcode-api-key' && String(k.apiKey || k.api_key || '').trim());
      if (found) {
        apiKey = String(found.apiKey || found.api_key).trim();
      }
    }
  } catch {
    // ignore list errors and fall through to create
  }

  if (!apiKey) {
    const createRes = await transport.requestWithExplicitProxy<Record<string, any>>(proxyMode, proxy, {
      method: 'POST',
      url: keysUrl,
      headers: bizHeaders,
      body: { name: 'zcode-api-key' },
      timeoutMs: 30_000,
    });
    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(`创建 zcode-api-key 失败 (HTTP ${createRes.status})`);
    }
    const created = unwrapBizEnvelope(createRes.data) ?? {};
    apiKey = String(created.apiKey || created.api_key || '').trim();
    if (!apiKey) throw new Error('创建 zcode-api-key 成功但未返回 apiKey');
  }

  // Step 4: Copy secretKey
  let secret = '';
  try {
    const copyRes = await transport.requestWithExplicitProxy<Record<string, any>>(proxyMode, proxy, {
      method: 'GET',
      url: `${keysUrl}/copy/${encodeURIComponent(apiKey)}`,
      headers: bizHeaders,
      timeoutMs: 30_000,
    });
    if (copyRes.status >= 200 && copyRes.status < 300) {
      const copied = unwrapBizEnvelope(copyRes.data) ?? {};
      secret = String(copied.secretKey || copied.secret_key || '').trim();
    }
  } catch {
    // ignore for CN fallback
  }

  if (!secret && !apiKey.includes('.')) {
    throw new Error(`${region === 'intl' ? 'Z.AI 国际版' : '智谱国内版'}未能复制 secretKey，无法拼接 coding API Key`);
  }
  return secret && !apiKey.includes('.') ? `${apiKey}.${secret}` : apiKey;
}
