import type { AccountRecord, ChannelId } from '../../types/channel.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';

function classifyLegacyAccountChannel(raw: Record<string, any>): ChannelId | null {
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

export function importLegacyAccountsForChannel(
  channelId: ChannelId,
  rawAccounts: unknown[],
  accountRepo: AccountRepo,
  proxyRepo: ProxyRepo
): { importedCount: number; skippedCount: number; errors: string[]; accounts: AccountRecord[] } {
  const imported: AccountRecord[] = [];
  const errors: string[] = [];
  let skippedCount = 0;
  const existingProxies = new Map<string, string>();
  for (const px of proxyRepo.listByChannel(channelId)) {
    existingProxies.set(px.url, px.id);
  }

  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') {
      skippedCount++;
      continue;
    }
    const raw = item as Record<string, any>;
    const matchedChannel = classifyLegacyAccountChannel(raw);
    if (matchedChannel !== channelId) {
      skippedCount++;
      continue;
    }

    let proxyMode: 'bound' | 'direct' = 'direct';
    let proxyId: string | null = null;
    if (raw.proxy !== undefined && raw.proxy !== null && raw.proxy !== '') {
      const rawProxy = typeof raw.proxy === 'string' ? raw.proxy.trim() : '';
      if (!rawProxy) {
        errors.push(`账号 [${raw.name || '?'}] 的 proxy 字段格式非字符串，为防真实 IP 泄漏已拒绝导入`);
        skippedCount++;
        continue;
      }
      let existingId = existingProxies.get(rawProxy);
      if (!existingId) {
        try {
          const created = proxyRepo.create(channelId, { url: rawProxy });
          existingId = created.id;
          existingProxies.set(created.url, created.id);
        } catch (err: any) {
          // Fail-Closed: NEVER silently downgrade an account with a broken proxy to direct!
          errors.push(`账号 [${raw.name || '?'}] 代理无效 (${err?.message || rawProxy})，为防直连漏 IP 已跳过`);
          skippedCount++;
          continue;
        }
      }
      proxyMode = 'bound';
      proxyId = existingId;
    }

    const credentials: Record<string, unknown> = {};
    for (const k of [
      'accessToken',
      'access_token',
      'refreshToken',
      'refresh_token',
      'apiKey',
      'jwt',
      'uid',
      'userId',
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
    if (credentials.refresh_token && !credentials.refreshToken) {
      credentials.refreshToken = credentials.refresh_token;
    }

    const acc = accountRepo.create(channelId, {
      name: String(raw.name || raw.nickname || raw.email || `${channelId}-imported-${imported.length + 1}`),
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
    imported.push(acc);
  }

  return { importedCount: imported.length, skippedCount, errors, accounts: imported };
}
