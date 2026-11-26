import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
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
        assert.equal(hJson.channels, 13);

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
        assert.equal(ovJson.channels.length, 13);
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


test('Qoder CN & Intl pods: isolation, 1:1 Responses disguise, OAuth/PAT refresh, error classification & PKCE login', async () => {
    const { createQoderCnChannel } = await import('../dist/channels/qoder-cn/index.js');
    const { createQoderIntlChannel } = await import('../dist/channels/qoder-intl/index.js');
    const { classifyLegacyAccountChannel } = await import('../dist/core/importer/legacy-importer.js');
    const { shouldProactivelyRefreshAccount } = await import('../dist/core/scheduler/channel-scheduler.js');

    let lastPath = '';
    let lastBody = null;
    const mockSrv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            lastPath = req.url || '';
            lastBody = raw ? JSON.parse(raw) : null;
            if (lastPath === '/api/v1/deviceToken/refresh') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    token: 'new-oauth-access-token',
                    refresh_token: 'new-oauth-refresh-token',
                    expires_in: 3600,
                    refresh_token_expires_in: 86400,
                }));
                return;
            }
            if (lastPath === '/api/v1/jobToken/exchange') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    token: 'exchanged-job-token',
                    refresh_token: 'exchanged-job-refresh',
                    expires_in: 7200,
                }));
                return;
            }
            if (lastPath === '/api/v1/jobToken/refresh') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    token: 'refreshed-job-token',
                    refresh_token: 'refreshed-job-refresh',
                    expires_in: 7200,
                }));
                return;
            }
            if (lastPath.startsWith('/qsvr/api/v3/model/list')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    qcode: [
                        { key: 'auto', display_name: 'Auto', enable: true, is_reasoning: true, is_vl: true },
                        { key: 'ultimate', display_name: 'Ultimate', enable: true, is_reasoning: true, is_vl: true, max_input_tokens: 256000, max_output_tokens: 64000 },
                    ],
                }));
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ errorCode: 'NotFound' }));
        });
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;
    const prevCnApi = process.env.QODER_CN_OPENAPI_BASE_URL;
    const prevIntlApi = process.env.QODER_INTL_OPENAPI_BASE_URL;
    const prevCnGw = process.env.QODER_CN_GATEWAY_BASE_URL;
    const prevAllowLocal = process.env.ALLOW_LOCAL_WEBHOOK;
    process.env.ALLOW_LOCAL_WEBHOOK = 'true';

    try {
        const mockTransport = {
            requestJson: async (_acc, req) => {
                const u = new URL(req.url);
                const localUrl = `http://127.0.0.1:${port}${u.pathname}${u.search}`;
                const r = await fetch(localUrl, {
                    method: req.method,
                    headers: req.headers,
                    body: req.body ? JSON.stringify(req.body) : undefined,
                });
                const txt = await r.text();
                let data = null;
                try { data = JSON.parse(txt); } catch {}
                return { status: r.status, headers: r.headers, data, rawText: txt };
            },
        };

        const cnPod = createQoderCnChannel(mockTransport);
        const intlPod = createQoderIntlChannel(mockTransport);

        const cnReq = cnPod.prepareChatRequest(
            { id: 'qcn-1', credentials: { accessToken: 'tok-cn' }, fingerprint: { deviceId: 'dev-1' } },
            {
                model: 'qoder-cn/ultimate',
                upstreamModel: 'qoder-cn/ultimate',
                stream: true,
                body: {
                    messages: [{ role: 'system', content: 'You are Claude Code.' }, { role: 'user', content: 'hi' }],
                    temperature: 0.7,
                    top_p: 0.9,
                    reasoning_effort: 'high',
                    tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
                },
            }
        );
        assert.equal(cnReq.url, 'https://gateway.qoder.com.cn/qsvr/api/v1/responses?AgentId=agent_common');
        assert.equal(cnReq.upstreamProtocol, 'openai-responses');
        assert.equal(cnReq.headers['Cosy-ClientType'], '13');
        assert.equal(cnReq.headers['Cosy-Version'], '1.1.98');
        assert.equal(cnReq.headers['X-Qoder-Region'], undefined);
        assert.equal(cnReq.body.model, 'ultimate');
        assert.equal(cnReq.body.stream, true);
        assert.equal(cnReq.body.store, false);
        assert.equal(cnReq.body.parallel_tool_calls, false);
        assert.equal(cnReq.body.temperature, undefined);
        assert.equal(cnReq.body.top_p, undefined);
        assert.equal(cnReq.body.metadata?.session_type, 'qcode');
        assert.equal(cnReq.body.reasoning?.effort, 'high');
        assert.equal(cnReq.body.reasoning?.summary, undefined);

        const intlReq = intlPod.prepareChatRequest(
            { id: 'qintl-1', credentials: { accessToken: 'tok-intl' }, fingerprint: {} },
            { model: 'auto', upstreamModel: 'auto', stream: true, body: { messages: [{ role: 'user', content: 'hello' }] } }
        );
        assert.equal(intlReq.url, 'https://api.qoder.sh/qsvr/api/v1/responses?AgentId=agent_common');
        assert.equal(intlReq.headers['X-Qoder-Region'], '2');

        // Error classifications
        assert.equal(cnPod.classifyUpstreamError(401, { code: 'TOKEN_INVALID' }), 'token_expired');
        assert.equal(cnPod.classifyUpstreamError(403, { code: '10605' }), 'quota_limited');
        assert.equal(cnPod.classifyUpstreamError(429, { message: 'rate limit' }), 'quota_limited');
        assert.equal(cnPod.classifyUpstreamError(406, {}), 'content_blocked');

        // Refresh flows (OAuth & PAT pt-)
        process.env.QODER_CN_OPENAPI_BASE_URL = `http://127.0.0.1:${port}`;
        process.env.QODER_CN_GATEWAY_BASE_URL = `http://127.0.0.1:${port}/qsvr`;
        process.env.QODER_INTL_OPENAPI_BASE_URL = `http://127.0.0.1:${port}`;

        const oauthRefreshed = await intlPod.refreshCredentials({
            id: 'qintl-1',
            credentials: { authKind: 'oauth', accessToken: 'old', refreshToken: 'ref-1' },
        });
        assert.equal(lastPath, '/api/v1/deviceToken/refresh');
        assert.equal(lastBody.refresh_token, 'ref-1');
        assert.equal(oauthRefreshed.credentials.accessToken, 'new-oauth-access-token');

        const patExchanged = await cnPod.refreshCredentials({
            id: 'qcn-pat',
            credentials: { accessToken: 'pt-test-pat-123' },
            fingerprint: { machineId: 'm-123' },
        });
        assert.equal(lastPath, '/api/v1/jobToken/exchange');
        assert.equal(lastBody.personal_token, 'pt-test-pat-123');
        assert.equal(patExchanged.credentials.accessToken, 'exchanged-job-token');
        assert.equal(patExchanged.credentials.personalToken, 'pt-test-pat-123');

        const patRefreshed = await cnPod.refreshCredentials({
            id: 'qcn-pat',
            credentials: patExchanged.credentials,
            fingerprint: { machineId: 'm-123' },
        });
        assert.equal(lastPath, '/api/v1/jobToken/refresh');
        assert.equal(patRefreshed.credentials.accessToken, 'refreshed-job-token');

        // Proactive scheduler recognizes both raw PAT and expiring refreshToken
        assert.equal(shouldProactivelyRefreshAccount('qoder-cn', { credentials: { accessToken: 'pt-abc' } }), true);
        assert.equal(shouldProactivelyRefreshAccount('qoder-cn', { credentials: { accessToken: 'tok', refreshToken: 'r', expiresAt: Date.now() + 60_000 } }), true);

        // Model catalog sync
        const synced = await cnPod.syncModels({ id: 'qcn-1', credentials: { accessToken: 'tok-cn' } });
        assert.equal(synced.length, 2);
        assert.equal(synced[1].modelId, 'ultimate');

        // Deep audit regression 1: drt- prefix forces deviceToken/refresh even if personalToken exists, and pt- in refreshToken uses jobToken/exchange
        const drtRefreshed = await intlPod.refreshCredentials({
            id: 'qintl-drt',
            credentials: { accessToken: 'old', refreshToken: 'drt-device-rt-1', personalToken: 'pt-stale' },
        });
        assert.equal(lastPath, '/api/v1/deviceToken/refresh');
        assert.equal(lastBody.refresh_token, 'drt-device-rt-1');
        assert.equal(drtRefreshed.credentials.authKind, 'oauth');

        const patInRefresh = await cnPod.refreshCredentials({
            id: 'qcn-pat-ref',
            credentials: { accessToken: 'old-access', refreshToken: 'pt-pasted-in-refresh-field' },
        });
        assert.equal(lastPath, '/api/v1/jobToken/exchange');
        assert.equal(lastBody.personal_token, 'pt-pasted-in-refresh-field');
        assert.equal(patInRefresh.credentials.personalToken, 'pt-pasted-in-refresh-field');

        // Deep audit regression 2: website endpoint normalizes to gatewayBaseUrl & tool role array unwraps cleanly
        const siteNormReq = cnPod.prepareChatRequest(
            { id: 'qcn-site', credentials: { accessToken: 'tok', endpoint: 'https://qoder.cn/' }, fingerprint: {} },
            {
                model: 'auto',
                upstreamModel: 'auto',
                stream: true,
                body: {
                    messages: [
                        { role: 'user', content: 'run ping' },
                        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
                        { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'pong-ok' }] },
                    ],
                    tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
                },
            }
        );
        assert.equal(siteNormReq.url, 'https://gateway.qoder.com.cn/qsvr/api/v1/responses?AgentId=agent_common');
        assert.equal(siteNormReq.body.input.find((i) => i.type === 'function_call_output')?.output, 'pong-ok');
        assert.equal(siteNormReq.body.tools[0].strict, false);

        // Deep audit regression 3: parseOpenAiResponsesSseStream handles output_item.done without deltas & refusal deltas
        const { parseOpenAiResponsesSseStream } = await import('../dist/core/protocol/stream-translator.js');
        const sseEvents = [];
        for await (const ev of parseOpenAiResponsesSseStream([
            'data: {"type":"response.output_item.done","item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"think-1"}]}}\n\n',
            'data: {"type":"response.output_item.done","item":{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"hello-done"}]}}\n\n',
            `data: ${JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":1}' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 }, output: [{ type: 'function_call' }] } })}\n\n`,
        ])) {
            sseEvents.push(ev);
        }
        assert.equal(sseEvents.find((e) => e.type === 'reasoning')?.text, 'think-1');
        assert.equal(sseEvents.find((e) => e.type === 'text')?.text, 'hello-done');
        assert.equal(sseEvents.find((e) => e.type === 'tool_call' && e.name === 'lookup')?.id, 'call_abc');
        assert.equal(sseEvents.find((e) => e.type === 'tool_call' && e.argumentsDelta)?.argumentsDelta, '{"q":1}');
        assert.equal(sseEvents.find((e) => e.type === 'finish')?.reason, 'tool_calls');

        // Legacy importer classification
        assert.equal(classifyLegacyAccountChannel({ provider: 'qoder', region: 'cn' }), 'qoder-cn');
        assert.equal(classifyLegacyAccountChannel({ provider: 'qodercli', endpoint: 'https://gateway.qoder.com.cn/qsvr' }), 'qoder-cn');
        assert.equal(classifyLegacyAccountChannel({ provider: 'qoder', region: 'intl' }), 'qoder-intl');
        assert.equal(classifyLegacyAccountChannel({ endpoint: 'https://api.qoder.sh/qsvr' }), 'qoder-intl');

        // Live app overview + PKCE login session start
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            const ov = await app.inject({ method: 'GET', url: '/api/global/overview' });
            assert.equal(ov.statusCode, 200);
            const chIds = ov.json().channels.map((c) => c.channelId ?? c.id ?? c.meta?.id);
            assert.ok(chIds.includes('qoder-cn'));
            assert.ok(chIds.includes('qoder-intl'));

            const m = await app.inject({ method: 'GET', url: '/metrics' });
            assert.match(m.body, /cph_channel_accounts_total\{channel="qoder-cn"\}/);
            assert.match(m.body, /cph_channel_accounts_total\{channel="qoder-intl"\}/);

            const loginCn = await app.inject({
                method: 'POST',
                url: '/api/channels/qoder-cn/login/start',
                payload: { mode: 'poll', proxyMode: 'direct', useCloudBrowser: false },
            });
            assert.equal(loginCn.statusCode, 200);
            const sessCn = loginCn.json();
            assert.equal(sessCn.mode, 'poll');
            assert.ok(sessCn.authUrl.startsWith('https://qoder.cn/device/selectAccounts?'));
            assert.ok(sessCn.authUrl.includes('challenge_method=S256'));
            assert.ok(sessCn.authUrl.includes('client_id=ecaf4a7a-5e5b-4659-9a95-7a1570012a41'));

            const loginIntl = await app.inject({
                method: 'POST',
                url: '/api/channels/qoder-intl/login/start',
                payload: { mode: 'poll', proxyMode: 'direct', useCloudBrowser: false },
            });
            assert.equal(loginIntl.statusCode, 200);
            const sessIntl = loginIntl.json();
            assert.ok(sessIntl.authUrl.startsWith('https://qoder.com/device/selectAccounts?'));

            await app.inject({ method: 'POST', url: `/api/channels/qoder-cn/login/cancel/${sessCn.loginId}`, payload: {} });
            await app.inject({ method: 'POST', url: `/api/channels/qoder-intl/login/cancel/${sessIntl.loginId}`, payload: {} });
        } finally {
            await app.close();
        }
    } finally {
        if (prevCnApi === undefined) delete process.env.QODER_CN_OPENAPI_BASE_URL; else process.env.QODER_CN_OPENAPI_BASE_URL = prevCnApi;
        if (prevIntlApi === undefined) delete process.env.QODER_INTL_OPENAPI_BASE_URL; else process.env.QODER_INTL_OPENAPI_BASE_URL = prevIntlApi;
        if (prevCnGw === undefined) delete process.env.QODER_CN_GATEWAY_BASE_URL; else process.env.QODER_CN_GATEWAY_BASE_URL = prevCnGw;
        if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_WEBHOOK; else process.env.ALLOW_LOCAL_WEBHOOK = prevAllowLocal;
        await new Promise((r) => mockSrv.close(r));
    }
});

