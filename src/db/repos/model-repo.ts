import type { SqliteDatabase } from '../index.js';
import type { ChannelId, ChannelModelRecord } from '../../types/channel.js';

function mapRow(row: Record<string, unknown>): ChannelModelRecord {
  return {
    channelId: row.channel_id as ChannelId,
    modelId: String(row.model_id),
    upstreamId: String(row.upstream_id),
    displayName: String(row.display_name),
    aliases: JSON.parse(String(row.aliases_json || '[]')),
    enabled: Number(row.enabled) === 1,
    capabilities: JSON.parse(String(row.capabilities_json || '{}')),
  };
}

export class ModelRepo {
  constructor(private readonly db: SqliteDatabase) {}

  listByChannel(channelId: ChannelId): ChannelModelRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_models WHERE channel_id = ? ORDER BY model_id ASC')
      .all(channelId);
    return rows.map(mapRow);
  }

  getById(channelId: ChannelId, modelId: string): ChannelModelRecord | null {
    const row = this.db
      .prepare('SELECT * FROM channel_models WHERE channel_id = ? AND model_id = ?')
      .get(channelId, modelId);
    return row ? mapRow(row) : null;
  }

  upsert(
    channelId: ChannelId,
    model: Omit<ChannelModelRecord, 'channelId'>,
    originalModelId?: string
  ): ChannelModelRecord {
    return this.db.transaction(() => {
      const prevId = (originalModelId || '').trim();
      const prevRow = prevId ? this.getById(channelId, prevId) : this.getById(channelId, model.modelId);
      if (prevId && prevId !== model.modelId) {
        this.delete(channelId, prevId);
      }
      const mergedCaps =
        model.capabilities && Object.keys(model.capabilities).length > 0
          ? { ...(prevRow?.capabilities || {}), ...model.capabilities }
          : prevRow?.capabilities && Object.keys(prevRow.capabilities).length > 0
          ? prevRow.capabilities
          : { chat: true };

      this.db
        .prepare(
          `INSERT INTO channel_models
           (channel_id, model_id, upstream_id, display_name, aliases_json, enabled, capabilities_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_id, model_id) DO UPDATE SET
             upstream_id = excluded.upstream_id,
             display_name = excluded.display_name,
             aliases_json = excluded.aliases_json,
             enabled = excluded.enabled,
             capabilities_json = excluded.capabilities_json`
        )
        .run(
          channelId,
          model.modelId,
          model.upstreamId,
          model.displayName,
          JSON.stringify(model.aliases ?? []),
          model.enabled ? 1 : 0,
          JSON.stringify(mergedCaps)
        );
      const row = this.db
        .prepare('SELECT * FROM channel_models WHERE channel_id = ? AND model_id = ?')
        .get(channelId, model.modelId)!;
      return mapRow(row);
    });
  }

  findAnyByModelOrAlias(channelId: ChannelId, requestedModel: string): ChannelModelRecord | null {
    const target = requestedModel.trim().toLowerCase();
    const models = this.listByChannel(channelId);
    for (const m of models) {
      if (m.modelId.toLowerCase() === target || m.upstreamId.toLowerCase() === target) {
        return m;
      }
      if (m.aliases.some((a) => a.toLowerCase() === target)) {
        return m;
      }
    }
    return null;
  }

  resolveUpstreamModel(channelId: ChannelId, requestedModel: string): ChannelModelRecord | null {
    const found = this.findAnyByModelOrAlias(channelId, requestedModel);
    return found && found.enabled ? found : null;
  }

  delete(channelId: ChannelId, modelId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channel_models WHERE channel_id = ? AND model_id = ?')
      .run(channelId, modelId);
    return Number(res.changes) > 0;
  }
}
