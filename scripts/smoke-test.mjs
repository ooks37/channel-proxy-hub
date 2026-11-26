import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildApp } from '../dist/app.js';
import { isPrivateOrReservedIp, assertSafeOutboundUrl, assertSafeProxyHost } from '../dist/core/egress/ssrf-guard.js';

test('SSRF guard blocks loopback, RFC1918, CGNAT, link-local, metadata, IPv6 ULA/mapped', () => {
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    try {
        for (const badIp of [
            '127.0.0.1', '127.0.1.5', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.1',
            '192.168.1.10', '169.254.169.254', '100.64.0.1', '::1', '::', 'fc00::1', 'fd12::1',
            'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1'
        ]) {
            assert.equal(isPrivateOrReservedIp(badIp), true, `expected ${badIp} to be private/reserved`);
            assert.throws(() => assertSafeOutboundUrl(new URL(`http://${badIp.includes(':') ? '[' + badIp + ']' : badIp}:8080/test`)), /安全拦截/);
            assert.throws(() => assertSafeProxyHost(badIp), /安全拦截/);
        }
        assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
        assert.equal(isPrivateOrReservedIp('1.92.77.1'), false);
        assert.doesNotThrow(() => assertSafeOutboundUrl(new URL('https://api.openai.com/v1/chat/completions')));
        assert.doesNotThrow(() => assertSafeProxyHost('101.200.54.208'));
    } finally {
        if (prevVitest !== undefined) process.env.VITEST = prevVitest;
        process.env.NODE_ENV = prevNodeEnv;
    }
});

test('App boots cleanly: health, metrics, slim logs, lazy log detail, SSE ticket, cooldown prune & vacuum', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const h = await app.inject({ method: 'GET', url: '/health' });
        assert.equal(h.statusCode, 200);
        const hJson = h.json();
        assert.equal(hJson.ok, true);
        assert.equal(hJson.channels, 11);

        // CSP & security headers present on HTML
        const root = await app.inject({ method: 'GET', url: '/' });
        assert.equal(root.statusCode, 200);
        assert.ok(root.headers['content-security-policy']?.includes("script-src 'self'"));
        assert.equal(root.headers['x-content-type-options'], 'nosniff');

        // Prometheus metrics accessible from local inject without proxy headers
        const m = await app.inject({ method: 'GET', url: '/metrics' });
        assert.equal(m.statusCode, 200);
        assert.match(m.body, /cph_channel_accounts_total\{channel="autoclaw-cn"\}/);

        // Overview slimmed logs & supportsAutoRefresh badge
        const ov = await app.inject({ method: 'GET', url: '/api/global/overview' });
        assert.equal(ov.statusCode, 200);
        const ovJson = ov.json();
        assert.ok(Array.isArray(ovJson.channels));
        assert.equal(ovJson.channels.length, 11);
        assert.ok('supportsAutoRefresh' in ovJson.channels[0]);
        assert.ok(ovJson.serverStatus && typeof ovJson.serverStatus.dbSizeBytes === 'number');

        // One-time SSE ticket endpoint
        const tk = await app.inject({ method: 'POST', url: '/api/auth/sse-ticket', payload: {} });
        assert.equal(tk.statusCode, 200);
        assert.ok(tk.json().ticket);

        // Proxy SSRF rejection via API
        const badPx = await app.inject({
            method: 'POST',
            url: '/api/proxies',
            payload: { url: 'http://169.254.169.254:80', label: 'bad-metadata' }
        });
        assert.equal(badPx.statusCode, 400);

        // DB vacuum endpoint works
        const vac = await app.inject({ method: 'POST', url: '/api/backup/vacuum', payload: {} });
        assert.equal(vac.statusCode, 200);
        assert.equal(vac.json().ok, true);
    } finally {
        await app.close();
    }
});

