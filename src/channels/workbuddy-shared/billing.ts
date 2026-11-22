import crypto from 'node:crypto';
import type {
  AccountRecord,
  ChannelActivityResult,
  QuotaPackageItem,
  RemoteModelCatalogItem,
} from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import {
  buildWorkBuddyBillingHeaders,
  getWorkBuddyDomain,
  getWorkBuddyEndpoint,
  getWorkBuddyToken,
  getWorkBuddyUid,
  WB_CN_CHAT_UA,
  WB_INTL_CONFIG_UA,
} from './disguise.js';

const DAILY_PACKAGE_CODE = 'TCACA_code_001_PqouKr6QWV';
const PAID_PACKAGE_CODES = new Set([
  '002_AkiJS3ZHF5',
  '003_FAnt7lcmRT',
  '005_maRGyrHhw1',
  '009_0XmEQc2xOf',
  '023_4xbGhMrE6q',
  '026_BaESVICNoi',
  '027_0FCGVA6vSa',
  '036_lupO5WgNdG',
  '038_OhvqZtiPKr',
  '039_KRcQj7wUat',
  '040_mi9rCYg46x',
]);

const PACKAGE_CODE_LABELS: Record<string, string> = {
  TCACA_code_001_PqouKr6QWV: '每日免费额度',
  '002_AkiJS3ZHF5': 'Pro 月度套餐',
  '003_FAnt7lcmRT': 'Pro 年度套餐',
  '005_maRGyrHhw1': 'Pro Plus 月度套餐',
  '006_DbXS0lrypC': '赠送积分包',
  '007_nzdH5h4Nl0': '活动赠送积分',
  '008_cfWoLwvjU4': '免费月度额度',
  '009_0XmEQc2xOf': '加量积分包',
  '023_4xbGhMrE6q': '青春版套餐',
  '026_BaESVICNoi': '进阶版套餐',
  '027_0FCGVA6vSa': '旗舰版套餐',
  '028_NtpWi0jzXs': '活动奖励积分',
  '029_6wCGEWquYy': '活动奖励积分',
  '030_BjSt89qTvr': '活动奖励积分',
  '035_ArVxJcGDsm': 'Intl Free Monthly',
  '036_lupO5WgNdG': 'Intl Extra Pack',
  '037_WxOD3MpI2o': 'Intl Bonus Credits',
  '038_OhvqZtiPKr': '加量积分包',
  '039_KRcQj7wUat': 'Pro 试用月卡',
  '040_mi9rCYg46x': 'Pro 试用年卡',
};

const EXCLUDED_MODEL_PREFIXES = [
  'completion-',
  'codewise-',
  'hunyuan-image',
  'hunyuan-3b',
  'hunyuan-7b',
  'deepseek-r1-0528',
  'deepseek-v3-0324',
  'kimi-k2-instruct',
  'default-1.',
];