test('Multi-period Overview Analytics: today/yesterday/week/month/monthly12m, daily backfill & period scoping', async () => {
    const tmpDb = path.join(os.tmpdir(), `cph-smoke-ov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.db`);
    const { createDatabase } = await import('../dist/db/index.js');
    const { StatsRepo } = await import('../dist/db/repos/stats-repo.js');
    const seedDb = createDatabase(tmpDb);
    const seedStats = new StatsRepo(seedDb);
    try {
        const now = Date.now();
        const bj = new Date(now + 8 * 3600_000);
        const y = bj.getUTCFullYear();
        const m = bj.getUTCMonth();
        const d = bj.getUTCDate();
        const pad2 = (n) => String(n).padStart(2, '0');
        const todayNoonMs = Date.UTC(y, m, d, 12, 0, 0) - 8 * 3600_000;
        const yesterdayNoonMs = todayNoonMs - 86400_000;
        const prevMonthDt = new Date(Date.UTC(y, m - 1, 15, 12, 0, 0));
        const prevMonthMs = prevMonthDt.getTime() - 8 * 3600_000;
        const prevMonthKey = `${prevMonthDt.getUTCFullYear()}-${pad2(prevMonthDt.getUTCMonth() + 1)}`;

        // Record requests across Today, Yesterday, Prev Month, plus a test request (excluded)
        seedStats.recordRequest({
            channelId: 'qoder-cn', accountId: 'acc-ds-1', proxyId: null, model: 'deepseek-chat', upstreamModel: 'deepseek-chat',
            statusCode: 200, inputTokens: 1000, outputTokens: 200, cachedTokens: 400, latencyMs: 500, ttftMs: 100,
            apiKeyId: 'k1', apiKeyName: 'Key-Alpha', creditsCost: 1.5, createdAt: todayNoonMs,
        });
        seedStats.recordRequest({
            channelId: 'custom-api', accountId: 'acc-cl-1', proxyId: null, model: 'claude-sonnet-4', upstreamModel: 'claude-sonnet-4',
            statusCode: 200, inputTokens: 2000, outputTokens: 500, cachedTokens: 1000, latencyMs: 800, ttftMs: 200,
            apiKeyId: 'k2', apiKeyName: 'Key-Beta', creditsCost: 4.0, createdAt: yesterdayNoonMs,
        });
        seedStats.recordRequest({
            channelId: 'qoder-cn', accountId: 'acc-ds-1', proxyId: null, model: 'deepseek-reasoner', upstreamModel: 'deepseek-reasoner',
            statusCode: 500, inputTokens: 500, outputTokens: 0, cachedTokens: 0, latencyMs: 1200,
            apiKeyId: 'k1', apiKeyName: 'Key-Alpha', creditsCost: 0, createdAt: prevMonthMs,
        });
        // Interactive test run must NOT pollute overview analytics
        seedStats.recordRequest({
            channelId: 'qoder-cn', accountId: 'acc-ds-1', proxyId: null, model: 'deepseek-chat', upstreamModel: 'deepseek-chat',
            statusCode: 200, inputTokens: 99999, outputTokens: 99999, cachedTokens: 0, latencyMs: 100, isTest: true, createdAt: todayNoonMs,
        });

        // Simulate legacy daily rollup row missing credits_cost and verify startup backfill works!
        seedDb.prepare("UPDATE channel_daily_stats SET credits_cost = 0, total_latency_ms = 0, error_requests = 0").run();
        seedDb.prepare("DELETE FROM app_meta WHERE key = 'daily_rollup_backfill_v1'").run();
        seedDb.close();

        const app = await buildApp({ dbPath: tmpDb, disableScheduler: true });
        try {
        const resAll = await app.inject({ method: 'GET', url: '/api/global/overview' });
        assert.equal(resAll.statusCode, 200);
        const bodyAll = resAll.json();
        assert.equal(bodyAll.overview.totalRequests, 3);
        assert.equal(bodyAll.overview.totalTokens, 4200);
        assert.equal(bodyAll.periods.today.requests, 1);
        assert.equal(bodyAll.periods.today.totalTokens, 1200);
        assert.equal(bodyAll.periods.today.creditsCost, 1.5);
        assert.equal(bodyAll.periods.yesterday.requests, 1);
        assert.equal(bodyAll.periods.yesterday.totalTokens, 2500);
        assert.equal(bodyAll.periods.last7d.requests, 2);
        assert.equal(bodyAll.periods.last7d.totalTokens, 3700);
        assert.equal(bodyAll.periods.prevMonth.requests, 1);
        assert.equal(bodyAll.periods.prevMonth.totalTokens, 500);
        assert.equal(bodyAll.todayHourly.length, 24);
        assert.equal(bodyAll.weekly12w.length, 12);
        assert.equal(bodyAll.monthly12m.length, 12);
        const prevMonthPt = bodyAll.monthly12m.find((mItem) => mItem.monthKey === prevMonthKey);
        assert.ok(prevMonthPt, 'expected prevMonthKey in monthly12m');
        assert.equal(prevMonthPt.requests, 1);
        assert.equal(prevMonthPt.totalTokens, 500);

        // Today scoping checks: today only sees deepseek Key-Alpha (1200 tokens), excludes yesterday & prev month
        const resToday = await app.inject({ method: 'GET', url: '/api/global/overview?period=today' });
        assert.equal(resToday.statusCode, 200);
        const bodyToday = resToday.json();
        assert.equal(bodyToday.period, 'today');
        assert.equal(bodyToday.scopedOverview.requests, 1);
        assert.equal(bodyToday.scopedOverview.totalTokens, 1200);
        assert.equal(bodyToday.byModel.length, 1);
        assert.equal(bodyToday.byModel[0].model, 'deepseek-chat');
        assert.equal(bodyToday.byApiKey.length, 1);
        assert.equal(bodyToday.byApiKey[0].keyName, 'Key-Alpha');

        // Channel filter check
        const resDs = await app.inject({ method: 'GET', url: '/api/global/overview?period=all&analyticsChannelId=qoder-cn' });
        assert.equal(resDs.statusCode, 200);
        const bodyDs = resDs.json();
        assert.equal(bodyDs.scopedOverview.requests, 2);
        assert.equal(bodyDs.scopedOverview.totalTokens, 1700);
        const dsCh = bodyDs.channels.find((c) => c.channelId === 'qoder-cn');
        assert.equal(dsCh.periodStats.today.requests, 1);
        assert.equal(dsCh.periodStats.today.totalTokens, 1200);
        } finally {
            await app.close();
        }
    } finally {
        for (const ext of ['', '-wal', '-shm']) {
            try { fs.unlinkSync(tmpDb + ext); } catch {}
        }
    }
});

