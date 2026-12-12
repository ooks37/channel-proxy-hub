export const CHANNEL_IDS = [
  'workbuddy-cn',
  'workbuddy-intl',
  'zcode-cn',
  'zcode-intl',
  'autoclaw-cn',
  'autoclaw-intl',
  'raccoon',
  'trae',
  'modelscope-cn',
  'modelscope-intl',
] as const;

export type ChannelId = (typeof CHANNEL_IDS)[number];

export function isChannelId(value: string): value is ChannelId {
  return (CHANNEL_IDS as readonly string[]).includes(value);
}

export type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks5' | 'socks5h';
export type ProxyMode = 'bound' | 'direct';

export interface ProxyRecord {
  id: string;
  channelId: ChannelId | 'global';
  label: string;
  groupTag?: string;
  protocol: ProxyProtocol;
  url: string;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
  hasAuth?: boolean;
  exitIp: string | null;
  exitRegion: string | null;
  latencyMs: number | null;
  probeOk: boolean | null;
  lastError: string | null;
  lastCheckedAt: number | null;
  createdAt: number;
}

export interface CreateProxyInput {
  label?: string;
  groupTag?: string;
  url: string;
}

export interface AccountFingerprint {
  deviceId?: string;
  machineId?: string;
  deviceMid?: string;
  installationId?: string;
  deviceName?: string;
  deviceModel?: string;
  screenResolution?: string;
  devicePublicKey?: string;
  devicePrivateKey?: string;
  [key: string]: unknown;
}

export interface QuotaPackageItem {
  id?: string;
  name: string;
  total: number;
  remain: number;
  used: number;
  unit?: string;
  expiresAt: number | null;
  isPaid?: boolean;
}

export interface AccountQuotaDetail {
  remain: number | null;
  remainKnown: boolean;
  unlimited?: boolean;
  total: number | null;
  used: number | null;
  planName?: string;
  nearestExpiryAt: number | null;
  expiringRemain: number;
  packages: QuotaPackageItem[];
  updatedAt: number;
}

