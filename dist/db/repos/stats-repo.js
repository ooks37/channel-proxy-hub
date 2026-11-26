export function computeOutputTps(outputTokens, latencyMs, ttftMs) {
    const out = Number(outputTokens || 0);
    const lat = Number(latencyMs || 0);
    if (!Number.isFinite(out) || out <= 0 || !Number.isFinite(lat) || lat <= 0)
        return null;
    const ttft = ttftMs != null && Number.isFinite(Number(ttftMs)) ? Number(ttftMs) : null;
    const decodeMs = ttft != null && lat > ttft + 20 ? lat - ttft : lat;
    if (decodeMs <= 0)
        return null;
    return Math.round((out / (decodeMs / 1000)) * 10) / 10;
}

export function parseCreditMultiplier(rawCredits) {
    if (rawCredits == null)
        return null;
    if (typeof rawCredits === 'number') {
        return Number.isFinite(rawCredits) && rawCredits >= 0 ? rawCredits : null;
    }
    const s = String(rawCredits).trim().toLowerCase();
    if (!s)
        return null;
    if (/^(free|免费|0|0\.0+|x0(\.0+)?)$/.test(s))
        return 0;
    const m = s.match(/(\d+(?:\.\d+)?)/);
    if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val >= 0)
            return val;
    }
    if (s === '高' || s === 'high')
        return 1;
    if (s === '中' || s === 'medium')
        return 0.5;
    if (s === '低' || s === 'low')
        return 0.2;
    return null;
}

export function computeCreditsCost({ inputTokens, outputTokens, cachedTokens, multiplier }) {
    if (multiplier == null || !Number.isFinite(Number(multiplier)) || Number(multiplier) <= 0)
        return 0;
    const mult = Number(multiplier);
    const inp = Math.max(0, Number(inputTokens || 0));
    const cached = Math.max(0, Math.min(inp, Number(cachedTokens || 0)));
    const uncached = Math.max(0, inp - cached);
    const out = Math.max(0, Number(outputTokens || 0));
    const weightedK = (uncached + cached * 0.1 + out * 4) / 1000;
    return Math.round(weightedK * mult * 1000) / 1000;
}

function beijingDateParts(tsMs) {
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

function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim())
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}