test('Custom API upgrades: wildcard mapping, key-pool telemetry, preflight detect, probe-keys, test-chat & prune-dead-keys', async () => {
    const {
        createCustomApiChannel,
        resolveCustomApiMappedModel,
        matchCustomApiAccountModel,
        getCustomApiKeyPoolStatus,
        recordCustomApiKeyResult,
        markCustomApiKeyFailed,
    } = await import('../dist/channels/custom-api/index.js');

    // Wildcard model mapping & extraBodyJson & timeoutMsOverride
    const dummyAcc = {
        id: 'capi-map-test',
        credentials: {
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-test-1',
            upstreamProtocol: 'openai-chat',
            modelMapping: 'claude-*=anthropic/claude-*\ngpt4o=openai/gpt-4o',
            extraBodyJson: '{"temperature":0.4,"max_tokens":2048}',
            timeoutMs: '95000',
        },
    };
    assert.equal(resolveCustomApiMappedModel(dummyAcc, 'gpt4o'), 'openai/gpt-4o');
    assert.equal(resolveCustomApiMappedModel(dummyAcc, 'claude-sonnet-4-5'), 'anthropic/claude-sonnet-4-5');
    assert.equal(matchCustomApiAccountModel(dummyAcc, 'claude-opus-4'), 'glob');

    const pod = createCustomApiChannel({ async requestJson() { throw new Error('unused'); }, async requestStream() { throw new Error('unused'); } });
    const prep = pod.prepareChatRequest(dummyAcc, {
        model: 'claude-sonnet-4-5',
        upstreamModel: 'claude-sonnet-4-5',
        protocol: 'openai',
        stream: false,
        body: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(prep.body.model, 'anthropic/claude-sonnet-4-5');
    assert.equal(prep.body.temperature, 0.4);
    assert.equal(prep.body.max_tokens, 2048);
    assert.equal(prep.timeoutMsOverride, 95000);

    // Mock upstream server for live Custom API endpoint routes
    const mockSrv = http.createServer((req, res) => {
        const authHdr = String(req.headers.authorization || '');
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            if (req.url === '/v1/models') {
                if (authHdr.includes('sk-bad-401')) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'custom-model-a' }, { id: 'custom-model-b' }] }));
                return;
            }
            if (req.url === '/user/balance') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ balance_infos: [{ total_balance: '42.5', currency: 'CNY' }] }));
                return;
            }
            if (req.url === '/v1/chat/completions') {
                const body = raw ? JSON.parse(raw) : {};
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl-test',
                    model: body.model || 'custom-model-a',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'OK from mock' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
                }));
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
        });
    });
    await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
    const port = mockSrv.address().port;
    const prevAllowLocalUp = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';

    try {
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            // Fail-Closed check on preflight detect
            const badProxyDetect = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/detect',
                payload: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-good-1', proxyMode: 'bound', proxyId: 'non-existent-px' },
            });
            assert.equal(badProxyDetect.statusCode, 400);

            // Preflight detect succeeds & returns latency + models + balance
            const detectRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/detect',
                payload: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-good-1', balanceEndpoint: '/user/balance' },
            });
            assert.equal(detectRes.statusCode, 200);
            const detectJson = detectRes.json();
            assert.equal(detectJson.ok, true);
            assert.equal(detectJson.modelsCount, 2);
            assert.deepEqual(detectJson.sampleModels, ['custom-model-a', 'custom-model-b']);
            assert.equal(detectJson.balance.remain, 42.5);

            // Create merged multi-key pool (1 valid key + 1 dead 401 key)
            const batchRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/accounts/batch',
                payload: {
                    mode: 'merge',
                    namePrefix: 'MockPool',
                    baseUrl: `http://127.0.0.1:${port}/v1`,
                    apiKeysText: 'sk-good-1\nsk-bad-401',
                    upstreamProtocol: 'openai-chat',
                    supportedModels: 'custom-model-a,custom-model-b',
                },
            });
            assert.equal(batchRes.statusCode, 200);
            const accId = batchRes.json().accounts[0].id;

            // Probe all keys in pool concurrently
            const probeKeysRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${accId}/probe-keys`,
                payload: {},
            });
            assert.equal(probeKeysRes.statusCode, 200);
            const pkJson = probeKeysRes.json();
            assert.equal(pkJson.totalKeys, 2);
            assert.equal(pkJson.healthyKeys, 1);
            assert.equal(pkJson.invalidKeys, 1);
            assert.equal(pkJson.keyStatuses[0].healthy, true);
            assert.equal(pkJson.keyStatuses[1].inCooldown, true);
            assert.equal(pkJson.keyStatuses[1].lastStatus, 401);

            // Runtime telemetry includes keyStatuses
            const rtRes = await app.inject({ method: 'GET', url: '/api/channels/custom-api/runtime' });
            assert.equal(rtRes.statusCode, 200);
            const rtJson = rtRes.json();
            assert.equal(rtJson.totalKeys, 2);
            assert.equal(rtJson.healthyKeys, 1);
            assert.equal(rtJson.cooledKeys, 1);

            // Single specific-key interactive test-chat
            const chatRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${accId}/test-chat`,
                payload: { model: 'custom-model-a', protocol: 'openai', keyIndex: 0, prompt: 'ping' },
            });
            assert.equal(chatRes.statusCode, 200);
            const chatJson = chatRes.json();
            assert.equal(chatJson.ok, true);
            assert.equal(chatJson.keyIndex, 0);
            assert.equal(chatJson.replyPreview, 'OK from mock');
            assert.equal(chatJson.usage.total_tokens, 15);

            // Prune dead 401 key while keeping healthy key intact
            const pruneRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${accId}/prune-dead-keys`,
                payload: {},
            });
            assert.equal(pruneRes.statusCode, 200);
            const pruneJson = pruneRes.json();
            assert.equal(pruneJson.removedCount, 1);
            assert.equal(pruneJson.remainingKeys, 1);
            assert.equal(pruneJson.keyStatuses.length, 1);
            assert.equal(pruneJson.keyStatuses[0].healthy, true);

            // Verify recordCustomApiKeyResult & markCustomApiKeyFailed helpers work directly
            recordCustomApiKeyResult('acc-helper', 'sk-h-1', { ok: true, latencyMs: 88, statusCode: 200 });
            markCustomApiKeyFailed('acc-helper', 'sk-h-2', 30_000, 'rate limit', 429);
            const hStatuses = getCustomApiKeyPoolStatus({ id: 'acc-helper', credentials: { apiKey: 'sk-h-1,sk-h-2' } });
            assert.equal(hStatuses[0].successCount, 1);
            assert.equal(hStatuses[1].inCooldown, true);
            assert.equal(hStatuses[1].lastStatus, 429);
        } finally {
            await app.close();
        }
    } finally {
        if (prevAllowLocalUp === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocalUp;
        await new Promise((r) => mockSrv.close(r));
    }
});