export interface AccountRecord {
  id: string;
  channelId: ChannelId;
  name: string;
  enabled: boolean;
  proxyMode: ProxyMode;
  proxyId: string | null;
  maxConcurrency: number;
  priority: number;
  remainCredits: number | null;
  nearestExpiryAt: number | null;
  credentials: Record<string, unknown>;
  fingerprint: AccountFingerprint;
  quotaDetail: AccountQuotaDetail | null;
  checkinState: Record<string, unknown>;
  cooldownUntil: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAccountInput {
  id?: string;
  name: string;
  enabled?: boolean;
  proxyMode?: ProxyMode;
  proxyId?: string | null;
  maxConcurrency?: number;
  priority?: number;
  remainCredits?: number | null;
  nearestExpiryAt?: number | null;
  credentials: Record<string, unknown>;
  fingerprint?: AccountFingerprint;
  quotaDetail?: AccountQuotaDetail | null;
}

export interface ChannelModelRecord {
  channelId: ChannelId;
  modelId: string;
  upstreamId: string;
  displayName: string;
  aliases: string[];
  enabled: boolean;
  capabilities: Record<string, unknown>;
}

export interface ExtraActivitySchedule {
  activityId: string;
  cron: string;
  enabled: boolean;
}

export interface ChannelConfigRecord {
  channelId: ChannelId;
  apiKey: string;
  autoCheckinEnabled: boolean;
  checkinCron: string;
  autoClaimEnabled: boolean;
  claimCron: string;
  defaultMaxConcurrency: number;
  loadBalanceStrategy: 'expiry-first' | 'balance-first' | 'round-robin' | 'priority';
  sessionAffinityTtlSec: number;
  extraSchedules?: ExtraActivitySchedule[];
  updatedAt: number;
}

export type GlobalRouteStrategy =
  | 'channel-then-expiry'
  | 'global-expiry-first'
  | 'balance-first'
  | 'weighted-rr';

export interface GlobalRouteTarget {
  channelId: ChannelId;
  upstreamModel: string;
  priority: number;
  weight?: number;
  enabled: boolean;
}

export interface GlobalModelRouteRecord {
  id: string;
  unifiedModel: string;
  displayName: string;
  aliases: string[];
  strategy: GlobalRouteStrategy;
  stickyTtlSec: number;
  queueTimeoutMs: number;
  enabled: boolean;
  targets: GlobalRouteTarget[];
  createdAt: number;
  updatedAt: number;
}

export interface RequestAttemptTrace {
  attempt: number;
  channelId: ChannelId;
  accountId: string;
  accountName: string;
  proxyLabel: string;
  statusCode: number;
  latencyMs: number;
  error?: string | null;
  stickyHit?: boolean;
}

export interface RequestLogInsert {
  channelId: ChannelId;
  accountId: string;
  proxyId: string | null;
  proxyLabel?: string | null;
  model: string;
  upstreamModel?: string | null;
  routeSource?: 'channel' | 'global' | 'test';
  statusCode: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
  ttftMs?: number | null;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  isTest?: boolean;
  trace?: RequestAttemptTrace[];
  disguiseReport: string | null;
  errorMsg: string | null;
  debugReqJson?: string | null;
  debugResJson?: string | null;
  createdAt?: number;
}

export interface GatewayApiKeyRecord {
  id: string;
  name: string;
  keyValue: string;
  enabled: boolean;
  allowedChannels: ChannelId[];
  allowedModels: string[];
  requestCount: number;
  totalTokens: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type DebugCaptureMode = 'off' | 'errors-only' | 'all';

export interface GlobalSettingsRecord {
  requireApiKey: boolean;
  defaultMaxConcurrency: number;
  defaultStickyTtlSec: number;
  defaultQueueTimeoutMs: number;
  defaultStrategy: GlobalRouteStrategy;
  debugCaptureMode?: DebugCaptureMode;
  logRetentionDays?: number;
}

export interface ActivityLogInsert {
  channelId: ChannelId;
  accountId: string;
  accountName?: string;
  proxyId: string | null;
  proxyUrl?: string | null;
  activityId: string;
  activityName: string;
  success: boolean;
  alreadyCompleted?: boolean;
  rewardSummary?: string | null;
  message: string;
  rawDetail?: Record<string, unknown> | null;
  createdAt?: number;
}

export interface ChannelReportSummary {
  channelId: ChannelId;
  overview: {
    totalRequests: number;
    successRequests: number;
    successRate: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
    totalTokens: number;
    cacheHitRate: number;
    avgLatencyMs: number;
    checkinSuccessToday: number;
    activityCountToday: number;
  };
  hourly24h: Array<{
    hourKey: string;
    requests: number;
    successRequests: number;
    totalTokens: number;
    cachedTokens: number;
    cacheHitRate: number;
  }>;
  daily30d: Array<{
    dayKey: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
  }>;
  heatmap365d: Array<{
    dayKey: string;
    requests: number;
    totalTokens: number;
  }>;
  topAccounts: Array<{
    accountId: string;
    accountName: string;
    requests: number;
    successRate: number;
    totalTokens: number;
  }>;
  topModels: Array<{
    model: string;
    requests: number;
    totalTokens: number;
    avgLatencyMs: number;
  }>;
}

export interface ChannelActivitySpec {
  id: string;
  name: string;
  description: string;
  category: 'checkin' | 'claim' | 'growth' | 'quota' | 'maintenance';
  supportsBatch: boolean;
  parameters?: Array<{
    key: string;
    label: string;
    type: 'text' | 'number' | 'select' | 'boolean';
    required?: boolean;
    default?: unknown;
    placeholder?: string;
    options?: Array<{ label: string; value: string }>;
  }>;
}

export interface ChannelAuthFieldSpec {
  key: string;
  label: string;
  type: 'text' | 'password' | 'select' | 'number';
  required?: boolean;
  placeholder?: string;
  default?: string;
  options?: Array<{ label: string; value: string }>;
}

export interface ChannelLoginModeSpec {
  id: 'poll' | 'paste_callback' | 'phone' | 'sms' | 'token';
  label: string;
  description: string;
}

export interface ChannelMetadata {
  id: ChannelId;
  name: string;
  shortName: string;
  region: 'cn' | 'intl' | 'global';
  badge: string;
  description: string;
  defaultEndpoint: string;
  defaultMaxConcurrency: number;
  defaultCheckinCron: string;
  defaultClaimCron: string;
  loginModes: ChannelLoginModeSpec[];
  authFields: ChannelAuthFieldSpec[];
  activities: ChannelActivitySpec[];
  defaultModels: Array<{
    modelId: string;
    upstreamId: string;
    displayName: string;
    aliases: string[];
    capabilities?: Record<string, unknown>;
  }>;
}

export type ClientProtocol = 'openai' | 'anthropic' | 'responses' | 'images' | 'images-edits';
export type UpstreamProtocol = 'openai-chat' | 'anthropic-messages' | 'trae-native';

export interface ChannelChatRequest {
  model: string;
  upstreamModel: string;
  /** Canonical OpenAI-style body (already translated from Anthropic / Responses if needed) */
  body: Record<string, unknown>;
  stream: boolean;
  protocol: ClientProtocol;
  degraded?: boolean;
  clientHeaders?: Record<string, string>;
}

export interface ChannelPreparedRequest {
  url: string;
  method: 'POST' | 'GET';
  headers: Record<string, string>;
  body: Record<string, unknown>;
  disguiseReport: string;
  /** Wire protocol spoken by the upstream endpoint (defaults to 'openai-chat') */
  upstreamProtocol?: UpstreamProtocol;
  /** When true, gateway ALWAYS streams upstream and aggregates for non-stream clients */
  forceUpstreamStream?: boolean;
}

export interface ChannelActivityResult {
  success: boolean;
  alreadyCompleted?: boolean;
  message: string;
  rewardSummary?: string;
  quotaUpdate?: Partial<AccountQuotaDetail> & {
    remainCredits?: number | null;
    nearestExpiryAt?: number | null;
  };
  data?: Record<string, unknown>;
}

export interface ChannelActivityPreview {
  activityId: string;
  status: 'claimable' | 'completed' | 'ineligible' | 'unknown' | 'error';
  label: string;
  detail: string;
  rewardHint?: string;
  items?: Array<{ name: string; passed: boolean; status: string; detail: string }>;
  checkedAt: number;
}

export interface RemoteModelCatalogItem {
  modelId: string;
  upstreamId: string;
  displayName: string;
  aliases?: string[];
  capabilities?: Record<string, unknown>;
}

export interface ChannelPod {
  meta: ChannelMetadata;
  prepareChatRequest(
    account: AccountRecord,
    req: ChannelChatRequest
  ): ChannelPreparedRequest;
  classifyUpstreamError(
    status: number,
    body: unknown
  ): 'quota_limited' | 'token_expired' | 'content_blocked' | 'fatal';
  executeActivity(
    activityId: string,
    account: AccountRecord,
    params?: Record<string, unknown>
  ): Promise<ChannelActivityResult>;
  previewActivities?(
    account: AccountRecord
  ): Promise<Record<string, ChannelActivityPreview>>;
  refreshCredentials?(
    account: AccountRecord
  ): Promise<{ credentials: Record<string, unknown>; expiresAt?: number } | null>;
  syncModels?(
    account: AccountRecord
  ): Promise<RemoteModelCatalogItem[]>;
}