export class StatsRepo {
    db;
    constructor(db) {
        this.db = db;
    }
    recordRequest(entry) {
        const now = entry.createdAt ?? Date.now();
        const { dayKey, hourKey } = beijingDateParts(now);
        const ok = entry.statusCode >= 200 && entry.statusCode < 300 ? 1 : 0;
        const isTest = entry.isTest ? 1 : 0;
        const outputTps = entry.outputTps != null && Number.isFinite(Number(entry.outputTps))
            ? Math.round(Number(entry.outputTps) * 10) / 10
            : computeOutputTps(entry.outputTokens, entry.latencyMs, entry.ttftMs);
        const stickyHit = entry.stickyHit || (Array.isArray(entry.trace) && entry.trace.some((t) => Boolean(t?.stickyHit))) ? 1 : 0;
        const attemptsCount = Math.max(1, Number(entry.attemptsCount ?? (Array.isArray(entry.trace) && entry.trace.length ? entry.trace.length : 1)));
        const creditMultiplier = entry.creditMultiplier != null && Number.isFinite(Number(entry.creditMultiplier))
            ? Number(entry.creditMultiplier)
            : null;
        const creditsCost = ok && !isTest
            ? (entry.creditsCost != null && Number.isFinite(Number(entry.creditsCost))
                ? Math.max(0, Number(entry.creditsCost))
                : computeCreditsCost({
                    inputTokens: entry.inputTokens,
                    outputTokens: entry.outputTokens,
                    cachedTokens: entry.cachedTokens,
                    multiplier: creditMultiplier,
                }))
            : 0;
        const txRes = this.db.transaction(() => {
            this.db
                .prepare(`INSERT INTO channel_request_logs
           (channel_id, account_id, proxy_id, proxy_label, model, upstream_model, route_source,
            status_code, input_tokens, output_tokens, cached_tokens, latency_ms,
            ttft_ms, output_tps, api_key_id, api_key_name, is_test, trace_json,
            disguise_report, error_msg, debug_req_json, debug_res_json,
            sticky_hit, credits_cost, credit_multiplier, attempts_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(entry.channelId, entry.accountId, entry.proxyId, entry.proxyLabel ?? null, entry.model, entry.upstreamModel ?? null, entry.routeSource ?? 'channel', entry.statusCode, entry.inputTokens, entry.outputTokens, entry.cachedTokens, entry.latencyMs, entry.ttftMs ?? null, outputTps, entry.apiKeyId ?? null, entry.apiKeyName ?? null, isTest, entry.trace && entry.trace.length ? JSON.stringify(entry.trace) : null, entry.disguiseReport, entry.errorMsg, entry.debugReqJson ?? null, entry.debugResJson ?? null, stickyHit, creditsCost, creditMultiplier, attemptsCount, now);
            // Exclude interactive Playground/model-tester runs from production billing/analytics rollups
            if (isTest === 0) {
                this.db
                    .prepare(`INSERT INTO channel_hourly_stats
             (channel_id, hour_key, requests, success_requests, input_tokens, output_tokens, cached_tokens, total_latency_ms)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(channel_id, hour_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens,
               total_latency_ms = total_latency_ms + excluded.total_latency_ms`)
                    .run(entry.channelId, hourKey, ok, entry.inputTokens, entry.outputTokens, entry.cachedTokens, entry.latencyMs);
                this.db
                    .prepare(`INSERT INTO channel_daily_stats
             (channel_id, day_key, requests, success_requests, input_tokens, output_tokens, cached_tokens)
             VALUES (?, ?, 1, ?, ?, ?, ?)
             ON CONFLICT(channel_id, day_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens`)
                    .run(entry.channelId, dayKey, ok, entry.inputTokens, entry.outputTokens, entry.cachedTokens);
            }
        });
        if (typeof txRes === 'function')
            txRes();
    }
    recordCreditSnapshot(entry) {
        const remain = entry.remainCredits != null && Number.isFinite(Number(entry.remainCredits))
            ? Number(entry.remainCredits)
            : null;
        const used = entry.usedCredits != null && Number.isFinite(Number(entry.usedCredits))
            ? Number(entry.usedCredits)
            : null;
        if (remain === null && used === null)
            return;
        const now = entry.createdAt ?? Date.now();
        try {
            const prev = this.db
                .prepare('SELECT remain_credits, used_credits, created_at FROM account_credit_snapshots WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
                .get(entry.accountId);
            if (prev && now - Number(prev.created_at || 0) < 60_000 && prev.remain_credits === remain && prev.used_credits === used) {
                return;
            }
            this.db
                .prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(entry.channelId, entry.accountId, remain, used, now);
        }
        catch {
            // ignore snapshot write error
        }
    }
    recordActivity(entry) {
        const now = entry.createdAt ?? Date.now();
        this.db
            .prepare(`INSERT INTO channel_activity_logs
         (channel_id, account_id, account_name, proxy_id, proxy_url, activity_id, activity_name,
          success, already_completed, reward_summary, message, raw_detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(entry.channelId, entry.accountId, entry.accountName ?? '', entry.proxyId, entry.proxyUrl ?? null, entry.activityId, entry.activityName, entry.success ? 1 : 0, entry.alreadyCompleted ? 1 : 0, entry.rewardSummary ?? null, entry.message, entry.rawDetail ? JSON.stringify(entry.rawDetail) : null, now);
    }
    buildRequestLogWhere(filters) {
        const clauses = [];
        const params = [];
        if (filters.channelId) {
            clauses.push('l.channel_id = ?');
            params.push(filters.channelId);
        }
        if (filters.statusGroup === '2xx') {
            clauses.push('l.status_code >= 200 AND l.status_code < 300');
        }
        else if (filters.statusGroup === '4xx') {
            clauses.push('l.status_code >= 400 AND l.status_code < 500');
        }
        else if (filters.statusGroup === '5xx') {
            clauses.push('l.status_code >= 500');
        }
        if (filters.onlyErrors) {
            clauses.push('(l.status_code < 200 OR l.status_code >= 300 OR l.error_msg IS NOT NULL)');
        }
        if (filters.onlyFailover) {
            clauses.push("(l.attempts_count > 1 OR l.trace_json LIKE '%\"attempt\":2%')");
        }
        if (filters.stickyHit === '1' || filters.stickyHit === '0') {
            clauses.push('l.sticky_hit = ?');
            params.push(Number(filters.stickyHit));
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
            clauses.push('(l.model LIKE ? OR l.upstream_model LIKE ? OR COALESCE(a.name, l.account_id) LIKE ? OR COALESCE(l.error_msg, \'\') LIKE ? OR COALESCE(l.proxy_label, \'\') LIKE ? OR COALESCE(l.api_key_name, \'\') LIKE ?)');
            const pat = `%${filters.q.trim()}%`;
            params.push(pat, pat, pat, pat, pat, pat);
        }
        return {
            whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
            params,
        };
    }
    queryRequestLogs(filters = {}) {
        const rawLim = Number(filters.limit);
        const rawOff = Number(filters.offset);
        const limit = Number.isFinite(rawLim) && rawLim > 0 ? Math.min(500, Math.max(1, Math.floor(rawLim))) : 100;
        const offset = Number.isFinite(rawOff) && rawOff >= 0 ? Math.floor(rawOff) : 0;
        const { whereSql, params } = this.buildRequestLogWhere(filters);
        const needAccountJoinForCount = Boolean(filters.q && filters.q.trim());
        const totalRow = this.db
            .prepare(`SELECT COUNT(*) as cnt
         FROM channel_request_logs l
         ${needAccountJoinForCount ? 'LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id' : ''}
         ${whereSql}`)
            .get(...params);
        const includeDebug = filters.includeDebug === true || filters.includeDebug === '1' || filters.includeDebug === 'true';
        const selectCols = includeDebug
            ? `l.*, (CASE WHEN l.debug_req_json IS NOT NULL OR l.debug_res_json IS NOT NULL THEN 1 ELSE 0 END) AS has_debug`
            : `l.id, l.channel_id, l.account_id, l.proxy_id, l.proxy_label,
               l.model, l.upstream_model, l.route_source, l.status_code,
               l.input_tokens, l.output_tokens, l.cached_tokens,
               l.latency_ms, l.ttft_ms, l.output_tps, l.disguise_report, l.error_msg,
               l.sticky_hit, l.credits_cost, l.credit_multiplier, l.attempts_count,
               l.api_key_id, l.api_key_name, l.is_test, l.trace_json, l.created_at,
               (CASE WHEN l.debug_req_json IS NOT NULL OR l.debug_res_json IS NOT NULL THEN 1 ELSE 0 END) AS has_debug`;
        const items = this.db
            .prepare(`SELECT ${selectCols}, COALESCE(a.name, l.account_id) AS account_name
         FROM channel_request_logs l
         LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ? OFFSET ?`)
            .all(...params, limit, offset);
        return {
            items,
            total: Number(totalRow?.cnt ?? 0),
            limit,
            offset,
        };
    }
    getRequestLogById(id) {
        const numId = Number(id);
        if (!Number.isInteger(numId) || numId <= 0)
            return null;
        const row = this.db
            .prepare(`SELECT l.*,
                (CASE WHEN l.debug_req_json IS NOT NULL OR l.debug_res_json IS NOT NULL THEN 1 ELSE 0 END) AS has_debug,
                COALESCE(a.name, l.account_id) AS account_name
             FROM channel_request_logs l
             LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
             WHERE l.id = ?`)
            .get(numId);
        return row || null;
    }
    queryActivityLogs(filters = {}) {
        const rawLim = Number(filters.limit);
        const rawOff = Number(filters.offset);
        const limit = Number.isFinite(rawLim) && rawLim > 0 ? Math.min(500, Math.max(1, Math.floor(rawLim))) : 100;
        const offset = Number.isFinite(rawOff) && rawOff >= 0 ? Math.floor(rawOff) : 0;
        const clauses = [];
        const params = [];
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
            clauses.push('(l.account_name LIKE ? OR l.activity_name LIKE ? OR l.message LIKE ? OR COALESCE(l.reward_summary, \'\') LIKE ?)');
            const pat = `%${filters.q.trim()}%`;
            params.push(pat, pat, pat, pat);
        }
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const totalRow = this.db
            .prepare(`SELECT COUNT(*) as cnt FROM channel_activity_logs l ${whereSql}`)
            .get(...params);
        const items = this.db
            .prepare(`SELECT l.*, p.label AS proxy_label, p.protocol AS proxy_protocol
         FROM channel_activity_logs l
         LEFT JOIN channel_proxies p ON p.id = l.proxy_id
         ${whereSql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ? OFFSET ?`)
            .all(...params, limit, offset);
        return {
            items,
            total: Number(totalRow?.cnt ?? 0),
            limit,
            offset,
        };
    }
    clearLogs(options = {}) {
        const type = options.type || 'all';
        const cutoffMs = options.olderThanDays != null && options.olderThanDays > 0
            ? Date.now() - options.olderThanDays * 86400_000
            : null;
        let deletedRequests = 0;
        let deletedActivities = 0;
        if (type === 'requests' || type === 'all') {
            const clauses = [];
            const params = [];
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
            // When clearing all request logs (no retention cutoff), also reset matching rollup stats so charts match!
            if (cutoffMs == null) {
                if (options.channelId) {
                    this.db.prepare('DELETE FROM channel_hourly_stats WHERE channel_id = ?').run(options.channelId);
                    this.db.prepare('DELETE FROM channel_daily_stats WHERE channel_id = ?').run(options.channelId);
                }
                else {
                    this.db.prepare('DELETE FROM channel_hourly_stats').run();
                    this.db.prepare('DELETE FROM channel_daily_stats').run();
                }
            }
        }
        if (type === 'activities' || type === 'all') {
            const clauses = [];
            const params = [];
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
    trimSuccessDebugPayloads(okDebugRetentionHours = 24) {
        const hours = Math.max(1, Math.min(720, Number(okDebugRetentionHours || 24)));
        const cutoffMs = Date.now() - hours * 3600_000;
        const res = this.db
            .prepare(`UPDATE channel_request_logs
         SET debug_req_json = NULL, debug_res_json = NULL
         WHERE status_code >= 200 AND status_code < 300
           AND (debug_req_json IS NOT NULL OR debug_res_json IS NOT NULL)
           AND created_at < ?`)
            .run(cutoffMs);
        return Number(res.changes || 0);
    }
    runMaintenance(opts = {}) {
        let trimmedDebugRows = 0;
        let prunedCooldowns = 0;
        try {
            const now = Date.now();
            const sinkCutoff = now - 30 * 60_000;
            const staleFailCutoff = now - 6 * 3600_000;
            const cdRes = this.db
                .prepare('DELETE FROM account_model_cooldowns WHERE (cooldown_until <= ? AND consecutive_failures = 0 AND (last_429_at IS NULL OR last_429_at < ?)) OR (cooldown_until > 0 AND cooldown_until <= ? AND (last_429_at IS NULL OR last_429_at < ?))')
                .run(now, sinkCutoff, staleFailCutoff, sinkCutoff);
            prunedCooldowns = Number(cdRes.changes || 0);
            trimmedDebugRows = this.trimSuccessDebugPayloads(opts.okDebugRetentionHours ?? 24);
            const snapCutoff = now - 30 * 86400_000;
            this.db.prepare('DELETE FROM account_credit_snapshots WHERE created_at < ?').run(snapCutoff);
            this.db.exec('PRAGMA optimize');
            this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        }
        catch {
            // ignore maintenance errors
        }
        return { trimmedDebugRows, prunedCooldowns };
    }
    vacuumDatabase(opts = {}) {
        const pageInfo = (tag) => {
            const pc = Number(this.db.prepare('PRAGMA page_count').get()?.page_count || 0);
            const ps = Number(this.db.prepare('PRAGMA page_size').get()?.page_size || 4096);
            return pc * ps;
        };
        const beforeBytes = pageInfo('before');
        const trimmedDebugRows = this.trimSuccessDebugPayloads(opts.okDebugRetentionHours ?? 24);
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        this.db.exec('VACUUM');
        this.db.exec('PRAGMA optimize');
        const afterBytes = pageInfo('after');
        return {
            ok: true,
            trimmedDebugRows,
            beforeBytes,
            afterBytes,
            reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
        };
    }
    listRequestLogs(channelId, limit = 100) {
        return this.queryRequestLogs({ channelId, limit }).items;
    }
    listActivityLogs(channelId, limit = 100) {
        return this.queryActivityLogs({ channelId, limit }).items;
    }
    getLatestActivitiesByChannel(channelId) {
        const rows = this.db
            .prepare(`SELECT l.id, l.account_id, l.account_name, l.activity_id, l.activity_name,
                l.success, l.already_completed, l.reward_summary, l.message,
                l.raw_detail_json, l.created_at
         FROM channel_activity_logs l
         INNER JOIN (
           SELECT account_id, activity_id, MAX(id) AS max_id
           FROM channel_activity_logs
           WHERE channel_id = ?
           GROUP BY account_id, activity_id
         ) latest ON latest.max_id = l.id
         ORDER BY l.created_at DESC`)
            .all(channelId);
        const { dayKey: todayKey } = beijingDateParts(Date.now());
        const result = {};
        for (const r of rows) {
            const aid = String(r.account_id || '');
            const actId = String(r.activity_id || '');
            if (!aid || !actId)
                continue;
            let rawDetail = null;
            if (typeof r.raw_detail_json === 'string' && r.raw_detail_json) {
                try {
                    rawDetail = JSON.parse(r.raw_detail_json);
                }
                catch {
                    rawDetail = null;
                }
            }
            const createdAt = Number(r.created_at || 0);
            if (!result[aid])
                result[aid] = {};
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
    listGlobalRequestLogs(limit = 60, channelId) {
        return this.queryRequestLogs({ channelId, limit }).items;
    }
    getGlobalReport() {
        const now = Date.now();
        const { dayKey: todayKey } = beijingDateParts(now);
        const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();
        const h24Cutoff = now - 24 * 3600_000;
        const d30Cutoff = now - 30 * 86400_000;

        const agg = this.db
            .prepare(`SELECT
          COUNT(*) as total_requests,
          SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as success_requests,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cached_tokens), 0) as cached_tokens,
          SUM(CASE WHEN status_code >= 200 AND status_code < 300 AND cached_tokens > 0 THEN 1 ELSE 0 END) as cached_requests,
          SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
          SUM(CASE WHEN attempts_count > 1 THEN 1 ELSE 0 END) as failover_requests,
          SUM(CASE WHEN attempts_count > 1 AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as failover_recovered,
          COALESCE(SUM(credits_cost), 0) as total_credits_cost,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
          COALESCE(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END), 0) as avg_ttft_ms,
          COALESCE(AVG(CASE WHEN output_tps IS NOT NULL THEN output_tps WHEN output_tokens > 0 AND latency_ms > 0 THEN output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs WHERE is_test = 0`)
            .get();

        const totalRequests = Number(agg?.total_requests ?? 0);
        const successRequests = Number(agg?.success_requests ?? 0);
        const totalInputTokens = Number(agg?.input_tokens ?? 0);
        const totalOutputTokens = Number(agg?.output_tokens ?? 0);
        const totalCachedTokens = Number(agg?.cached_tokens ?? 0);
        const totalUncachedInputTokens = Math.max(0, totalInputTokens - totalCachedTokens);
        const cachedRequests = Number(agg?.cached_requests ?? 0);
        const stickyHits = Number(agg?.sticky_hits ?? 0);
        const failoverRequests = Number(agg?.failover_requests ?? 0);
        const failoverRecovered = Number(agg?.failover_recovered ?? 0);
        const totalCreditsCost = Math.round(Number(agg?.total_credits_cost ?? 0) * 100) / 100;

        const todayByChannel = this.getTodayActivitySummaryByChannel(now);
        let todayActivityTotal = 0;
        let todayCheckinOkTotal = 0;
        for (const v of Object.values(todayByChannel)) {
            todayActivityTotal += v.totalCount;
            todayCheckinOkTotal += v.checkinOk;
        }
        const actToday = { total_cnt: todayActivityTotal, checkin_ok: todayCheckinOkTotal };

        // 24h fine-grained aggregation (combines channel_request_logs for full sticky/credit/failover visibility + rollup fallback)
        const hourRows = this.db
            .prepare(`SELECT hour_key,
                SUM(requests) as requests,
                SUM(success_requests) as success_requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens
         FROM channel_hourly_stats
         GROUP BY hour_key
         ORDER BY hour_key DESC
         LIMIT 48`)
            .all();
        const hourMap = new Map();
        for (const r of hourRows)
            hourMap.set(String(r.hour_key), r);

        const hourLogAgg = new Map();
        const recent24Logs = this.db
            .prepare(`SELECT created_at, status_code, input_tokens, output_tokens, cached_tokens, sticky_hit, credits_cost, attempts_count
                FROM channel_request_logs
                WHERE is_test = 0 AND created_at >= ?`)
            .all(h24Cutoff);
        for (const r of recent24Logs) {
            const { hourKey } = beijingDateParts(Number(r.created_at));
            let b = hourLogAgg.get(hourKey);
            if (!b) {
                b = { requests: 0, successRequests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, stickyHits: 0, creditsCost: 0, failovers: 0 };
                hourLogAgg.set(hourKey, b);
            }
            b.requests += 1;
            if (Number(r.status_code) >= 200 && Number(r.status_code) < 300)
                b.successRequests += 1;
            b.inputTokens += Number(r.input_tokens ?? 0);
            b.outputTokens += Number(r.output_tokens ?? 0);
            b.cachedTokens += Number(r.cached_tokens ?? 0);
            if (Number(r.sticky_hit) === 1)
                b.stickyHits += 1;
            if (Number(r.attempts_count ?? 1) > 1)
                b.failovers += 1;
            b.creditsCost += Number(r.credits_cost ?? 0);
        }

        const hourly24h = [];
        for (let i = 23; i >= 0; i--) {
            const { hourKey } = beijingDateParts(now - i * 3600_000);
            const logB = hourLogAgg.get(hourKey);
            const row = hourMap.get(hourKey);
            const reqs = logB ? logB.requests : Number(row?.requests ?? 0);
            const okReqs = logB ? logB.successRequests : Number(row?.success_requests ?? 0);
            const inTok = logB ? logB.inputTokens : Number(row?.input_tokens ?? 0);
            const outTok = logB ? logB.outputTokens : Number(row?.output_tokens ?? 0);
            const cacheTok = logB ? logB.cachedTokens : Number(row?.cached_tokens ?? 0);
            const uncachedTok = Math.max(0, inTok - cacheTok);
            const stHits = logB ? logB.stickyHits : 0;
            hourly24h.push({
                hourKey,
                requests: reqs,
                successRequests: okReqs,
                inputTokens: inTok,
                outputTokens: outTok,
                uncachedInputTokens: uncachedTok,
                totalTokens: inTok + outTok,
                cachedTokens: cacheTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: stHits,
                stickyHitRate: reqs > 0 ? stHits / reqs : 0,
                creditsCost: Math.round((logB ? logB.creditsCost : 0) * 100) / 100,
                failovers: logB ? logB.failovers : 0,
            });
        }

        // 30-day aggregation (merge daily_stats + log aggregates for creditsCost & stickyHits)
        const dayRows = this.db
            .prepare(`SELECT day_key,
                SUM(requests) as requests,
                SUM(success_requests) as success_requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens
         FROM channel_daily_stats
         GROUP BY day_key
         ORDER BY day_key DESC
         LIMIT 30`)
            .all();
        const dayMap = new Map();
        for (const r of dayRows)
            dayMap.set(String(r.day_key), r);

        const dayLogAgg = new Map();
        const recent30Logs = this.db
            .prepare(`SELECT created_at, sticky_hit, credits_cost
                FROM channel_request_logs
                WHERE is_test = 0 AND created_at >= ?`)
            .all(d30Cutoff);
        for (const r of recent30Logs) {
            const { dayKey } = beijingDateParts(Number(r.created_at));
            let b = dayLogAgg.get(dayKey);
            if (!b) {
                b = { stickyHits: 0, creditsCost: 0 };
                dayLogAgg.set(dayKey, b);
            }
            if (Number(r.sticky_hit) === 1)
                b.stickyHits += 1;
            b.creditsCost += Number(r.credits_cost ?? 0);
        }

        const daily30d = [];
        for (let i = 29; i >= 0; i--) {
            const { dayKey } = beijingDateParts(now - i * 86400_000);
            const row = dayMap.get(dayKey);
            const logB = dayLogAgg.get(dayKey);
            const inTok = Number(row?.input_tokens ?? 0);
            const outTok = Number(row?.output_tokens ?? 0);
            const cacheTok = Number(row?.cached_tokens ?? 0);
            daily30d.push({
                dayKey,
                requests: Number(row?.requests ?? 0),
                successRequests: Number(row?.success_requests ?? 0),
                inputTokens: inTok,
                outputTokens: outTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                cachedTokens: cacheTok,
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: logB ? logB.stickyHits : 0,
                creditsCost: Math.round((logB ? logB.creditsCost : 0) * 100) / 100,
            });
        }

        const perChannelRows = this.db
            .prepare(`SELECT channel_id,
                COUNT(*) as requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as err_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
                SUM(CASE WHEN attempts_count > 1 THEN 1 ELSE 0 END) as failover_cnt,
                COALESCE(SUM(credits_cost), 0) as credits_cost,
                COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
                COALESCE(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END), 0) as avg_ttft_ms,
                COALESCE(AVG(CASE WHEN output_tps IS NOT NULL THEN output_tps WHEN output_tokens > 0 AND latency_ms > 0 THEN output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY channel_id`)
            .all();

        const perChannelMap = {};
        for (const r of perChannelRows) {
            const reqs = Number(r.requests ?? 0);
            const inTok = Number(r.input_tokens ?? 0);
            const outTok = Number(r.output_tokens ?? 0);
            const cacheTok = Number(r.cached_tokens ?? 0);
            const stHits = Number(r.sticky_hits ?? 0);
            perChannelMap[String(r.channel_id)] = {
                requests: reqs,
                successRequests: Number(r.ok_cnt ?? 0),
                errorRequests: Number(r.err_cnt ?? 0),
                successRate: reqs > 0 ? Number(r.ok_cnt ?? 0) / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                cachedTokens: cacheTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: stHits,
                stickyHitRate: reqs > 0 ? stHits / reqs : 0,
                failoverCount: Number(r.failover_cnt ?? 0),
                creditsCost: Math.round(Number(r.credits_cost ?? 0) * 100) / 100,
                avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(r.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(r.avg_output_tps ?? 0) * 10) / 10,
            };
        }

        const byApiKeyRows = this.db
            .prepare(`SELECT COALESCE(api_key_name, '公开 / 环境变量密钥') as key_name,
                COUNT(*) as requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
                COALESCE(SUM(credits_cost), 0) as credits_cost,
                MAX(created_at) as last_used_at
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY COALESCE(api_key_name, '公开 / 环境变量密钥')
         ORDER BY (input_tokens + output_tokens) DESC, requests DESC
         LIMIT 20`)
            .all();

        // Model capabilities map for credits tags
        const modelMetaRows = this.db
            .prepare('SELECT channel_id, model_id, upstream_id, display_name, capabilities_json FROM channel_models')
            .all();
        const modelMetaMap = new Map();
        for (const mr of modelMetaRows) {
            const caps = safeJsonParse(mr.capabilities_json, {});
            const cid = String(mr.channel_id);
            const info = {
                displayName: String(mr.display_name || mr.model_id),
                creditsTag: caps?.credits != null ? String(caps.credits).trim() : '',
                creditMultiplier: parseCreditMultiplier(caps?.credits),
            };
            modelMetaMap.set(`${cid}::${String(mr.model_id).toLowerCase()}`, info);
            if (mr.upstream_id)
                modelMetaMap.set(`${cid}::${String(mr.upstream_id).toLowerCase()}`, info);
        }

        const byModelRows = this.db
            .prepare(`SELECT channel_id, model, COALESCE(upstream_model, model) as upstream_model,
                COUNT(*) as requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
                COALESCE(SUM(credits_cost), 0) as credits_cost,
                COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
                COALESCE(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END), 0) as avg_ttft_ms,
                COALESCE(AVG(CASE WHEN output_tps IS NOT NULL THEN output_tps WHEN output_tokens > 0 AND latency_ms > 0 THEN output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY channel_id, model, COALESCE(upstream_model, model)
         ORDER BY credits_cost DESC, (input_tokens + output_tokens) DESC, requests DESC
         LIMIT 40`)
            .all();

        const byModel = byModelRows.map((r) => {
            const cid = String(r.channel_id);
            const reqs = Number(r.requests ?? 0);
            const inTok = Number(r.input_tokens ?? 0);
            const outTok = Number(r.output_tokens ?? 0);
            const cacheTok = Number(r.cached_tokens ?? 0);
            const stHits = Number(r.sticky_hits ?? 0);
            const meta = modelMetaMap.get(`${cid}::${String(r.upstream_model).toLowerCase()}`) ||
                modelMetaMap.get(`${cid}::${String(r.model).toLowerCase()}`);
            return {
                channelId: cid,
                model: String(r.model),
                upstreamModel: String(r.upstream_model),
                requests: reqs,
                successRate: reqs > 0 ? Number(r.ok_cnt ?? 0) / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                cachedTokens: cacheTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: stHits,
                stickyHitRate: reqs > 0 ? stHits / reqs : 0,
                avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(r.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(r.avg_output_tps ?? 0) * 10) / 10,
                creditsTag: meta?.creditsTag || '',
                creditMultiplier: meta?.creditMultiplier ?? null,
                creditsCost: Math.round(Number(r.credits_cost ?? 0) * 100) / 100,
            };
        });

        // Per-account consumption + real quota status
        const accStatsRows = this.db
            .prepare(`SELECT account_id,
                COUNT(*) as requests,
                SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as requests_24h,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                COALESCE(SUM(input_tokens), 0) as input_tokens,
                COALESCE(SUM(output_tokens), 0) as output_tokens,
                COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
                COALESCE(SUM(credits_cost), 0) as credits_cost,
                COALESCE(SUM(CASE WHEN created_at >= ? THEN credits_cost ELSE 0 END), 0) as credits_cost_24h,
                MAX(created_at) as last_used_at
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY account_id`)
            .all(h24Cutoff, h24Cutoff);
        const accStatsMap = new Map();
        for (const r of accStatsRows)
            accStatsMap.set(String(r.account_id), r);

        const allAccounts = this.db
            .prepare('SELECT id, channel_id, name, enabled, remain_credits, nearest_expiry_at, quota_detail_json, last_error FROM channel_accounts ORDER BY channel_id ASC, priority ASC, created_at ASC')
            .all();
        let totalRemainCredits = 0;
        let totalUsedCredits = 0;
        let expiringCredits24h = 0;
        let expiringCredits7d = 0;
        let probedAccountCount = 0;
        let enabledAccountCount = 0;
        const win24h = now + 24 * 3600_000;
        const win7d = now + 7 * 86400_000;

        const byAccount = allAccounts.map((a) => {
            const aid = String(a.id);
            const qd = safeJsonParse(a.quota_detail_json, null);
            const enabled = Number(a.enabled) === 1;
            if (enabled)
                enabledAccountCount++;
            const remain = a.remain_credits != null && Number.isFinite(Number(a.remain_credits))
                ? Number(a.remain_credits)
                : (qd?.remain != null && Number.isFinite(Number(qd.remain)) ? Number(qd.remain) : null);
            const used = qd?.used != null && Number.isFinite(Number(qd.used)) ? Number(qd.used) : null;
            const total = qd?.total != null && Number.isFinite(Number(qd.total)) ? Number(qd.total) : null;
            const unlimited = Boolean(qd?.unlimited);
            const expiringRemain = qd?.expiringRemain != null ? Number(qd.expiringRemain) : 0;
            const nearestExp = a.nearest_expiry_at != null ? Number(a.nearest_expiry_at) : (qd?.nearestExpiryAt != null ? Number(qd.nearestExpiryAt) : null);
            if (remain !== null) {
                probedAccountCount++;
                totalRemainCredits += remain;
            }
            if (used !== null)
                totalUsedCredits += used;
            if (Array.isArray(qd?.packages) && qd.packages.length > 0) {
                for (const pkg of qd.packages) {
                    const exp = Number(pkg?.expiresAt || 0);
                    const rem = Number(pkg?.remain || 0);
                    if (exp > now && rem > 0) {
                        if (exp <= win24h)
                            expiringCredits24h += rem;
                        if (exp <= win7d)
                            expiringCredits7d += rem;
                    }
                }
            }
            else if (nearestExp && nearestExp > now && expiringRemain > 0) {
                if (nearestExp <= win24h)
                    expiringCredits24h += expiringRemain;
                if (nearestExp <= win7d)
                    expiringCredits7d += expiringRemain;
            }
            const st = accStatsMap.get(aid);
            const reqs = Number(st?.requests ?? 0);
            const inTok = Number(st?.input_tokens ?? 0);
            const outTok = Number(st?.output_tokens ?? 0);
            const cacheTok = Number(st?.cached_tokens ?? 0);
            return {
                accountId: aid,
                channelId: String(a.channel_id),
                accountName: String(a.name),
                enabled,
                remainCredits: remain,
                usedCredits: used,
                totalCredits: total,
                unlimited,
                planName: qd?.planName ? String(qd.planName) : null,
                expiringRemain,
                nearestExpiryAt: nearestExp,
                quotaUpdatedAt: qd?.updatedAt ? Number(qd.updatedAt) : null,
                lastError: a.last_error ? String(a.last_error) : null,
                requests: reqs,
                requests24h: Number(st?.requests_24h ?? 0),
                successRate: reqs > 0 ? Number(st?.ok_cnt ?? 0) / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                cachedTokens: cacheTok,
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: Number(st?.sticky_hits ?? 0),
                creditsCost: Math.round(Number(st?.credits_cost ?? 0) * 100) / 100,
                creditsCost24h: Math.round(Number(st?.credits_cost_24h ?? 0) * 100) / 100,
                lastUsedAt: st?.last_used_at != null ? Number(st.last_used_at) : null,
            };
        });

        const topErrors = this.db
            .prepare(`SELECT channel_id, model, status_code,
                SUBSTR(COALESCE(error_msg, ''), 1, 160) as error_sample,
                COUNT(*) as cnt,
                MAX(created_at) as last_at
         FROM channel_request_logs
         WHERE is_test = 0 AND (status_code < 200 OR status_code >= 300)
         GROUP BY channel_id, model, status_code, SUBSTR(COALESCE(error_msg, ''), 1, 160)
         ORDER BY cnt DESC, last_at DESC
         LIMIT 12`)
            .all()
            .map((r) => ({
            channelId: String(r.channel_id),
            model: String(r.model),
            statusCode: Number(r.status_code),
            errorSample: String(r.error_sample || `HTTP ${r.status_code}`),
            count: Number(r.cnt ?? 0),
            lastAt: Number(r.last_at ?? 0),
        }));

        return {
            overview: {
                totalRequests,
                successRequests,
                successRate: totalRequests > 0 ? successRequests / totalRequests : 1,
                totalInputTokens,
                totalOutputTokens,
                totalCachedTokens,
                totalUncachedInputTokens,
                totalTokens: totalInputTokens + totalOutputTokens,
                cacheHitRate: totalInputTokens > 0 ? Math.min(1, totalCachedTokens / totalInputTokens) : 0,
                cachedRequests,
                cacheRequestHitRate: successRequests > 0 ? cachedRequests / successRequests : 0,
                stickyHits,
                stickyHitRate: totalRequests > 0 ? stickyHits / totalRequests : 0,
                failoverRequests,
                failoverRecovered,
                totalCreditsCost,
                totalRemainCredits: Math.round(totalRemainCredits * 100) / 100,
                totalUsedCredits: Math.round(totalUsedCredits * 100) / 100,
                expiringCredits24h: Math.round(expiringCredits24h * 100) / 100,
                expiringCredits7d: Math.round(expiringCredits7d * 100) / 100,
                probedAccountCount,
                totalAccountCount: allAccounts.length,
                enabledAccountCount,
                avgLatencyMs: Math.round(Number(agg?.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(agg?.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(agg?.avg_output_tps ?? 0) * 10) / 10,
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
                const stHits = Number(r.sticky_hits ?? 0);
                return {
                    keyName: String(r.key_name),
                    requests: reqs,
                    successRate: reqs > 0 ? Number(r.ok_cnt ?? 0) / reqs : 1,
                    inputTokens: inTok,
                    outputTokens: outTok,
                    uncachedInputTokens: Math.max(0, inTok - cacheTok),
                    totalTokens: inTok + outTok,
                    cachedTokens: cacheTok,
                    cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                    stickyHits: stHits,
                    stickyHitRate: reqs > 0 ? stHits / reqs : 0,
                    creditsCost: Math.round(Number(r.credits_cost ?? 0) * 100) / 100,
                    lastUsedAt: r.last_used_at != null ? Number(r.last_used_at) : null,
                };
            }),
            byModel,
            byAccount,
            failoverSummary: {
                totalFailovers: failoverRequests,
                recoveredFailovers: failoverRecovered,
                failedRequests: Math.max(0, totalRequests - successRequests),
                topErrors,
            },
            todayByChannel,
        };
    }
    getTodayActivitySummaryByChannel(now = Date.now()) {
        const { dayKey: todayKey } = beijingDateParts(now);
        const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();
        const rows = this.db
            .prepare(`SELECT channel_id,
                COUNT(*) as total_cnt,
                SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) as ok_cnt,
                SUM(CASE WHEN success = 1 AND (activity_id LIKE '%checkin%' OR activity_id = 'report_activation') THEN 1 ELSE 0 END) as checkin_ok,
                SUM(CASE WHEN success = 0 AND (activity_id LIKE '%checkin%' OR activity_id = 'report_activation') THEN 1 ELSE 0 END) as checkin_fail,
                MAX(created_at) as last_run_at
         FROM channel_activity_logs
         WHERE created_at >= ?
         GROUP BY channel_id`)
            .all(todayStartMs);
        const out = {};
        for (const r of rows) {
            out[String(r.channel_id)] = {
                totalCount: Number(r.total_cnt ?? 0),
                successCount: Number(r.ok_cnt ?? 0),
                checkinOk: Number(r.checkin_ok ?? 0),
                checkinFail: Number(r.checkin_fail ?? 0),
                lastRunAt: r.last_run_at != null ? Number(r.last_run_at) : null,
            };
        }
        return out;
    }
    getCreditSnapshots({ days = 14, channelId } = {}) {
        const now = Date.now();
        const safeDays = Math.min(90, Math.max(1, Math.round(Number(days || 14))));
        const cutoff = now - safeDays * 86400_000;
        const clauses = ['s.created_at >= ?'];
        const params = [cutoff];
        if (channelId) {
            clauses.push('s.channel_id = ?');
            params.push(channelId);
        }
        const rows = this.db
            .prepare(`SELECT s.channel_id, s.account_id, COALESCE(a.name, s.account_id) AS account_name,
                s.remain_credits, s.used_credits, s.created_at
         FROM account_credit_snapshots s
         LEFT JOIN channel_accounts a ON a.id = s.account_id AND a.channel_id = s.channel_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY s.created_at ASC, s.id ASC`)
            .all(...params);

        // Daily snapshots with carryover of latest known balance per account across probed days
        const daySet = new Set();
        const perAccountDay = new Map();
        for (const r of rows) {
            const { dayKey } = beijingDateParts(Number(r.created_at));
            daySet.add(dayKey);
            const aid = String(r.account_id);
            let m = perAccountDay.get(aid);
            if (!m) {
                m = { channelId: String(r.channel_id), days: new Map() };
                perAccountDay.set(aid, m);
            }
            m.days.set(dayKey, {
                remainCredits: r.remain_credits != null ? Number(r.remain_credits) : null,
                usedCredits: r.used_credits != null ? Number(r.used_credits) : null,
            });
        }
        const sortedDays = Array.from(daySet).sort();
        const carryRemain = new Map();
        const carryUsed = new Map();
        const dailySeries = sortedDays.map((dayKey) => {
            const byChannel = {};
            let totalRemainCredits = 0;
            let totalUsedCredits = 0;
            for (const [aid, info] of perAccountDay.entries()) {
                const snap = info.days.get(dayKey);
                if (snap) {
                    if (snap.remainCredits != null)
                        carryRemain.set(aid, snap.remainCredits);
                    if (snap.usedCredits != null)
                        carryUsed.set(aid, snap.usedCredits);
                }
                if (carryRemain.has(aid)) {
                    const rem = Number(carryRemain.get(aid) || 0);
                    totalRemainCredits += rem;
                    byChannel[info.channelId] = (byChannel[info.channelId] || 0) + rem;
                }
                if (carryUsed.has(aid)) {
                    totalUsedCredits += Number(carryUsed.get(aid) || 0);
                }
            }
            for (const cid of Object.keys(byChannel)) {
                byChannel[cid] = Math.round(byChannel[cid] * 100) / 100;
            }
            return {
                dayKey,
                totalRemainCredits: Math.round(totalRemainCredits * 100) / 100,
                totalUsedCredits: Math.round(totalUsedCredits * 100) / 100,
                byChannel,
            };
        });

        // Fine-grained timeline across snapshot sweeps (great for intraday visibility too)
        const latestAcc = new Map();
        const accChannel = new Map();
        const timelineSeries = [];
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const ts = Number(r.created_at);
            const aid = String(r.account_id);
            accChannel.set(aid, String(r.channel_id));
            if (r.remain_credits != null && Number.isFinite(Number(r.remain_credits))) {
                latestAcc.set(aid, Number(r.remain_credits));
            }
            const nextTs = i + 1 < rows.length ? Number(rows[i + 1].created_at) : Infinity;
            // Coalesce burst snapshots recorded within 120s into one combined sweep point
            if (nextTs - ts > 120_000) {
                const byChannel = {};
                let totalRemainCredits = 0;
                for (const [idKey, rem] of latestAcc.entries()) {
                    const cid = accChannel.get(idKey) || 'unknown';
                    totalRemainCredits += rem;
                    byChannel[cid] = (byChannel[cid] || 0) + rem;
                }
                for (const cid of Object.keys(byChannel)) {
                    byChannel[cid] = Math.round(byChannel[cid] * 100) / 100;
                }
                const bj = new Date(ts + 8 * 3600_000);
                const label = `${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}`;
                timelineSeries.push({
                    ts,
                    label,
                    totalRemainCredits: Math.round(totalRemainCredits * 100) / 100,
                    byChannel,
                });
            }
        }
        return {
            days: safeDays,
            totalPoints: rows.length,
            dailySeries,
            timelineSeries: timelineSeries.slice(-60),
        };
    }
    getChannelReport(channelId) {
        const now = Date.now();
        const { dayKey: todayKey } = beijingDateParts(now);
        const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();
        const agg = this.db
            .prepare(`SELECT
          COUNT(*) as total_requests,
          SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as success_requests,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cached_tokens), 0) as cached_tokens,
          SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) as sticky_hits,
          SUM(CASE WHEN attempts_count > 1 THEN 1 ELSE 0 END) as failover_requests,
          COALESCE(SUM(credits_cost), 0) as credits_cost,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
          COALESCE(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END), 0) as avg_ttft_ms,
          COALESCE(AVG(CASE WHEN output_tps IS NOT NULL THEN output_tps WHEN output_tokens > 0 AND latency_ms > 0 THEN output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs WHERE channel_id = ? AND is_test = 0`)
            .get(channelId);
        const totalRequests = Number(agg?.total_requests ?? 0);
        const successRequests = Number(agg?.success_requests ?? 0);
        const totalInputTokens = Number(agg?.input_tokens ?? 0);
        const totalOutputTokens = Number(agg?.output_tokens ?? 0);
        const totalCachedTokens = Number(agg?.cached_tokens ?? 0);
        const actToday = this.db
            .prepare(`SELECT
          COUNT(*) as total_cnt,
          SUM(CASE WHEN success = 1 AND (activity_id LIKE '%checkin%' OR activity_id = 'report_activation') THEN 1 ELSE 0 END) as checkin_ok
         FROM channel_activity_logs
         WHERE channel_id = ? AND created_at >= ?`)
            .get(channelId, todayStartMs);
        // Build continuous 24h series in Beijing time
        const hourMap = new Map();
        const hourRows = this.db
            .prepare('SELECT * FROM channel_hourly_stats WHERE channel_id = ? ORDER BY hour_key DESC LIMIT 48')
            .all(channelId);
        for (const r of hourRows) {
            hourMap.set(String(r.hour_key), r);
        }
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
        // 30-day bar chart & 365-day heatmap
        const dayRows = this.db
            .prepare('SELECT * FROM channel_daily_stats WHERE channel_id = ? ORDER BY day_key DESC LIMIT 365')
            .all(channelId);
        const dayMap = new Map();
        for (const r of dayRows) {
            dayMap.set(String(r.day_key), r);
        }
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
        const heatmap365d = dayRows
            .map((r) => ({
            dayKey: String(r.day_key),
            requests: Number(r.requests ?? 0),
            totalTokens: Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0),
        }))
            .reverse();
        const topAccountRows = this.db
            .prepare(`SELECT
          l.account_id,
          COALESCE(a.name, l.account_id) as account_name,
          COUNT(*) as requests,
          SUM(CASE WHEN l.status_code >= 200 AND l.status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
          COALESCE(SUM(l.input_tokens + l.output_tokens), 0) as total_tokens,
          COALESCE(SUM(l.credits_cost), 0) as credits_cost,
          COALESCE(AVG(l.latency_ms), 0) as avg_latency_ms,
          COALESCE(AVG(CASE WHEN l.ttft_ms IS NOT NULL THEN l.ttft_ms END), 0) as avg_ttft_ms,
          COALESCE(AVG(CASE WHEN l.output_tps IS NOT NULL THEN l.output_tps WHEN l.output_tokens > 0 AND l.latency_ms > 0 THEN l.output_tokens / ((CASE WHEN l.ttft_ms IS NOT NULL AND l.latency_ms > l.ttft_ms + 20 THEN l.latency_ms - l.ttft_ms ELSE l.latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs l
         LEFT JOIN channel_accounts a ON a.id = l.account_id AND a.channel_id = l.channel_id
         WHERE l.channel_id = ? AND l.is_test = 0
         GROUP BY l.account_id
         ORDER BY total_tokens DESC, requests DESC
         LIMIT 15`)
            .all(channelId);
        const topModelRows = this.db
            .prepare(`SELECT
          model,
          COUNT(*) as requests,
          COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens,
          COALESCE(SUM(credits_cost), 0) as credits_cost,
          COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
          COALESCE(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END), 0) as avg_ttft_ms,
          COALESCE(AVG(CASE WHEN output_tps IS NOT NULL THEN output_tps WHEN output_tokens > 0 AND latency_ms > 0 THEN output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0) END), 0) as avg_output_tps
         FROM channel_request_logs
         WHERE channel_id = ? AND is_test = 0
         GROUP BY model
         ORDER BY total_tokens DESC, requests DESC
         LIMIT 15`)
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
                stickyHits: Number(agg?.sticky_hits ?? 0),
                stickyHitRate: totalRequests > 0 ? Number(agg?.sticky_hits ?? 0) / totalRequests : 0,
                failoverRequests: Number(agg?.failover_requests ?? 0),
                totalCreditsCost: Math.round(Number(agg?.credits_cost ?? 0) * 100) / 100,
                avgLatencyMs: Math.round(Number(agg?.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(agg?.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(agg?.avg_output_tps ?? 0) * 10) / 10,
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
                creditsCost: Math.round(Number(r.credits_cost ?? 0) * 100) / 100,
                avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(r.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(r.avg_output_tps ?? 0) * 10) / 10,
            })),
            topModels: topModelRows.map((r) => ({
                model: String(r.model),
                requests: Number(r.requests ?? 0),
                totalTokens: Number(r.total_tokens ?? 0),
                creditsCost: Math.round(Number(r.credits_cost ?? 0) * 100) / 100,
                avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
                avgTtftMs: Math.round(Number(r.avg_ttft_ms ?? 0)),
                avgOutputTps: Math.round(Number(r.avg_output_tps ?? 0) * 10) / 10,
            })),
        };
    }
}
