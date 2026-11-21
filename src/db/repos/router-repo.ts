import crypto from 'node:crypto';
import type { SqliteDatabase } from '../index.js';
import type {
  GlobalModelRouteRecord,
  GlobalRouteStrategy,
  GlobalRouteTarget,
} from '../../types/channel.js';

function mapRow(row: Record<string, unknown>): GlobalModelRouteRecord {
  const targets = JSON.parse(String(row.targets_json || '[]')) as GlobalRouteTarget[];
  targets.sort((a, b) => a.priority - b.priority);
  return {
    id: String(row.id),
    unifiedModel: String(row.unified_model),
    displayName: String(row.display_name),
    aliases: JSON.parse(String(row.aliases_json || '[]')),
    strategy: row.strategy as GlobalRouteStrategy,
    stickyTtlSec: Number(row.sticky_ttl_sec ?? 1800),
    queueTimeoutMs: Number(row.queue_timeout_ms ?? 3000),
    enabled: Number(row.enabled) === 1,
    targets,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class RouterRepo {
  constructor(private readonly db: SqliteDatabase) {}

  listAll(): GlobalModelRouteRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM global_model_routes ORDER BY unified_model ASC')
      .all();
    return rows.map(mapRow);
  }

  getById(id: string): GlobalModelRouteRecord | null {
    const row = this.db.prepare('SELECT * FROM global_model_routes WHERE id = ?').get(id);
    return row ? mapRow(row) : null;
  }

  findByModelOrAlias(requestedModel: string): GlobalModelRouteRecord | null {
    const target = requestedModel.trim().toLowerCase();
    for (const route of this.listAll()) {
      if (!route.enabled) continue;
      if (route.unifiedModel.toLowerCase() === target) return route;
      if (route.aliases.some((a) => a.toLowerCase() === target)) return route;
    }
    return null;
  }

  upsert(input: {
    id?: string;
    unifiedModel: string;
    displayName?: string;
    aliases?: string[];
    strategy?: GlobalRouteStrategy;
    stickyTtlSec?: number;
    queueTimeoutMs?: number;
    enabled?: boolean;
    targets: GlobalRouteTarget[];
  }): GlobalModelRouteRecord {
    const now = Date.now();
    const existingById = input.id
      ? this.db.prepare('SELECT id, created_at FROM global_model_routes WHERE id = ?').get(input.id)
      : null;
    const existingByModel = this.db
      .prepare('SELECT id, created_at FROM global_model_routes WHERE unified_model = ?')
      .get(input.unifiedModel.trim());
    const existing = existingById || existingByModel;
    const id = existing
      ? String(existing.id)
      : input.id || `gr-${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = existing ? Number(existing.created_at) : now;
    const sortedTargets = [...input.targets].sort((a, b) => a.priority - b.priority);

    if (existingById) {
      this.db
        .prepare(
          `UPDATE global_model_routes SET
            unified_model = ?, display_name = ?, aliases_json = ?, strategy = ?,
            sticky_ttl_sec = ?, queue_timeout_ms = ?, enabled = ?, targets_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.unifiedModel.trim(),
          (input.displayName || input.unifiedModel).trim(),
          JSON.stringify(input.aliases ?? []),
          input.strategy ?? 'channel-then-expiry',
          Number(input.stickyTtlSec ?? 1800),
          Number(input.queueTimeoutMs ?? 3000),
          input.enabled === false ? 0 : 1,
          JSON.stringify(sortedTargets),
          now,
          id
        );
      return this.getById(id)!;
    }

    this.db
      .prepare(
        `INSERT INTO global_model_routes
         (id, unified_model, display_name, aliases_json, strategy, sticky_ttl_sec, queue_timeout_ms, enabled, targets_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(unified_model) DO UPDATE SET
           display_name = excluded.display_name,
           aliases_json = excluded.aliases_json,
           strategy = excluded.strategy,
           sticky_ttl_sec = excluded.sticky_ttl_sec,
           queue_timeout_ms = excluded.queue_timeout_ms,
           enabled = excluded.enabled,
           targets_json = excluded.targets_json,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.unifiedModel.trim(),
        (input.displayName || input.unifiedModel).trim(),
        JSON.stringify(input.aliases ?? []),
        input.strategy ?? 'channel-then-expiry',
        Number(input.stickyTtlSec ?? 1800),
        Number(input.queueTimeoutMs ?? 3000),
        input.enabled === false ? 0 : 1,
        JSON.stringify(sortedTargets),
        createdAt,
        now
      );
    return this.getById(id)!;
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM global_model_routes WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}
