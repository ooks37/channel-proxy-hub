import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL_IDS } from '../types/channel.js';
import { verifyAdminRequest, timingSafeEqualStr } from '../core/auth/admin-auth.js';

function isAuthorizedMetrics(req) {
    const metricsTok = (process.env.METRICS_TOKEN || '').trim();
    const authHdr = String(req.headers.authorization || '').trim();
    const m = authHdr.match(/^bearer\s+(.+)$/i);
    if (metricsTok && m && timingSafeEqualStr(m[1].trim(), metricsTok)) {
        return true;
    }
    if (verifyAdminRequest(req)) {
        return true;
    }
    const rawIp = String(req.socket?.remoteAddress || req.ip || '');
    const isDirectLoopback = (rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1') &&
        !req.headers['x-forwarded-for'] &&
        !req.headers['x-real-ip'];
    return isDirectLoopback;
}

function escLabel(val) {
    return String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

function fileSizeSafe(p) {
    try { return fs.statSync(p).size || 0; } catch { return 0; }
}

function diskFreeBytesSafe(dirPath) {
    try {
        if (typeof fs.statfsSync !== 'function') return -1;
        const st = fs.statfsSync(dirPath || process.cwd());
        const bavail = Number(st.bavail || 0);
        const bsize = Number(st.bsize || 0);
        return bavail >= 0 && bsize > 0 ? bavail * bsize : -1;
    }
    catch {
        return -1;
    }
}

export function registerMetricsRoutes(app, deps) {
    const handler = async (req, reply) => {
        if (!isAuthorizedMetrics(req)) {
            return reply.code(401).send({ error: '需要管理员登录、本机回环或 METRICS_TOKEN 访问指标' });
        }
        const now = Date.now();
        const mem = process.memoryUsage();
        const rtSnap = deps.router?.getRuntimeSnapshot?.() ?? { inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0, maxWaiters: 256 };
        const inFlightTotal = Object.values(rtSnap.inFlightByAccount || {}).reduce((s, n) => s + Number(n || 0), 0);
        const proxies = deps.proxyRepo?.listAll?.() ?? [];
        const activeCooldowns = deps.cooldownRepo?.listAllActive?.(now) ?? {};
        const cache = deps.responseCache?.getStats?.() ?? { size: 0, hits: 0, misses: 0 };
        const perChannelTotals = deps.statsRepo?.getChannelTotalsForMetrics?.() ?? {};
        const dbPath = deps.dbPath && deps.dbPath !== ':memory:' ? String(deps.dbPath) : '';
        const dbBytes = dbPath ? fileSizeSafe(dbPath) + fileSizeSafe(dbPath + '-wal') + fileSizeSafe(dbPath + '-shm') : 0;
        const diskFreeBytes = diskFreeBytesSafe(dbPath ? path.dirname(dbPath) : process.cwd());
        const qStats = rtSnap.queueStats || {};
        const syncRev = Number(deps.protocolSyncManager?.getStatus?.()?.revision ?? 0);

        const lines = [
            '# HELP cph_uptime_seconds Process uptime in seconds.',
            '# TYPE cph_uptime_seconds gauge',
            `cph_uptime_seconds ${Math.round(process.uptime())}`,
            '# HELP cph_memory_rss_bytes Resident set size in bytes.',
            '# TYPE cph_memory_rss_bytes gauge',
            `cph_memory_rss_bytes ${mem.rss}`,
            '# HELP cph_memory_heap_used_bytes V8 heap used bytes.',
            '# TYPE cph_memory_heap_used_bytes gauge',
            `cph_memory_heap_used_bytes ${mem.heapUsed}`,
            '# HELP cph_db_size_bytes SQLite database total size in bytes.',
            '# TYPE cph_db_size_bytes gauge',
            `cph_db_size_bytes ${dbBytes}`,
            ...(diskFreeBytes >= 0 ? [
                '# HELP cph_disk_free_bytes Available free disk space in bytes on the database filesystem.',
                '# TYPE cph_disk_free_bytes gauge',
                `cph_disk_free_bytes ${diskFreeBytes}`,
            ] : []),
            '# HELP cph_protocol_sync_revision Current protocol/disguise sync revision number.',
            '# TYPE cph_protocol_sync_revision gauge',
            `cph_protocol_sync_revision ${syncRev}`,
            '# HELP cph_router_in_flight Current active upstream requests.',
            '# TYPE cph_router_in_flight gauge',
            `cph_router_in_flight ${inFlightTotal}`,
            '# HELP cph_router_sticky_sessions Current active sticky sessions.',
            '# TYPE cph_router_sticky_sessions gauge',
            `cph_router_sticky_sessions ${Number(rtSnap.activeStickySessions || 0)}`,
            '# HELP cph_router_queued_requests Current queued slot waiters.',
            '# TYPE cph_router_queued_requests gauge',
            `cph_router_queued_requests ${Number(rtSnap.queuedRequests || 0)}`,
            '# HELP cph_router_queue_admitted_total Total queued requests admitted to an account slot.',
            '# TYPE cph_router_queue_admitted_total counter',
            `cph_router_queue_admitted_total ${Number(qStats.admitted || 0)}`,
            '# HELP cph_router_queue_timed_out_total Total queued requests that timed out waiting for a slot.',
            '# TYPE cph_router_queue_timed_out_total counter',
            `cph_router_queue_timed_out_total ${Number(qStats.timedOut || 0)}`,
            '# HELP cph_router_queue_full_total Total requests rejected because the wait queue was full.',
            '# TYPE cph_router_queue_full_total counter',
            `cph_router_queue_full_total ${Number(qStats.full || 0)}`,
            '# HELP cph_proxies_total Configured global egress proxies.',
            '# TYPE cph_proxies_total gauge',
            `cph_proxies_total ${proxies.length}`,
            '# HELP cph_proxies_healthy Healthy global egress proxies.',
            '# TYPE cph_proxies_healthy gauge',
            `cph_proxies_healthy ${proxies.filter((p) => p.probeOk === true || p.probeOk === 1).length}`,
            '# HELP cph_cache_hits_total Response cache hits.',
            '# TYPE cph_cache_hits_total counter',
            `cph_cache_hits_total ${Number(cache.hits || 0)}`,
            '# HELP cph_cache_misses_total Response cache misses.',
            '# TYPE cph_cache_misses_total counter',
            `cph_cache_misses_total ${Number(cache.misses || 0)}`,
            '# HELP cph_channel_accounts_total Accounts per channel.',
            '# TYPE cph_channel_accounts_total gauge',
            '# HELP cph_channel_accounts_enabled Enabled accounts per channel.',
            '# TYPE cph_channel_accounts_enabled gauge',
            '# HELP cph_channel_cooldowns_active Active cooldowns per channel.',
            '# TYPE cph_channel_cooldowns_active gauge',
            '# HELP cph_channel_sunk429_accounts Enabled accounts currently in the 30-minute 429 sink window per channel.',
            '# TYPE cph_channel_sunk429_accounts gauge',
            '# HELP cph_channel_requests_total Historical requests per channel.',
            '# TYPE cph_channel_requests_total counter',
            '# HELP cph_channel_tokens_total Historical tokens per channel.',
            '# TYPE cph_channel_tokens_total counter',
        ];
        for (const cid of CHANNEL_IDS) {
            const accs = deps.accountRepo.listByChannel(cid);
            const cdCnt = accs.reduce((sum, a) => {
                const mc = activeCooldowns[a.id]?.length ?? 0;
                return sum + (mc > 0 ? mc : (a.cooldownUntil && a.cooldownUntil > now ? 1 : 0));
            }, 0);
            const sunk429Cnt = accs.reduce((sum, a) => {
                if (!a.enabled) return sum;
                const isSunk = deps.cooldownRepo?.isIn429Sink?.(a.id, '*', now) ||
                    (activeCooldowns[a.id]?.some((rec) => rec.last429At && now - rec.last429At < 30 * 60_000) ?? false);
                return sum + (isSunk ? 1 : 0);
            }, 0);
            const st = perChannelTotals[cid] || {};
            const l = `channel="${escLabel(cid)}"`;
            lines.push(`cph_channel_accounts_total{${l}} ${accs.length}`);
            lines.push(`cph_channel_accounts_enabled{${l}} ${accs.filter((a) => a.enabled).length}`);
            lines.push(`cph_channel_cooldowns_active{${l}} ${cdCnt}`);
            lines.push(`cph_channel_sunk429_accounts{${l}} ${sunk429Cnt}`);
            lines.push(`cph_channel_requests_total{${l}} ${Number(st.requests || 0)}`);
            lines.push(`cph_channel_tokens_total{${l}} ${Number(st.totalTokens || 0)}`);
        }
        return reply
            .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
            .header('Cache-Control', 'no-store')
            .send(lines.join('\n') + '\n');
    };
    app.get('/metrics', handler);
    app.get('/api/metrics', handler);
}
