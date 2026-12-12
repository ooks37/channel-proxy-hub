import crypto from 'node:crypto';
import type { SqliteDatabase } from '../index.js';
import type {
  AccountFingerprint,
  AccountQuotaDetail,
  AccountRecord,
  ChannelId,
  CreateAccountInput,
  ProxyMode,
} from '../../types/channel.js';
import {
  randomDesktopDeviceName,
  randomDesktopModel,
  randomDigits,
  randomScreenResolution,
} from '../../core/disguise/fingerprint-store.js';

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRow(row: Record<string, unknown>): AccountRecord {
  return {
    id: String(row.id),
    channelId: row.channel_id as ChannelId,
    name: String(row.name),
    enabled: Number(row.enabled) === 1,
    proxyMode: (row.proxy_mode === 'bound' ? 'bound' : 'direct') as ProxyMode,
    proxyId: row.proxy_id != null ? String(row.proxy_id) : null,
    maxConcurrency: Number(row.max_concurrency ?? 2),
    priority: Number(row.priority ?? 100),
    remainCredits: row.remain_credits != null ? Number(row.remain_credits) : null,
    nearestExpiryAt: row.nearest_expiry_at != null ? Number(row.nearest_expiry_at) : null,
    credentials: safeJsonParse<Record<string, unknown>>(row.credentials_json, {}),
    fingerprint: safeJsonParse<AccountFingerprint>(row.fingerprint_json, {}),
    quotaDetail: row.quota_detail_json
      ? safeJsonParse<AccountQuotaDetail | null>(row.quota_detail_json, null)
      : null,
    checkinState: safeJsonParse<Record<string, unknown>>(row.checkin_state_json, {}),
    cooldownUntil: row.cooldown_until != null ? Number(row.cooldown_until) : null,
    lastError: row.last_error != null ? String(row.last_error) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class AccountRepo {
  constructor(private readonly db: SqliteDatabase) {}

  listByChannel(channelId: ChannelId): AccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? ORDER BY priority ASC, created_at ASC')
      .all(channelId);
    return rows.map(mapRow);
  }

  getById(channelId: ChannelId, accountId: string): AccountRecord | null {
    const row = this.db
      .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? AND id = ?')
      .get(channelId, accountId);
    return row ? mapRow(row) : null;
  }

  create(channelId: ChannelId, input: CreateAccountInput): AccountRecord {
    const prefix = `${channelId}-`;
    const rawId = (input.id || '').trim();
    const id = rawId
      ? rawId.startsWith(prefix)
        ? rawId
        : `${prefix}${rawId}`
      : `${prefix}${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const proxyMode: ProxyMode =
      input.proxyMode ?? (input.proxyId ? 'bound' : 'direct');
    const proxyId = proxyMode === 'bound' ? input.proxyId ?? null : null;
    const creds = input.credentials ?? {};
    const fp: AccountFingerprint = {
      ...(input.fingerprint ?? {}),
      deviceId:
        (typeof input.fingerprint?.deviceId === 'string' && input.fingerprint.deviceId.trim()) ||
        (typeof creds.deviceId === 'string' && creds.deviceId.trim()) ||
        (typeof creds.device_id === 'string' && creds.device_id.trim()) ||
        (channelId === 'trae' ? randomDigits(16) : crypto.randomUUID()),
      machineId:
        (typeof input.fingerprint?.machineId === 'string' && input.fingerprint.machineId.trim()) ||
        (typeof creds.machineId === 'string' && creds.machineId.trim()) ||
        crypto.randomUUID(),
      deviceMid:
        (typeof input.fingerprint?.deviceMid === 'string' && input.fingerprint.deviceMid.trim()) ||
        (typeof creds.device_mid === 'string' && creds.device_mid.trim()) ||
        (typeof creds.deviceMid === 'string' && creds.deviceMid.trim()) ||
        crypto.randomUUID(),
      installationId:
        (typeof input.fingerprint?.installationId === 'string' && input.fingerprint.installationId.trim()) ||
        crypto.randomUUID(),
      deviceName:
        (typeof input.fingerprint?.deviceName === 'string' && input.fingerprint.deviceName.trim()) ||
        randomDesktopDeviceName(),
      deviceModel:
        (typeof input.fingerprint?.deviceModel === 'string' && input.fingerprint.deviceModel.trim()) ||
        randomDesktopModel(),
      screenResolution:
        (typeof input.fingerprint?.screenResolution === 'string' && input.fingerprint.screenResolution.trim()) ||
        randomScreenResolution(),
    };

    this.db
      .prepare(
        `INSERT INTO channel_accounts
         (id, channel_id, name, enabled, proxy_mode, proxy_id, max_concurrency, priority,
          remain_credits, nearest_expiry_at, credentials_json, fingerprint_json, quota_detail_json,
          checkin_state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        channelId,
        input.name.trim() || id,
        input.enabled === false ? 0 : 1,
        proxyMode,
        proxyId,
        Math.max(1, Number(input.maxConcurrency ?? 2)),
        Number(input.priority ?? 100),
        input.remainCredits ?? null,
        input.nearestExpiryAt ?? null,
        JSON.stringify(creds),
        JSON.stringify(fp),
        input.quotaDetail ? JSON.stringify(input.quotaDetail) : null,
        '{}',
        now,
        now
      );
    return this.getById(channelId, id)!;
  }

  updateProxyBinding(
    channelId: ChannelId,
    accountId: string,
    proxyMode: ProxyMode,
    proxyId: string | null
  ): AccountRecord | null {
    this.db
      .prepare(
        `UPDATE channel_accounts
         SET proxy_mode = ?, proxy_id = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`
      )
      .run(proxyMode, proxyMode === 'bound' ? proxyId : null, Date.now(), channelId, accountId);
    return this.getById(channelId, accountId);
  }

  update(
    channelId: ChannelId,
    accountId: string,
    patch: Partial<{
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
    }>
  ): AccountRecord | null {
    const existing = this.getById(channelId, accountId);
    if (!existing) return null;

    const nextProxyMode = patch.proxyMode ?? existing.proxyMode;
    const nextProxyId =
      patch.proxyId !== undefined
        ? patch.proxyId
        : nextProxyMode === 'direct'
        ? null
        : existing.proxyId;

    this.db
      .prepare(
        `UPDATE channel_accounts SET
          name = ?, enabled = ?, proxy_mode = ?, proxy_id = ?,
          max_concurrency = ?, priority = ?, remain_credits = ?, nearest_expiry_at = ?,
          credentials_json = ?, fingerprint_json = ?, quota_detail_json = ?,
          checkin_state_json = ?, cooldown_until = ?, last_error = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`
      )
      .run(
        patch.name ?? existing.name,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        nextProxyMode,
        nextProxyMode === 'bound' ? nextProxyId : null,
        Math.max(1, Number(patch.maxConcurrency ?? existing.maxConcurrency)),
        Number(patch.priority ?? existing.priority),
        patch.remainCredits !== undefined ? patch.remainCredits : existing.remainCredits,
        patch.nearestExpiryAt !== undefined ? patch.nearestExpiryAt : existing.nearestExpiryAt,
        JSON.stringify(patch.credentials ?? existing.credentials),
        JSON.stringify(patch.fingerprint ?? existing.fingerprint),
        patch.quotaDetail !== undefined
          ? patch.quotaDetail
            ? JSON.stringify(patch.quotaDetail)
            : null
          : existing.quotaDetail
          ? JSON.stringify(existing.quotaDetail)
          : null,
        JSON.stringify(patch.checkinState ?? existing.checkinState),
        patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        Date.now(),
        channelId,
        accountId
      );
    return this.getById(channelId, accountId);
  }

  delete(channelId: ChannelId, accountId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channel_accounts WHERE channel_id = ? AND id = ?')
      .run(channelId, accountId);
    return Number(res.changes) > 0;
  }

  /** Startup one-time backfill so existing accounts never rotate random device IDs per request */
  backfillMissingFingerprints(): number {
    const rows = this.db.prepare('SELECT * FROM channel_accounts').all();
    let updated = 0;
    for (const row of rows) {
      const acc = mapRow(row);
      const fp: AccountFingerprint = { ...(acc.fingerprint ?? {}) };
      let changed = false;
      if (!fp.deviceId) {
        fp.deviceId =
          (typeof acc.credentials?.deviceId === 'string' && acc.credentials.deviceId.trim()) ||
          (acc.channelId === 'trae' ? randomDigits(16) : crypto.randomUUID());
        changed = true;
      }
      if (!fp.machineId) {
        fp.machineId =
          (typeof acc.credentials?.machineId === 'string' && acc.credentials.machineId.trim()) ||
          crypto.randomUUID();
        changed = true;
      }
      if (!fp.deviceMid) {
        fp.deviceMid =
          (typeof acc.credentials?.deviceMid === 'string' && acc.credentials.deviceMid.trim()) ||
          crypto.randomUUID();
        changed = true;
      }
      if (!fp.installationId) {
        fp.installationId = crypto.randomUUID();
        changed = true;
      }
      if (!fp.deviceName) {
        fp.deviceName = randomDesktopDeviceName();
        changed = true;
      }
      if (!fp.deviceModel) {
        fp.deviceModel = randomDesktopModel();
        changed = true;
      }
      if (!fp.screenResolution) {
        fp.screenResolution = randomScreenResolution();
        changed = true;
      }
      if (changed) {
        this.db
          .prepare('UPDATE channel_accounts SET fingerprint_json = ? WHERE channel_id = ? AND id = ?')
          .run(JSON.stringify(fp), acc.channelId, acc.id);
        updated++;
      }
    }
    return updated;
  }

  toPublicAccount(acc: AccountRecord): Omit<AccountRecord, 'credentials'> & {
    credentialsSummary: Record<string, string>;
  } {
    const summary: Record<string, string> = {};
    for (const [k, v] of Object.entries(acc.credentials)) {
      if (v == null || v === '') continue;
      const lower = k.toLowerCase();
      const str = String(v);
      if (
        lower.includes('token') ||
        lower.includes('key') ||
        lower.includes('jwt') ||
        lower.includes('secret') ||
        lower.includes('password') ||
        lower.includes('cookie') ||
        lower.includes('session')
      ) {
        summary[k] = str.length <= 8 ? '****' : `${str.slice(0, 4)}****${str.slice(-4)}`;
      } else if (lower.includes('phone') && str.length >= 7) {
        summary[k] = `${str.slice(0, 3)}****${str.slice(-4)}`;
      } else {
        summary[k] = str;
      }
    }
    const { credentials: _ignored, fingerprint, ...rest } = acc;
    const { devicePrivateKey: _privKey, ...safeFingerprint } = fingerprint || {};
    return { ...rest, fingerprint: safeFingerprint, credentialsSummary: summary };
  }
}
