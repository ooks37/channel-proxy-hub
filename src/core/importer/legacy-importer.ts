import type { AccountRecord, ChannelId } from '../../types/channel.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';

export function classifyLegacyAccountChannel(raw: Record<string, any>): ChannelId | null {
  const provider = String(raw.provider || raw.type || '').trim().toLowerCase();
  const endpoint = String(raw.endpoint || raw.baseUrl || raw.base_url || '').trim().toLowerCase();
  const domain = String(raw.domain || '').trim().toLowerCase();
  const region = String(raw.region || raw.edition || '').trim().toLowerCase();

  if (provider === 'workbuddy-cn') return 'workbuddy-cn';
  if (provider === 'workbuddy-intl') return 'workbuddy-intl';
  if (provider === 'workbuddy' || endpoint.includes('codebuddy.cn') || endpoint.includes('workbuddy.ai')) {
    if (endpoint.includes('workbuddy.ai') || domain.includes('workbuddy.ai') || region === 'intl' || region === 'global') {
      return 'workbuddy-intl';
    }
    return 'workbuddy-cn';
  }

  if (provider === 'zcode-cn' || provider === 'bigmodel') return 'zcode-cn';
  if (provider === 'zcode-intl' || provider === 'zai') return 'zcode-intl';
  if (provider === 'zcode') {
    if (region === 'cn' || region === 'china' || endpoint.includes('bigmodel.cn')) return 'zcode-cn';
    return 'zcode-intl';
  }

  if (
    provider === 'autoclaw-intl' ||
    provider === 'autoclaw_intl' ||
    provider === 'openclaw-intl' ||
    endpoint.includes('autoglm-api.autoglm.ai')
  ) {
    return 'autoclaw-intl';
  }
  if (
    provider === 'autoclaw' ||
    provider === 'autoclaw-cn' ||
    provider === 'openclaw' ||
    endpoint.includes('autoglm-acceleration-api.zhipuai.cn')
  ) {
    if (region === 'intl' || region === 'global') return 'autoclaw-intl';
    return 'autoclaw-cn';
  }

  if (provider === 'raccoon' || provider === 'sensetime' || provider === 'xiaohuanxiong' || endpoint.includes('xiaohuanxiong.com')) {
    return 'raccoon';
  }

  if (provider === 'trae' || provider === 'trae-solo') {
    return 'trae';
  }

  if (provider === 'modelscope-intl' || endpoint.includes('modelscope.ai')) return 'modelscope-intl';
  if (provider === 'modelscope' || provider === 'modelscope-cn' || endpoint.includes('modelscope.cn')) return 'modelscope-cn';

  return null;
}

function importSingleRecord(
  targetChannel: ChannelId,
  raw: Record<string, any>,
  index: number,
  accountRepo: AccountRepo,
  proxyRepo: ProxyRepo
): { account?: AccountRecord; proxyCreated?: boolean; error?: string } {
  let proxyMode: 'bound' | 'direct' = 'direct';
  let proxyId: string | null = null;
  let proxyCreated = false;

  if (raw.proxy !== undefined && raw.proxy !== null && raw.proxy !== '') {
    const rawProxy = typeof raw.proxy === 'string' ? raw.proxy.trim() : '';
    if (!rawProxy) {
      return { error: `账号 [${raw.name || '?'}] 的 proxy 字段格式非字符串，为防真实 IP 泄漏已拒绝导入` };
    }
    try {
      const res = proxyRepo.createOrReuse({ url: rawProxy }, 'global');
      proxyId = res.proxy.id;
      proxyMode = 'bound';
      proxyCreated = !res.reused;
    } catch (err: any) {
      // Fail-Closed: NEVER silently downgrade an account with a broken proxy to direct!
      return { error: `账号 [${raw.name || '?'}] 代理无效 (${err?.message || rawProxy})，为防直连漏 IP 已跳过` };
    }
  }

  const credentials: Record<string, unknown> = {};
  for (const k of [
    'accessToken',
    'access_token',
    'token',
    'refreshToken',
    'refresh_token',
    'apiKey',
    'jwt',
    'uid',
    'userId',
    'email',
    'domain',
    'enterpriseId',
    'endpoint',
    'zcodePlan',
    'zcode_plan',
    'phone',
    'machineId',
    'deviceId',
  ]) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') {
      credentials[k] = raw[k];
    }
  }
  if (credentials.access_token && !credentials.accessToken) {
    credentials.accessToken = credentials.access_token;
  }
  if (credentials.token && !credentials.accessToken) {
    credentials.accessToken = credentials.token;
  }
  if (credentials.refresh_token && !credentials.refreshToken) {
    credentials.refreshToken = credentials.refresh_token;
  }

  const acc = accountRepo.create(targetChannel, {
    name: String(raw.name || raw.nickname || raw.email || `${targetChannel}-imported-${index + 1}`),
    enabled: raw.enabled !== false,
    proxyMode,
    proxyId,
    credentials,
    fingerprint: {
      deviceId: raw.deviceId || raw.device_id || undefined,
      machineId: raw.machineId || raw.machine_id || undefined,
      deviceMid: raw.device_mid || raw.deviceMid || undefined,
    },
  });
  return { account: acc, proxyCreated };
}

export function importLegacyAccountsForChannel(
  channelId: ChannelId,
  rawAccounts: unknown[],
  accountRepo: AccountRepo,
  proxyRepo: ProxyRepo
): { importedCount: number; skippedCount: number; errors: string[]; accounts: AccountRecord[] } {
  const imported: AccountRecord[] = [];
  const errors: string[] = [];
  let skippedCount = 0;

  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') {
      skippedCount++;
      continue;
    }
    const raw = item as Record<string, any>;
    if (classifyLegacyAccountChannel(raw) !== channelId) {
      skippedCount++;
      continue;
    }
    const res = importSingleRecord(channelId, raw, imported.length, accountRepo, proxyRepo);
    if (res.error || !res.account) {
      if (res.error) errors.push(res.error);
      skippedCount++;
      continue;
    }
    imported.push(res.account);
  }

  return { importedCount: imported.length, skippedCount, errors, accounts: imported };
}

/** One-click auto-dispatch import: classifies every account into its exact isolated pod AND deduplicates proxies into Global Proxy Pool */
export function importLegacyAccountsAutoDispatch(
  rawAccounts: unknown[],
  accountRepo: AccountRepo,
  proxyRepo: ProxyRepo
): {
  importedCount: number;
  skippedCount: number;
  proxiesCreated: number;
  byChannel: Record<string, number>;
  errors: string[];
  accounts: AccountRecord[];
} {
  const imported: AccountRecord[] = [];
  const errors: string[] = [];
  const byChannel: Record<string, number> = {};
  let skippedCount = 0;
  let proxiesCreated = 0;

  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') {
      skippedCount++;
      continue;
    }
    const raw = item as Record<string, any>;
    const matched = classifyLegacyAccountChannel(raw);
    if (!matched) {
      errors.push(`账号 [${raw.name || '?'}] 无法识别所属反代渠道 (provider=${raw.provider || '空'})，已跳过`);
      skippedCount++;
      continue;
    }
    const res = importSingleRecord(matched, raw, imported.length, accountRepo, proxyRepo);
    if (res.error || !res.account) {
      if (res.error) errors.push(res.error);
      skippedCount++;
      continue;
    }
    if (res.proxyCreated) proxiesCreated++;
    byChannel[matched] = (byChannel[matched] || 0) + 1;
    imported.push(res.account);
  }

  return {
    importedCount: imported.length,
    skippedCount,
    proxiesCreated,
    byChannel,
    errors,
    accounts: imported,
  };
}
