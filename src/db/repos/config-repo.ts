import crypto from 'node:crypto';
import type { SqliteDatabase } from '../index.js';
import type { ChannelConfigRecord, ChannelId, ExtraActivitySchedule } from '../../types/channel.js';

function parseExtraSchedules(raw: unknown): ExtraActivitySchedule[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function mapRow(row: Record<string, unknown>): ChannelConfigRecord {
  return {
    channelId: row.channel_id as ChannelId,
    apiKey: String(row.api_key),
    autoCheckinEnabled: Number(row.auto_checkin_enabled) === 1,
    checkinCron: String(row.checkin_cron),
    autoClaimEnabled: Number(row.auto_claim_enabled) === 1,
    claimCron: String(row.claim_cron),
    defaultMaxConcurrency: Number(row.default_max_concurrency ?? 2),
    loadBalanceStrategy: row.load_balance_strategy as ChannelConfigRecord['loadBalanceStrategy'],
    sessionAffinityTtlSec: Number(row.session_affinity_ttl_sec ?? 1800),
    extraSchedules: parseExtraSchedules(row.extra_schedules_json),
    updatedAt: Number(row.updated_at),
  };
}

export class ConfigRepo {
  constructor(private readonly db: SqliteDatabase) {}

  getOrCreate(
    channelId: ChannelId,
    defaults?: Partial<Pick<ChannelConfigRecord, 'checkinCron' | 'claimCron' | 'defaultMaxConcurrency'>>
  ): ChannelConfigRecord {
    const existing = this.db
      .prepare('SELECT * FROM channel_configs WHERE channel_id = ?')
      .get(channelId);
    if (existing) return mapRow(existing);

    const apiKey = `sk-${channelId}-${crypto.randomBytes(16).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO channel_configs
         (channel_id, api_key, auto_checkin_enabled, checkin_cron, auto_claim_enabled, claim_cron,
          default_max_concurrency, load_balance_strategy, session_affinity_ttl_sec, extra_schedules_json, updated_at)
         VALUES (?, ?, 0, ?, 0, ?, ?, 'expiry-first', 1800, '[]', ?)`
      )
      .run(
        channelId,
        apiKey,
        defaults?.checkinCron ?? '0 9 * * *',
        defaults?.claimCron ?? '5 9 * * *',
        defaults?.defaultMaxConcurrency ?? 2,
        now
      );
    return mapRow(
      this.db.prepare('SELECT * FROM channel_configs WHERE channel_id = ?').get(channelId)!
    );
  }

  update(
    channelId: ChannelId,
    patch: Partial<Omit<ChannelConfigRecord, 'channelId' | 'updatedAt'>>
  ): ChannelConfigRecord {
    const cur = this.getOrCreate(channelId);
    const nextExtra = patch.extraSchedules !== undefined ? patch.extraSchedules : cur.extraSchedules ?? [];
    this.db
      .prepare(
        `UPDATE channel_configs SET
          api_key = ?, auto_checkin_enabled = ?, checkin_cron = ?,
          auto_claim_enabled = ?, claim_cron = ?, default_max_concurrency = ?,
          load_balance_strategy = ?, session_affinity_ttl_sec = ?, extra_schedules_json = ?, updated_at = ?
         WHERE channel_id = ?`
      )
      .run(
        patch.apiKey ?? cur.apiKey,
        (patch.autoCheckinEnabled ?? cur.autoCheckinEnabled) ? 1 : 0,
        patch.checkinCron ?? cur.checkinCron,
        (patch.autoClaimEnabled ?? cur.autoClaimEnabled) ? 1 : 0,
        patch.claimCron ?? cur.claimCron,
        Math.max(1, Number(patch.defaultMaxConcurrency ?? cur.defaultMaxConcurrency)),
        patch.loadBalanceStrategy ?? cur.loadBalanceStrategy,
        Math.max(60, Number(patch.sessionAffinityTtlSec ?? cur.sessionAffinityTtlSec)),
        JSON.stringify(nextExtra),
        Date.now(),
        channelId
      );
    return this.getOrCreate(channelId);
  }
}
