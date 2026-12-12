import type { SqliteDatabase } from '../index.js';
import type {
  ActivityLogInsert,
  ChannelId,
  ChannelReportSummary,
  RequestLogInsert,
} from '../../types/channel.js';

function beijingDateParts(tsMs: number): { dayKey: string; hourKey: string } {
  const bj = new Date(tsMs + 8 * 3600_000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  const h = String(bj.getUTCHours()).padStart(2, '0');
  return {
    dayKey: `${y}-${m}-${d}`,
    hourKey: `${y}-${m}-${d} ${h}:00`,
  };
}

export interface RequestLogQueryFilters {
  channelId?: ChannelId;
  statusGroup?: '2xx' | '4xx' | '5xx' | string;
  onlyErrors?: boolean;
  onlyFailover?: boolean;
  isTest?: '0' | '1' | 'all' | string;
  model?: string;
  accountId?: string;
  apiKeyId?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ActivityLogQueryFilters {
  channelId?: ChannelId;
  success?: '0' | '1' | 'all' | string;
  accountId?: string;
  activityId?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export class StatsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  recordRequest(entry: RequestLogInsert): void {
    const now = entry.createdAt ?? Date.now();
    const { dayKey, hourKey } = beijingDateParts(now);
    const ok = entry.statusCode >= 200 && entry.statusCode < 300 ? 1 : 0;
    const isTest = entry.isTest ? 1 : 0;

    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO channel_request_logs
           (channel_id, account_id, proxy_id, proxy_label, model, upstream_model, route_source,
            status_code, input_tokens, output_tokens, cached_tokens, latency_ms,
            ttft_ms, api_key_id, api_key_name, is_test, trace_json,
            disguise_report, error_msg, debug_req_json, debug_res_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.channelId,
          entry.accountId,
          entry.proxyId,
          entry.proxyLabel ?? null,
          entry.model,
          entry.upstreamModel ?? null,
          entry.routeSource ?? 'channel',
          entry.statusCode,
          entry.inputTokens,
          entry.outputTokens,
          entry.cachedTokens,
          entry.latencyMs,
          entry.ttftMs ?? null,
          entry.apiKeyId ?? null,
          entry.apiKeyName ?? null,
          isTest,
          entry.trace && entry.trace.length ? JSON.stringify(entry.trace) : null,
          entry.disguiseReport,
          entry.errorMsg,
          entry.debugReqJson ?? null,
          entry.debugResJson ?? null,
          now
        );

      // Exclude interactive Playground/model-tester runs from production billing/analytics rollups
      if (isTest === 0) {
        this.db
          .prepare(
            `INSERT INTO channel_hourly_stats
             (channel_id, hour_key, requests, success_requests, input_tokens, output_tokens, cached_tokens, total_latency_ms)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(channel_id, hour_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens,
               total_latency_ms = total_latency_ms + excluded.total_latency_ms`
          )
          .run(
            entry.channelId,
            hourKey,
            ok,
            entry.inputTokens,
            entry.outputTokens,
            entry.cachedTokens,
            entry.latencyMs
          );

        this.db
          .prepare(
            `INSERT INTO channel_daily_stats
             (channel_id, day_key, requests, success_requests, input_tokens, output_tokens, cached_tokens)
             VALUES (?, ?, 1, ?, ?, ?, ?)
             ON CONFLICT(channel_id, day_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens`
          )
          .run(
            entry.channelId,
            dayKey,
            ok,
            entry.inputTokens,
            entry.outputTokens,
            entry.cachedTokens
          );
      }
    });
  }

  recordActivity(entry: ActivityLogInsert): void {
    const now = entry.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO channel_activity_logs
         (channel_id, account_id, account_name, proxy_id, proxy_url, activity_id, activity_name,
          success, already_completed, reward_summary, message, raw_detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.channelId,
        entry.accountId,
        entry.accountName ?? '',
        entry.proxyId,
        entry.proxyUrl ?? null,
        entry.activityId,
        entry.activityName,
        entry.success ? 1 : 0,
        entry.alreadyCompleted ? 1 : 0,
        entry.rewardSummary ?? null,
        entry.message,
        entry.rawDetail ? JSON.stringify(entry.rawDetail) : null,
        now
      );
  }

  private buildRequestLogWhere(filters: RequestLogQueryFilters): { whereSql: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.channelId) {
      clauses.push('l.channel_id = ?');
      params.push(filters.channelId);
    }
    if (filters.statusGroup === '2xx') {
      clauses.push('l.status_code >= 200 AND l.status_code < 300');
    } else if (filters.statusGroup === '4xx') {
      clauses.push('l.status_code >= 400 AND l.status_code < 500');
    } else if (filters.statusGroup === '5xx') {
      clauses.push('l.status_code >= 500');
    }
    if (filters.onlyErrors) {
      clauses.push('(l.status_code < 200 OR l.status_code >= 300 OR l.error_msg IS NOT NULL)');
    }
    if (filters.onlyFailover) {
      clauses.push("l.trace_json LIKE '%\"attempt\":2%'");
    }
    if (filters.isTest === '0' || filters.isTest === '1') {
      clauses.push('l.is_test = ?');
      params.push(Number(filters.isTest));
    }
    if (filters.model && filters.model.trim()) {
      clauses.push('(l.model LIKE ? OR l.upstream_model LIKE ?)');
      const pat = `%${filters.model.trim()}%`;
      params.push(pat, pat);
    }
    if (filters.accountId && filters.accountId.trim()) {
      clauses.push('l.account_id = ?');
      params.push(filters.accountId.trim());
    }
    if (filters.apiKeyId && filters.apiKeyId.trim()) {
      clauses.push('(l.api_key_id = ? OR l.api_key_name = ?)');
      params.push(filters.apiKeyId.trim(), filters.apiKeyId.trim());
    }
    if (filters.q && filters.q.trim()) {
      clauses.push(
        '(l.model LIKE ? OR l.upstream_model LIKE ? OR COALESCE(a.name, l.account_id) LIKE ? OR COALESCE(l.error_msg, \'\') LIKE ? OR COALESCE(l.proxy_label, \'\') LIKE ?)'
      );
      const pat = `%${filters.q.trim()}%`;
      params.push(pat, pat, pat, pat, pat);
    }
    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  queryRequestLogs(filters: RequestLogQueryFilters = {}): {
    items: Array<Record<string, unknown>>;
    total: number;
    limit: number;
    offset: number;
  } {
    const limit = Math.min(500, Math.max(1, Number(filters.limit || 100)));
    const offset = Math.max(0, Number(filters.offset || 0));
    const { whereSql, params } = this.buildRequestLogWhere(filters);
    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM channel_request_logs l
         LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
         ${whereSql}`
      )
      .get(...params) as Record<string, unknown> | undefined;
    const items = this.db
      .prepare(
        `SELECT l.*, COALESCE(a.name, l.account_id) AS account_name
         FROM channel_request_logs l
         LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
    return {
      items,
      total: Number(totalRow?.cnt ?? 0),
      limit,
      offset,
    };
  }

  queryActivityLogs(filters: ActivityLogQueryFilters = {}): {
    items: Array<Record<string, unknown>>;
    total: number;
    limit: number;
    offset: number;
  } {
    const limit = Math.min(500, Math.max(1, Number(filters.limit || 100)));
    const offset = Math.max(0, Number(filters.offset || 0));
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.channelId) {
      clauses.push('l.channel_id = ?');
      params.push(filters.channelId);
    }
    if (filters.success === '0' || filters.success === '1') {
      clauses.push('l.success = ?');
      params.push(Number(filters.success));
    }
    if (filters.accountId && filters.accountId.trim()) {
      clauses.push('l.account_id = ?');
      params.push(filters.accountId.trim());
    }
    if (filters.activityId && filters.activityId.trim()) {
      clauses.push('l.activity_id = ?');
      params.push(filters.activityId.trim());
    }
    if (filters.q && filters.q.trim()) {
      clauses.push(
        '(l.account_name LIKE ? OR l.activity_name LIKE ? OR l.message LIKE ? OR COALESCE(l.reward_summary, \'\') LIKE ?)'
      );
      const pat = `%${filters.q.trim()}%`;
      params.push(pat, pat, pat, pat);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM channel_activity_logs l ${whereSql}`)
      .get(...params) as Record<string, unknown> | undefined;
    const items = this.db
      .prepare(
        `SELECT l.*, p.label AS proxy_label, p.protocol AS proxy_protocol
         FROM channel_activity_logs l
         LEFT JOIN channel_proxies p ON p.id = l.proxy_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
    return {
      items,
      total: Number(totalRow?.cnt ?? 0),
      limit,
      offset,
    };
  }

  clearLogs(options: {
    channelId?: ChannelId;
    type?: 'requests' | 'activities' | 'all';
    olderThanDays?: number;
  } = {}): { deletedRequests: number; deletedActivities: number } {
    const type = options.type || 'all';
    const cutoffMs =
      options.olderThanDays != null && options.olderThanDays > 0
        ? Date.now() - options.olderThanDays * 86400_000
        : null;

    let deletedRequests = 0;
    let deletedActivities = 0;

    if (type === 'requests' || type === 'all') {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options.channelId) {
        clauses.push('channel_id = ?');
        params.push(options.channelId);
      }
      if (cutoffMs != null) {
        clauses.push('created_at < ?');
        params.push(cutoffMs);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = this.db.prepare(`DELETE FROM channel_request_logs ${whereSql}`).run(...params);
      deletedRequests = Number(res.changes);
    }

    if (type === 'activities' || type === 'all') {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options.channelId) {
        clauses.push('channel_id = ?');
        params.push(options.channelId);
      }
      if (cutoffMs != null) {
        clauses.push('created_at < ?');
        params.push(cutoffMs);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = this.db.prepare(`DELETE FROM channel_activity_logs ${whereSql}`).run(...params);
      deletedActivities = Number(res.changes);
    }

    return { deletedRequests, deletedActivities };
  }

  listRequestLogs(channelId: ChannelId, limit = 100): Array<Record<string, unknown>> {
    return this.queryRequestLogs({ channelId, limit }).items;
  }

  listActivityLogs(channelId: ChannelId, limit = 100): Array<Record<string, unknown>> {
    return this.queryActivityLogs({ channelId, limit }).items;
  }

  getLatestActivitiesByChannel(channelId: ChannelId): Record<
    string,
    Record<
      string,
      {
        id: number;
        accountId: string;
        accountName: string;
        activityId: string;
        activityName: string;
        success: boolean;
        alreadyCompleted: boolean;
        rewardSummary: string | null;
        message: string;
        rawDetail: Record<string, unknown> | null;
        createdAt: number;
        isToday: boolean;
      }
    >
  > {
    const rows = this.db
      .prepare(
        `SELECT l.id, l.account_id, l.account_name, l.activity_id, l.activity_name,
                l.success, l.already_completed, l.reward_summary, l.message,
                l.raw_detail_json, l.created_at
         FROM channel_activity_logs l
         INNER JOIN (
           SELECT account_id, activity_id, MAX(id) AS max_id
           FROM channel_activity_logs
           WHERE channel_id = ?
           GROUP BY account_id, activity_id
         ) latest ON latest.max_id = l.id
         ORDER BY l.created_at DESC`
      )
      .all(channelId) as Array<Record<string, any>>;

    const { dayKey: todayKey } = beijingDateParts(Date.now());
    const result: Record<string, Record<string, any>> = {};
    for (const r of rows) {
      const aid = String(r.account_id || '');
      const actId = String(r.activity_id || '');
      if (!aid || !actId) continue;
      let rawDetail: Record<string, unknown> | null = null;
      if (typeof r.raw_detail_json === 'string' && r.raw_detail_json) {
        try {
          rawDetail = JSON.parse(r.raw_detail_json);
        } catch {
          rawDetail = null;
        }
      }
      const createdAt = Number(r.created_at || 0);
      if (!result[aid]) result[aid] = {};
      result[aid][actId] = {
        id: Number(r.id),
        accountId: aid,
        accountName: String(r.account_name || aid),
        activityId: actId,
        activityName: String(r.activity_name || actId),
        success: Number(r.success) === 1,
        alreadyCompleted: Number(r.already_completed) === 1,
        rewardSummary: r.reward_summary ? String(r.reward_summary) : null,
        message: String(r.message || ''),
        rawDetail,
        createdAt,
        isToday: createdAt > 0 && beijingDateParts(createdAt).dayKey === todayKey,
      };
    }
    return result;
  }

  listGlobalRequestLogs(limit = 60, channelId?: ChannelId): Array<Record<string, unknown>> {
    return this.queryRequestLogs({ channelId, limit }).items;
  }

  getGlobalReport() {
    const now = Date.now();
    const { dayKey: todayKey } = beijingDateParts(now);
    const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();

    const agg = this.db
      .prepare(
        `SELECT
          COUNT(*) as total_requests,
          SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as success_requests,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cached_tokens), 0) as cached_tokens,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms
         FROM channel_request_logs WHERE is_test = 0`
      )
      .get() as Record<string, unknown>;

    const totalRequests = Number(agg?.total_requests ?? 0);
    const successRequests = Number(agg?.success_requests ?? 0);
    const totalInputTokens = Number(agg?.input_tokens ?? 0);
    const totalOutputTokens = Number(agg?.output_tokens ?? 0);
    const totalCachedTokens = Number(agg?.cached_tokens ?? 0);

    const actToday = this.db
      .prepare(
        `SELECT
          COUNT(*) as total_cnt,
          SUM(CASE WHEN success = 1 AND activity_id LIKE '%checkin%' THEN 1 ELSE 0 END) as checkin_ok
         FROM channel_activity_logs
         WHERE created_at >= ?`
      )
      .get(todayStartMs) as Record<string, unknown>;

    const hourRows = this.db
      .prepare(
        `SELECT hour_key,
                SUM(requests) as requests,
                SUM(success_requests) as success_requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens
         FROM channel_hourly_stats
         GROUP BY hour_key
         ORDER BY hour_key DESC
         LIMIT 48`
      )
      .all();
    const hourMap = new Map<string, Record<string, unknown>>();
    for (const r of hourRows) hourMap.set(String(r.hour_key), r);

    const hourly24h = [];
    for (let i = 23; i >= 0; i--) {
      const { hourKey } = beijingDateParts(now - i * 3600_000);
      const row = hourMap.get(hourKey);
      const inTok = Number(row?.input_tokens ?? 0);
      const outTok = Number(row?.output_tokens ?? 0);
      const cacheTok = Number(row?.cached_tokens ?? 0);
      hourly24h.push({
        hourKey,
        requests: Number(row?.requests ?? 0),
        successRequests: Number(row?.success_requests ?? 0),
        totalTokens: inTok + outTok,
        cachedTokens: cacheTok,
        cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
      });
    }

    const dayRows = this.db
      .prepare(
        `SELECT day_key,
                SUM(requests) as requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens
         FROM channel_daily_stats
         GROUP BY day_key
         ORDER BY day_key DESC
         LIMIT 30`
      )
      .all();
    const dayMap = new Map<string, Record<string, unknown>>();
    for (const r of dayRows) dayMap.set(String(r.day_key), r);

    const daily30d = [];
    for (let i = 29; i >= 0; i--) {
      const { dayKey } = beijingDateParts(now - i * 86400_000);
      const row = dayMap.get(dayKey);
      const inTok = Number(row?.input_tokens ?? 0);
      const outTok = Number(row?.output_tokens ?? 0);
      daily30d.push({
        dayKey,
        requests: Number(row?.requests ?? 0),
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: Number(row?.cached_tokens ?? 0),
        totalTokens: inTok + outTok,
      });
    }

    const perChannelRows = this.db
      .prepare(
        `SELECT channel_id,
                COUNT(*) as requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                COALESCE(AVG(latency_ms), 0) as avg_latency_ms
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY channel_id`
      )
      .all();

    const byApiKeyRows = this.db
      .prepare(
        `SELECT COALESCE(api_key_name, '公开 / 环境变量密钥') as key_name,
                COUNT(*) as requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                MAX(created_at) as last_used_at
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY COALESCE(api_key_name, '公开 / 环境变量密钥')
         ORDER BY (input_tokens + output_tokens) DESC, requests DESC
         LIMIT 20`
      )
      .all();
    const perChannelMap: Record<string, any> = {};
    for (const r of perChannelRows) {
      const reqs = Number(r.requests ?? 0);
      const inTok = Number(r.input_tokens ?? 0);
      const outTok = Number(r.output_tokens ?? 0);
      const cacheTok = Number(r.cached_tokens ?? 0);
      perChannelMap[String(r.channel_id)] = {
        requests: reqs,
        successRate: reqs > 0 ? Number(r.ok_cnt ?? 0) / reqs : 1,
        totalTokens: inTok + outTok,
        cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
        avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
      };
    }

    return {
      overview: {
        totalRequests,
        successRequests,
        successRate: totalRequests > 0 ? successRequests / totalRequests : 1,
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        cacheHitRate: totalInputTokens > 0 ? Math.min(1, totalCachedTokens / totalInputTokens) : 0,
        avgLatencyMs: Math.round(Number(agg?.avg_latency_ms ?? 0)),
        checkinSuccessToday: Number(actToday?.checkin_ok ?? 0),
        activityCountToday: Number(actToday?.total_cnt ?? 0),
      },
      hourly24h,
      daily30d,
      perChannel: perChannelMap,
      byApiKey: byApiKeyRows.map((r) => {
        const reqs = Number(r.requests ?? 0);
        const inTok = Number(r.input_tokens ?? 0);
        const outTok = Number(r.output_tokens ?? 0);
        const cacheTok = Number(r.cached_tokens ?? 0);
        return {
          keyName: String(r.key_name),
          requests: reqs,
          successRate: reqs > 0 ? Number(r.ok_cnt ?? 0) / reqs : 1,
          totalTokens: inTok + outTok,
          cachedTokens: cacheTok,
          cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
          lastUsedAt: r.last_used_at != null ? Number(r.last_used_at) : null,
        };
      }),
    };
  }

  getChannelReport(channelId: ChannelId): ChannelReportSummary {
    const now = Date.now();
    const { dayKey: todayKey } = beijingDateParts(now);
    const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();

    const agg = this.db
      .prepare(
        `SELECT
          COUNT(*) as total_requests,
          SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as success_requests,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cached_tokens), 0) as cached_tokens,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms
         FROM channel_request_logs WHERE channel_id = ? AND is_test = 0`
      )
      .get(channelId) as Record<string, unknown>;

    const totalRequests = Number(agg?.total_requests ?? 0);
    const successRequests = Number(agg?.success_requests ?? 0);
    const totalInputTokens = Number(agg?.input_tokens ?? 0);
    const totalOutputTokens = Number(agg?.output_tokens ?? 0);
    const totalCachedTokens = Number(agg?.cached_tokens ?? 0);

    const actToday = this.db
      .prepare(
        `SELECT
          COUNT(*) as total_cnt,
          SUM(CASE WHEN success = 1 AND activity_id LIKE '%checkin%' THEN 1 ELSE 0 END) as checkin_ok
         FROM channel_activity_logs
         WHERE channel_id = ? AND created_at >= ?`
      )
      .get(channelId, todayStartMs) as Record<string, unknown>;

    // Build continuous 24h series in Beijing time
    const hourMap = new Map<string, Record<string, unknown>>();
    const hourRows = this.db
      .prepare('SELECT * FROM channel_hourly_stats WHERE channel_id = ? ORDER BY hour_key DESC LIMIT 48')
      .all(channelId);
    for (const r of hourRows) {
      hourMap.set(String(r.hour_key), r);
    }
    const hourly24h: ChannelReportSummary['hourly24h'] = [];
    for (let i = 23; i >= 0; i--) {
      const { hourKey } = beijingDateParts(now - i * 3600_000);
      const row = hourMap.get(hourKey);
      const inTok = Number(row?.input_tokens ?? 0);
      const outTok = Number(row?.output_tokens ?? 0);
      const cacheTok = Number(row?.cached_tokens ?? 0);
      hourly24h.push({
        hourKey,
        requests: Number(row?.requests ?? 0),
        successRequests: Number(row?.success_requests ?? 0),
        totalTokens: inTok + outTok,
        cachedTokens: cacheTok,
        cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
      });
    }

    // 30-day bar chart & 365-day heatmap
    const dayRows = this.db
      .prepare('SELECT * FROM channel_daily_stats WHERE channel_id = ? ORDER BY day_key DESC LIMIT 365')
      .all(channelId);
    const dayMap = new Map<string, Record<string, unknown>>();
    for (const r of dayRows) {
      dayMap.set(String(r.day_key), r);
    }

    const daily30d: ChannelReportSummary['daily30d'] = [];
    for (let i = 29; i >= 0; i--) {
      const { dayKey } = beijingDateParts(now - i * 86400_000);
      const row = dayMap.get(dayKey);
      const inTok = Number(row?.input_tokens ?? 0);
      const outTok = Number(row?.output_tokens ?? 0);
      daily30d.push({
        dayKey,
        requests: Number(row?.requests ?? 0),
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: Number(row?.cached_tokens ?? 0),
        totalTokens: inTok + outTok,
      });
    }

    const heatmap365d: ChannelReportSummary['heatmap365d'] = dayRows
      .map((r) => ({
        dayKey: String(r.day_key),
        requests: Number(r.requests ?? 0),
        totalTokens: Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0),
      }))
      .reverse();

    const topAccountRows = this.db
      .prepare(
        `SELECT
          l.account_id,
          COALESCE(a.name, l.account_id) as account_name,
          COUNT(*) as requests,
          SUM(CASE WHEN l.status_code >= 200 AND l.status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
          COALESCE(SUM(l.input_tokens + l.output_tokens), 0) as total_tokens
         FROM channel_request_logs l
         LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
         WHERE l.channel_id = ? AND l.is_test = 0
         GROUP BY l.account_id
         ORDER BY total_tokens DESC, requests DESC
         LIMIT 15`
      )
      .all(channelId);

    const topModelRows = this.db
      .prepare(
        `SELECT
          model,
          COUNT(*) as requests,
          COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms
         FROM channel_request_logs
         WHERE channel_id = ? AND is_test = 0
         GROUP BY model
         ORDER BY total_tokens DESC, requests DESC
         LIMIT 15`
      )
      .all(channelId);

    return {
      channelId,
      overview: {
        totalRequests,
        successRequests,
        successRate: totalRequests > 0 ? successRequests / totalRequests : 1,
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        cacheHitRate: totalInputTokens > 0 ? Math.min(1, totalCachedTokens / totalInputTokens) : 0,
        avgLatencyMs: Math.round(Number(agg?.avg_latency_ms ?? 0)),
        checkinSuccessToday: Number(actToday?.checkin_ok ?? 0),
        activityCountToday: Number(actToday?.total_cnt ?? 0),
      },
      hourly24h,
      daily30d,
      heatmap365d,
      topAccounts: topAccountRows.map((r) => ({
        accountId: String(r.account_id),
        accountName: String(r.account_name),
        requests: Number(r.requests ?? 0),
        successRate: Number(r.requests ?? 0) > 0 ? Number(r.ok_cnt ?? 0) / Number(r.requests ?? 0) : 1,
        totalTokens: Number(r.total_tokens ?? 0),
      })),
      topModels: topModelRows.map((r) => ({
        model: String(r.model),
        requests: Number(r.requests ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
      })),
    };
  }
}
