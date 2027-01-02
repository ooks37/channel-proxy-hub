import fs from 'node:fs';
import { isSkippedActivity } from '../../core/scheduler/activity-catalog.js';
import path from 'node:path';
import { computeCreditTokenRatios, deleteRatioOverride, getBillingProfile, saveRatioOverride } from './credit-token-ratios.js';
import { CHANNEL_IDS } from '../../types/channel.js';
import { assertBackupHeadroom, runOnlineSqliteBackup } from '../../core/system/sqlite-backup.js';
const ACTIVE_CHANNEL_SET = new Set(CHANNEL_IDS);
export function computeOutputTps(outputTokens, latencyMs, ttftMs) {
    const out = Number(outputTokens || 0);
    const lat = Number(latencyMs || 0);
    if (!Number.isFinite(out) || out <= 0 || !Number.isFinite(lat) || lat <= 0)
        return null;
    const ttft = ttftMs != null && Number.isFinite(Number(ttftMs)) ? Number(ttftMs) : null;
    let decodeMs = lat;
    if (ttft != null && lat > ttft + 20) {
        const rawDecodeMs = lat - ttft;
        const rawTps = out / (rawDecodeMs / 1000);
        // Guard against hidden pre-TTFT reasoning bursts producing bogus 2000-4000+ t/s readings
        decodeMs = (rawDecodeMs < 250 && rawTps > 600) ? lat : rawDecodeMs;
    }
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
    if (/^(free|免费|限免|0|0\.0+|x0(\.0+)?|0(\.0+)?x)$/.test(s) || s.includes('免费') || s.includes('限免'))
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

function beijingPeriodBounds(now = Date.now(), targetMonthKey) {
    const bj = new Date(now + 8 * 3600_000);
    const y = bj.getUTCFullYear();
    const m = bj.getUTCMonth() + 1;
    const d = bj.getUTCDate();
    const h = bj.getUTCHours();
    const dow = bj.getUTCDay();
    const pad2 = (n) => String(n).padStart(2, '0');
    const todayKey = `${y}-${pad2(m)}-${pad2(d)}`;
    const todayStartMs = Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3600_000;
    const tomorrowStartMs = todayStartMs + 86400_000;
    const yesterdayStartMs = todayStartMs - 86400_000;
    const yesterdayKey = beijingDateParts(yesterdayStartMs).dayKey;
    const daysSinceMon = (dow + 6) % 7;
    const weekStartMs = todayStartMs - daysSinceMon * 86400_000;
    const weekStartDayKey = beijingDateParts(weekStartMs).dayKey;
    const prevWeekStartMs = weekStartMs - 7 * 86400_000;
    const last7dStartMs = todayStartMs - 6 * 86400_000;
    const prev7dStartMs = todayStartMs - 13 * 86400_000;
    const monthKey = `${y}-${pad2(m)}`;
    const monthStartMs = Date.UTC(y, m - 1, 1, 0, 0, 0) - 8 * 3600_000;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const prevMDate = new Date(Date.UTC(y, m - 2, 1));
    const py = prevMDate.getUTCFullYear();
    const pm = prevMDate.getUTCMonth() + 1;
    const prevMonthKey = `${py}-${pad2(pm)}`;
    const prevMonthStartMs = Date.UTC(py, pm - 1, 1, 0, 0, 0) - 8 * 3600_000;
    const prevMonthDays = new Date(Date.UTC(py, pm, 0)).getUTCDate();
    const prevMonthSameDayEndMs = prevMonthStartMs + Math.min(d, prevMonthDays) * 86400_000;
    let activeMonthKey = monthKey;
    let activeMonthYear = y;
    let activeMonthNum = m;
    if (typeof targetMonthKey === 'string' && /^\d{4}-\d{2}$/.test(targetMonthKey.trim())) {
        const [ty, tm] = targetMonthKey.trim().split('-').map(Number);
        if (ty >= 2020 && ty <= 2100 && tm >= 1 && tm <= 12) {
            activeMonthKey = `${ty}-${pad2(tm)}`;
            activeMonthYear = ty;
            activeMonthNum = tm;
        }
    }
    const activeMonthDays = new Date(Date.UTC(activeMonthYear, activeMonthNum, 0)).getUTCDate();
    const activeMonthStartMs = Date.UTC(activeMonthYear, activeMonthNum - 1, 1, 0, 0, 0) - 8 * 3600_000;
    const activeMonthEndMs = activeMonthStartMs + activeMonthDays * 86400_000;
    return {
        y, m, d, h,
        todayKey, yesterdayKey, weekStartDayKey, monthKey, prevMonthKey,
        todayStartMs, tomorrowStartMs, yesterdayStartMs,
        weekStartMs, prevWeekStartMs,
        last7dStartMs, prev7dStartMs,
        monthStartMs, daysInMonth, daysElapsedInMonth: d,
        prevMonthStartMs, prevMonthDays, prevMonthSameDayEndMs,
        activeMonthKey, activeMonthYear, activeMonthNum, activeMonthDays, activeMonthStartMs, activeMonthEndMs,
    };
}

function finalizePeriodSummary(row) {
    const reqs = Number(row?.total_requests ?? row?.requests ?? 0);
    const okReqs = Number(row?.success_requests ?? 0);
    const errReqs = Math.max(0, reqs - okReqs);
    const inTok = Number(row?.input_tokens ?? 0);
    const outTok = Number(row?.output_tokens ?? 0);
    const cacheTok = Number(row?.cached_tokens ?? 0);
    const uncachedTok = Math.max(0, inTok - cacheTok);
    const cachedReqs = Number(row?.cached_requests ?? 0);
    const stHits = Number(row?.sticky_hits ?? 0);
    const foReqs = Number(row?.failover_requests ?? 0);
    const foRec = Number(row?.failover_recovered ?? 0);
    return {
        requests: reqs,
        successRequests: okReqs,
        errorRequests: errReqs,
        successRate: reqs > 0 ? okReqs / reqs : 1,
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: cacheTok,
        uncachedInputTokens: uncachedTok,
        totalTokens: inTok + outTok,
        cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
        cachedRequests: cachedReqs,
        cacheRequestHitRate: okReqs > 0 ? cachedReqs / okReqs : 0,
        stickyHits: stHits,
        stickyHitRate: reqs > 0 ? stHits / reqs : 0,
        failoverRequests: foReqs,
        failoverRecovered: foRec,
        creditsCost: Math.round(Number(row?.total_credits_cost ?? row?.credits_cost ?? 0) * 100) / 100,
        avgLatencyMs: Math.round(Number(row?.avg_latency_ms ?? 0)),
        avgTtftMs: Math.round(Number(row?.avg_ttft_ms ?? 0)),
        avgOutputTps: Math.round(Number(row?.avg_output_tps ?? 0) * 10) / 10,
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

const REPORT_CACHE_TTL_MS = 8_000;
const REPORT_CACHE_MAX = 32;
export class StatsRepo {
    db;
    requestLogsEpoch = 0;
    reportCache = new Map();
    constructor(db) {
        this.db = db;
    }
    invalidateReportCache() {
        this.requestLogsEpoch++;
        if (this.reportCache.size > 0)
            this.reportCache.clear();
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
        const cleanErrorMsg = entry.errorMsg
            ? String(entry.errorMsg).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280)
            : entry.errorMsg;
        const canCoalesceBlocked = isTest === 0 && entry.accountId === 'router-blocked' && (entry.statusCode === 429 || entry.statusCode === 503);
        const txRes = this.db.transaction(() => {
            let coalesced = false;
            if (canCoalesceBlocked) {
                const prevRow = this.db
                    .prepare(`SELECT id FROM channel_request_logs
                              WHERE channel_id = ? AND account_id = 'router-blocked' AND model = ? AND status_code = ? AND is_test = 0 AND created_at >= ?
                              ORDER BY id DESC LIMIT 1`)
                    .get(entry.channelId, entry.model, entry.statusCode, now - 30_000);
                if (prevRow && prevRow.id) {
                    this.db
                        .prepare(`UPDATE channel_request_logs
                                  SET attempts_count = COALESCE(attempts_count, 1) + 1,
                                      created_at = ?,
                                      latency_ms = ?,
                                      error_msg = ?
                                  WHERE id = ?`)
                        .run(now, entry.latencyMs, cleanErrorMsg, prevRow.id);
                    coalesced = true;
                }
            }
            if (!coalesced) {
                this.db
                    .prepare(`INSERT INTO channel_request_logs
           (channel_id, account_id, proxy_id, proxy_label, model, upstream_model, route_source,
            status_code, input_tokens, output_tokens, cached_tokens, latency_ms,
            ttft_ms, output_tps, api_key_id, api_key_name, is_test, trace_json,
            disguise_report, error_msg, debug_req_json, debug_res_json,
            sticky_hit, credits_cost, credit_multiplier, attempts_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                    .run(entry.channelId, entry.accountId, entry.proxyId, entry.proxyLabel ?? null, entry.model, entry.upstreamModel ?? null, entry.routeSource ?? 'channel', entry.statusCode, entry.inputTokens, entry.outputTokens, entry.cachedTokens, entry.latencyMs, entry.ttftMs ?? null, outputTps, entry.apiKeyId ?? null, entry.apiKeyName ?? null, isTest, entry.trace && entry.trace.length ? JSON.stringify(entry.trace) : null, entry.disguiseReport, cleanErrorMsg, entry.debugReqJson ?? null, entry.debugResJson ?? null, stickyHit, creditsCost, creditMultiplier, attemptsCount, now);
            }
            // Exclude interactive Playground/model-tester runs from production billing/analytics rollups
            if (isTest === 0) {
                const errFlag = ok ? 0 : 1;
                this.db
                    .prepare(`INSERT INTO channel_hourly_stats
             (channel_id, hour_key, requests, success_requests, error_requests, input_tokens, output_tokens, cached_tokens, total_latency_ms, credits_cost)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(channel_id, hour_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               error_requests = error_requests + excluded.error_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens,
               total_latency_ms = total_latency_ms + excluded.total_latency_ms,
               credits_cost = ROUND(credits_cost + excluded.credits_cost, 4)`)
                    .run(entry.channelId, hourKey, ok, errFlag, entry.inputTokens, entry.outputTokens, entry.cachedTokens, entry.latencyMs, creditsCost);
                this.db
                    .prepare(`INSERT INTO channel_daily_stats
             (channel_id, day_key, requests, success_requests, error_requests, input_tokens, output_tokens, cached_tokens, total_latency_ms, credits_cost)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(channel_id, day_key) DO UPDATE SET
               requests = requests + 1,
               success_requests = success_requests + excluded.success_requests,
               error_requests = error_requests + excluded.error_requests,
               input_tokens = input_tokens + excluded.input_tokens,
               output_tokens = output_tokens + excluded.output_tokens,
               cached_tokens = cached_tokens + excluded.cached_tokens,
               total_latency_ms = total_latency_ms + excluded.total_latency_ms,
               credits_cost = ROUND(credits_cost + excluded.credits_cost, 4)`)
                    .run(entry.channelId, dayKey, ok, errFlag, entry.inputTokens, entry.outputTokens, entry.cachedTokens, entry.latencyMs, creditsCost);
            }
        });
        if (typeof txRes === 'function')
            txRes();
        this.invalidateReportCache();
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
        let cleanMsg = String(entry.message ?? '');
        if (typeof cleanMsg === 'string' && /<(?:!doctype|html|head|body|title|center)\b/i.test(cleanMsg)) {
            const titleMatch = cleanMsg.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
            const prefixMatch = cleanMsg.match(/^(.*?HTTP\s+\d{3})[\s:：-]*/i);
            const summary = (titleMatch?.[1] || '上游网关返回 HTML 错误页').replace(/\s+/g, ' ').trim();
            cleanMsg = prefixMatch ? `${prefixMatch[1]}: ${summary}` : summary;
        }
        this.db
            .prepare(`INSERT INTO channel_activity_logs
         (channel_id, account_id, account_name, proxy_id, proxy_url, activity_id, activity_name,
          success, already_completed, reward_summary, message, raw_detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(entry.channelId, entry.accountId, entry.accountName ?? '', entry.proxyId, entry.proxyUrl ?? null, entry.activityId, entry.activityName, entry.success ? 1 : 0, entry.alreadyCompleted ? 1 : 0, entry.rewardSummary ?? null, cleanMsg, entry.rawDetail ? JSON.stringify(entry.rawDetail) : null, now);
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
            clauses.push("(COALESCE(l.account_id, '') != 'router-blocked' AND (l.attempts_count > 1 OR l.trace_json LIKE '%\"attempt\":2%'))");
        }
        if (filters.excludeBlocked429) {
            clauses.push("NOT (l.account_id = 'router-blocked' AND l.status_code IN (429, 503))");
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
    getApiKeyStats24h(now = Date.now()) {
        const since = now - 24 * 3600_000;
        const rows = this.db
            .prepare(`SELECT api_key_id,
                COUNT(*) AS requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) AS ok_requests,
                SUM(CASE WHEN status_code = 429 THEN 1 ELSE 0 END) AS r429_requests,
                COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits_cost), 0) AS credits_cost
              FROM channel_request_logs
              WHERE is_test = 0 AND created_at >= ? AND api_key_id IS NOT NULL
              GROUP BY api_key_id`)
            .all(since);
        const map = {};
        for (const r of rows) {
            const reqs = Number(r.requests || 0);
            const ok = Number(r.ok_requests || 0);
            map[String(r.api_key_id)] = {
                requests: reqs,
                okRequests: ok,
                successRate: reqs > 0 ? Math.round((ok / reqs) * 1000) / 10 : 100,
                r429Count: Number(r.r429_requests || 0),
                totalTokens: Number(r.total_tokens || 0),
                creditsCost: Math.round(Number(r.credits_cost || 0) * 1000) / 1000,
            };
        }
        return map;
    }
    deduplicateBlockedLogs(windowMs = 30_000) {
        const win = Math.max(5_000, Math.min(300_000, Math.floor(Number(windowMs) || 30_000)));
        const run = this.db.transaction(() => {
            const groups = this.db.prepare(`
                SELECT
                    MAX(id) AS keep_id,
                    SUM(COALESCE(attempts_count, 1)) AS total_attempts
                FROM channel_request_logs
                WHERE account_id = 'router-blocked' AND status_code IN (429, 503)
                GROUP BY channel_id, COALESCE(model, ''), status_code, CAST(created_at / ? AS INTEGER)
                HAVING COUNT(*) > 1
            `).all(win);
            const upd = this.db.prepare('UPDATE channel_request_logs SET attempts_count = ? WHERE id = ?');
            for (const g of groups) {
                upd.run(g.total_attempts, g.keep_id);
            }
            const del = this.db.prepare(`
                DELETE FROM channel_request_logs
                WHERE account_id = 'router-blocked'
                  AND status_code IN (429, 503)
                  AND id NOT IN (
                      SELECT MAX(id)
                      FROM channel_request_logs
                      WHERE account_id = 'router-blocked' AND status_code IN (429, 503)
                      GROUP BY channel_id, COALESCE(model, ''), status_code, CAST(created_at / ? AS INTEGER)
                  )
            `).run(win);
            return { ok: true, groupsMerged: groups.length, deletedRows: Number(del.changes || 0), windowMs: win };
        });
        return run();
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
        if (deletedRequests > 0)
            this.invalidateReportCache();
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
    trimErrorDebugPayloads(errDebugRetentionDays = 7) {
        const days = Math.max(1, Math.min(90, Number(errDebugRetentionDays || 7)));
        const cutoffMs = Date.now() - days * 86400_000;
        const res = this.db
            .prepare(`UPDATE channel_request_logs
         SET debug_req_json = NULL, debug_res_json = NULL
         WHERE (status_code < 200 OR status_code >= 300)
           AND (debug_req_json IS NOT NULL OR debug_res_json IS NOT NULL)
           AND created_at < ?`)
            .run(cutoffMs);
        return Number(res.changes || 0);
    }
    runMaintenance(opts = {}) {
        let trimmedDebugRows = 0;
        let trimmedErrDebugRows = 0;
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
            trimmedErrDebugRows = this.trimErrorDebugPayloads(opts.errDebugRetentionDays ?? 7);
            const snapCutoff = now - 30 * 86400_000;
            this.db.prepare('DELETE FROM account_credit_snapshots WHERE created_at < ?').run(snapCutoff);
            this.db.exec('PRAGMA optimize');
            this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
            const freePages = Number(this.db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
            const totalPages = Number(this.db.prepare('PRAGMA page_count').get()?.page_count || 0);
            const pageBytes = Number(this.db.prepare('PRAGMA page_size').get()?.page_size || 4096);
            const autoVacMode = Number(this.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum || 0);
            if (autoVacMode === 2 && freePages > 64) {
                this.db.exec('PRAGMA incremental_vacuum(256)');
            }
            if (freePages > 1024 && totalPages > 0 && freePages / totalPages >= 0.25 && totalPages * pageBytes <= 64 * 1024 * 1024) {
                this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
                this.db.exec('VACUUM');
            }
        }
        catch {
            // ignore maintenance errors
        }
        return { trimmedDebugRows, trimmedErrDebugRows, prunedCooldowns };
    }
    vacuumDatabase(opts = {}) {
        const pageInfo = () => {
            const pc = Number(this.db.prepare('PRAGMA page_count').get()?.page_count || 0);
            const ps = Number(this.db.prepare('PRAGMA page_size').get()?.page_size || 4096);
            return pc * ps;
        };
        const beforeBytes = pageInfo();
        const trimmedDebugRows = this.trimSuccessDebugPayloads(opts.okDebugRetentionHours ?? 24);
        const trimmedErrDebugRows = this.trimErrorDebugPayloads(opts.errDebugRetentionDays ?? 7);
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        this.db.exec('VACUUM');
        this.db.exec('PRAGMA optimize');
        const afterBytes = pageInfo();
        return {
            ok: true,
            trimmedDebugRows,
            trimmedErrDebugRows,
            beforeBytes,
            afterBytes,
            reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
        };
    }
    async createHotBackup(backupDir, keepDays = 5, maxPreUpgrade = 2) {
        if (!backupDir || typeof backupDir !== 'string')
            return { ok: false, skipped: 'missing_dir' };
        const dbList = this.db.prepare('PRAGMA database_list').all();
        const mainDb = dbList.find((r) => r.name === 'main');
        if (!mainDb?.file) {
            return { ok: false, skipped: 'memory_db' };
        }
        const resolvedDir = path.resolve(backupDir);
        fs.mkdirSync(resolvedDir, { recursive: true });
        try {
            fs.chmodSync(resolvedDir, 0o700);
        }
        catch {
            // ignore chmod failure on non-posix fs
        }
        // Async online backup (incremental page copy) instead of a blocking VACUUM INTO.
        try {
            assertBackupHeadroom(mainDb.file, resolvedDir);
        }
        catch (err) {
            return { ok: false, error: err?.message || String(err) };
        }
        const bj = new Date(Date.now() + 8 * 3600_000);
        const pad2 = (n) => String(n).padStart(2, '0');
        const stamp = `${bj.getUTCFullYear()}${pad2(bj.getUTCMonth() + 1)}${pad2(bj.getUTCDate())}-${pad2(bj.getUTCHours())}${pad2(bj.getUTCMinutes())}${pad2(bj.getUTCSeconds())}`;
        const fileName = `hub-${stamp}.db`;
        const filePath = path.join(resolvedDir, fileName);
        if (fs.existsSync(filePath)) {
            fs.rmSync(filePath, { force: true });
        }
        try {
            await runOnlineSqliteBackup(this.db, filePath);
        }
        catch (err) {
            try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
            return { ok: false, error: `热备失败：${err?.message || err}` };
        }
        try {
            fs.chmodSync(filePath, 0o600);
        }
        catch {
            // ignore chmod failure
        }
        const stat = fs.statSync(filePath);
        const safeKeepDays = Math.max(1, Math.min(90, Number(keepDays || 5)));
        const safeMaxPre = Math.max(1, Math.min(10, Number(maxPreUpgrade || 2)));
        const cutoffMs = Date.now() - safeKeepDays * 86400_000;
        const allEntries = fs.readdirSync(resolvedDir);
        const files = allEntries
            .filter((f) => /^hub-\d{8}-\d{6}\.db$/.test(f))
            .map((f) => {
                const full = path.join(resolvedDir, f);
                const st = fs.statSync(full);
                return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
        let prunedFiles = 0;
        // Always retain at least the newest 3 backups regardless of age, and cap total count to safeKeepDays (min 3)
        const maxDailyRetain = Math.max(3, safeKeepDays);
        for (let i = 3; i < files.length; i++) {
            if (i >= maxDailyRetain || files[i].mtimeMs < cutoffMs) {
                try {
                    fs.rmSync(files[i].full, { force: true });
                    prunedFiles++;
                }
                catch {
                    // ignore unlink error
                }
            }
        }
        // Also prune accumulated pre-upgrade snapshots (hub-pre-v*.db) and orphaned WAL/SHM files
        const preFiles = allEntries
            .filter((f) => /^hub-pre-v.*\.db$/.test(f))
            .map((f) => {
                const full = path.join(resolvedDir, f);
                const st = fs.statSync(full);
                return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (let i = safeMaxPre; i < preFiles.length; i++) {
            try {
                fs.rmSync(preFiles[i].full, { force: true });
                prunedFiles++;
            }
            catch {
                // ignore unlink error
            }
        }
        for (const f of allEntries) {
            if (/\.db-(shm|wal)$/.test(f)) {
                try {
                    fs.rmSync(path.join(resolvedDir, f), { force: true });
                    prunedFiles++;
                }
                catch {
                    // ignore unlink error
                }
            }
        }
        return {
            ok: true,
            fileName,
            filePath,
            sizeBytes: stat.size,
            prunedFiles,
            totalBackups: Math.max(0, files.length - Math.min(files.length, Math.max(0, files.length - maxDailyRetain))),
        };
    }
    listHotBackups(backupDir) {
        if (!backupDir || !fs.existsSync(backupDir))
            return [];
        const resolvedDir = path.resolve(backupDir);
        return fs
            .readdirSync(resolvedDir)
            // hub-YYYYMMDD-HHMMSS.db, hub-pre-update-*.db, hub-pre-rollback-*.db and manual hub-pre-vX.Y.Z-*.db
            .filter((f) => /^hub-(?:[A-Za-z0-9._-]+-)?\d{8}-\d{6}\.db$/.test(f))
            .map((f) => {
                const full = path.join(resolvedDir, f);
                const st = fs.statSync(full);
                return { fileName: f, sizeBytes: st.size, createdAt: Math.round(st.mtimeMs) };
            })
            .sort((a, b) => b.createdAt - a.createdAt);
    }
    listRequestLogs(channelId, limit = 100) {
        return this.queryRequestLogs({ channelId, limit }).items;
    }
    listActivityLogs(channelId, limit = 100) {
        return this.queryActivityLogs({ channelId, limit }).items.map(row => {
            const item = { ...row, accountId: row.account_id, accountName: row.account_name,
                activityId: row.activity_id, activityName: row.activity_name, createdAt: row.created_at,
                alreadyCompleted: Boolean(row.already_completed), rewardSummary: row.reward_summary };
            let skipped = false;
            try { skipped = JSON.parse(row.raw_detail_json || 'null')?.skipped === true; } catch { /* legacy */ }
            return { ...item, skipped: skipped || isSkippedActivity(item) };
        });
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
        const okRows = this.db
            .prepare(`SELECT account_id, activity_id, MAX(created_at) AS last_ok_at
         FROM channel_activity_logs
         WHERE channel_id = ? AND success = 1
         GROUP BY account_id, activity_id`)
            .all(channelId);
        const okMap = new Map();
        for (const okr of okRows) {
            const k = `${String(okr.account_id || '')}::${String(okr.activity_id || '')}`;
            okMap.set(k, Number(okr.last_ok_at || 0));
        }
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
            const lastSuccessAt = okMap.get(`${aid}::${actId}`) || (Number(r.success) === 1 ? createdAt : 0);
            const isToday = createdAt > 0 && beijingDateParts(createdAt).dayKey === todayKey;
            const isTodaySuccess = lastSuccessAt > 0 && beijingDateParts(lastSuccessAt).dayKey === todayKey;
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
                everSucceeded: lastSuccessAt > 0,
                lastSuccessAt: lastSuccessAt || null,
                isTodaySuccess,
                rewardSummary: r.reward_summary ? String(r.reward_summary) : null,
                message: String(r.message || ''),
                rawDetail,
                skipped: isSkippedActivity({ rawDetail, message: r.message, rewardSummary: r.reward_summary }),
                createdAt,
                isToday,
            };
        }
        return result;
    }
    listGlobalRequestLogs(limit = 60, channelId) {
        return this.queryRequestLogs({ channelId, limit }).items;
    }
    getGlobalReport(opts = {}) {
        const now = Date.now();
        const bounds = beijingPeriodBounds(now, opts?.month);
        const rawPeriod = String(opts?.period || 'all').trim().toLowerCase();
        const period = ['today', 'yesterday', 'week', '7d', 'month', 'prev_month', 'all'].includes(rawPeriod)
            ? rawPeriod
            : 'all';
        const filterChannel = typeof opts?.channelId === 'string' && opts.channelId.trim() ? opts.channelId.trim() : null;
        const h24Cutoff = now - 24 * 3600_000;
        const d30Cutoff = now - 30 * 86400_000;
        const d84Cutoff = bounds.weekStartMs - 11 * 7 * 86400_000;
        const m12StartDate = new Date(Date.UTC(bounds.y, bounds.m - 12, 1));
        const m12Cutoff = Date.UTC(m12StartDate.getUTCFullYear(), m12StartDate.getUTCMonth(), 1, 0, 0, 0) - 8 * 3600_000;
        const pad2 = (n) => String(n).padStart(2, '0');

        let scopeSince = 0;
        let scopeUntil = Number.MAX_SAFE_INTEGER;
        if (period === 'today') {
            scopeSince = bounds.todayStartMs;
            scopeUntil = bounds.tomorrowStartMs;
        }
        else if (period === 'yesterday') {
            scopeSince = bounds.yesterdayStartMs;
            scopeUntil = bounds.todayStartMs;
        }
        else if (period === 'week') {
            scopeSince = bounds.weekStartMs;
            scopeUntil = bounds.tomorrowStartMs;
        }
        else if (period === '7d') {
            scopeSince = bounds.last7dStartMs;
            scopeUntil = bounds.tomorrowStartMs;
        }
        else if (period === 'month') {
            scopeSince = bounds.monthStartMs;
            scopeUntil = bounds.tomorrowStartMs;
        }
        else if (period === 'prev_month') {
            scopeSince = bounds.prevMonthStartMs;
            scopeUntil = bounds.monthStartMs;
        }

        const logCacheKey = `${period}|${filterChannel || ''}|${bounds.activeMonthKey}|${bounds.todayKey}|${bounds.h}|${this.requestLogsEpoch}`;
        const cachedLogBundle = this.reportCache.get(logCacheKey);
        const computeLogBundle = () => {
        const winMemo = new Map();
        const queryWindowSummary = (sinceMs, untilMs, chId) => {
            const mk = `${sinceMs}|${untilMs}|${chId || ""}`;
            if (winMemo.has(mk)) return winMemo.get(mk);
            const clauses = ['is_test = 0'];
            const params = [];
            if (sinceMs > 0) {
                clauses.push('created_at >= ?');
                params.push(sinceMs);
            }
            if (untilMs < Number.MAX_SAFE_INTEGER) {
                clauses.push('created_at < ?');
                params.push(untilMs);
            }
            if (chId) {
                clauses.push('channel_id = ?');
                params.push(chId);
            }
            const row = this.db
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
                 FROM channel_request_logs WHERE ${clauses.join(' AND ')}`)
                .get(...params);
            const res = finalizePeriodSummary(row);
            winMemo.set(mk, res);
            return res;
        };

        const queryDailySummaryRange = (startDayKey, endDayKey, chId) => {
            const clauses = ['day_key >= ?', 'day_key < ?'];
            const params = [startDayKey, endDayKey];
            if (chId) {
                clauses.push('channel_id = ?');
                params.push(chId);
            }
            const row = this.db
                .prepare(`SELECT
                  COALESCE(SUM(requests), 0) as requests,
                  COALESCE(SUM(success_requests), 0) as success_requests,
                  COALESCE(SUM(input_tokens), 0) as input_tokens,
                  COALESCE(SUM(output_tokens), 0) as output_tokens,
                  COALESCE(SUM(cached_tokens), 0) as cached_tokens,
                  COALESCE(SUM(credits_cost), 0) as credits_cost,
                  CASE WHEN SUM(requests) > 0 THEN CAST(SUM(total_latency_ms) AS REAL) / SUM(requests) ELSE 0 END as avg_latency_ms
                 FROM channel_daily_stats WHERE ${clauses.join(' AND ')}`)
                .get(...params);
            return finalizePeriodSummary(row);
        };

        const allSummary = queryWindowSummary(0, Number.MAX_SAFE_INTEGER, filterChannel);
        const todaySummary = queryWindowSummary(bounds.todayStartMs, bounds.tomorrowStartMs, filterChannel);
        const yesterdaySummary = queryWindowSummary(bounds.yesterdayStartMs, bounds.todayStartMs, filterChannel);
        const weekSummary = queryWindowSummary(bounds.weekStartMs, bounds.tomorrowStartMs, filterChannel);
        const prevWeekSummary = queryWindowSummary(bounds.prevWeekStartMs, bounds.weekStartMs, filterChannel);
        const last7dSummary = queryWindowSummary(bounds.last7dStartMs, bounds.tomorrowStartMs, filterChannel);
        const prev7dSummary = queryWindowSummary(bounds.prev7dStartMs, bounds.last7dStartMs, filterChannel);
        const rawMonthSummary = queryWindowSummary(bounds.monthStartMs, bounds.tomorrowStartMs, filterChannel);
        const rawPrevMonthSummary = queryWindowSummary(bounds.prevMonthStartMs, bounds.monthStartMs, filterChannel);
        const prevMonthSameDaySummary = queryWindowSummary(bounds.prevMonthStartMs, bounds.prevMonthSameDayEndMs, filterChannel);
        const scopedOverview = period === 'today' ? todaySummary
            : period === 'yesterday' ? yesterdaySummary
                : period === 'week' ? weekSummary
                    : period === '7d' ? last7dSummary
                        : period === 'month' ? rawMonthSummary
                            : period === 'prev_month' ? rawPrevMonthSummary
                                : allSummary;
        let monthSummary = rawMonthSummary;
        let prevMonthSummary = rawPrevMonthSummary;

        // Preserve daily rollup history even if detailed logs were cleared/compacted
        const nextMonthKey = (() => {
            const nm = new Date(Date.UTC(bounds.y, bounds.m, 1));
            return `${nm.getUTCFullYear()}-${pad2(nm.getUTCMonth() + 1)}`;
        })();
        const monthRollup = queryDailySummaryRange(`${bounds.monthKey}-01`, `${nextMonthKey}-01`, filterChannel);
        if (monthRollup.requests > monthSummary.requests) {
            monthSummary = {
                ...monthSummary,
                ...monthRollup,
                stickyHits: Math.max(monthSummary.stickyHits ?? 0, monthRollup.stickyHits ?? 0),
                cachedRequests: Math.max(monthSummary.cachedRequests ?? 0, monthRollup.cachedRequests ?? 0),
                failoverRequests: Math.max(monthSummary.failoverRequests ?? 0, monthRollup.failoverRequests ?? 0),
                creditsCost: Math.max(monthRollup.creditsCost, monthSummary.creditsCost),
                avgTtftMs: monthSummary.avgTtftMs,
                avgOutputTps: monthSummary.avgOutputTps,
            };
        }
        const prevMonthRollup = queryDailySummaryRange(`${bounds.prevMonthKey}-01`, `${bounds.monthKey}-01`, filterChannel);
        if (prevMonthRollup.requests > prevMonthSummary.requests) {
            prevMonthSummary = {
                ...prevMonthSummary,
                ...prevMonthRollup,
                stickyHits: Math.max(prevMonthSummary.stickyHits ?? 0, prevMonthRollup.stickyHits ?? 0),
                cachedRequests: Math.max(prevMonthSummary.cachedRequests ?? 0, prevMonthRollup.cachedRequests ?? 0),
                failoverRequests: Math.max(prevMonthSummary.failoverRequests ?? 0, prevMonthRollup.failoverRequests ?? 0),
                creditsCost: Math.max(prevMonthRollup.creditsCost, prevMonthSummary.creditsCost),
                avgTtftMs: prevMonthSummary.avgTtftMs,
                avgOutputTps: prevMonthSummary.avgOutputTps,
            };
        }

        // todayByChannel is fetched live outside the request-log cache so activity logs are always fresh

        // Hourly rollups (rolling 24h + Today 00:00..23:00 Beijing)
        const chClauseDaily = filterChannel ? ' WHERE channel_id = ?' : '';
        const chParamsDaily = filterChannel ? [filterChannel] : [];
        const hourRows = this.db
            .prepare(`SELECT hour_key,
                SUM(requests) as requests,
                SUM(success_requests) as success_requests,
                SUM(error_requests) as error_requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens,
                SUM(total_latency_ms) as total_latency_ms,
                SUM(credits_cost) as credits_cost
         FROM channel_hourly_stats${chClauseDaily}
         GROUP BY hour_key
         ORDER BY hour_key DESC
         LIMIT 72`)
            .all(...chParamsDaily);
        const hourMap = new Map();
        for (const r of hourRows)
            hourMap.set(String(r.hour_key), r);

        const hourLogAgg = new Map();
        const hourSince = Math.min(h24Cutoff, bounds.todayStartMs);
        const hourLogClauses = ['is_test = 0', 'created_at >= ?'];
        const hourLogParams = [hourSince];
        if (filterChannel) {
            hourLogClauses.push('channel_id = ?');
            hourLogParams.push(filterChannel);
        }
        const recentHourLogs = this.db
            .prepare(`SELECT created_at, status_code, input_tokens, output_tokens, cached_tokens, sticky_hit, credits_cost, attempts_count, latency_ms
                FROM channel_request_logs
                WHERE ${hourLogClauses.join(' AND ')}`)
            .all(...hourLogParams);
        for (const r of recentHourLogs) {
            const { hourKey } = beijingDateParts(Number(r.created_at));
            let b = hourLogAgg.get(hourKey);
            if (!b) {
                b = { requests: 0, successRequests: 0, errorRequests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, stickyHits: 0, creditsCost: 0, failovers: 0, latencySum: 0 };
                hourLogAgg.set(hourKey, b);
            }
            b.requests += 1;
            if (Number(r.status_code) >= 200 && Number(r.status_code) < 300)
                b.successRequests += 1;
            else
                b.errorRequests += 1;
            b.inputTokens += Number(r.input_tokens ?? 0);
            b.outputTokens += Number(r.output_tokens ?? 0);
            b.cachedTokens += Number(r.cached_tokens ?? 0);
            b.latencySum += Number(r.latency_ms ?? 0);
            if (Number(r.sticky_hit) === 1)
                b.stickyHits += 1;
            if (Number(r.attempts_count ?? 1) > 1)
                b.failovers += 1;
            b.creditsCost += Number(r.credits_cost ?? 0);
        }

        const buildHourPoint = (hourKey, extra = {}) => {
            const logB = hourLogAgg.get(hourKey);
            const row = hourMap.get(hourKey);
            const useLog = Boolean(logB && (!row || logB.requests >= Number(row.requests ?? 0)));
            const reqs = useLog ? logB.requests : Number(row?.requests ?? 0);
            const okReqs = useLog ? logB.successRequests : Number(row?.success_requests ?? 0);
            const errReqs = useLog ? logB.errorRequests : Math.max(0, reqs - okReqs);
            const inTok = useLog ? logB.inputTokens : Number(row?.input_tokens ?? 0);
            const outTok = useLog ? logB.outputTokens : Number(row?.output_tokens ?? 0);
            const cacheTok = useLog ? logB.cachedTokens : Number(row?.cached_tokens ?? 0);
            const uncachedTok = Math.max(0, inTok - cacheTok);
            const latSum = useLog ? logB.latencySum : Number(row?.total_latency_ms ?? 0);
            const cost = useLog ? logB.creditsCost : Math.max(Number(row?.credits_cost ?? 0), logB?.creditsCost ?? 0);
            const stHits = logB ? logB.stickyHits : 0;
            return {
                hourKey,
                hourLabel: hourKey.slice(11),
                requests: reqs,
                successRequests: okReqs,
                errorRequests: errReqs,
                successRate: reqs > 0 ? okReqs / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                uncachedInputTokens: uncachedTok,
                totalTokens: inTok + outTok,
                cachedTokens: cacheTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: stHits,
                stickyHitRate: reqs > 0 ? stHits / reqs : 0,
                creditsCost: Math.round(cost * 100) / 100,
                failovers: logB ? logB.failovers : 0,
                avgLatencyMs: reqs > 0 ? Math.round(latSum / reqs) : 0,
                ...extra,
            };
        };

        const hourly24h = [];
        for (let i = 23; i >= 0; i--) {
            const { hourKey } = beijingDateParts(now - i * 3600_000);
            hourly24h.push(buildHourPoint(hourKey));
        }

        const todayHourly = [];
        for (let hr = 0; hr < 24; hr++) {
            const hourKey = `${bounds.todayKey} ${pad2(hr)}:00`;
            todayHourly.push(buildHourPoint(hourKey, { isFuture: hr > bounds.h }));
        }

        // Daily rollups across 366 days + SQL-aggregated logs fallback for daily30d, monthDaily, weekly12w, monthly12m
        const minBoundedHistoryMs = now - 400 * 86_400_000;
        const earliestHistoryMs = Math.max(minBoundedHistoryMs, Math.min(d30Cutoff, d84Cutoff, m12Cutoff, bounds.activeMonthStartMs));
        const dayRows = this.db
            .prepare(`SELECT day_key,
                SUM(requests) as requests,
                SUM(success_requests) as success_requests,
                SUM(error_requests) as error_requests,
                SUM(input_tokens) as input_tokens,
                SUM(output_tokens) as output_tokens,
                SUM(cached_tokens) as cached_tokens,
                SUM(total_latency_ms) as total_latency_ms,
                SUM(credits_cost) as credits_cost
         FROM channel_daily_stats${chClauseDaily}
         GROUP BY day_key
         ORDER BY day_key DESC
         LIMIT 420`)
            .all(...chParamsDaily);
        const dayMap = new Map();
        for (const r of dayRows)
            dayMap.set(String(r.day_key), r);

        const dayLogAgg = new Map();
        const histLogClauses = ['is_test = 0', 'created_at >= ?'];
        const histLogParams = [earliestHistoryMs];
        if (filterChannel) {
            histLogClauses.push('channel_id = ?');
            histLogParams.push(filterChannel);
        }
        const histLogAggRows = this.db
            .prepare(`SELECT
                strftime('%Y-%m-%d', (created_at + 28800000) / 1000, 'unixepoch') AS day_key,
                COUNT(*) AS requests,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) AS success_requests,
                SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) AS error_requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(latency_ms), 0) AS latency_sum,
                SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END) AS sticky_hits,
                COALESCE(SUM(credits_cost), 0) AS credits_cost
                FROM channel_request_logs
                WHERE ${histLogClauses.join(' AND ')}
                GROUP BY day_key`)
            .all(...histLogParams);
        for (const r of histLogAggRows) {
            if (!r.day_key)
                continue;
            dayLogAgg.set(String(r.day_key), {
                requests: Number(r.requests ?? 0),
                successRequests: Number(r.success_requests ?? 0),
                errorRequests: Number(r.error_requests ?? 0),
                inputTokens: Number(r.input_tokens ?? 0),
                outputTokens: Number(r.output_tokens ?? 0),
                cachedTokens: Number(r.cached_tokens ?? 0),
                stickyHits: Number(r.sticky_hits ?? 0),
                creditsCost: Number(r.credits_cost ?? 0),
                latencySum: Number(r.latency_sum ?? 0),
            });
        }

        const buildDayPoint = (dayKey) => {
            const row = dayMap.get(dayKey);
            const logB = dayLogAgg.get(dayKey);
            const useLog = Boolean(logB && (!row || logB.requests >= Number(row.requests ?? 0)));
            const reqs = useLog ? logB.requests : Number(row?.requests ?? 0);
            const okReqs = useLog ? logB.successRequests : Number(row?.success_requests ?? 0);
            const errReqs = useLog ? logB.errorRequests : Math.max(0, reqs - okReqs);
            const inTok = useLog ? logB.inputTokens : Number(row?.input_tokens ?? 0);
            const outTok = useLog ? logB.outputTokens : Number(row?.output_tokens ?? 0);
            const cacheTok = useLog ? logB.cachedTokens : Number(row?.cached_tokens ?? 0);
            const latSum = useLog ? logB.latencySum : Number(row?.total_latency_ms ?? 0);
            const cost = useLog ? logB.creditsCost : Math.max(Number(row?.credits_cost ?? 0), logB?.creditsCost ?? 0);
            return {
                dayKey,
                dayLabel: dayKey.slice(5),
                requests: reqs,
                successRequests: okReqs,
                errorRequests: errReqs,
                successRate: reqs > 0 ? okReqs / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                cachedTokens: cacheTok,
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: logB ? logB.stickyHits : 0,
                creditsCost: Math.round(cost * 100) / 100,
                avgLatencyMs: reqs > 0 ? Math.round(latSum / reqs) : 0,
            };
        };

        const daily30d = [];
        for (let i = 29; i >= 0; i--) {
            const { dayKey } = beijingDateParts(now - i * 86400_000);
            daily30d.push(buildDayPoint(dayKey));
        }

        const monthDaily = [];
        for (let dayNum = 1; dayNum <= bounds.activeMonthDays; dayNum++) {
            const dayKey = `${bounds.activeMonthKey}-${pad2(dayNum)}`;
            monthDaily.push({
                ...buildDayPoint(dayKey),
                isFuture: dayKey > bounds.todayKey,
                isToday: dayKey === bounds.todayKey,
            });
        }

        const weekly12w = [];
        for (let w = 11; w >= 0; w--) {
            const wStartMs = bounds.weekStartMs - w * 7 * 86400_000;
            const startDay = beijingDateParts(wStartMs).dayKey;
            const endDay = beijingDateParts(wStartMs + 6 * 86400_000).dayKey;
            let reqs = 0, okReqs = 0, errReqs = 0, inTok = 0, outTok = 0, cacheTok = 0, sticky = 0, cost = 0, latWeighted = 0, activeDays = 0;
            for (let di = 0; di < 7; di++) {
                const { dayKey } = beijingDateParts(wStartMs + di * 86400_000);
                const pt = buildDayPoint(dayKey);
                reqs += pt.requests;
                okReqs += pt.successRequests;
                errReqs += pt.errorRequests;
                inTok += pt.inputTokens;
                outTok += pt.outputTokens;
                cacheTok += pt.cachedTokens;
                sticky += pt.stickyHits;
                cost += pt.creditsCost;
                latWeighted += pt.avgLatencyMs * pt.requests;
                if (pt.requests > 0) activeDays++;
            }
            weekly12w.push({
                weekKey: startDay,
                rangeLabel: `${startDay.slice(5).replace('-', '/')}~${endDay.slice(5).replace('-', '/')}`,
                startDay,
                endDay,
                requests: reqs,
                successRequests: okReqs,
                errorRequests: errReqs,
                successRate: reqs > 0 ? okReqs / reqs : 1,
                inputTokens: inTok,
                outputTokens: outTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                cachedTokens: cacheTok,
                totalTokens: inTok + outTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                stickyHits: sticky,
                creditsCost: Math.round(cost * 100) / 100,
                avgLatencyMs: reqs > 0 ? Math.round(latWeighted / reqs) : 0,
                activeDays,
            });
        }

        // Monthly 12-month series (merge all known days per month)
        const monthBuckets = new Map();
        const allMonthDayKeys = new Set([...dayMap.keys(), ...dayLogAgg.keys()]);
        for (const dk of allMonthDayKeys) {
            const mk = dk.slice(0, 7);
            const pt = buildDayPoint(dk);
            let mb = monthBuckets.get(mk);
            if (!mb) {
                mb = { requests: 0, successRequests: 0, errorRequests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, stickyHits: 0, creditsCost: 0, latWeighted: 0, activeDays: 0 };
                monthBuckets.set(mk, mb);
            }
            mb.requests += pt.requests;
            mb.successRequests += pt.successRequests;
            mb.errorRequests += pt.errorRequests;
            mb.inputTokens += pt.inputTokens;
            mb.outputTokens += pt.outputTokens;
            mb.cachedTokens += pt.cachedTokens;
            mb.stickyHits += pt.stickyHits;
            mb.creditsCost += pt.creditsCost;
            mb.latWeighted += pt.avgLatencyMs * pt.requests;
            if (pt.requests > 0) mb.activeDays++;
        }
        const monthly12m = [];
        for (let mo = 11; mo >= 0; mo--) {
            const dt = new Date(Date.UTC(bounds.y, bounds.m - 1 - mo, 1));
            const mk = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}`;
            const mb = monthBuckets.get(mk) || { requests: 0, successRequests: 0, errorRequests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, stickyHits: 0, creditsCost: 0, latWeighted: 0, activeDays: 0 };
            monthly12m.push({
                monthKey: mk,
                monthLabel: mo === 0 ? `${mk.slice(2)} (本月)` : mk.slice(2),
                requests: mb.requests,
                successRequests: mb.successRequests,
                errorRequests: mb.errorRequests,
                successRate: mb.requests > 0 ? mb.successRequests / mb.requests : 1,
                inputTokens: mb.inputTokens,
                outputTokens: mb.outputTokens,
                uncachedInputTokens: Math.max(0, mb.inputTokens - mb.cachedTokens),
                cachedTokens: mb.cachedTokens,
                totalTokens: mb.inputTokens + mb.outputTokens,
                cacheHitRate: mb.inputTokens > 0 ? Math.min(1, mb.cachedTokens / mb.inputTokens) : 0,
                stickyHits: mb.stickyHits,
                creditsCost: Math.round(mb.creditsCost * 100) / 100,
                avgLatencyMs: mb.requests > 0 ? Math.round(mb.latWeighted / mb.requests) : 0,
                activeDays: mb.activeDays,
            });
        }

        // Per-channel stats for active selected period + dedicated today / week / month breakdown map
        const scopeWhere = ['is_test = 0'];
        const scopeParams = [];
        if (scopeSince > 0) {
            scopeWhere.push('created_at >= ?');
            scopeParams.push(scopeSince);
        }
        if (scopeUntil < Number.MAX_SAFE_INTEGER) {
            scopeWhere.push('created_at < ?');
            scopeParams.push(scopeUntil);
        }
        if (filterChannel) {
            scopeWhere.push('channel_id = ?');
            scopeParams.push(filterChannel);
        }
        const scopeSql = scopeWhere.join(' AND ');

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
         WHERE ${scopeSql}
         GROUP BY channel_id`)
            .all(...scopeParams);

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

        // Per-channel Today / Week / Month comparison snapshot in 1 pass
        const minPeriodMs = Math.min(bounds.weekStartMs, bounds.monthStartMs);
        const chPeriodRows = this.db
            .prepare(`SELECT channel_id,
                SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) as d_req,
                SUM(CASE WHEN created_at >= ? AND created_at < ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as d_ok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens + output_tokens ELSE 0 END), 0) as d_tok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN cached_tokens ELSE 0 END), 0) as d_cache,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens ELSE 0 END), 0) as d_in,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN credits_cost ELSE 0 END), 0) as d_cred,
                SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) as w_req,
                SUM(CASE WHEN created_at >= ? AND created_at < ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as w_ok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens + output_tokens ELSE 0 END), 0) as w_tok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN cached_tokens ELSE 0 END), 0) as w_cache,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens ELSE 0 END), 0) as w_in,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN credits_cost ELSE 0 END), 0) as w_cred,
                SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) as m_req,
                SUM(CASE WHEN created_at >= ? AND created_at < ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as m_ok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens + output_tokens ELSE 0 END), 0) as m_tok,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN cached_tokens ELSE 0 END), 0) as m_cache,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN input_tokens ELSE 0 END), 0) as m_in,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN credits_cost ELSE 0 END), 0) as m_cred
         FROM channel_request_logs
         WHERE is_test = 0 AND created_at >= ?
         GROUP BY channel_id`)
            .all(
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.todayStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.weekStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                bounds.monthStartMs, bounds.tomorrowStartMs,
                minPeriodMs
            );
        const channelPeriodStats = {};
        const mkChStat = (req, ok, tok, cache, inp, cred) => ({
            requests: Number(req || 0),
            successRequests: Number(ok || 0),
            successRate: Number(req || 0) > 0 ? Number(ok || 0) / Number(req || 0) : 1,
            totalTokens: Number(tok || 0),
            cachedTokens: Number(cache || 0),
            inputTokens: Number(inp || 0),
            cacheHitRate: Number(inp || 0) > 0 ? Math.min(1, Number(cache || 0) / Number(inp || 0)) : 0,
            creditsCost: Math.round(Number(cred || 0) * 100) / 100,
        });
        for (const r of chPeriodRows) {
            channelPeriodStats[String(r.channel_id)] = {
                today: mkChStat(r.d_req, r.d_ok, r.d_tok, r.d_cache, r.d_in, r.d_cred),
                week: mkChStat(r.w_req, r.w_ok, r.w_tok, r.w_cache, r.w_in, r.w_cred),
                month: mkChStat(r.m_req, r.m_ok, r.m_tok, r.m_cache, r.m_in, r.m_cred),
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
         WHERE ${scopeSql}
         GROUP BY COALESCE(api_key_name, '公开 / 环境变量密钥')
         ORDER BY (input_tokens + output_tokens) DESC, requests DESC
         LIMIT 20`)
            .all(...scopeParams);

        const modelMetaRows = this.db
            .prepare('SELECT channel_id, model_id, upstream_id, display_name, capabilities_json FROM channel_models')
            .all()
            .filter((mr) => ACTIVE_CHANNEL_SET.has(String(mr.channel_id)));
        const modelMetaMap = new Map();
        for (const mr of modelMetaRows) {
            const caps = safeJsonParse(mr.capabilities_json, {});
            const cid = String(mr.channel_id);
            const rawCreditTag = caps?.credits ?? caps?.creditRatio ?? null;
            const info = {
                displayName: String(mr.display_name || mr.model_id),
                creditsTag: rawCreditTag != null ? String(rawCreditTag).trim() : '',
                creditMultiplier: parseCreditMultiplier(rawCreditTag),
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
         WHERE ${scopeSql}
         GROUP BY channel_id, model, COALESCE(upstream_model, model)
         ORDER BY (input_tokens + output_tokens) DESC, credits_cost DESC, requests DESC
         LIMIT 40`)
            .all(...scopeParams);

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
         WHERE ${scopeSql}
         GROUP BY account_id`)
            .all(h24Cutoff, h24Cutoff, ...scopeParams);
        const accStatsMap = new Map();
        for (const r of accStatsRows)
            accStatsMap.set(String(r.account_id), r);

        const activeChannelIdsWithGlobal = [...CHANNEL_IDS, 'global'];
        const activeChPlaceholders = activeChannelIdsWithGlobal.map(() => '?').join(',');
        const topErrors = this.db
            .prepare(`SELECT channel_id, model, status_code,
                SUBSTR(COALESCE(error_msg, ''), 1, 160) as error_sample,
                COUNT(*) as cnt,
                MAX(created_at) as last_at
         FROM channel_request_logs
         WHERE ${scopeSql} AND (status_code < 200 OR status_code >= 300) AND channel_id IN (${activeChPlaceholders})
         GROUP BY channel_id, model, status_code, SUBSTR(COALESCE(error_msg, ''), 1, 160)
         ORDER BY cnt DESC, last_at DESC
         LIMIT 12`)
            .all(...scopeParams, ...activeChannelIdsWithGlobal)
            .map((r) => ({
            channelId: String(r.channel_id),
            model: String(r.model),
            statusCode: Number(r.status_code),
            errorSample: String(r.error_sample || `HTTP ${r.status_code}`),
            count: Number(r.cnt ?? 0),
            lastAt: Number(r.last_at ?? 0),
        }));

        return {
            allSummary,
            scopedOverview,
            todaySummary,
            yesterdaySummary,
            weekSummary,
            prevWeekSummary,
            last7dSummary,
            prev7dSummary,
            monthSummary,
            prevMonthSummary,
            prevMonthSameDaySummary,
            hourly24h,
            todayHourly,
            daily30d,
            monthDaily,
            weekly12w,
            monthly12m,
            perChannelMap,
            channelPeriodStats,
            byApiKeyRows,
            byModel,
            accStatsMap,
            topErrors,
        };
        }; // end computeLogBundle

        let logBundle;
        if (cachedLogBundle && now - cachedLogBundle.ts < REPORT_CACHE_TTL_MS) {
            logBundle = cachedLogBundle.data;
        }
        else {
            logBundle = computeLogBundle();
            if (this.reportCache.size >= REPORT_CACHE_MAX) {
                const oldestKey = this.reportCache.keys().next().value;
                if (oldestKey !== undefined)
                    this.reportCache.delete(oldestKey);
            }
            this.reportCache.set(logCacheKey, { ts: now, data: logBundle });
        }
        const {
            allSummary, scopedOverview, todaySummary, yesterdaySummary, weekSummary, prevWeekSummary,
            last7dSummary, prev7dSummary, monthSummary, prevMonthSummary, prevMonthSameDaySummary,
            hourly24h, todayHourly, daily30d, monthDaily, weekly12w, monthly12m,
            perChannelMap, channelPeriodStats, byApiKeyRows, byModel, accStatsMap, topErrors,
        } = logBundle;

        const todayByChannel = this.getTodayActivitySummaryByChannel(now);
        let todayActivityTotal = 0;
        let todayCheckinOkTotal = 0;
        for (const v of Object.values(todayByChannel)) {
            todayActivityTotal += v.totalCount;
            todayCheckinOkTotal += v.checkinOk;
        }
        const actToday = { total_cnt: todayActivityTotal, checkin_ok: todayCheckinOkTotal };

        const allAccounts = (filterChannel
            ? this.db
                .prepare('SELECT id, channel_id, name, enabled, remain_credits, nearest_expiry_at, quota_detail_json, last_error FROM channel_accounts WHERE channel_id = ? ORDER BY channel_id ASC, priority ASC, created_at ASC')
                .all(filterChannel)
            : this.db
                .prepare('SELECT id, channel_id, name, enabled, remain_credits, nearest_expiry_at, quota_detail_json, last_error FROM channel_accounts ORDER BY channel_id ASC, priority ASC, created_at ASC')
                .all()).filter((a) => ACTIVE_CHANNEL_SET.has(String(a.channel_id)));
        let totalRemainCredits = 0;
        let totalUsedCredits = 0;
        let expiringCredits24h = 0;
        let expiringCredits7d = 0;
        let creditPoolRemain = 0;
        let creditPoolUsed = 0;
        let tokenPoolRemain = 0;
        let tokenPoolUsed = 0;
        let freeQuotaRemain = 0;
        let expiringCreditPool24h = 0;
        let expiringCreditPool7d = 0;
        let expiringTokenPool24h = 0;
        let expiringTokenPool7d = 0;
        let expiringAccountCount24h = 0;
        let expiringAccountCount7d = 0;
        let probedAccountCount = 0;
        let enabledAccountCount = 0;
        const win24h = now + 24 * 3600_000;
        const win7d = now + 7 * 86400_000;

        const byAccount = allAccounts.map((a) => {
            const aid = String(a.id);
            const cid = String(a.channel_id);
            const profile = getBillingProfile(cid);
            const isToken1to1 = profile.billingKind === 'token_1to1';
            const isFreeQuota = profile.billingKind === 'free_quota' || Boolean(profile.isFree);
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
                if (isToken1to1) {
                    tokenPoolRemain += remain;
                }
                else if (isFreeQuota) {
                    freeQuotaRemain += remain;
                }
                else {
                    creditPoolRemain += remain;
                }
            }
            if (used !== null) {
                totalUsedCredits += used;
                if (isToken1to1)
                    tokenPoolUsed += used;
                else if (!isFreeQuota)
                    creditPoolUsed += used;
            }
            let accExp24h = 0;
            let accExp7d = 0;
            const packages = [];
            if (Array.isArray(qd?.packages) && qd.packages.length > 0) {
                for (const pkg of qd.packages) {
                    const exp = Number(pkg?.expiresAt || 0);
                    const rem = Number(pkg?.remain ?? 0);
                    const tot = pkg?.total != null && Number.isFinite(Number(pkg.total)) ? Number(pkg.total) : null;
                    const usd = pkg?.used != null && Number.isFinite(Number(pkg.used)) ? Number(pkg.used) : null;
                    if (packages.length < 16) {
                        packages.push({
                            name: String(pkg?.name || pkg?.packageName || pkg?.type || pkg?.code || '积分包'),
                            remain: Number.isFinite(rem) ? Math.round(rem * 100) / 100 : 0,
                            total: tot != null ? Math.round(tot * 100) / 100 : null,
                            used: usd != null ? Math.round(usd * 100) / 100 : null,
                            expiresAt: exp > 0 ? exp : null,
                            ...(pkg?.windowMinutes ? { windowMinutes: pkg.windowMinutes } : {}),
                            ...(pkg?.resetAt || pkg?.expiryAt ? { resetAt: pkg.resetAt || pkg.expiryAt } : {}),
                        });
                    }
                    if (exp > now && rem > 0) {
                        if (exp <= win24h)
                            accExp24h += rem;
                        if (exp <= win7d)
                            accExp7d += rem;
                    }
                }
                packages.sort((p1, p2) => (p1.expiresAt || 9e15) - (p2.expiresAt || 9e15));
            }
            else if (nearestExp && nearestExp > now && expiringRemain > 0) {
                if (nearestExp <= win24h)
                    accExp24h += expiringRemain;
                if (nearestExp <= win7d)
                    accExp7d += expiringRemain;
            }
            if (accExp24h > 0) {
                expiringCredits24h += accExp24h;
                expiringAccountCount24h++;
                if (isToken1to1)
                    expiringTokenPool24h += accExp24h;
                else if (!isFreeQuota)
                    expiringCreditPool24h += accExp24h;
            }
            if (accExp7d > 0) {
                expiringCredits7d += accExp7d;
                expiringAccountCount7d++;
                if (isToken1to1)
                    expiringTokenPool7d += accExp7d;
                else if (!isFreeQuota)
                    expiringCreditPool7d += accExp7d;
            }
            const st = accStatsMap.get(aid);
            const reqs = Number(st?.requests ?? 0);
            const inTok = Number(st?.input_tokens ?? 0);
            const outTok = Number(st?.output_tokens ?? 0);
            const cacheTok = Number(st?.cached_tokens ?? 0);
            return {
                accountId: aid,
                channelId: cid,
                accountName: String(a.name),
                billingKind: profile.billingKind,
                billingUnit: profile.billingUnit,
                isFree: isFreeQuota,
                enabled,
                remainCredits: remain,
                usedCredits: used,
                totalCredits: total,
                unlimited,
                planName: qd?.planName ? String(qd.planName) : null,
                expiringRemain,
                expiring24h: Math.round(accExp24h * 100) / 100,
                expiring7d: Math.round(accExp7d * 100) / 100,
                nearestExpiryAt: nearestExp,
                packages,
                packageCount: packages.length,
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

        const dailyAvgTokens7d = Math.round(Number(last7dSummary?.totalTokens ?? 0) / 7);
        const dailyAvgCredits7d = Math.round((Number(last7dSummary?.creditsCost ?? 0) / 7) * 100) / 100;

        return {
            period,
            filterChannel,
            overview: {
                totalRequests: allSummary.requests,
                successRequests: allSummary.successRequests,
                errorRequests: allSummary.errorRequests,
                successRate: allSummary.successRate,
                totalInputTokens: allSummary.inputTokens,
                totalOutputTokens: allSummary.outputTokens,
                totalCachedTokens: allSummary.cachedTokens,
                totalUncachedInputTokens: allSummary.uncachedInputTokens,
                totalTokens: allSummary.totalTokens,
                cacheHitRate: allSummary.cacheHitRate,
                cachedRequests: allSummary.cachedRequests,
                cacheRequestHitRate: allSummary.cacheRequestHitRate,
                stickyHits: allSummary.stickyHits,
                stickyHitRate: allSummary.stickyHitRate,
                failoverRequests: allSummary.failoverRequests,
                failoverRecovered: allSummary.failoverRecovered,
                totalCreditsCost: allSummary.creditsCost,
                totalRemainCredits: Math.round(totalRemainCredits * 100) / 100,
                totalUsedCredits: Math.round(totalUsedCredits * 100) / 100,
                expiringCredits24h: Math.round(expiringCredits24h * 100) / 100,
                expiringCredits7d: Math.round(expiringCredits7d * 100) / 100,
                creditPoolRemain: Math.round(creditPoolRemain * 100) / 100,
                creditPoolUsed: Math.round(creditPoolUsed * 100) / 100,
                tokenPoolRemain: Math.round(tokenPoolRemain * 100) / 100,
                tokenPoolUsed: Math.round(tokenPoolUsed * 100) / 100,
                freeQuotaRemain: Math.round(freeQuotaRemain * 100) / 100,
                expiringCreditPool24h: Math.round(expiringCreditPool24h * 100) / 100,
                expiringCreditPool7d: Math.round(expiringCreditPool7d * 100) / 100,
                expiringTokenPool24h: Math.round(expiringTokenPool24h * 100) / 100,
                expiringTokenPool7d: Math.round(expiringTokenPool7d * 100) / 100,
                expiringAccountCount24h,
                expiringAccountCount7d,
                dailyAvgTokens7d,
                dailyAvgCredits7d,
                probedAccountCount,
                totalAccountCount: allAccounts.length,
                enabledAccountCount,
                avgLatencyMs: allSummary.avgLatencyMs,
                avgTtftMs: allSummary.avgTtftMs,
                avgOutputTps: allSummary.avgOutputTps,
                checkinSuccessToday: Number(actToday?.checkin_ok ?? 0),
                activityCountToday: Number(actToday?.total_cnt ?? 0),
            },
            scopedOverview,
            periods: {
                today: todaySummary,
                yesterday: yesterdaySummary,
                week: weekSummary,
                prevWeek: prevWeekSummary,
                last7d: last7dSummary,
                prev7d: prev7dSummary,
                month: monthSummary,
                prevMonth: prevMonthSummary,
                prevMonthSameDay: prevMonthSameDaySummary,
                all: allSummary,
                meta: {
                    todayKey: bounds.todayKey,
                    yesterdayKey: bounds.yesterdayKey,
                    weekStartDayKey: bounds.weekStartDayKey,
                    monthKey: bounds.monthKey,
                    prevMonthKey: bounds.prevMonthKey,
                    activeMonthKey: bounds.activeMonthKey,
                    daysInMonth: bounds.daysInMonth,
                    daysElapsedInMonth: bounds.daysElapsedInMonth,
                },
            },
            hourly24h,
            todayHourly,
            daily30d,
            monthDaily,
            weekly12w,
            monthly12m,
            perChannel: perChannelMap,
            channelPeriodStats,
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
                totalFailovers: scopedOverview.failoverRequests,
                recoveredFailovers: scopedOverview.failoverRecovered,
                failedRequests: scopedOverview.errorRequests,
                topErrors,
            },
            todayByChannel,
        };
    }
    getTodayActivitySummaryByChannel(now = Date.now()) {
        const { dayKey: todayKey } = beijingDateParts(now);
        const todayStartMs = new Date(`${todayKey}T00:00:00+08:00`).getTime();
        const rows = this.db
            .prepare(`SELECT channel_id, account_id, activity_id, success, raw_detail_json, created_at
         FROM channel_activity_logs
         WHERE created_at >= ?
         ORDER BY created_at ASC, id ASC`)
            .all(todayStartMs);
        const out = {};
        const latestCheckinByChAcc = new Map();
        for (const r of rows) {
            const cid = String(r.channel_id);
            if (!out[cid]) {
                out[cid] = { totalCount: 0, successCount: 0, checkinOk: 0, checkinFail: 0, checkinCaptcha: 0, lastRunAt: null };
            }
            const cur = out[cid];
            cur.totalCount++;
            const ok = Number(r.success) === 1;
            if (ok) cur.successCount++;
            const ts = r.created_at != null ? Number(r.created_at) : null;
            if (ts != null && (cur.lastRunAt == null || ts > cur.lastRunAt)) cur.lastRunAt = ts;
            const actId = String(r.activity_id || '');
            const isCheckin = actId !== 'get_activity_status' && (actId.includes('checkin') || actId === 'daily_claim' || actId === 'report_activation');
            if (isCheckin) {
                const key = `${cid}::${String(r.account_id || '')}`;
                const prev = latestCheckinByChAcc.get(key);
                // Prefer primary daily_claim over legacy report_activation on ZCode; otherwise latest row wins
                if (!prev || prev.actId !== 'daily_claim' || actId === 'daily_claim') {
                    latestCheckinByChAcc.set(key, { cid, actId, ok, rawJson: r.raw_detail_json });
                }
            }
        }
        for (const entry of latestCheckinByChAcc.values()) {
            const cur = out[entry.cid];
            if (!cur) continue;
            if (entry.ok) {
                cur.checkinOk++;
            } else {
                const raw = safeJsonParse(entry.rawJson, null);
                if (raw?.captchaRequired || Number(raw?.code) === 3007) {
                    cur.checkinCaptcha++;
                } else if (!raw?.windowNotOpen && !raw?.skipped && !raw?.inProgress) {
                    cur.checkinFail++;
                }
            }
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
            let creditPoolRemain = 0;
            let tokenPoolRemain = 0;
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
                    const prof = getBillingProfile(info.channelId);
                    if (prof.billingKind === 'token_1to1')
                        tokenPoolRemain += rem;
                    else if (!prof.isFree && prof.billingKind !== 'free_quota')
                        creditPoolRemain += rem;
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
                creditPoolRemain: Math.round(creditPoolRemain * 100) / 100,
                tokenPoolRemain: Math.round(tokenPoolRemain * 100) / 100,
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
                let creditPoolRemain = 0;
                let tokenPoolRemain = 0;
                for (const [idKey, rem] of latestAcc.entries()) {
                    const cid = accChannel.get(idKey) || 'unknown';
                    totalRemainCredits += rem;
                    byChannel[cid] = (byChannel[cid] || 0) + rem;
                    const prof = getBillingProfile(cid);
                    if (prof.billingKind === 'token_1to1')
                        tokenPoolRemain += rem;
                    else if (!prof.isFree && prof.billingKind !== 'free_quota')
                        creditPoolRemain += rem;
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
                    creditPoolRemain: Math.round(creditPoolRemain * 100) / 100,
                    tokenPoolRemain: Math.round(tokenPoolRemain * 100) / 100,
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
    /** Compute per-channel credit-to-token conversion ratios */
    getCreditTokenRatios() {
        return computeCreditTokenRatios(this.db);
    }
    /** Persist server-side manual ratio calibration / unit price override in app_meta */
    saveCreditRatioOverride(channelId, patch) {
        this.reportCache?.clear?.();
        return saveRatioOverride(this.db, channelId, patch);
    }
    /** Delete server-side manual ratio calibration / unit price override */
    deleteCreditRatioOverride(channelId) {
        this.reportCache?.clear?.();
        return deleteRatioOverride(this.db, channelId);
    }
    /** Fast per-channel rollup totals for Prometheus /metrics without full report scans */
    getChannelTotalsForMetrics() {
        const rows = this.db
            .prepare(`SELECT channel_id,
                COALESCE(SUM(requests), 0) as requests,
                COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens
         FROM channel_daily_stats
         GROUP BY channel_id`)
            .all();
        const out = {};
        for (const r of rows) {
            out[String(r.channel_id)] = {
                requests: Number(r.requests ?? 0),
                totalTokens: Number(r.total_tokens ?? 0),
            };
        }
        return out;
    }
}
