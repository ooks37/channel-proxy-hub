import crypto from 'node:crypto';
import type { SqliteDatabase } from '../index.js';
import {
  isChannelId,
  type ChannelId,
  type GatewayApiKeyRecord,
  type GlobalRouteStrategy,
  type GlobalSettingsRecord,
} from '../../types/channel.js';
import { timingSafeEqualStr } from '../../core/auth/admin-auth.js';

function safeJsonArray<T = string>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

function mapKeyRow(row: Record<string, unknown>): GatewayApiKeyRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    keyValue: String(row.key_value),
    enabled: Boolean(row.enabled),
    allowedChannels: safeJsonArray<string>(row.allowed_channels_json).filter(isChannelId),
    allowedModels: safeJsonArray<string>(row.allowed_models_json).map(String),
    requestCount: Number(row.request_count ?? 0),
    totalTokens: Number(row.total_tokens ?? 0),
    lastUsedAt: row.last_used_at != null ? Number(row.last_used_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class ApiKeyRepo {
  constructor(private readonly db: SqliteDatabase) {}

  ensureDefaultKey(): GatewayApiKeyRecord {
    const all = this.listAll();
    if (all.length > 0) return all[0];
    return this.create({ name: '默认全局密钥' });
  }

  listAll(): GatewayApiKeyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM gateway_api_keys ORDER BY created_at ASC')
      .all();
    return rows.map(mapKeyRow);
  }

  getById(id: string): GatewayApiKeyRecord | null {
    const row = this.db
      .prepare('SELECT * FROM gateway_api_keys WHERE id = ?')
      .get(id);
    return row ? mapKeyRow(row) : null;
  }

  /** Timing-safe verification across all enabled keys */
  findMatchingEnabledKey(candidate: string): GatewayApiKeyRecord | null {
    if (!candidate) return null;
    const all = this.listAll();
    let matched: GatewayApiKeyRecord | null = null;
    for (const k of all) {
      if (k.enabled && timingSafeEqualStr(candidate, k.keyValue)) {
        matched = k;
      }
    }
    return matched;
  }

  create(input: {
    name: string;
    keyValue?: string;
    enabled?: boolean;
    allowedChannels?: ChannelId[];
    allowedModels?: string[];
  }): GatewayApiKeyRecord {
    const id = `key-${crypto.randomBytes(6).toString('hex')}`;
    const keyValue = (input.keyValue || '').trim() || `sk-cph-${crypto.randomBytes(18).toString('hex')}`;
    const now = Date.now();
    const channels = (input.allowedChannels ?? []).filter(isChannelId);
    const models = (input.allowedModels ?? []).map((m) => String(m).trim()).filter(Boolean);
    this.db
      .prepare(
        `INSERT INTO gateway_api_keys
         (id, name, key_value, enabled, allowed_channels_json, allowed_models_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim() || '未命名密钥',
        keyValue,
        input.enabled === false ? 0 : 1,
        JSON.stringify(channels),
        JSON.stringify(models),
        now,
        now
      );
    return this.getById(id)!;
  }

  update(
    id: string,
    patch: {
      name?: string;
      keyValue?: string;
      enabled?: boolean;
      allowedChannels?: ChannelId[];
      allowedModels?: string[];
    }
  ): GatewayApiKeyRecord | null {
    const existing = this.getById(id);
    if (!existing) return null;
    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextKey = patch.keyValue !== undefined && patch.keyValue.trim() ? patch.keyValue.trim() : existing.keyValue;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextChannels =
      patch.allowedChannels !== undefined
        ? patch.allowedChannels.filter(isChannelId)
        : existing.allowedChannels;
    const nextModels =
      patch.allowedModels !== undefined
        ? patch.allowedModels.map((m) => String(m).trim()).filter(Boolean)
        : existing.allowedModels;

    this.db
      .prepare(
        `UPDATE gateway_api_keys
         SET name = ?, key_value = ?, enabled = ?, allowed_channels_json = ?, allowed_models_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextName,
        nextKey,
        nextEnabled ? 1 : 0,
        JSON.stringify(nextChannels),
        JSON.stringify(nextModels),
        Date.now(),
        id
      );
    return this.getById(id);
  }

  recordUsage(id: string, totalTokens: number): void {
    this.db
      .prepare(
        `UPDATE gateway_api_keys
         SET request_count = request_count + 1,
             total_tokens = total_tokens + ?,
             last_used_at = ?
         WHERE id = ?`
      )
      .run(Math.max(0, totalTokens), Date.now(), id);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM gateway_api_keys WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}

const DEFAULT_GLOBAL_SETTINGS: GlobalSettingsRecord = {
  requireApiKey: false,
  defaultMaxConcurrency: 2,
  defaultStickyTtlSec: 1800,
  defaultQueueTimeoutMs: 3000,
  defaultStrategy: 'channel-then-expiry',
  debugCaptureMode: 'errors-only',
  logRetentionDays: 30,
};

const VALID_STRATEGIES = new Set<GlobalRouteStrategy>([
  'channel-then-expiry',
  'global-expiry-first',
  'balance-first',
  'weighted-rr',
]);

const VALID_DEBUG_MODES = new Set(['off', 'errors-only', 'all']);

export class GlobalSettingsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  get(): GlobalSettingsRecord {
    const row = this.db
      .prepare("SELECT value FROM app_meta WHERE key = 'global_settings'")
      .get<{ value: string }>();
    if (!row?.value) return { ...DEFAULT_GLOBAL_SETTINGS };
    try {
      const parsed = JSON.parse(row.value);
      return {
        requireApiKey: Boolean(parsed.requireApiKey),
        defaultMaxConcurrency: Math.max(1, Number(parsed.defaultMaxConcurrency || DEFAULT_GLOBAL_SETTINGS.defaultMaxConcurrency)),
        defaultStickyTtlSec: Math.max(60, Number(parsed.defaultStickyTtlSec || DEFAULT_GLOBAL_SETTINGS.defaultStickyTtlSec)),
        defaultQueueTimeoutMs: Math.max(0, Number(parsed.defaultQueueTimeoutMs ?? DEFAULT_GLOBAL_SETTINGS.defaultQueueTimeoutMs)),
        defaultStrategy: VALID_STRATEGIES.has(parsed.defaultStrategy)
          ? parsed.defaultStrategy
          : DEFAULT_GLOBAL_SETTINGS.defaultStrategy,
        debugCaptureMode: VALID_DEBUG_MODES.has(parsed.debugCaptureMode)
          ? parsed.debugCaptureMode
          : DEFAULT_GLOBAL_SETTINGS.debugCaptureMode,
        logRetentionDays: Math.min(
          365,
          Math.max(1, Number(parsed.logRetentionDays || DEFAULT_GLOBAL_SETTINGS.logRetentionDays))
        ),
      };
    } catch {
      return { ...DEFAULT_GLOBAL_SETTINGS };
    }
  }

  update(patch: Partial<GlobalSettingsRecord>): GlobalSettingsRecord {
    const cur = this.get();
    const next: GlobalSettingsRecord = {
      requireApiKey: patch.requireApiKey !== undefined ? Boolean(patch.requireApiKey) : cur.requireApiKey,
      defaultMaxConcurrency:
        patch.defaultMaxConcurrency != null && !Number.isNaN(Number(patch.defaultMaxConcurrency))
          ? Math.min(50, Math.max(1, Number(patch.defaultMaxConcurrency)))
          : cur.defaultMaxConcurrency,
      defaultStickyTtlSec:
        patch.defaultStickyTtlSec != null && !Number.isNaN(Number(patch.defaultStickyTtlSec))
          ? Math.min(86400, Math.max(60, Number(patch.defaultStickyTtlSec)))
          : cur.defaultStickyTtlSec,
      defaultQueueTimeoutMs:
        patch.defaultQueueTimeoutMs != null && !Number.isNaN(Number(patch.defaultQueueTimeoutMs))
          ? Math.min(60_000, Math.max(0, Number(patch.defaultQueueTimeoutMs)))
          : cur.defaultQueueTimeoutMs,
      defaultStrategy:
        patch.defaultStrategy && VALID_STRATEGIES.has(patch.defaultStrategy)
          ? patch.defaultStrategy
          : cur.defaultStrategy,
      debugCaptureMode:
        patch.debugCaptureMode && VALID_DEBUG_MODES.has(patch.debugCaptureMode)
          ? patch.debugCaptureMode
          : cur.debugCaptureMode ?? 'errors-only',
      logRetentionDays:
        patch.logRetentionDays != null && !Number.isNaN(Number(patch.logRetentionDays))
          ? Math.min(365, Math.max(1, Number(patch.logRetentionDays)))
          : cur.logRetentionDays ?? 30,
    };
    this.db
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('global_settings', ?)")
      .run(JSON.stringify(next));
    return next;
  }
}