export function parseWorkBuddyTime(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n <= 0) return null;
    return n > 1e11 ? n : n * 1000;
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(s)) {
    const ms = Date.parse(s.replace(' ', 'T') + '+08:00');
    return Number.isNaN(ms) ? null : ms;
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Exact 1:1 /v2/billing/meter/get-user-resource & /v2/billing/meter/get-enterprise-user-usage
 */
export async function fetchWorkBuddyQuota(
  transport: AccountTransport,
  account: AccountRecord,
  edition: 'cn' | 'intl'
): Promise<ChannelActivityResult> {
  const endpoint = getWorkBuddyEndpoint(account, edition);
  const headers = buildWorkBuddyBillingHeaders(account, edition);
  const enterpriseId = String(account.credentials.enterpriseId || '').trim();
  const now = Date.now();

  if (enterpriseId) {
    const entRes = await transport.requestJson<Record<string, any>>(account, {
      method: 'POST',
      url: `${endpoint}/v2/billing/meter/get-enterprise-user-usage`,
      headers,
      body: {},
      timeoutMs: 20_000,
    });
    if (entRes.status < 200 || entRes.status >= 300) {
      return { success: false, message: `企业配额查询失败 (HTTP ${entRes.status})` };
    }
    const raw = entRes.data?.data?.data ?? entRes.data?.data ?? entRes.data ?? {};
    const limitNum = Number(raw.limitNum ?? -1);
    const used = Number(raw.credit ?? 0);
    const unlimited = limitNum === -1;
    const remain = unlimited ? null : Math.max(0, limitNum - used);
    const refreshAt = parseWorkBuddyTime(raw.cycleResetTime);
    return {
      success: true,
      message: unlimited ? `企业版不限额度（已用 ${used}）` : `企业版剩余 ${remain} / ${limitNum}`,
      rewardSummary: unlimited ? '不限' : `剩余 ${remain} 点`,
      quotaUpdate: {
        remain,
        remainKnown: true,
        unlimited,
        total: unlimited ? null : limitNum,
        used,
        planName: String(raw.editionType || 'enterprise'),
        nearestExpiryAt: refreshAt,
        expiringRemain: remain ?? 0,
        packages: unlimited
          ? []
          : [
              {
                id: 'enterprise',
                name: '企业周期额度',
                total: limitNum,
                remain: remain ?? 0,
                used,
                unit: '点',
                expiresAt: refreshAt,
                isPaid: true,
              },
            ],
        remainCredits: remain,
        updatedAt: now,
      },
      data: raw,
    };
  }

  const res = await transport.requestJson<Record<string, any>>(account, {
    method: 'POST',
    url: `${endpoint}/v2/billing/meter/get-user-resource`,
    headers,
    body: {
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      OnlyValidPeriod: true,
    },
    timeoutMs: 20_000,
  });

  if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
    return {
      success: false,
      message: `配额查询失败 (HTTP ${res.status}): ${res.data?.msg || res.data?.message || res.rawText.slice(0, 140)}`,
    };
  }

  const rawAccounts: Record<string, any>[] = Array.isArray(res.data?.data?.Response?.Data?.Accounts)
    ? res.data.data.Response.Data.Accounts
    : Array.isArray(res.data?.Response?.Data?.Accounts)
    ? res.data.Response.Data.Accounts
    : Array.isArray(res.data?.data?.Packages)
    ? res.data.data.Packages
    : [];

  const packages: QuotaPackageItem[] = rawAccounts.map((item) => {
    const pkgCode = String(item.PackageCode ?? item.packageCode ?? '').trim();
    const isDaily = pkgCode === DAILY_PACKAGE_CODE;
    const total = Number(
      item.CycleCapacitySizePrecise ?? item.TotalQuantity ?? item.totalCredit ?? 0
    );
    const remain = Number(
      item.CycleCapacityRemainPrecise ?? item.RemainingQuantity ?? item.remainCredit ?? 0
    );
    const used = Math.max(0, Number(item.UsedQuantity ?? Math.round((total - remain) * 100) / 100));
    const expiresAt = parseWorkBuddyTime(
      isDaily
        ? item.CycleEndTime ?? item.DeductionEndTime ?? item.ExpiresAt
        : item.DeductionEndTime ?? item.CycleEndTime ?? item.ExpiresAt
    );
    const name =
      String(item.PackageName ?? item.packageName ?? '').trim() ||
      PACKAGE_CODE_LABELS[pkgCode] ||
      pkgCode ||
      'WorkBuddy 积分包';
    return {
      id: String(item.ResourceId ?? item.PackageId ?? pkgCode),
      name,
      total: Math.round(total * 100) / 100,
      remain: Math.round(remain * 100) / 100,
      used: Math.round(used * 100) / 100,
      unit: '点',
      expiresAt,
      isPaid: Boolean(item.IsPaid ?? PAID_PACKAGE_CODES.has(pkgCode)),
    };
  });

  const remain = Math.round(packages.reduce((s, p) => s + p.remain, 0) * 100) / 100;
  const total = Math.round(packages.reduce((s, p) => s + p.total, 0) * 100) / 100;
  const used = Math.round(packages.reduce((s, p) => s + p.used, 0) * 100) / 100;
  const expiring = packages
    .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
    .sort((a, b) => a.expiresAt! - b.expiresAt!);

  return {
    success: true,
    message: `剩余积分 ${remain} / ${total}（共 ${packages.length} 个积分包）`,
    rewardSummary: `剩余 ${remain} 点`,
    quotaUpdate: {
      remain,
      remainKnown: true,
      total,
      used,
      nearestExpiryAt: expiring[0]?.expiresAt ?? null,
      expiringRemain: expiring[0]?.remain ?? 0,
      packages,
      remainCredits: remain,
      updatedAt: now,
    },
    data: { remain, total, used, packages },
  };
}

/**
 * Exact 1:1 /v2/plugin/auth/token/refresh:
 * POST {endpoint}/v2/plugin/auth/token/refresh
 * Headers: X-Refresh-Token, X-Auth-Refresh-Source: plugin, X-Domain (+ X-Enterprise-Id/X-Tenant-Id)
 * Body: {}
 */
export async function refreshWorkBuddyCredentials(
  transport: AccountTransport,
  account: AccountRecord,
  edition: 'cn' | 'intl'
): Promise<{ credentials: Record<string, unknown>; expiresAt?: number } | null> {
  const refreshToken = String(account.credentials.refreshToken || '').trim();
  if (!refreshToken) return null;
  const endpoint = getWorkBuddyEndpoint(account, edition);
  const domain = getWorkBuddyDomain(account, edition);
  const enterpriseId = String(account.credentials.enterpriseId || '').trim();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
    'X-Domain': domain,
  };
  if (enterpriseId) {
    headers['X-Enterprise-Id'] = enterpriseId;
    headers['X-Tenant-Id'] = enterpriseId;
  }

  const res = await transport.requestJson<Record<string, any>>(account, {
    method: 'POST',
    url: `${endpoint}/v2/plugin/auth/token/refresh`,
    headers,
    body: {},
    timeoutMs: 30_000,
  });

  if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
    return null;
  }
  const d = res.data?.data ?? res.data ?? {};
  const nextToken = String(d.accessToken || d.access_token || '').trim();
  if (!nextToken) return null;
  const nextRefresh = String(d.refreshToken || d.refresh_token || '').trim() || refreshToken;
  const expiresAt =
    Number(d.expiresAt || 0) ||
    (Number(d.expiresIn || 0) > 0 ? Date.now() + Number(d.expiresIn) * 1000 : undefined);
  const refreshExpiresAt =
    Number(d.refreshExpiresAt || 0) ||
    (Number(d.refreshExpiresIn || 0) > 0 ? Date.now() + Number(d.refreshExpiresIn) * 1000 : undefined);

  return {
    credentials: {
      ...account.credentials,
      accessToken: nextToken,
      refreshToken: nextRefresh,
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    },
    expiresAt,
  };
}