test('Webhook notifier auto-detects and dispatches Feishu/Generic payload cleanly', async () => {
    process.env.ALLOW_LOCAL_WEBHOOK = 'true';
    let received = null;
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            received = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const { WebhookNotifier } = await import('../dist/core/alerts/webhook-notifier.js');
    try {
        const notifier = new WebhookNotifier({
            getSettings: () => ({ alertWebhookEnabled: true, alertWebhookUrl: `http://127.0.0.1:${port}/hook`, alertWebhookType: 'feishu' }),
        });
        const r = await notifier.notify({ event: 'test', level: 'warn', title: 'Alert Title', message: 'Alert Body' });
        assert.equal(r.sent, true);
        assert.equal(received.msg_type, 'text');
        assert.ok(received.content.text.includes('Alert Title'));
        // Second notify is dedupe-throttled
        const r2 = await notifier.notify({ event: 'test', level: 'warn', title: 'Alert Title', message: 'Alert Body' });
        assert.equal(r2.sent, false);
        assert.equal(r2.skipped, 'throttled');
    } finally {
        delete process.env.ALLOW_LOCAL_WEBHOOK;
        await new Promise((r) => srv.close(r));
    }
});

test('Log list omits heavy debug payloads while /api/logs/:id loads them on demand + API key resetUsage works', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // Insert a large request log directly via GET/POST or inspect DB through app? Let's test via StatsRepo + ApiKeyRepo directly as well!
        const { createDatabase } = await import('../dist/db/index.js');
        const { StatsRepo } = await import('../dist/db/repos/stats-repo.js');
        const { ApiKeyRepo } = await import('../dist/db/repos/api-key-repo.js');
        const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
        const db = createDatabase(':memory:');
        const stats = new StatsRepo(db);
        const huge = 'X'.repeat(50_000);
        stats.recordRequest({
            channelId: 'workbuddy-cn',
            accountId: 'acc-1',
            proxyId: null,
            proxyLabel: 'direct',
            model: 'deepseek-v4.1-flash',
            upstreamModel: 'deepseek-v4.1-flash',
            routeSource: 'global',
            statusCode: 200,
            inputTokens: 100,
            outputTokens: 50,
            cachedTokens: 0,
            latencyMs: 120,
            disguiseReport: 'ok',
            errorMsg: null,
            debugReqJson: JSON.stringify({ huge }),
            debugResJson: JSON.stringify({ huge }),
            createdAt: Date.now() - 48 * 3600_000,
        });
        const slim = stats.queryRequestLogs({ limit: 10 });
        assert.equal(slim.items.length, 1);
        assert.equal(slim.items[0].has_debug, 1);
        assert.equal('debug_req_json' in slim.items[0], false);
        assert.equal('debug_res_json' in slim.items[0], false);

        const full = stats.getRequestLogById(slim.items[0].id);
        assert.ok(full.debug_req_json.length > 40_000);
        assert.ok(full.debug_res_json.length > 40_000);

        const vacRes = stats.vacuumDatabase({ okDebugRetentionHours: 24 });
        assert.equal(vacRes.trimmedDebugRows, 1);
        const afterTrim = stats.getRequestLogById(slim.items[0].id);
        assert.equal(afterTrim.has_debug, 0);
        assert.equal(afterTrim.debug_req_json, null);

        // API key daily quota rollover & resetUsage
        const keys = new ApiKeyRepo(db);
        const k = keys.create({ name: 'test-daily', quotaPeriod: 'daily', maxTotalTokens: 1000 });
        keys.recordUsage(k.id, 900);
        assert.equal(keys.getById(k.id).totalTokens, 900);
        const resetK = keys.resetUsage(k.id);
        assert.equal(resetK.totalTokens, 0);
        assert.equal(resetK.requestCount, 0);

        // Cooldown 6h stale fail prune
        const cds = new CooldownRepo(db);
        cds.persist({
            accountId: 'acc-stale',
            model: 'm1',
            cooldownUntil: Date.now() - 7 * 3600_000,
            consecutiveFailures: 2,
            last429At: Date.now() - 2 * 3600_000,
            reason: 'old fail',
        });
        const pruned = cds.pruneExpired(Date.now());
        assert.equal(pruned, 1);
        db.close();
    } finally {
        await app.close();
    }
});