function isWorkBuddyChatModel(m: Record<string, any>): boolean {
  const id = String(m.id || '').trim();
  if (!id) return false;
  const lower = id.toLowerCase();
  if (EXCLUDED_MODEL_PREFIXES.some((p) => lower.startsWith(p))) return false;
  if (m.supportsExtra) return false;
  const maxOut = Number(m.maxOutputTokens ?? m.max_output_tokens ?? 0);
  if (maxOut > 0 && maxOut < 16000) return false;
  return true;
}

/**
 * Exact 1:1 /v3/config (+ enterprise fallback /console/enterprises/{id}/config/models)
 * CRITICAL: UA must contain CLI/2.137.1 or upstream returns incomplete list.
 */
export async function syncWorkBuddyModels(
  transport: AccountTransport,
  account: AccountRecord,
  edition: 'cn' | 'intl'
): Promise<RemoteModelCatalogItem[]> {
  const endpoint = getWorkBuddyEndpoint(account, edition);
  const token = getWorkBuddyToken(account);
  const uid = getWorkBuddyUid(account);
  const domain = String(account.credentials.domain || '').trim();
  const enterpriseId = String(account.credentials.enterpriseId || '').trim();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': edition === 'intl' ? WB_INTL_CONFIG_UA : WB_CN_CHAT_UA,
  };
  if (uid) headers['X-User-Id'] = uid;
  if (domain) headers['X-Domain'] = domain;
  if (enterpriseId) {
    headers['X-Enterprise-Id'] = enterpriseId;
    headers['X-Tenant-Id'] = enterpriseId;
  }

  let rawModels: Record<string, any>[] = [];
  const res = await transport.requestJson<Record<string, any>>(account, {
    method: 'GET',
    url: `${endpoint}/v3/config`,
    headers,
    timeoutMs: 20_000,
  });
  if (Array.isArray(res.data?.data?.models)) {
    rawModels = res.data.data.models;
  } else if (Array.isArray(res.data?.models)) {
    rawModels = res.data.models;
  }

  let filtered = rawModels.filter(isWorkBuddyChatModel);
  if (filtered.length === 0 && enterpriseId) {
    const entRes = await transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url: `${endpoint}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`,
      headers,
      timeoutMs: 20_000,
    });
    const arr = Array.isArray(entRes.data?.data) ? entRes.data.data : [];
    filtered = arr.filter(isWorkBuddyChatModel);
  }

  return filtered.map((m) => {
    const id = String(m.id).trim();
    return {
      modelId: id,
      upstreamId: id,
      displayName: String(m.name || id),
      aliases: [],
      capabilities: {
        chat: true,
        vision: Boolean(m.supportsImages),
        reasoning: Boolean(m.supportsReasoning),
        tools: Boolean(m.supportsToolCall),
        maxOutputTokens: Number(m.maxOutputTokens ?? 0) || undefined,
        maxInputTokens: Number(m.maxInputTokens ?? 0) || undefined,
      },
    };
  });
}

/** Builds exact 35-field chat_request_send event for /v2/report */
export function buildWorkBuddyChatReportEvent(
  uid: string,
  modelId = 'deepseek-v4.1-flash',
  modelName = 'DeepSeek V4.1 Flash',
  mode = 'craft',
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const now = Date.now();
  const convId = `cph-${crypto.randomUUID()}`;
  return {
    eventCode: 'chat_request_send',
    timestamp: now,
    reportDelay: 0,
    mode,
    conversationId: convId,
    requestId: convId,
    inputLength: 12,
    requestModelId: modelId,
    requestModelName: modelName,
    isPlan: false,
    isAutoExecuteTerminal: false,
    isAutoModify: false,
    codebaseEnable: false,
    maxToken: 0,
    maxSteps: 0,
    temperature: 0,
    maxRetries: 0,
    mentionContexts: [],
    knowledgeId: [],
    knowledgeName: [],
    codebaseId: '',
    mentionContextCount: 0,
    command: '',
    expertId: '',
    recommendId: '',
    skillId: '',
    skillCount: 0,
    totalCount: 0,
    fileUri: '',
    presentAt: now,
    traceId: '',
    rootRequestId: convId,
    parentConversationId: convId,
    agentName: 'default',
    agentType: 'conversation',
    userId: uid,
    ...(extra ?? {}),
  };
}
