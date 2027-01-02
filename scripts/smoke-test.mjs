import './release-verification-test.mjs';
import './automation-regression.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from '../dist/app.js';
import { isPrivateOrReservedIp, assertSafeOutboundUrl, assertSafeProxyHost } from '../dist/core/egress/ssrf-guard.js';

const APP_PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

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
        assert.equal(hJson.channels, 17);
        assert.equal(hJson.ready, true);
        assert.equal((await app.inject('/ready')).statusCode, 200);
        assert.equal((await app.inject('/assets/not-a-real-module.js')).statusCode, 404);

        // CSP & security headers present on HTML
        const root = await app.inject({ method: 'GET', url: '/' });
        assert.equal(root.statusCode, 200);
        assert.ok(root.headers['content-security-policy']?.includes("script-src 'self'"));
        assert.equal(root.headers['x-content-type-options'], 'nosniff');

        // Prometheus metrics accessible from local inject without proxy headers
        const m = await app.inject({ method: 'GET', url: '/metrics' });
        assert.equal(m.statusCode, 200);
        assert.match(m.body, /cph_channel_accounts_total\{channel="workbuddy-cn"\}/);

        // Overview slimmed logs & supportsAutoRefresh badge
        const ov = await app.inject({ method: 'GET', url: '/api/global/overview' });
        assert.equal(ov.statusCode, 200);
        const ovJson = ov.json();
        assert.ok(Array.isArray(ovJson.channels));
        assert.equal(ovJson.channels.length, 17);
        assert.ok(ovJson.channels.some((c) => c.channelId === 'workbuddy-cn'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'raccoon'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'aws-quick'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'phanthy-work'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'codex'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'muse'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'muse-ai'));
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
        assert.equal(cnReq.headers['Cosy-Version'], '1.2.9');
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
        const yestInPrevMonth = d === 1;
        assert.equal(bodyAll.periods.prevMonth.requests, yestInPrevMonth ? 2 : 1);
        assert.equal(bodyAll.periods.prevMonth.totalTokens, yestInPrevMonth ? 3000 : 500);
        assert.equal(bodyAll.todayHourly.length, 24);
        assert.equal(bodyAll.weekly12w.length, 12);
        assert.equal(bodyAll.monthly12m.length, 12);
        const prevMonthPt = bodyAll.monthly12m.find((mItem) => mItem.monthKey === prevMonthKey);
        assert.ok(prevMonthPt, 'expected prevMonthKey in monthly12m');
        assert.equal(prevMonthPt.requests, yestInPrevMonth ? 2 : 1);
        assert.equal(prevMonthPt.totalTokens, yestInPrevMonth ? 3000 : 500);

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


test('Codex remote compaction v2: unit + E2E streaming/non-streaming + compaction replay', async () => {
    const http = await import('node:http');
    const {
        hasResponsesCompactionTrigger,
        encodeCompactionCapsule,
        decodeCompactionCapsule,
        responsesBodyToOpenAiChat,
    } = await import('../dist/core/protocol/canonical.js');
    const {
        parseOpenAiResponsesSseStream,
        openGatedCanonicalStream,
    } = await import('../dist/core/protocol/stream-translator.js');

    // 1. Unit checks: trigger detection + UTF-8 capsule round-trip
    assert.equal(hasResponsesCompactionTrigger({ input: [{ type: 'message', role: 'user', content: 'hi' }] }), false);
    assert.equal(hasResponsesCompactionTrigger({ input: [{ type: 'message', role: 'user', content: 'hi' }, { type: 'compaction_trigger' }] }), true);
    const capsule = encodeCompactionCapsule('已完成修复：路径 /opt/channel-proxy-hub ✅');
    assert.ok(capsule.startsWith('cph_cmp_v1:'));
    assert.equal(decodeCompactionCapsule(capsule), '已完成修复：路径 /opt/channel-proxy-hub ✅');
    assert.equal(decodeCompactionCapsule('gAAAAABforeignOpaqueOpenAiToken'), null);

    // 2. Unit check: compaction_trigger flattens tools/images, strips tools/tool_choice, decodes prior capsule
    const chatReq = responsesBodyToOpenAiChat({
        model: 'deepseek-v4.1-flash',
        stream: true,
        instructions: 'You are Codex.',
        tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }],
        tool_choice: 'auto',
        input: [
            { type: 'compaction', id: 'cmp_prev', encrypted_content: capsule },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check build' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
            { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
            { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: 'data:image/png;base64,BBBB' }] },
            { type: 'compaction_trigger' },
        ],
    });
    assert.equal(chatReq.tools, undefined);
    assert.equal(chatReq.tool_choice, undefined);
    assert.equal(chatReq.messages[0].role, 'system');
    assert.equal(chatReq.messages[chatReq.messages.length - 1].role, 'user');
    assert.ok(chatReq.messages[chatReq.messages.length - 1].content.includes('CONTEXT CHECKPOINT COMPACTION'));
    const joinedAll = chatReq.messages.map((m) => String(m.content || '')).join('\n');
    assert.ok(joinedAll.includes('已完成修复：路径 /opt/channel-proxy-hub ✅'));
    assert.ok(joinedAll.includes('[Tool call: exec_command]'));
    assert.ok(joinedAll.includes('[image omitted during compaction]'));
    assert.ok(!joinedAll.includes('AAAA') && !joinedAll.includes('BBBB'));

    // 3. Unit check: replay turn expands our compaction capsule back into context
    const replayChat = responsesBodyToOpenAiChat({
        model: 'deepseek-v4.1-flash',
        stream: true,
        input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue fixing' }] },
            { type: 'compaction', id: 'cmp_1', encrypted_content: capsule },
        ],
    });
    assert.equal(replayChat.messages.length, 2);
    assert.equal(replayChat.messages[1].role, 'user');
    assert.ok(replayChat.messages[1].content.includes('已完成修复：路径 /opt/channel-proxy-hub ✅'));

    // 4. Unit check: native Responses upstream compaction item passes parseOpenAiResponsesSseStream & First-Chunk Gate
    const nativeEvents = parseOpenAiResponsesSseStream([
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"cmp_native_1","type":"compaction","encrypted_content":"gAAAAABnative"}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"id":"cmp_native_1","type":"compaction","encrypted_content":"gAAAAABnative"}],"usage":{"input_tokens":100,"output_tokens":20}}}\n\n',
    ]);
    const gatedNative = await openGatedCanonicalStream(nativeEvents);
    const collectedNative = [];
    for await (const ev of gatedNative.stream) collectedNative.push(ev);
    assert.ok(collectedNative.some((e) => e.type === 'compaction' && e.id === 'cmp_native_1' && e.encryptedContent === 'gAAAAABnative'));

    // 5. E2E gateway test: streaming + non-streaming compaction v2 + follow-up replay against mock upstream
    const capturedBodies = [];
    const mockSrv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const parsed = JSON.parse(body || '{}');
            capturedBodies.push(parsed);
            if (req.url === '/v1/chat/completions') {
                const isCompacting = Array.isArray(parsed.messages) &&
                    parsed.messages.some((m) => typeof m.content === 'string' && m.content.includes('CONTEXT CHECKPOINT COMPACTION'));
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
                if (isCompacting) {
                    res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"analyzing history..."},"finish_reason":null}]}\n\n');
                    res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Handoff: SECRET_STATE_42 verified in /opt/app."},"finish_reason":null}]}\n\n');
                    res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50000,"completion_tokens":32,"prompt_tokens_details":{"cached_tokens":40000}}}\n\n');
                } else {
                    const sawSecret = JSON.stringify(parsed.messages).includes('SECRET_STATE_42');
                    res.write(`data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Resumed with secret=${sawSecret}"},"finish_reason":null}]}\n\n`);
                    res.write('data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":500,"completion_tokens":10}}\n\n');
                }
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const port = mockSrv.address().port;
    const prevAllowLocalUp = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';
    try {
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            const addAcc = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/accounts',
                payload: {
                    name: 'MockChatCompact',
                    proxyMode: 'direct',
                    credentials: {
                        baseUrl: `http://127.0.0.1:${port}/v1`,
                        apiKey: 'sk-test-compact',
                        upstreamProtocol: 'openai-chat',
                        supportedModels: 'compact-test-model',
                    },
                },
            });
            assert.equal(addAcc.statusCode, 200);

            // 5a. Streaming remote compaction v2 request
            const sseRes = await app.inject({
                method: 'POST',
                url: '/v1/responses',
                headers: {
                    'x-codex-beta-features': 'remote_compaction_v2',
                },
                payload: {
                    model: 'compact-test-model',
                    stream: true,
                    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }],
                    input: [
                        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Work on SECRET_STATE_42' }] },
                        { type: 'function_call', call_id: 'call_x', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
                        { type: 'function_call_output', call_id: 'call_x', output: '/opt/app' },
                        { type: 'compaction_trigger' },
                    ],
                },
            });
            assert.equal(sseRes.statusCode, 200);
            assert.equal(capturedBodies[0].tools, undefined);
            const events = [];
            for (const block of sseRes.body.split('\n\n')) {
                const lines = block.trim().split('\n');
                const evLine = lines.find((l) => l.startsWith('event:'));
                const dataLine = lines.find((l) => l.startsWith('data:'));
                if (evLine && dataLine) {
                    events.push({ event: evLine.slice(6).trim(), data: JSON.parse(dataLine.slice(5).trim()) });
                }
            }
            const doneItems = events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item);
            assert.equal(doneItems.length, 1, 'must emit exactly 1 output_item.done');
            assert.equal(doneItems[0].type, 'compaction');
            assert.ok(typeof doneItems[0].encrypted_content === 'string' && doneItems[0].encrypted_content.startsWith('cph_cmp_v1:'));
            const completedEv = events.find((e) => e.event === 'response.completed');
            assert.ok(completedEv);
            assert.equal(completedEv.data.response.output.length, 1);
            assert.equal(completedEv.data.response.output[0].type, 'compaction');
            assert.equal(completedEv.data.response.usage.input_tokens, 50000);
            assert.equal(decodeCompactionCapsule(doneItems[0].encrypted_content), 'Handoff: SECRET_STATE_42 verified in /opt/app.');

            // 5b. Follow-up replay turn using the returned compaction item
            const replayRes = await app.inject({
                method: 'POST',
                url: '/v1/responses',
                payload: {
                    model: 'compact-test-model',
                    stream: false,
                    input: [
                        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue now' }] },
                        doneItems[0],
                    ],
                },
            });
            assert.equal(replayRes.statusCode, 200);
            const replayJson = replayRes.json();
            assert.equal(replayJson.output_text, 'Resumed with secret=true');

            // 5c. Non-streaming remote compaction v2 request
            const jsonRes = await app.inject({
                method: 'POST',
                url: '/v1/responses',
                payload: {
                    model: 'compact-test-model',
                    stream: false,
                    input: [
                        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize' }] },
                        { type: 'compaction_trigger' },
                    ],
                },
            });
            assert.equal(jsonRes.statusCode, 200);
            const jBody = jsonRes.json();
            assert.equal(jBody.output.length, 1);
            assert.equal(jBody.output[0].type, 'compaction');
            assert.equal(decodeCompactionCapsule(jBody.output[0].encrypted_content), 'Handoff: SECRET_STATE_42 verified in /opt/app.');
        } finally {
            await app.close();
        }
    } finally {
        if (prevAllowLocalUp === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocalUp;
        await new Promise((r) => mockSrv.close(r));
    }
});


test('Responses multimodal function_call_output extracts input_image without JSON.stringify token blowup', async () => {
    const { responsesBodyToOpenAiChat } = await import('../dist/core/protocol/canonical.js');
    const fakePng = 'data:image/png;base64,' + 'A'.repeat(20000);
    const out = responsesBodyToOpenAiChat({
        model: 'deepseek-v4.1-flash',
        stream: true,
        input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect screenshot and file' }] },
            { type: 'function_call', call_id: 'call_img', name: 'view_image', arguments: '{"path":"a.png"}' },
            { type: 'function_call', call_id: 'call_txt', name: 'read_file', arguments: '{"path":"a.txt"}' },
            { type: 'function_call_output', call_id: 'call_img', output: [{ type: 'input_image', image_url: fakePng }] },
            { type: 'function_call_output', call_id: 'call_txt', output: 'hello world' },
        ],
    });
    // Order MUST be: user, assistant(2 tool_calls), tool(call_img), tool(call_txt), user(image_url)
    assert.equal(out.messages.length, 5);
    assert.equal(out.messages[1].role, 'assistant');
    assert.equal(out.messages[1].tool_calls.length, 2);
    assert.equal(out.messages[2].role, 'tool');
    assert.equal(out.messages[2].tool_call_id, 'call_img');
    assert.ok(!String(out.messages[2].content).includes('AAAA'), 'tool content must NOT contain raw base64 string');
    assert.equal(out.messages[3].role, 'tool');
    assert.equal(out.messages[3].tool_call_id, 'call_txt');
    assert.equal(out.messages[3].content, 'hello world');
    assert.equal(out.messages[4].role, 'user');
    assert.ok(Array.isArray(out.messages[4].content));
    const imgPart = out.messages[4].content.find((p) => p.type === 'image_url');
    assert.ok(imgPart && imgPart.image_url?.url === fakePng);
});


test('parseAnthropicSseStream detects HTTP 200 JSON code/msg business errors (e.g. ZCode 1005)', async () => {
    const { parseAnthropicSseStream } = await import('../dist/core/protocol/stream-translator.js');
    const evs = [];
    for await (const ev of parseAnthropicSseStream(['{"code":1005,"msg":"exceed quota limit","logid":"abc"}'])) {
        evs.push(ev);
    }
    assert.equal(evs.length, 1);
    assert.equal(evs[0].type, 'error');
    assert.equal(evs[0].message, 'exceed quota limit');
    assert.equal(evs[0].statusCode, 429);
    assert.equal(evs[0].rawPayload?.code, 1005);
});


test('All channel classifiers treat 5xx/408 as transient, /v1/models hides unusable models, and route save validates catalog', async () => {
    const { classifyWorkBuddyError } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const { createRaccoonChannel } = await import('../dist/channels/raccoon/index.js');
    const { createZCodeCnChannel } = await import('../dist/channels/zcode-cn/index.js');
    const { createModelScopeCnChannel } = await import('../dist/channels/modelscope-cn/index.js');
    const { createTraeChannel } = await import('../dist/channels/trae/index.js');

    assert.equal(classifyWorkBuddyError(502, {}), 'transient');
    assert.equal(classifyWorkBuddyError(408, {}), 'transient');
    assert.equal(createRaccoonChannel({}).classifyUpstreamError(500, {}), 'transient');
    assert.equal(createZCodeCnChannel({}).classifyUpstreamError(503, {}), 'transient');
    assert.equal(createModelScopeCnChannel({}).classifyUpstreamError(500, {}), 'transient');
    assert.equal(createTraeChannel({}).classifyUpstreamError(500, {}), 'transient');

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // Seed models for raccoon, no accounts yet -> /v1/models must return empty (unusable hidden)
        const emptyModels = await app.inject({ method: 'GET', url: '/v1/models?includeChannels=1' });
        assert.equal(emptyModels.statusCode, 200);
        assert.deepEqual(emptyModels.json().data, []);

        // Saving a global route with a mismatched model on raccoon must be rejected with 400
        const badRoute = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3',
                enabled: true,
                targets: [{ channelId: 'raccoon', upstreamModel: 'zaicoding_glm-5.3', priority: 1, enabled: true }],
            },
        });
        assert.equal(badRoute.statusCode, 400);
        assert.match(badRoute.json().error, /不支持或已禁用模型/);

        // Add enabled raccoon model + account -> route save succeeds and /v1/models exposes it
        await app.inject({
            method: 'POST',
            url: '/api/channels/raccoon/models',
            payload: { modelId: 'sn-glm-5-3', upstreamId: 'sn-glm-5-3', displayName: 'GLM-5-3', enabled: true },
        });
        await app.inject({
            method: 'POST',
            url: '/api/channels/raccoon/accounts',
            payload: { name: 'r1', enabled: true, credentials: { accessToken: 'tok-r1' } },
        });
        const okRoute = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3',
                enabled: true,
                targets: [{ channelId: 'raccoon', upstreamModel: 'sn-glm-5-3', priority: 1, enabled: true }],
            },
        });
        assert.equal(okRoute.statusCode, 200);

        const listRes = await app.inject({ method: 'GET', url: '/v1/models' });
        assert.equal(listRes.statusCode, 200);
        const ids = listRes.json().data.map((m) => m.id);
        assert.ok(ids.includes('glm-5.3'), 'glm-5.3 should appear once raccoon account + valid target exist');
        assert.ok(ids.includes('deepseek-v4.1-flash'), 'seeded route with valid raccoon target should also appear');
        // Channels with 0 accounts must NOT appear even with ?includeChannels=1
        const incRes = await app.inject({ method: 'GET', url: '/v1/models?includeChannels=1' });
        const incIds = incRes.json().data.map((m) => m.id);
        assert.ok(!incIds.includes('trae-glm-5.3'), '0-account channel models must be hidden');
        assert.ok(!incIds.includes('ultimate'), '0-account qoder models must be hidden');

        // 0-account channel /:channelId/v1/models returns empty
        const emptyCh = await app.inject({ method: 'GET', url: '/trae/v1/models' });
        assert.equal(emptyCh.statusCode, 200);
        assert.deepEqual(emptyCh.json().data, []);
    } finally {
        await app.close();
    }
});

test('Per-model daily quota rate-limiting, auth-only cooldown clearing, single-row failover stats & login fixes', async () => {
    const { parseUpstreamQuotaCooldownMs, msUntilBeijingMidnight } = await import('../dist/core/router/quota-cooldown.js');

    // 1. Exact reset timestamp & daily free model quota cooldown calculation
    const fakeNow = Date.parse('2026-11-27T10:00:00+08:00');
    const wbResetMs = parseUpstreamQuotaCooldownMs(
        429,
        { code: 6004, message: '您的使用量已超出频率限制，将在 2026-11-27 18:41:20 UTC+8 重置，您也可以切换其他模型继续使用。' },
        undefined,
        fakeNow
    );
    assert.equal(wbResetMs, (8 * 3600 + 41 * 60 + 20) * 1000 + 3000);

    const acDailyMs = parseUpstreamQuotaCooldownMs(
        403,
        { code: 810000, message: 'GLM-5.3 免费额度已用完,开通连续包月会员继续使用' },
        undefined,
        fakeNow
    );
    assert.equal(acDailyMs, msUntilBeijingMidnight(fakeNow, 10 * 60_000));
    assert.ok(acDailyMs > 13 * 3600_000, 'daily model quota should cool down until Beijing midnight');

    // 2. E2E failover: WorkBuddy CN 429 (6004) -> cools ONLY glm-5.3 on acc1, fails over to acc2, logs ONLY 1 request row,
    //    preserves glm-5.3 cooldown across token refresh, keeps deepseek-v4.1-flash on acc1 usable, and enforces AccountLimiter per-model rule!
    let upstreamCalls = [];
    const mockTransport = {
        agentFactory: { evictAll() {}, evictAccount() {} },
        async requestStream(account, opts) {
            upstreamCalls.push({ accName: account.name, url: opts.url, model: opts.body?.model });
            if (account.name === 'ac-quota-empty' && opts.body?.model === 'glm-5.3') {
                return {
                    status: 429,
                    headers: {},
                    rawErrorText: JSON.stringify({ code: 6004, message: 'GLM-5.3 免费额度已用完,开通连续包月会员继续使用' }),
                    stream: (async function* () {})(),
                };
            }
            return {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
                stream: (async function* () {
                    yield `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: `ok-from-${account.name}` }, finish_reason: null }] })}\n\n`;
                    yield `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } })}\n\n`;
                    yield 'data: [DONE]\n\n';
                })(),
            };
        },
        async requestJson(account, opts) {
            if (opts.url.includes('/chat/completions')) {
                if (account.name === 'ac-quota-empty' && opts.body?.model === 'glm-5.3') {
                    const raw = JSON.stringify({ code: 6004, message: 'GLM-5.3 免费额度已用完,开通连续包月会员继续使用' });
                    return { status: 429, headers: {}, data: JSON.parse(raw), rawText: raw };
                }
                const okPayload = {
                    id: 'c1',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: `ok-from-${account.name}` }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
                };
                return { status: 200, headers: {}, data: okPayload, rawText: JSON.stringify(okPayload) };
            }
            if (opts.url.includes('/refresh')) {
                return { status: 200, headers: {}, data: { code: 0, data: { accessToken: 'new-jwt-tok', token: 'new-jwt-tok', refreshToken: 'new-ref-tok', expiresAt: Math.floor(Date.now() / 1000) + 86400 } }, rawText: '{}' };
            }
            if (opts.url.includes('/oauth/cli/init')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        code: 0,
                        data: {
                            flow_id: 'flow-test-1',
                            poll_token: 'srv-poll-tok',
                            authorize_url: 'https://open.bigmodel.cn/oauth/authorize?client_id=zcode&redirect=https%3A%2F%2Fzcode.z.ai%2Fapi%2Fv1%2Foauth%2Fcli%2Fcallback%2Fbigmodel',
                        },
                    },
                    rawText: '{}',
                };
            }
            return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' };
        },
        async requestWithExplicitProxy(_mode, _proxy, opts) {
            return this.requestJson({ name: 'explicit' }, opts);
        },
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        // CSP must allow Aliyun Captcha domains
        const htmlRes = await app.inject({ method: 'GET', url: '/' });
        const csp = String(htmlRes.headers['content-security-policy'] || '');
        assert.match(csp, /https:\/\/\*\.alicdn\.com/, 'CSP must allow Aliyun Captcha SDK');

        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'glm-5.3-flash', upstreamId: 'glm-5.3-flash', displayName: 'GLM-5.3-Flash', enabled: true } });
        const a1 = (await app.inject({
            method: 'POST',
            url: '/api/channels/workbuddy-cn/accounts',
            payload: { name: 'ac-quota-empty', enabled: true, priority: 1, credentials: { accessToken: 'tok1', refreshToken: 'ref1', uid: 'u-same-1' } },
        })).json().account;
        const a2 = (await app.inject({
            method: 'POST',
            url: '/api/channels/workbuddy-cn/accounts',
            payload: { name: 'ac-healthy', enabled: true, priority: 2, credentials: { accessToken: 'tok2', refreshToken: 'ref2', uid: 'u-2' } },
        })).json().account;

        await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3',
                enabled: true,
                strategy: 'channel-then-expiry',
                targets: [{ channelId: 'workbuddy-cn', upstreamModel: 'glm-5.3', priority: 1, enabled: true }],
            },
        });
        await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3-flash',
                enabled: true,
                strategy: 'channel-then-expiry',
                targets: [{ channelId: 'workbuddy-cn', upstreamModel: 'glm-5.3-flash', priority: 1, enabled: true }],
            },
        });

        // Request 1 to glm-5.3: hits ac-quota-empty (429) -> fails over to ac-healthy (200)
        const chat1 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
            payload: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'ping' }] },
        });
        assert.equal(chat1.statusCode, 200);
        assert.equal(chat1.json().choices[0].message.content, 'ok-from-ac-healthy');
        assert.equal(chat1.headers['x-cph-attempts'], '2');

        // Verify ONLY 1 log row was recorded (no double-counting intermediate retry!) and prompt-caching header was NOT corrupted by pt- redactor
        const ov1 = (await app.inject({ method: 'GET', url: '/api/global/overview?period=today' })).json();
        assert.equal(ov1.recentLogsTotal, 1, 'failover request must produce exactly 1 log row');
        assert.equal(ov1.recentLogs[0].attempts_count, 2);
        assert.equal(ov1.scopedOverview.requests, 1);
        assert.equal(ov1.scopedOverview.errorRequests, 0);
        const logDetail = (await app.inject({ method: 'GET', url: `/api/logs/${ov1.recentLogs[0].id}` })).json().log;
        assert.match(String(logDetail.debug_req_json || ''), /prompt-caching-2024-07-31/, 'pt- redactor must not corrupt prompt-caching');

        // Refreshing JWT on a1 must NOT wipe its per-model daily quota cooldown on glm-5.3!
        const refRes = await app.inject({ method: 'POST', url: `/api/channels/workbuddy-cn/accounts/${a1.id}/refresh-token`, payload: {} });
        assert.equal(refRes.statusCode, 200);
        const ovAfterRef = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
        const activeCd = ovAfterRef.activeCooldowns.find((c) => c.accountId === a1.id && c.model === 'glm-5.3');
        assert.ok(activeCd && activeCd.remainingSec > 60, 'per-model daily quota cooldown must survive token refresh');

        // Meanwhile, glm-5.3-flash on a1 (higher priority=1) MUST still be 100% usable!
        const flashChat = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'glm-5.3-flash', stream: false, messages: [{ role: 'user', content: 'flash' }] },
        });
        assert.equal(flashChat.statusCode, 200);
        assert.equal(flashChat.json().choices[0].message.content, 'ok-from-ac-quota-empty', 'other models on same account remain unblocked');

        // Per-model AccountLimiter rule: limit glm-5.3 on a2 to maxDailyRequests=1 -> next glm-5.3 is rate-limited (429), while glm-5.3-flash on a2 still works!
        const limSave = await app.inject({
            method: 'PUT',
            url: '/api/settings/account-limiters',
            payload: {
                rules: [{
                    name: 'GLM-5.3 日请求限额',
                    enabled: true,
                    scope: 'account',
                    channelId: 'workbuddy-cn',
                    accountId: a2.id,
                    model: 'glm-5.3',
                    maxDailyRequests: 1,
                    action: 'auto-disable',
                }],
            },
        });
        assert.equal(limSave.statusCode, 200);
        assert.equal(limSave.json().rules[0].model, 'glm-5.3');
        assert.equal(limSave.json().rules[0].action, 'auto-skip', 'model-scoped limiter rule forces auto-skip instead of disabling whole account');

        const blockedGlm = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'ping2' }] },
        });
        assert.equal(blockedGlm.statusCode, 429, 'glm-5.3 should be rate-limited once both accounts hit per-model daily quota');

        // ZCode CLI login preserves official callback URL & Account re-login deduplicates by uid
        const zcLogin = await app.inject({
            method: 'POST',
            url: '/api/channels/zcode-cn/login/start',
            payload: { mode: 'poll', proxyMode: 'direct' },
        });
        assert.equal(zcLogin.statusCode, 200);
        assert.match(zcLogin.json().authUrl, /%2Foauth%2Fcli%2Fcallback%2Fbigmodel/, 'ZCode login must preserve upstream cli callback URL');

        const reloginRes = await app.inject({
            method: 'POST',
            url: '/api/channels/workbuddy-cn/login/start',
            payload: { mode: 'token', proxyMode: 'direct', accessToken: `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ uid: 'u-same-1' })).toString('base64url')}.sig` },
        });
        assert.equal(reloginRes.statusCode, 200);
        assert.equal(reloginRes.json().account.id, a1.id, 're-logging in existing uid must update existing account instead of creating duplicate');
    } finally {
        await app.close();
    }
});

test('Protocol passthrough, SSE parallel tool/usage parity, multipart image edits, cache billing, cooldowns & backup remap', async () => {
    const { normalizeFlexibleProxyLine } = await import('../dist/db/repos/proxy-repo.js');
    const { parseAnthropicSseStream, formatCanonicalToOpenAiSse, formatCanonicalToAnthropicSse, aggregateCanonicalStreamToJson } = await import('../dist/core/protocol/stream-translator.js');
    const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
    // 1. Proxy password containing '@'
    const parsedProxy = normalizeFlexibleProxyLine('user1:p@ss:word@101.200.54.208:1080', 'socks5h');
    assert.equal(parsedProxy, 'socks5h://user1:p%40ss%3Aword@101.200.54.208:1080');

    // 2. Stream translator: parallel tool calls + monotonic input_tokens + redacted_thinking + signature
    async function* makeAnthSse() {
        yield Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":40}}}\n\n');
        yield Buffer.from('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"enc_blob"}}\n\n');
        yield Buffer.from('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
        yield Buffer.from('event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}\n\n');
        yield Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"step"}}\n\n');
        yield Buffer.from('event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n');
        yield Buffer.from('event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"fn_a","input":{}}}\n\n');
        yield Buffer.from('event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n');
        yield Buffer.from('event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"t2","name":"fn_b","input":{}}}\n\n');
        yield Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\\"k\\":1}"}}\n\n');
        yield Buffer.from('event: content_block_stop\ndata: {"type":"content_block_stop","index":3}\n\n');
        yield Buffer.from('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":0,"output_tokens":25}}\n\n');
    }
    const anthAgg = await aggregateCanonicalStreamToJson('anthropic', parseAnthropicSseStream(makeAnthSse()), 'claude-sonnet');
    assert.equal(anthAgg.usage.input, 160, 'monotonic message_delta(0) must not wipe canonical input');
    assert.equal(anthAgg.payload.usage.input_tokens, 120, 'uncached input_tokens preserved across message_delta');
    assert.ok(anthAgg.payload.content.some((b) => b.type === 'redacted_thinking' && b.data === 'enc_blob'), 'redacted_thinking preserved');
    const thinkBlk = anthAgg.payload.content.find((b) => b.type === 'thinking');
    assert.equal(thinkBlk.signature, '', 'thinking signature string must always be present');

    let oaiSseText = '';
    for await (const chunk of formatCanonicalToOpenAiSse(parseAnthropicSseStream(makeAnthSse()), 'gpt-test')) {
        oaiSseText += chunk;
    }
    assert.match(oaiSseText, /"index":0,"id":"t1".*"arguments":""/, 'first empty-arg tool emits index 0 and arguments ""');
    assert.match(oaiSseText, /"index":1,"id":"t2"/, 'second tool remapped to distinct index 1');

    // 3. CooldownRepo recordSuccess(acquiredAt) guard & nested transaction savepoint (NodeSqliteAdapter & BetterSqliteAdapter)
    const { createDatabase, NodeSqliteAdapter } = await import('../dist/db/index.js');
    const sqliteRaw = new NodeSqliteAdapter(':memory:');
    sqliteRaw.exec('CREATE TABLE _sp (v INTEGER)');
    sqliteRaw.transaction(() => {
        sqliteRaw.prepare('INSERT INTO _sp VALUES (1)').run();
        sqliteRaw.transaction(() => {
            sqliteRaw.prepare('INSERT INTO _sp VALUES (2)').run();
        });
        assert.throws(() => {
            sqliteRaw.transaction(() => {
                sqliteRaw.prepare('INSERT INTO _sp VALUES (99)').run();
                throw new Error('inner rollback');
            });
        }, /inner rollback/);
    });
    assert.equal(sqliteRaw.prepare('SELECT SUM(v) as s FROM _sp').get().s, 3, 'NodeSqliteAdapter inner savepoint rollback preserves outer writes');
    sqliteRaw.close();

    const rawDb = createDatabase(':memory:');
    rawDb.exec('CREATE TABLE IF NOT EXISTS _t (v INTEGER)');
    rawDb.transaction(() => {
        rawDb.prepare('INSERT INTO _t VALUES (1)').run();
        rawDb.transaction(() => { rawDb.prepare('INSERT INTO _t VALUES (2)').run(); });
    });
    assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM _t').get().c, 2, 'nested savepoint transaction commits cleanly');
    const cdRepo = new CooldownRepo(rawDb);
    const tEarly = Date.now() - 5000;
    cdRepo.recordFailure('acc-x', 'm-1', { cooldownMs: 60_000, reason: 'err' });
    cdRepo.recordSuccess('acc-x', 'm-1', tEarly);
    assert.equal(cdRepo.listActiveForAccount('acc-x').length, 1, 'earlier acquired request succeeding must not clear newer cooldown');
    rawDb.close();

    // 4. Full Fastify gateway E2E with local upstream mock
    let callIdx = 0;
    const capturedBodies = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        const raw = Buffer.concat(chunks).toString('utf8');
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'claude-sonnet' }, { id: 'gpt-codex' }] }));
            return;
        }
        callIdx++;
        let parsed = {};
        try { parsed = JSON.parse(raw || '{}'); } catch {}
        capturedBodies.push({ url: req.url, contentType: req.headers['content-type'] || '', raw, body: parsed });
        if (req.url === '/v1/messages') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: `anth-${callIdx}` }], usage: { input_tokens: 10, output_tokens: 5 } }));
            return;
        }
        if (req.url === '/v1/responses') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'resp-ok' }] }], usage: { input_tokens: 12, output_tokens: 6 } }));
            return;
        }
        if (req.url === '/v1/images/edits') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data: [{ url: 'https://example.com/edited.png' }] }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            id: `chatcmpl-${callIdx}`,
            choices: [{ index: 0, message: { role: 'assistant', content: `chat-${callIdx}-${parsed.reasoning_effort || 'default'}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 10, prompt_cache_hit_tokens: 8 },
        }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // Channel metadata & stats
        const acMeta = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn' })).json();
        assert.equal(acMeta.stats.supportsAutoRefresh, true);
        const cuMeta = (await app.inject({ method: 'GET', url: '/api/channels/custom-api' })).json();
        assert.equal(cuMeta.stats.supportsAutoRefresh, false);

        // Create Anthropic-upstream custom-api + Responses-upstream custom-api + OpenAI-upstream custom-api
        const anthAcc = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'anth-ep', enabled: true, credentials: { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k1', upstreamProtocol: 'anthropic-messages', supportedModels: 'claude-*,claude-sonnet', modelMapping: 'claude-*=claude-sonnet' } },
        })).json().account;
        const respAcc = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'resp-ep', enabled: true, credentials: { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k2', upstreamProtocol: 'openai-responses', supportedModels: 'gpt-codex' } },
        })).json().account;
        const oaiAcc = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'oai-ep', enabled: true, credentials: { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k3', upstreamProtocol: 'openai-chat', supportedModels: 'gpt-chat,gpt-img' } },
        })).json().account;

        // syncModels must exclude wildcard 'claude-*'
        await app.inject({ method: 'POST', url: '/api/channels/custom-api/models/sync', payload: { accountId: anthAcc.id } });
        const chModels = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/models' })).json().models;
        assert.ok(!chModels.some((m) => m.modelId === 'claude-*'), 'syncModels must skip wildcard mapping/supportedModels patterns');

        // Enable cache + PromptSanitizer rule targeting 'all'
        await app.inject({ method: 'PATCH', url: '/api/settings', payload: { responseCacheEnabled: true, responseCacheTtlSec: 120, stickyBusyWaitMs: 0 } });
        await app.inject({ method: 'PUT', url: '/api/settings/prompt-sanitizer', payload: { rules: [{ name: 'mask-secret', enabled: true, pattern: 'SECRET_XYZ', replacement: 'SAFE_VAL', isRegex: false, roles: ['all'], channels: ['all'] }] } });

        await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'claude-sonnet', maxRetries: 2, enabled: true, targets: [{ channelId: 'custom-api', accountId: anthAcc.id, upstreamModel: 'claude-sonnet', priority: 1, enabled: true }] },
        });
        await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'gpt-codex', enabled: true, targets: [{ channelId: 'custom-api', accountId: respAcc.id, upstreamModel: 'gpt-codex', priority: 1, enabled: true }] },
        });
        await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'gpt-chat', enabled: true, targets: [{ channelId: 'custom-api', accountId: oaiAcc.id, upstreamModel: 'gpt-chat', priority: 1, enabled: true }] },
        });
        await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'gpt-img', enabled: true, targets: [{ channelId: 'custom-api', accountId: oaiAcc.id, upstreamModel: 'gpt-img', priority: 1, enabled: true }] },
        });

        // Native Anthropic passthrough preserves cache_control & tool_result.is_error + sanitizes SECRET_XYZ
        const anthRes = await app.inject({
            method: 'POST', url: '/v1/messages',
            payload: {
                model: 'claude-sonnet', stream: false,
                system: [{ type: 'text', text: 'sys SECRET_XYZ', cache_control: { type: 'ephemeral' } }],
                messages: [
                    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: { p: 'x' } }] },
                    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true, content: 'fail SECRET_XYZ' }] },
                ],
            },
        });
        assert.equal(anthRes.statusCode, 200);
        const anthSent = capturedBodies.find((b) => b.url === '/v1/messages').body;
        assert.deepEqual(anthSent.system[0].cache_control, { type: 'ephemeral' });
        assert.equal(anthSent.system[0].text, 'sys SAFE_VAL');
        assert.equal(anthSent.messages[1].content[0].is_error, true);
        assert.equal(anthSent.messages[1].content[0].content, 'fail SAFE_VAL');

        // Native Responses passthrough preserves custom tool + custom_tool_call
        const respRes = await app.inject({
            method: 'POST', url: '/v1/responses',
            payload: {
                model: 'gpt-codex', stream: false,
                tools: [{ type: 'custom', name: 'apply_patch' }],
                input: [{ type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: 'diff SECRET_XYZ' }],
            },
        });
        assert.equal(respRes.statusCode, 200);
        const respSent = capturedBodies.find((b) => b.url === '/v1/responses').body;
        assert.equal(respSent.tools[0].type, 'custom');
        assert.equal(respSent.input[0].type, 'custom_tool_call');
        assert.equal(respSent.input[0].input, 'diff SAFE_VAL');

        // Cache key includes reasoning suffix & HIT skips API key usage deduction
        const keyCreated = (await app.inject({ method: 'POST', url: '/api/keys', payload: { name: 'cache-test', quotaPeriod: 'daily', maxTotalTokens: 1000 } })).json().key;
        const c1 = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${keyCreated.keyValue}` }, payload: { model: 'gpt-chat:off', stream: false, messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(c1.statusCode, 200);
        assert.match(c1.json().choices[0].message.content, /-none$/);
        const usedAfterMiss = (await app.inject({ method: 'GET', url: '/api/keys' })).json().keys.find((k) => k.id === keyCreated.id).totalTokens;
        assert.equal(usedAfterMiss, 30);
        const c1Hit = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${keyCreated.keyValue}` }, payload: { model: 'gpt-chat:off', stream: false, messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(c1Hit.headers['x-cph-cache'], 'HIT');
        const usedAfterHit = (await app.inject({ method: 'GET', url: '/api/keys' })).json().keys.find((k) => k.id === keyCreated.id).totalTokens;
        assert.equal(usedAfterHit, 30, 'cache hit must not deduct API key token quota');
        const c2 = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${keyCreated.keyValue}` }, payload: { model: 'gpt-chat:max', stream: false, messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(c2.headers['x-cph-cache'], 'MISS');
        assert.match(c2.json().choices[0].message.content, /-max$/);

        // Classifiers & ALLOW_LOCAL_PROXY
        const { createZCodeCnChannel } = await import('../dist/channels/zcode-cn/index.js');
        const { createQoderCnChannel } = await import('../dist/channels/qoder-cn/index.js');
        const { buildAgentForProxyUrl } = await import('../dist/core/egress/proxy-agent-factory.js');
        assert.equal(createZCodeCnChannel(null).classifyUpstreamError(400, { message: 'maximum context length exceeded' }), 'fatal');
        assert.equal(createQoderCnChannel(null).classifyUpstreamError(400, { message: 'input token limit exceeded' }), 'fatal');
        const prevAlp = process.env.ALLOW_LOCAL_PROXY;
        process.env.ALLOW_LOCAL_PROXY = 'true';
        try {
            const ag = buildAgentForProxyUrl('http://127.0.0.1:7890');
            assert.ok(ag, 'ALLOW_LOCAL_PROXY=true builds HTTP proxy agent cleanly');
        } finally {
            if (prevAlp !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAlp;
            else delete process.env.ALLOW_LOCAL_PROXY;
        }

        // Multipart /v1/images/edits upload -> preserves genuine multipart/form-data binary payload for OpenAI/custom-api upstreams
        const form = new FormData();
        form.append('model', 'gpt-img');
        form.append('prompt', 'add hat');
        form.append('image', new Blob([Buffer.from('PNG_BYTES')], { type: 'image/png' }), 'test.png');
        const tmpReq = new Request('http://localhost/v1/images/edits', { method: 'POST', body: form });
        const rawBuf = Buffer.from(await tmpReq.arrayBuffer());
        const imgEditRes = await app.inject({
            method: 'POST', url: '/v1/images/edits',
            headers: { 'content-type': tmpReq.headers.get('content-type') },
            payload: rawBuf,
        });
        assert.equal(imgEditRes.statusCode, 200);
        const imgSentRec = capturedBodies.find((b) => b.url === '/v1/images/edits');
        assert.match(String(imgSentRec.contentType || ''), /^multipart\/form-data;\s*boundary=/i);
        assert.ok(imgSentRec.raw.includes('PNG_BYTES'), 'multipart binary file bytes must be preserved');
        assert.ok(imgSentRec.raw.includes('name="model"\r\n\r\ngpt-img'), 'multipart model field must be forwarded');

        // Clear cooldown with model: '*' clears account cooldown & lastError
        await app.inject({ method: 'PATCH', url: `/api/channels/custom-api/accounts/${oaiAcc.id}`, payload: { lastError: 'old error', cooldownUntil: Date.now() + 60_000 } });
        await app.inject({ method: 'POST', url: `/api/channels/custom-api/accounts/${oaiAcc.id}/clear-cooldown`, payload: { model: '*' } });
        const accAfterClear = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts.find((a) => a.id === oaiAcc.id);
        assert.equal(accAfterClear.cooldownUntil, null);
        assert.equal(accAfterClear.lastError, null);
        assert.ok(Array.isArray(accAfterClear.modelLimitStatuses));

        // Backup export & re-import in fresh app instance verifies accountId remap & quotaPeriod & maxRetries
        const exported = (await app.inject({ method: 'GET', url: '/api/backup/export-json' })).json();
        const app2 = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            const imp = (await app2.inject({ method: 'POST', url: '/api/backup/import-json', payload: exported })).json();
            assert.equal(imp.ok, true);
            const routes2 = (await app2.inject({ method: 'GET', url: '/api/global-router/routes' })).json().routes;
            const rClaude = routes2.find((r) => r.unifiedModel === 'claude-sonnet');
            const ep2 = (await app2.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts.find((a) => a.name === 'anth-ep');
            assert.equal(rClaude.maxRetries, 2);
            assert.equal(rClaude.targets[0].accountId, ep2.id, 'import-json must remap globalRoutes accountId after channel account creation');
            const keys2 = (await app2.inject({ method: 'GET', url: '/api/keys' })).json().keys;
            assert.equal(keys2.find((k) => k.name === 'cache-test').quotaPeriod, 'daily');
            const metrics2 = (await app2.inject({ method: 'GET', url: '/metrics' })).body;
            assert.match(metrics2, /cph_channel_requests_total/);
        } finally {
            await app2.close();
        }
    } finally {
        await app.close();
        server.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_UPSTREAM;
    }
});

test('Deep Audit Round 2 Regressions: encoded /api auth bypass, /api/metrics token, refresh-quotas timer, SSRF IPv6, cooldown escalation, disabled keys, 64KB debug JSON, channel/protocol fixes', async () => {
    const prevAdminPwd = process.env.ADMIN_PASSWORD;
    const prevMetricsTok = process.env.METRICS_TOKEN;
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    const prevVitest = process.env.VITEST;
    process.env.ADMIN_PASSWORD = 'super-secret-audit-pass';
    process.env.METRICS_TOKEN = 'prom-scrape-secret-123';
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // 1. P0 Percent-encoded /api/* auth bypass & double-slash bypass MUST be blocked with 401
        for (const bypassUrl of ['/%61pi/keys', '/%61%70%69/backup/export-json', '/a%70i/proxies', '//api/keys']) {
            const r = await app.inject({ method: 'GET', url: bypassUrl });
            assert.equal(r.statusCode, 401, `encoded/normalized admin path ${bypassUrl} must return 401`);
        }

        // 2. /api/metrics accepts METRICS_TOKEN Bearer even when ADMIN_PASSWORD is enabled, and rejects unauth proxied requests
        const mUnauth = await app.inject({
            method: 'GET',
            url: '/api/metrics',
            headers: { 'x-forwarded-for': '8.8.8.8' },
        });
        assert.equal(mUnauth.statusCode, 401);
        const mAuth = await app.inject({
            method: 'GET',
            url: '/api/metrics',
            headers: { authorization: 'Bearer prom-scrape-secret-123', 'x-forwarded-for': '8.8.8.8' },
        });
        assert.equal(mAuth.statusCode, 200);
        assert.match(mAuth.body, /cph_channel_accounts_total/);

        // Login as admin for authenticated admin endpoint assertions
        const loginRes = await app.inject({
            method: 'POST',
            url: '/api/auth/login',
            payload: { password: 'super-secret-audit-pass' },
        });
        assert.equal(loginRes.statusCode, 200);
        const adminTok = loginRes.json().token;
        const adminHdr = { authorization: `Bearer ${adminTok}` };

        // 3. P0 POST /api/global/refresh-quotas MUST NOT crash with ReferenceError: timer is not defined when accounts exist
        const accRes = await app.inject({
            method: 'POST',
            url: '/api/channels/raccoon/accounts',
            headers: adminHdr,
            payload: { name: 'rac-timer-check', proxyMode: 'direct', credentials: { accessToken: 'tok-dummy' } },
        });
        assert.equal(accRes.statusCode, 200);
        const rqRes = await app.inject({
            method: 'POST',
            url: '/api/global/refresh-quotas',
            headers: adminHdr,
            payload: {},
        });
        assert.equal(rqRes.statusCode, 200, `refresh-quotas must return 200, got ${rqRes.statusCode}: ${rqRes.body}`);
        assert.equal(rqRes.json().ok, true);

        // 4. SSRF IPv6 NAT64 / 6to4 / Teredo / AWS IPv6 IMDS checks
        const { isPrivateOrReservedIp, isMetadataHost } = await import('../dist/core/egress/ssrf-guard.js');
        assert.equal(isPrivateOrReservedIp('64:ff9b::127.0.0.1'), true);
        assert.equal(isPrivateOrReservedIp('64:ff9b:1::1'), true);
        assert.equal(isPrivateOrReservedIp('2002:7f00:0001::1'), true);
        assert.equal(isPrivateOrReservedIp('2001:0000:4136:e378::1'), true);
        assert.equal(isPrivateOrReservedIp('100::1'), true);
        assert.equal(isMetadataHost('fd00:ec2::254'), true);
        assert.equal(isMetadataHost('64:ff9b::169.254.169.254'), true);
        assert.equal(isMetadataHost('::169.254.169.254'), true);
        assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);

        // 5. CooldownRepo: per-model long cooldown must NOT escalate onto wildcard '*' during wild half-open; clearAuthCooldowns preserves proxy cooldowns
        const { createDatabase } = await import('../dist/db/index.js');
        const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
        const cdDb = createDatabase(':memory:');
        const cdRepo = new CooldownRepo(cdDb);
        try {
            cdRepo.recordFailure('acc-w', '*', { cooldownMs: 1000, reason: 'HTTP 500 transient' });
            // Simulate wildcard half-open probe started
            cdRepo.halfOpenInFlight.add('acc-w::*');
            cdRepo.recordFailure('acc-w', 'zaicoding_glm-5.3', {
                is429: true,
                cooldownMs: 14 * 3600_000,
                reason: '今日免费额度已用完',
            });
            const activeAfter = cdRepo.listActiveForAccount('acc-w');
            const wildRec = activeAfter.find((r) => r.model === '*');
            const modelRec = activeAfter.find((r) => r.model === 'zaicoding_glm-5.3');
            assert.ok(modelRec && modelRec.cooldownUntil - Date.now() > 13 * 3600_000);
            assert.ok(!wildRec || wildRec.cooldownUntil - Date.now() < 10 * 60_000, 'wildcard cooldown must not inherit 14h per-model quota cooldown');

            // Proxy cooldown preserved by clearAuthCooldowns, cleared by clearProxyCooldowns
            cdRepo.recordFailure('acc-p', '*', { cooldownMs: 600_000, reason: 'EGRESS_PROXY_UNREACHABLE 代理连接失败' });
            cdRepo.clearAuthCooldowns('acc-p');
            assert.equal(cdRepo.listActiveForAccount('acc-p').length, 1, 'clearAuthCooldowns must preserve proxy cooldown');
            cdRepo.clearProxyCooldowns('acc-p');
            assert.equal(cdRepo.listActiveForAccount('acc-p').length, 0, 'clearProxyCooldowns clears proxy cooldown');
        } finally {
            cdDb.close();
        }

        // 6. Disabled & expired API Keys rejected across /v1/models and /v1/messages/count_tokens even when requireApiKey=false
        const prevPublicGw = process.env.ALLOW_PUBLIC_GATEWAY;
        process.env.ALLOW_PUBLIC_GATEWAY = 'true';
        try {
            const kDisabled = (await app.inject({
                method: 'POST', url: '/api/keys', headers: adminHdr,
                payload: { name: 'disabled-k', enabled: false },
            })).json().key;
            const kExpired = (await app.inject({
                method: 'POST', url: '/api/keys', headers: adminHdr,
                payload: { name: 'expired-k', enabled: true, expiresAt: Date.now() - 60_000 },
            })).json().key;
            const rDis = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${kDisabled.keyValue}` } });
            assert.equal(rDis.statusCode, 401, 'disabled API key must be rejected even in open mode');
            const rExpModels = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${kExpired.keyValue}` } });
            assert.equal(rExpModels.statusCode, 403, 'expired API key must be rejected on /v1/models');
            const rExpCount = await app.inject({
                method: 'POST', url: '/v1/messages/count_tokens',
                headers: { 'x-api-key': kExpired.keyValue },
                payload: { model: 'claude', messages: [{ role: 'user', content: 'hi' }] },
            });
            assert.equal(rExpCount.statusCode, 403, 'expired API key must be rejected on /v1/messages/count_tokens');
        } finally {
            if (prevPublicGw === undefined) delete process.env.ALLOW_PUBLIC_GATEWAY;
            else process.env.ALLOW_PUBLIC_GATEWAY = prevPublicGw;
        }

        // 7. Channel classifiers, AutoClaw CN 401 refresh fallback, PromptSanitizer Anthropic thinking, custom-api Anthropic thinking, Trae code=200 & Responses usage
        const { classifyWorkBuddyError } = await import('../dist/channels/workbuddy-shared/disguise.js');
        assert.equal(classifyWorkBuddyError(403, { code: -117, message: 'waf blocked' }), 'content_blocked');
        const { createZCodeCnChannel } = await import('../dist/channels/zcode-cn/index.js');
        assert.equal(createZCodeCnChannel(null).classifyUpstreamError(200, { code: 3007, message: 'captcha' }), 'transient');
        const { createRaccoonChannel } = await import('../dist/channels/raccoon/index.js');
        assert.equal(createRaccoonChannel(null).classifyUpstreamError(502, { code: 100004, message: 'param model unsupport' }), 'fatal');
        const { createModelScopeChannel } = await import('../dist/channels/modelscope-shared/core.js');
        assert.equal(createModelScopeChannel(null, 'cn').classifyUpstreamError(400, { message: 'daily summary format invalid' }), 'fatal');
        assert.equal(createModelScopeChannel(null, 'cn').classifyUpstreamError(429, { message: 'daily limit exceeded' }), 'quota_limited');

        // PromptSanitizer omits invalidated Anthropic thinking block instead of stripping only signature
        const { PromptSanitizer } = await import('../dist/core/disguise/prompt-sanitizer.js');
        const psDb = createDatabase(':memory:');
        try {
            const ps = new PromptSanitizer(psDb);
            ps.saveRules([{ name: 'scrub', enabled: true, pattern: 'SECRET_TOKEN', replacement: 'SAFE', isRegex: false }]);
            const sanAnth = ps.sanitizeNativeBody({
                model: 'claude-sonnet-4',
                messages: [{
                    role: 'assistant',
                    content: [
                        { type: 'thinking', thinking: 'internal SECRET_TOKEN', signature: 'sig-123' },
                        { type: 'text', text: 'hello SECRET_TOKEN' },
                    ],
                }],
            }, 'custom-api', 'anthropic');
            assert.equal(sanAnth.body.messages[0].content.length, 1);
            assert.equal(sanAnth.body.messages[0].content[0].type, 'text');
            assert.equal(sanAnth.body.messages[0].content[0].text, 'hello SAFE');
        } finally {
            psDb.close();
        }

        // custom-api native Anthropic thinking override strips temperature/top_p and raises max_tokens > budget_tokens
        const { createCustomApiChannel } = await import('../dist/channels/custom-api/index.js');
        const capiPod = createCustomApiChannel({ async requestJson() { throw new Error('unused'); }, async requestStream() { throw new Error('unused'); } });
        const anthPrep = capiPod.prepareChatRequest(
            { id: 'capi-anth', credentials: { baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-1', upstreamProtocol: 'anthropic-messages' } },
            {
                model: 'claude-sonnet-4:high',
                upstreamModel: 'claude-sonnet-4',
                rawProtocol: 'anthropic',
                applyReasoningOverrideToRaw: true,
                rawBody: { model: 'claude-sonnet-4', max_tokens: 1024, temperature: 0.7, top_p: 0.9, messages: [{ role: 'user', content: 'hi' }] },
                body: { reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] },
                stream: false,
            }
        );
        assert.equal(anthPrep.body.thinking?.type, 'enabled');
        assert.equal(anthPrep.body.temperature, undefined);
        assert.equal(anthPrep.body.top_p, undefined);
        assert.ok(anthPrep.body.max_tokens > anthPrep.body.thinking.budget_tokens);

        // Stream translator: parseTraeSseStream code=200 ok; parseOpenAiSseStream detects {"message":"parse response failed"}; Responses usage no double-count
        const { parseTraeSseStream, parseOpenAiSseStream, parseOpenAiResponsesSseStream } = await import('../dist/core/protocol/stream-translator.js');
        const traeEvs = [];
        for await (const ev of parseTraeSseStream(['data: {"code":200,"response":"ok-trae","usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n'])) {
            traeEvs.push(ev);
        }
        assert.equal(traeEvs.some((e) => e.type === 'error'), false);
        assert.equal(traeEvs.find((e) => e.type === 'text')?.text, 'ok-trae');
        assert.equal(traeEvs.find((e) => e.type === 'usage')?.input, 10);

        const oaiErrEvs = [];
        for await (const ev of parseOpenAiSseStream(['{"message":"parse response failed"}'])) {
            oaiErrEvs.push(ev);
        }
        assert.equal(oaiErrEvs[0]?.type, 'error');
        assert.match(oaiErrEvs[0]?.message || '', /parse response failed/);

        const respUsageEvs = [];
        for await (const ev of parseOpenAiResponsesSseStream([
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"cached_tokens":40,"output_tokens":20}}}\n\n',
        ])) {
            respUsageEvs.push(ev);
        }
        assert.equal(respUsageEvs.find((e) => e.type === 'usage')?.input, 100, 'Responses usage must not double-count cached_tokens');
        assert.equal(respUsageEvs.find((e) => e.type === 'usage')?.cached, 40);

        // 8. Oversized (>70KB) inbound request writes valid parseable JSON into debug_req_json
        const mockServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
            });
        });
        await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
        const mockPort = mockServer.address().port;
        try {
            const epRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/accounts',
                headers: adminHdr,
                payload: {
                    name: 'big-body-ep',
                    proxyMode: 'direct',
                    credentials: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-big-1', upstreamProtocol: 'openai-chat', supportedModels: 'big-model' },
                },
            });
            assert.equal(epRes.statusCode, 200);
            const kBig = (await app.inject({ method: 'POST', url: '/api/keys', headers: adminHdr, payload: { name: 'big-k', enabled: true } })).json().key;
            const bigRes = await app.inject({
                method: 'POST',
                url: '/custom-api/v1/chat/completions',
                headers: { authorization: `Bearer ${kBig.keyValue}` },
                payload: { model: 'big-model', stream: false, messages: [{ role: 'user', content: 'A'.repeat(85_000) }] },
            });
            assert.equal(bigRes.statusCode, 200);
            const ovBig = (await app.inject({ method: 'GET', url: '/api/global/overview?limit=5', headers: adminHdr })).json();
            const row = ovBig.recentLogs.find((r) => r.model === 'big-model');
            assert.ok(row, 'expected log row for big-model');
            const detail = (await app.inject({ method: 'GET', url: `/api/logs/${row.id}`, headers: adminHdr })).json().log;
            assert.ok(detail.debug_req_json, 'debug_req_json should be populated');
            const parsedDebugReq = JSON.parse(detail.debug_req_json);
            assert.equal(parsedDebugReq.inbound.body.model, 'big-model');
        } finally {
            mockServer.close();
        }
    } finally {
        await app.close();
        if (prevAdminPwd === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prevAdminPwd;
        if (prevMetricsTok === undefined) delete process.env.METRICS_TOKEN; else process.env.METRICS_TOKEN = prevMetricsTok;
        if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
        if (prevVitest === undefined) delete process.env.VITEST; else process.env.VITEST = prevVitest;
    }
});

test('SPA bundle integrity: no strict-mode broken const chains in GlobalRouterView/AccountsTab & synced cache-busters', async () => {
    const { execFileSync } = await import('node:child_process');
    const htmlPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/index.html');
    const mainJsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js');
    const proJsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/cph-pro-views.js');

    // Syntax check both ES module bundles
    execFileSync(process.execPath, ['--check', mainJsPath]);
    execFileSync(process.execPath, ['--check', proJsPath]);

    const html = fs.readFileSync(htmlPath, 'utf8');
    const mainJs = fs.readFileSync(mainJsPath, 'utf8');

    // Must not have broken `Ms(...),<ident>=lt|Kt(` strict-mode ReferenceError splices
    assert.equal(/Ms\(\([^)]*\)=>\{[^}]*\}\)\s*,\s*[A-Za-z_$][\w$]*\s*=/.test(mainJs), false,
        'Found broken Ms(...),ident= strict-mode undeclared variable assignment');
    assert.ok(mainJs.includes('Ms(()=>{_grTick&&clearInterval(_grTick)});const grPoolsOpen=lt(!1)'),
        'GlobalRouterView must declare grPoolsOpen with const after Ms(...)');
    assert.ok(mainJs.includes('Ms(()=>{_tickInt&&clearInterval(_tickInt)});const c=Kt('),
        'AccountsTab must declare c with const after Ms(...)');
    assert.equal(mainJs.includes('i.value.length||13'), false, 'Stale 13-channel fallback remains in Settings');

    // Cache-buster tags must stay in sync across index.html and cph-pro-views.js import
    const htmlJsVer = html.match(/index-BFEKiyvp\.js\?v=([a-z0-9]+)/i)?.[1];
    const htmlCssVer = html.match(/index-Ceh0eB5Q\.css\?v=([a-z0-9]+)/i)?.[1];
    const proJsVer = mainJs.match(/cph-pro-views\.js\?v=([a-z0-9]+)/i)?.[1];
    assert.ok(htmlJsVer && htmlCssVer && proJsVer, 'Cache-buster versions must be present');
    assert.equal(htmlJsVer, htmlCssVer, 'index.html JS and CSS cache-busters must match');
    assert.equal(htmlJsVer, proJsVer, 'index.html and cph-pro-views.js cache-busters must match');
    assert.ok(mainJs.includes('概览与助手') && mainJs.includes('通道与路由') && mainJs.includes('运维与系统'), 'Sidebar must have 3-section IA grouping');
    assert.equal(mainJs.includes('nav-subtabs'), false, 'Sidebar must stay compact without redundant subtabs');
});




test('Cloud browser pacing/dedup, SSE reconnect hygiene & Trae loopback/callback flow', async () => {
    const { RemoteBrowserSession } = await import('../dist/core/auth/remote-browser-session.js');
    const { isTraeCallbackUrl, RemoteLoginManager } = await import('../dist/core/auth/remote-login-manager.js');

    // 1. Screencast frame signature deduplication & input activity wakeup
    const sess = new RemoteBrowserSession({ loginId: 'test-pace', channelId: 'trae', url: 'about:blank', proxy: null });
    const sampleA = 'A'.repeat(500);
    const sampleB = 'A'.repeat(250) + 'B' + 'A'.repeat(249);
    assert.equal(sess.computeFrameSig(sampleA), sess.computeFrameSig(sampleA));
    assert.notEqual(sess.computeFrameSig(sampleA), sess.computeFrameSig(sampleB));
    let flushed = false;
    sess.pendingAck = { flush: () => { flushed = true; }, scheduledAt: Date.now() - 250 };
    sess.markInputActivity();
    assert.equal(flushed, true, 'markInputActivity must immediately flush delayed idle ack');

    // 2. Trae callback URL matcher covers authCodeInfo, refreshToken, userJwt, data
    assert.equal(isTraeCallbackUrl('http://127.0.0.1:41234/authorize?isRedirect=true&authCodeInfo=%7B%22Code%22%3A%22abc%22%7D'), true);
    assert.equal(isTraeCallbackUrl('http://127.0.0.1:41234/authorize?isRedirect=true&userJwt=eyJ.a.b&data=rt_123'), true);
    assert.equal(isTraeCallbackUrl('https://www.trae.cn/authorization?auth_from=solo'), false);

    // 3. Trae start() launches real loopback callback server & uses www.trae.cn fallback (never 404 api.trae.cn)
    const mockDb = {
        prepare: () => ({ get: () => null, all: () => [], run: () => ({ changes: 0 }) }),
    };
    let createdAcc = null;
    const mockAccountRepo = {
        listByChannel: () => [],
        create: (_ch, x) => (createdAcc = { id: 'acc-trae-test', ...x }),
        update: (_id, x) => ({ id: 'acc-trae-test', ...x }),
        getById: () => null,
    };
    const mockProxyRepo = { getById: () => null };
    let exchangeBodies = [];
    const mockTransport = {
        requestWithExplicitProxy: async (_mode, _proxy, req) => {
            if (req.url.includes('GetLoginGuidance')) {
                return { status: 500, data: {}, rawText: 'simulated guidance timeout' };
            }
            if (req.url.includes('ExchangeToken')) {
                exchangeBodies.push({ url: req.url, body: req.body });
                return {
                    status: 200,
                    data: { Result: { Token: 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.sig', RefreshToken: 'rt_new_123' } },
                    rawText: '{}',
                };
            }
            if (req.url.includes('GetUserInfo')) {
                return { status: 200, data: { Result: {} }, rawText: '{}' };
            }
            return { status: 404, data: {}, rawText: '' };
        },
    };
    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);
    const started = await mgr.start({ channelId: 'trae', mode: 'paste_callback', proxyMode: 'direct', useCloudBrowser: false });
    try {
        assert.match(started.authUrl, /^https:\/\/www\.trae\.cn\/authorization\?/, 'Trae loginHost fallback must be www.trae.cn, not 404 api.trae.cn');
        const cbMatch = started.authUrl.match(/auth_callback_url=(http:\/\/127\.0\.0\.1:\d+\/authorize)/);
        assert.ok(cbMatch, 'Trae authUrl must carry unencoded 127.0.0.1 loopback auth_callback_url');

        // Hit real loopback callback server with authCodeInfo + userInfo
        const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'u_999', ScreenName: 'TraeTester' }));
        const authCodeInfo = encodeURIComponent(JSON.stringify({ Code: 'ac_test_001' }));
        const cbRes = await fetch(`${cbMatch[1]}?isRedirect=true&authCodeInfo=${authCodeInfo}&userInfo=${userInfo}`, { redirect: 'manual' });
        assert.equal(cbRes.status, 302, 'Trae loopback callback must respond 302 redirect');
        assert.equal(cbRes.headers.get('location'), 'https://www.trae.cn/authorization?redirect=1');

        // Wait briefly for async submitCallback triggered by loopback server
        for (let i = 0; i < 30; i++) {
            const st = mgr.getStatus(started.loginId);
            if (st && st.status !== 'pending') break;
            await new Promise((r) => setTimeout(r, 50));
        }
        const finalSt = mgr.getStatus(started.loginId);
        assert.equal(finalSt.status, 'completed', 'Trae loopback callback must complete login session');
        assert.equal(exchangeBodies.length, 1);
        assert.equal(exchangeBodies[0].body.AuthCode, 'ac_test_001');
        assert.equal(exchangeBodies[0].body.ClientSecret, '');
        assert.equal(exchangeBodies[0].body.CanUseNewUIDToken, true);
        assert.equal(createdAcc?.credentials?.uid, 'u_999', 'userInfo UID must survive empty GetUserInfo');
        assert.equal(createdAcc?.name, 'TraeTester', 'userInfo ScreenName must survive empty GetUserInfo');
    } finally {
        mgr.cancel(started.loginId);
    }

    // 4. Frontend bundle guards: EventSource closed on error, _sseTimer cleared, hover mousemove disabled
    const mainJs = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js'), 'utf8');
    assert.ok(mainJs.includes('try{Ae.close()}catch{}'), 'SSE onerror must close native EventSource');
    assert.ok(mainJs.includes('_sseTimer&&(clearTimeout(_sseTimer)'), 'Qt() must cancel pending SSE reconnect timer');
    assert.ok(mainJs.includes('function Yt(st){if(!J)return;'), 'pointermove must ignore non-drag hover events');
});

test('Activity taxonomy, 亿 token formatting, AI assistant tools & Google OAuth dynamic bridge toggle', async () => {
    const net = await import('node:net');
    const os = await import('node:os');
    const { classifyActivity, isWithinScheduleWindow } = await import('../dist/core/scheduler/activity-catalog.js');
    const { startBrowserProxyBridge } = await import('../dist/core/auth/browser-proxy-bridge.js');
    const { buildApp } = await import('../dist/app.js');

    // 1. Activity taxonomy distinguishes daily_checkin / scheduled_recurring / one_time / query
    assert.equal(classifyActivity('workbuddy-cn', { id: 'checkin', category: 'checkin' }).scheduleKind, 'daily_checkin');
    assert.equal(classifyActivity('workbuddy-cn', { id: 'claim_rewards', category: 'claim' }).scheduleKind, 'one_time');
    assert.equal(classifyActivity('raccoon', { id: 'first_login_grant', category: 'claim' }).scheduleKind, 'one_time');
    assert.equal(classifyActivity('zcode-cn', { id: 'weekly_claim', category: 'claim' }).scheduleKind, 'scheduled_recurring');
    assert.equal(classifyActivity('zcode-cn', { id: 'weekly_claim', category: 'claim' }).frequency, 'weekly');
    assert.equal(classifyActivity('workbuddy-intl', { id: 'get_activity_status', category: 'checkin' }).scheduleKind, 'query');

    // 2. Schedule window validation (Beijing time)
    const nov28Noon = Date.parse('2026-11-28T12:00:00+08:00');
    assert.equal(isWithinScheduleWindow({ windowStart: '2026-11-01', windowEnd: '2026-11-30' }, nov28Noon), true);
    assert.equal(isWithinScheduleWindow({ windowStart: '2026-12-01', windowEnd: '2026-12-31' }, nov28Noon), false);
    assert.equal(isWithinScheduleWindow({ windowStart: '2026-11-01', windowEnd: '2026-11-27' }, nov28Noon), false);

    // 3. Frontend 亿 unit & new views present
    const proJs = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/cph-pro-views.js'), 'utf8');
    const mainJs = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js'), 'utf8');
    assert.ok(proJs.includes('create_ActivitiesTabPro'), 'ActivitiesTabPro must be exported');
    assert.ok(proJs.includes('create_AiAssistantView'), 'AiAssistantView must be exported');
    // 3b. Render AiAssistantView with usage + toolTrace + pendingActions (regression for missing fmtTok ReferenceError)
    {
        const { create_AiAssistantView } = await import(`../dist/web/assets/cph-pro-views.js?t=${Date.now()}`);
        let mountedFn = null;
        const prevRt = globalThis.__CPH_RUNTIME__;
        globalThis.__CPH_RUNTIME__ = {
            vue: {
                defineComponent: (x) => x,
                ref: (v) => ({ value: v }),
                computed: (g) => ({ get value() { return g(); } }),
                onMounted: (cb) => { mountedFn = cb; },
                nextTick: (cb) => cb(),
                createVNode: (tag, props, children) => ({ tag, props, children }),
            },
            apiFetch: async (url) => {
                if (url === '/api/assistant/models') return { models: [{ key: 'workbuddy-cn::deepseek-v4.1-flash', model: 'deepseek-v4.1-flash', channelId: 'workbuddy-cn', label: 'DeepSeek' }] };
                if (url === '/api/global/activities/catalog') return { summary: { dailyCheckin: { pendingAccountRuns: 1, doneAccountRuns: 2 }, oneTime: { unclaimedAccountRuns: 1, claimedAccountRuns: 0 }, scheduledRecurring: { totalActs: 1, activeSchedules: 1 } }, channels: [] };
                if (url === '/api/assistant/chat') return {
                    ok: true, model: 'deepseek-v4.1-flash', reply: '巡检完成',
                    toolTrace: [{ name: 'list_all_activities', arguments: {}, durationMs: 8, ok: true, result: { ok: true } }],
                    pendingActions: [{ actionId: 'act_1', type: 'run_activity', channelId: 'workbuddy-cn', channelName: 'WorkBuddy', activityId: 'checkin', activityName: '签到', scheduleKind: 'daily_checkin', frequencyLabel: '每日', onlyPending: true, pendingCount: 1, enabledAccountCount: 2, reason: '补签' }],
                    usage: { prompt_tokens: 10000, completion_tokens: 1147, total_tokens: 11147 },
                };
                return { ok: true };
            },
            Icon: 'Icon',
            formatTokens: (n) => `${(Number(n) / 1e8).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')} 亿`,
        };
        try {
            const comp = create_AiAssistantView();
            const renderFn = comp.setup({}, { emit: () => {} });
            await mountedFn();
            await new Promise((r) => setTimeout(r, 15));
            const tree1 = renderFn();
            const findBtn = (v, pred) => {
                if (!v) return null;
                if (Array.isArray(v)) { for (const c of v) { const r = findBtn(c, pred); if (r) return r; } return null; }
                if (typeof v === 'object') { if (v.tag === 'button' && pred(v)) return v; return findBtn(v.children, pred); }
                return null;
            };
            const chip = findBtn(tree1, (b) => b.props?.class === 'cph-ai-prompt-chip');
            assert.ok(chip, 'Quick prompt chip must render');
            await chip.props.onClick();
            const tree2 = renderFn();
            assert.ok(JSON.stringify(tree2).includes('本轮消耗'), 'Usage footer must render via fmtTok without ReferenceError');
            assert.ok(JSON.stringify(tree2).includes('巡检完成'), 'Assistant reply bubble must render');
        } finally {
            globalThis.__CPH_RUNTIME__ = prevRt;
        }
    }
    assert.ok(proJs.includes("+ '亿'") || proJs.includes("+ ' 亿'"), 'cph-pro-views must format tokens in 亿');
    assert.ok(mainJs.includes('_cphFmtTok') && mainJs.includes('+" 亿"'), 'main bundle must format tokens in 亿');

    // 4. Google OAuth dynamic bridge toggle + diagnostic callback
    const diagEvents = [];
    const bridge = await startBrowserProxyBridge({
        id: 'px-google-toggle',
        url: 'socks5://8.8.8.8:3333',
        protocol: 'socks5',
        host: '8.8.8.8',
        port: 3333,
    }, {
        onGoogleEvent: (ev) => diagEvents.push(ev),
    });
    try {
        assert.equal(bridge.getAllowGoogleOAuth(), false);
        const line1 = await new Promise((resolve, reject) => {
            const sock = net.connect(bridge.port, '127.0.0.1', () => {
                sock.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
            });
            let data = '';
            sock.on('data', (c) => { data += c.toString('latin1'); });
            sock.on('end', () => resolve(data.split('\r\n')[0] || ''));
            sock.on('error', reject);
        });
        assert.match(line1, /^HTTP\/1\.1 403 /);
        assert.equal(diagEvents.some((e) => e.type === 'blocked_local' && e.host === 'accounts.google.com'), true, 'must emit blocked_local Google diagnostic');
        bridge.setAllowGoogleOAuth(true);
        assert.equal(bridge.getAllowGoogleOAuth(), true);
    } finally {
        await bridge.close();
    }

    // 5. End-to-end app check: /api/global/activities/catalog, /api/assistant/models, /api/assistant/execute-action (schedule save) & window validation
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-upgrade-test-'));
    const prevPwd = process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_PASSWORD;
    const app = await buildApp({ dbPath: path.join(tmpDir, 'test.db'), disableScheduler: true });
    try {
        const catRes = await app.inject({ method: 'GET', url: '/api/global/activities/catalog' });
        assert.equal(catRes.statusCode, 200);
        const cat = catRes.json();
        assert.ok(cat.summary.dailyCheckin.totalActs >= 10);
        assert.ok(cat.summary.oneTime.totalActs >= 2);
        assert.ok(cat.summary.scheduledRecurring.totalActs >= 5);

        const modRes = await app.inject({ method: 'GET', url: '/api/assistant/models' });
        assert.equal(modRes.statusCode, 200);
        assert.ok(Array.isArray(modRes.json().tools) && modRes.json().tools.length === 9);

        // Save recurring schedule with active window via /api/assistant/execute-action
        const schRes = await app.inject({
            method: 'POST',
            url: '/api/assistant/execute-action',
            payload: {
                type: 'configure_schedule',
                channelId: 'zcode-cn',
                activityId: 'weekly_claim',
                cron: '10 19 * * 1',
                enabled: true,
                label: '每周一特惠',
                windowStart: '2026-11-01',
                windowEnd: '2026-12-31',
            },
        });
        assert.equal(schRes.statusCode, 200);
        assert.equal(schRes.json().schedule.windowStart, '2026-11-01');
        assert.equal(schRes.json().schedule.windowEnd, '2026-12-31');

        // Reject malformed windowStart on PATCH /api/channels/:id/config
        const badWin = await app.inject({
            method: 'PATCH',
            url: '/api/channels/zcode-cn/config',
            payload: {
                extraSchedules: [{ activityId: 'weekly_claim', cron: '10 19 * * 1', enabled: true, windowStart: 'bad-date' }],
            },
        });
        assert.equal(badWin.statusCode, 400);
    } finally {
        await app.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (prevPwd !== undefined) process.env.ADMIN_PASSWORD = prevPwd;
    }
});


test('Bespoke Pod Studios: OpenCode Zen / ModelScope / CodeArts views, cache-buster parity, runtime & publish-to-router', async () => {
    const webDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web');
    const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(webDir, 'assets/index-BFEKiyvp.js'), 'utf8');
    const htmlVer = html.match(/index-BFEKiyvp\.js\?v=([a-z0-9]+)/i)?.[1];
    const studioVer = mainJs.match(/cph-pod-studios\.js\?v=([a-z0-9]+)/i)?.[1];
    assert.ok(htmlVer && studioVer, 'cph-pod-studios.js cache-buster must exist');
    assert.equal(htmlVer, studioVer, 'index.html and cph-pod-studios.js cache-busters must match');
    assert.ok(mainJs.includes('ModelPlayground:Ik'), '__CPH_RUNTIME__.components must expose ModelPlayground');
    assert.ok(mainJs.includes('getPodView(A.value.meta.id)'), 'App.vue must dispatch bespoke pod views');

    // Hydrated render smoke across all 4 studio pods & tabs
    const prevRt = globalThis.__CPH_RUNTIME__;
    const prevPro = globalThis.__CPH_PRO__;
    try {
        const stubVnode = (...args) => ({ __vnode: args });
        const ref = (v) => ({ value: v });
        const computed = (fn) => ({ get value() { return fn(); } });
        const hooks = [];
        globalThis.__CPH_RUNTIME__ = {
            vue: { defineComponent: (o) => o, ref, computed, watch: () => {}, onMounted: (fn) => hooks.push(fn), onUnmounted: () => {}, createVNode: stubVnode, normalizeClass: (c) => c },
            apiFetch: async () => ({ accounts: [], models: [], proxies: [], config: {}, summary: {}, accountStats: {}, linkedGlobalRoutes: [], engine: { online: false }, availability: [] }),
            Icon: { __name: 'Icon' },
            copyToClipboard: async () => true,
            formatNumber: (n) => String(n ?? 0),
            formatTokens: (n) => `${n} 亿`,
            formatExpiryCountdown: () => ({ text: '长期', urgent: false, expired: false }),
            components: { AccountsTab: {}, ModelsTab: {}, ReportsTab: {}, LogsTab: {}, ModelPlayground: {} },
        };
        globalThis.__CPH_PRO__ = { ChannelPolicyPanel: {}, ActivitiesTabPro: {} };
        const mod = await import(`../dist/web/assets/cph-pod-studios.js?t=${Date.now()}`);
        const reg = mod.createPodStudioRegistry();
        for (const cid of ['modelscope-cn']) {
            const comp = reg.getPodView(cid);
            assert.ok(comp && typeof comp.setup === 'function', `missing bespoke studio for ${cid}`);
            for (const tab of ['accounts', 'models', 'reports', 'logs']) {
                hooks.length = 0;
                const render = comp.setup({ channelMeta: { id: cid, name: cid, activities: [] }, initialConfig: {}, initialTab: tab }, { emit: () => {} });
                assert.ok(render());
                for (const fn of hooks) await fn();
                assert.ok(render());
            }
        }
        assert.equal(reg.getPodView('workbuddy-cn'), null);
    } finally {
        globalThis.__CPH_RUNTIME__ = prevRt;
        globalThis.__CPH_PRO__ = prevPro;
    }

    // Backend runtime-summary + generic publish-to-router E2E
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const r2 = await app.inject({ method: 'GET', url: '/api/channels/modelscope-cn/runtime-summary' });
        assert.equal(r2.statusCode, 200);
        assert.ok(r2.json().summary && Array.isArray(r2.json().linkedGlobalRoutes));
        const r3 = await app.inject({
            method: 'POST',
            url: '/api/channels/modelscope-cn/publish-to-router',
            payload: { models: ['Qwen/Qwen3-235B-A22B'], mode: 'create-or-append' },
        });
        assert.equal(r3.statusCode, 200);
        assert.equal(r3.json().createdCount, 1);
    } finally {
        await app.close();
    }
});


test('Activities & Scheduler Workbench v2: computeNextCronRunsMs, scheduleStatus telemetry, run-suite & visual UI', async () => {
    const { computeNextCronRunsMs } = await import('../dist/core/scheduler/channel-scheduler.js');
    const runsDaily = computeNextCronRunsMs('18 9 * * *', 3, Date.UTC(2026, 10, 28, 0, 0, 0));
    assert.equal(runsDaily.length, 3);
    assert.ok(runsDaily[0] < runsDaily[1] && runsDaily[1] < runsDaily[2]);
    // 09:18 Beijing = 01:18 UTC
    assert.equal(new Date(runsDaily[0]).getUTCHours(), 1);
    assert.equal(new Date(runsDaily[0]).getUTCMinutes(), 18);
    assert.equal(computeNextCronRunsMs('bad cron', 3).length, 0);

    const webDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web');
    const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    const mainJs = fs.readFileSync(path.join(webDir, 'assets/index-BFEKiyvp.js'), 'utf8');
    const htmlVer = html.match(/index-BFEKiyvp\.js\?v=([a-z0-9]+)/i)?.[1];
    const actVer = mainJs.match(/cph-activities-v2\.js\?v=([a-z0-9]+)/i)?.[1];
    assert.equal(htmlVer, actVer, 'index.html and cph-activities-v2.js cache-busters must match');

    const prevRt = globalThis.__CPH_RUNTIME__;
    try {
        const stubVnode = (...args) => ({ __vnode: args });
        const ref = (v) => ({ value: v });
        const computed = (fn) => ({ get value() { return fn(); } });
        const hooks = [];
        globalThis.__CPH_RUNTIME__ = {
            vue: { defineComponent: (o) => o, ref, computed, watch: () => {}, onMounted: (fn) => hooks.push(fn), createVNode: stubVnode, normalizeClass: (c) => c },
            apiFetch: async () => ({
                latestByAccount: { a1: { daily_checkin: { success: false, isToday: true, message: 'HTTP 502', createdAt: Date.now() } } },
                previewsByAccount: {},
                recentLogs: [{ id: 1, accountId: 'a1', accountName: 'Acc1', activityId: 'daily_checkin', activityName: '每日签到', success: false, message: 'HTTP 502', createdAt: Date.now() }],
                supportsPreview: false,
                scheduleStatus: { jobs: [{ key: 'codearts:checkin', kind: 'checkin', activityId: 'daily_checkin', activityName: '每日签到', cron: '18 9 * * *', validCron: true, enabled: true, mounted: true, inWindow: true, nextRunAt: Date.now() + 3600000 }], running: [], pendingRetries: [] },
            }),
            Icon: { __name: 'Icon' },
            formatNumber: (n) => String(n ?? 0),
        };
        const av2 = await import(`../dist/web/assets/cph-activities-v2.js?t=${Date.now()}`);
        assert.equal(av2.describeCronZh('18 9 * * *'), '每天 09:18');
        assert.equal(av2.describeCronZh('10 19 * * 1'), '每周一 19:10');
        assert.equal(av2.previewNextCronRuns('15 */6 * * *', 3).valid, true);
        const comp = av2.create_ActivitiesTabProV2();
        const render = comp.setup({
            channelMeta: { id: 'codearts', name: '华为码道', activities: [{ id: 'daily_checkin', name: '每日签到', category: 'checkin', scheduleKind: 'daily_checkin', isPrimaryCheckin: true, supportsBatch: true }] },
            accounts: [{ id: 'a1', name: 'Acc1', enabled: true, remainCredits: 900 }],
            config: { autoCheckinEnabled: true, checkinCron: '18 9 * * *', extraSchedules: [] },
        }, { emit: () => {} });
        assert.ok(render());
        for (const fn of hooks) await fn();
        assert.ok(render());
    } finally {
        globalThis.__CPH_RUNTIME__ = prevRt;
    }

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const res = await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/activities' });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.ok(body.scheduleStatus && Array.isArray(body.scheduleStatus.jobs));
        const suiteRes = await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/activities/run-suite', payload: {} });
        assert.equal(suiteRes.statusCode, 200);
        assert.ok(Array.isArray(suiteRes.json().steps));
    } finally {
        await app.close();
    }
});


test('4-Track Activity Lifecycle: separate task policies for daily / recurring-window / one-time / query', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // 1. Raccoon: one-time first_login_grant must NOT get a daily/extra cron
        const racRec = await app.inject({ method: 'POST', url: '/api/channels/raccoon/activities/apply-recommended', payload: {} });
        assert.equal(racRec.statusCode, 200);
        const racBody = racRec.json();
        assert.equal(racBody.config.autoCheckinEnabled, true);
        assert.equal(racBody.config.autoClaimEnabled, false);
        assert.equal((racBody.config.extraSchedules || []).length, 0);
        assert.equal(racBody.scheduleStatus.taskPlan.oneTime.length, 1);
        assert.equal(racBody.scheduleStatus.taskPlan.oneTime[0].activityId, 'first_login_grant');

        // 2. ZCode CN: unified daily_claim primary checkin (includes report_activation) + independent weekly_claim cron
        const zcRec = await app.inject({ method: 'POST', url: '/api/channels/zcode-cn/activities/apply-recommended', payload: {} });
        assert.equal(zcRec.statusCode, 200);
        const zcBody = zcRec.json();
        assert.equal(zcBody.config.autoCheckinEnabled, true);
        assert.equal(zcBody.scheduleStatus.jobs.find((j) => j.kind === 'checkin')?.activityId, 'daily_claim');
        assert.ok((zcBody.config.extraSchedules || []).some((x) => x.activityId === 'weekly_claim' && x.enabled === true));
        assert.ok(zcBody.scheduleStatus.taskPlan.recurring.some((x) => x.activityId === 'weekly_claim' && x.boundJob));

        // 3. WorkBuddy CN: splits daily / recurring (weekly + event paused until windowed) / one-time (no cron!) / query
        const wbRec = await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/activities/apply-recommended', payload: {} });
        assert.equal(wbRec.statusCode, 200);
        const wbBody = wbRec.json();
        const tp = wbBody.scheduleStatus.taskPlan;
        assert.ok(tp.daily.length >= 4);
        assert.ok(tp.daily.some((x) => x.activityId === 'streak_manager'));
        assert.ok(tp.recurring.some((x) => x.activityId === 'school_activity' && x.isEventWindow === true));
        assert.equal(tp.oneTime.length, 1);
        assert.equal(tp.oneTime[0].activityId, 'claim_rewards');
        assert.ok(!(wbBody.config.extraSchedules || []).some((x) => x.activityId === 'claim_rewards'));
        // Seasonal school_activity pre-created paused until user confirms date window
        const schoolEx = (wbBody.config.extraSchedules || []).find((x) => x.activityId === 'school_activity');
        assert.ok(schoolEx && schoolEx.enabled === false);
    } finally {
        await app.close();
    }
});


test('ZCode 3008 concurrency limit: bounded cooldown, no 429-sink lockout, E2E backoff retry & short-cooldown queue recovery', async () => {
    const { classifyZCodeUpstreamError, getZCodeUpstreamCooldownMs } = await import('../dist/channels/zcode-shared/disguise.js');
    const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
    const Database = (await import('better-sqlite3')).default;

    // 1. Classifier & cooldown unit assertions (object + raw JSON string)
    const err3008 = { code: 3008, msg: 'user concurrency limit exceeded', logid: 'test-3008' };
    assert.equal(classifyZCodeUpstreamError('cn', 429, err3008), 'concurrency_limited');
    assert.equal(classifyZCodeUpstreamError('intl', 429, JSON.stringify(err3008)), 'concurrency_limited');
    assert.equal(getZCodeUpstreamCooldownMs(429, err3008), 2_500);
    assert.equal(classifyZCodeUpstreamError('cn', 429, { code: 1302, msg: 'rate limit' }), 'concurrency_limited');

    const err1005 = { code: 1005, msg: 'exceed quota limit', logid: 'test-1005' };
    assert.equal(classifyZCodeUpstreamError('cn', 429, err1005), 'quota_limited');
    assert.equal(getZCodeUpstreamCooldownMs(429, err1005), 30 * 60_000);
    assert.equal(classifyZCodeUpstreamError('cn', 429, { code: 1308, msg: 'quota exhausted' }), 'quota_limited');

    // 2. CooldownRepo: transientConcurrency caps at 2.5s -> 4s -> 6s -> 10s and NEVER triggers 30m 429-sink
    const memDb = new Database(':memory:');
    memDb.exec('CREATE TABLE account_model_cooldowns (account_id TEXT NOT NULL, model TEXT NOT NULL, cooldown_until INTEGER NOT NULL, consecutive_failures INTEGER NOT NULL DEFAULT 1, last_429_at INTEGER, reason TEXT, PRIMARY KEY (account_id, model))');
    try {
        const repo = new CooldownRepo(memDb);
        const now0 = Date.now();
        const r1 = repo.recordFailure('zc-1', 'glm-5.3-flash', { transientConcurrency: true, cooldownMs: 2500, reason: 'code 3008' });
        assert.ok(r1.cooldownUntil - now0 >= 2000 && r1.cooldownUntil - now0 <= 4000, '1st 3008 should cool ~2.5s');
        assert.equal(repo.isIn429Sink('zc-1', 'glm-5.3-flash'), false, '3008 must not enter 30m 429-sink');

        const r2 = repo.recordFailure('zc-1', 'glm-5.3-flash', { transientConcurrency: true, cooldownMs: 2500, reason: 'code 3008' });
        assert.ok(r2.cooldownUntil - Date.now() >= 3500 && r2.cooldownUntil - Date.now() <= 5000, '2nd 3008 should cool ~4s, not 5m');
        const r3 = repo.recordFailure('zc-1', 'glm-5.3-flash', { transientConcurrency: true, cooldownMs: 2500, reason: 'code 3008' });
        assert.ok(r3.cooldownUntil - Date.now() >= 5500 && r3.cooldownUntil - Date.now() <= 7000, '3rd 3008 should cool ~6s');
        const r4 = repo.recordFailure('zc-1', 'glm-5.3-flash', { transientConcurrency: true, cooldownMs: 2500, reason: 'code 3008' });
        assert.ok(r4.cooldownUntil - Date.now() >= 9500 && r4.cooldownUntil - Date.now() <= 11500, '4th 3008 caps at 10s');
        assert.equal(repo.isIn429Sink('zc-1', 'glm-5.3-flash'), false, 'repeated 3008 must still stay out of 30m 429-sink');

        // Real quota 429 still escalates 60s -> 300s and enters 30m 429-sink
        const q1 = repo.recordFailure('zc-quota', 'glm-5.3-flash', { is429: true, cooldownMs: 60_000, reason: 'exceed quota limit' });
        assert.ok(q1.cooldownUntil - Date.now() >= 55_000);
        assert.equal(repo.isIn429Sink('zc-quota', 'glm-5.3-flash'), true);
        const q2 = repo.recordFailure('zc-quota', 'glm-5.3-flash', { is429: true, cooldownMs: 60_000, reason: 'exceed quota limit' });
        assert.ok(q2.cooldownUntil - Date.now() >= 290_000, 'real quota 429 must still escalate to 5m');
    } finally {
        memDb.close();
    }

    // 3. E2E gateway test: both ZCode accounts hit 3008 simultaneously -> backoff retry succeeds with HTTP 200
    //    AND immediate incoming request during short 2.5s cooldown waits cleanly instead of instant router-blocked 429!
    let mode = 'spike-both';
    const calls = [];
    const okSse = (tag) => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: (async function* () {
            yield `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"glm-5.3-flash","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n`;
            yield `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`;
            yield `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${tag}"}}\n\n`;
            yield `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`;
            yield `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n`;
            yield `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
        })(),
    });
    const mockTransport = {
        agentFactory: { evictAll() {}, evictAccount() {} },
        async requestStream(account) {
            calls.push({ mode, acc: account.name });
            if (mode === 'spike-both' && calls.length <= 2) {
                return { status: 429, headers: {}, rawErrorText: JSON.stringify(err3008), stream: (async function* () {})() };
            }
            if (mode === 'force-short-cooldown') {
                return { status: 429, headers: {}, rawErrorText: JSON.stringify(err3008), stream: (async function* () {})() };
            }
            return okSse(`zcode-ok-${account.name}`);
        },
        async requestJson() {
            const payload = {
                code: 0,
                data: {
                    balances: [{ bucket_id: 'b1', show_name: 'GLM-5.3-Flash', total_units: 300000000, available_units: 250000000, used_units: 50000000, unit_type: 'token', expires_at: Math.floor(Date.now() / 1000) + 86400 * 7 }],
                    plans: [{ plan_id: 'zcode-v3-start-plan', name: 'ZCODE WEEKEND BUILD', status: 'active', ends_at: Math.floor(Date.now() / 1000) + 86400 * 7 }],
                },
            };
            return { status: 200, headers: {}, data: payload, rawText: JSON.stringify(payload) };
        },
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        // Verify defaultMaxConcurrency is now 1 for both zcode-cn & zcode-intl
        const chRes = await app.inject({ method: 'GET', url: '/api/channels' });
        const chList = chRes.json().channels || [];
        const zcCn = chList.find((c) => (c.meta?.id || c.id) === 'zcode-cn');
        const zcIntl = chList.find((c) => (c.meta?.id || c.id) === 'zcode-intl');
        assert.equal(zcCn.meta.defaultMaxConcurrency, 1);
        assert.equal(zcIntl.meta.defaultMaxConcurrency, 1);

        // Add two start-plan ZCode CN accounts + global route for glm-5.3-flash
        for (const name of ['zc-a', 'zc-b']) {
            const addRes = await app.inject({
                method: 'POST',
                url: '/api/channels/zcode-cn/accounts',
                payload: {
                    name,
                    enabled: true,
                    proxyMode: 'direct',
                    maxConcurrency: 1,
                    credentials: { jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoiMTIzIn0.sig', zcodePlan: 'start-plan' },
                },
            });
            assert.equal(addRes.statusCode, 200);
        }
        const routeRes = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3-flash',
                enabled: true,
                strategy: 'channel-then-expiry',
                queueTimeoutMs: 3000,
                maxRetries: 6,
                targets: [{ channelId: 'zcode-cn', upstreamModel: 'glm-5.3-flash', priority: 1, enabled: true }],
            },
        });
        assert.equal(routeRes.statusCode, 200);

        // Scenario A: Both accounts return 3008 -> gateway waits ~2.6s backoff and recovers with HTTP 200!
        const chatRes = await app.inject({
            method: 'POST',
            url: '/v1/messages',
            payload: {
                model: 'glm-5.3-flash',
                max_tokens: 64,
                stream: true,
                messages: [{ role: 'user', content: 'ping' }],
            },
        });
        assert.equal(chatRes.statusCode, 200, `expected 200 after 3008 backoff recovery, got ${chatRes.statusCode}: ${chatRes.body}`);
        assert.match(chatRes.body, /zcode-ok-zc-/, 'stream body should contain recovered assistant text');
        assert.equal(calls.length, 3, `expected 3 upstream calls (2x 3008 + 1x 200), got ${calls.length}`);

        // Scenario B: Put BOTH accounts into 2.5s transient cooldown via maxRetries=1, then immediately send next request -> waits & succeeds with 200!
        const routeId = routeRes.json().route.id;
        await app.inject({ method: 'PUT', url: `/api/global-router/routes/${routeId}`, payload: { maxRetries: 1, queueTimeoutMs: 1000 } });
        mode = 'force-short-cooldown';
        const failRes = await app.inject({
            method: 'POST',
            url: '/v1/messages',
            payload: { model: 'glm-5.3-flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'burst' }] },
        });
        assert.equal(failRes.statusCode, 429);

        mode = 'healthy';
        const recoverRes = await app.inject({
            method: 'POST',
            url: '/v1/messages',
            payload: { model: 'glm-5.3-flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'after burst' }] },
        });
        assert.equal(recoverRes.statusCode, 200, `expected router to wait through 2.5s concurrency cooldown instead of router-blocked 429, got ${recoverRes.statusCode}: ${recoverRes.body}`);
        assert.match(recoverRes.body, /zcode-ok-zc-/);
    } finally {
        await app.close();
    }
});


test('Credit-to-Token Ratio Calculator: interval alignment, reward offset, 1:1 rule, API & UI render', async () => {
    const webDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web');
    const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    const proJs = fs.readFileSync(path.join(webDir, 'assets/cph-pro-views.js'), 'utf8');
    const htmlVer = html.match(/index-BFEKiyvp\.js\?v=([a-z0-9]+)/i)?.[1];
    const ratioVer = proJs.match(/cph-ratio-calc\.js\?v=([a-z0-9]+)/i)?.[1];
    assert.ok(htmlVer && ratioVer, 'cph-ratio-calc.js cache-buster must exist');
    assert.equal(htmlVer, ratioVer, 'index.html and cph-ratio-calc.js cache-busters must match');
    assert.ok(proJs.includes("'ratio'"), 'GlobalOverviewView must include ratio tab');

    // Hydrated UI render smoke
    const prevRt = globalThis.__CPH_RUNTIME__;
    try {
        const stubVnode = (...args) => ({ __vnode: args });
        const ref = (v) => ({ value: v });
        const computed = (fn) => ({ get value() { return fn(); } });
        globalThis.__CPH_RUNTIME__ = {
            vue: { defineComponent: (o) => o, ref, computed, watch: () => {}, onMounted: () => {}, createVNode: stubVnode, normalizeClass: (c) => c },
            apiFetch: async () => ({ channels: [] }),
            Icon: { __name: 'Icon' },
            getChannelBrand: () => ({ icon: 'WB', color: '#2563EB', bg: '#EFF6FF', border: '#BFDBFE' }),
        };
        const mod = await import(`../dist/web/assets/cph-ratio-calc.js?t=${Date.now()}`);
        const comp = mod.create_CreditTokenRatioTab();
        const render = comp.setup({
            overviewData: {
                channels: [{ channelId: 'workbuddy-cn', name: 'WorkBuddy 国内版', remainCredits: 4000, accountCount: 1, enabledAccountCount: 1 }],
                creditTokenRatios: {
                    perChannel: {
                        'workbuddy-cn': {
                            channelId: 'workbuddy-cn', ratioStatus: 'verified', billingUnit: '积分',
                            tokensPerCredit: 500000, weightedTokensPerCredit: 70000, creditsPer1MTokens: 2,
                            cacheWeight: 0.1, outputWeight: 4, sampleCount: 1, matchedTokens: 1000000,
                            matchedActualCredits: 2, matchedRequests: 5, models: [], samples: [],
                        },
                    },
                },
            },
        }, { emit: () => {} });
        assert.ok(render(), 'CreditTokenRatioTab must render VNode cleanly');
    } finally {
        globalThis.__CPH_RUNTIME__ = prevRt;
    }

    // Backend ratio calculation & HTTP endpoints
    const { createDatabase } = await import('../dist/db/index.js');
    const { StatsRepo } = await import('../dist/db/repos/stats-repo.js');
    const { AccountRepo } = await import('../dist/db/repos/account-repo.js');
    const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-ratio-'));
    const dbFile = path.join(tmpDbDir, 'ratio.db');
    try {
        const db = createDatabase(dbFile);
        const accRepo = new AccountRepo(db);
        const statsRepo = new StatsRepo(db);
        const t0 = Date.now() - 3600_000;
        const t1 = t0 + 1800_000;
        const wbAcc = accRepo.create('workbuddy-cn', { name: 'wb-test', credentials: { token: 'x' }, remainCredits: 880 });
        const rcAcc = accRepo.create('raccoon', { name: 'rc-test', credentials: { token: 'y' }, remainCredits: 5200 });
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('workbuddy-cn', wbAcc.id, 1000, 10, t0);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('workbuddy-cn', wbAcc.id, 980, 130, t1);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('raccoon', rcAcc.id, 10000, null, t0);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('raccoon', rcAcc.id, 5200, null, t1);
        db.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, reward_summary, message, created_at) VALUES (?, ?, ?, 'checkin', '每日签到', 1, '+200 积分', 'ok', ?)").run('raccoon', rcAcc.id, 'rc-test', t1);
        statsRepo.recordRequest({ channelId: 'workbuddy-cn', accountId: wbAcc.id, proxyId: null, model: 'deepseek-v4.1-flash', statusCode: 200, inputTokens: 60000000, outputTokens: 120000, cachedTokens: 59000000, latencyMs: 500, createdAt: t0 + 600_000 });
        statsRepo.recordRequest({ channelId: 'raccoon', accountId: rcAcc.id, proxyId: null, model: 'sn-glm-5-3', statusCode: 200, inputTokens: 21500000, outputTokens: 200000, cachedTokens: 21000000, latencyMs: 500, createdAt: t0 + 600_000 });
        db.close();

        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const ov = await app.inject({ method: 'GET', url: '/api/global/overview' });
            assert.equal(ov.statusCode, 200);
            assert.ok(ov.json().creditTokenRatios?.perChannel?.['workbuddy-cn'], 'overview must embed creditTokenRatios');
            const r = await app.inject({ method: 'GET', url: '/api/global/credit-token-ratios' });
            assert.equal(r.statusCode, 200);
            const body = r.json();
            const wb = body.channels.find((c) => c.channelId === 'workbuddy-cn');
            const rc = body.channels.find((c) => c.channelId === 'raccoon');
            const zc = body.channels.find((c) => c.channelId === 'zcode-cn');
            assert.equal(wb.matchedActualCredits, 120);
            assert.equal(wb.tokensPerCredit, 501000);
            assert.equal(rc.matchedActualCredits, 5000);
            assert.equal(rc.tokensPerCredit, 4340);
            assert.equal(zc.tokensPerCredit, 1);
        } finally {
            await app.close();
        }
    } finally {
        fs.rmSync(tmpDbDir, { recursive: true, force: true });
    }
});


test('Global Router normalized model matching: Raccoon -p models, stale targets, exact hy4flash parity & UI norm', async () => {
    const { normalizeModelKey, ModelRepo } = await import('../dist/db/repos/model-repo.js');
    const { createDatabase } = await import('../dist/db/index.js');

    assert.equal(normalizeModelKey('sn-deepseek-v4-1-flash-1017-p'), 'deepseek-v4.1-flash');
    assert.equal(normalizeModelKey('sn-deepseek-v4-1-flash-1017'), 'deepseek-v4.1-flash');
    assert.equal(normalizeModelKey('sn-glm-5-3-p'), 'glm-5.3');
    assert.equal(normalizeModelKey('sn-kimi-k3-1-pro-p'), 'kimi-k3.1-pro');
    assert.equal(normalizeModelKey('deepseek-v4.1-flash-solo'), 'deepseek-v4.1-flash');
    assert.equal(normalizeModelKey('deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');

    const mainJs = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js'), 'utf8');
    assert.ok(mainJs.includes('-(p|sg|1017|solo|free)$'), 'GlobalRouterView _norm must strip -p/-1017-p/-solo/-free suffixes');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-grm-'));
    const dbFile = path.join(tmpDir, 'grm.db');
    try {
        const db = createDatabase(dbFile);
        const mr = new ModelRepo(db);
        // Seed workbuddy-cn and raccoon catalog with live -p IDs
        mr.upsert('workbuddy-cn', { modelId: 'hy4flash', upstreamId: 'hy4flash', displayName: 'hy4flash', aliases: [], enabled: true, capabilities: { chat: true } });
        mr.upsert('workbuddy-cn', { modelId: 'hy4flash-free', upstreamId: 'hy4flash-free', displayName: 'hy4flash-free', aliases: [], enabled: true, capabilities: { chat: true } });
        mr.upsert('workbuddy-cn', { modelId: 'deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'DeepSeek-V4.1-Flash', aliases: [], enabled: true, capabilities: { chat: true } });
        db.prepare("DELETE FROM channel_models WHERE channel_id = 'raccoon'").run();
        mr.upsert('raccoon', {
            modelId: 'sn-deepseek-v4-1-flash-1017-p',
            upstreamId: 'sn-deepseek-v4-1-flash-1017-p',
            displayName: 'DeepSeek-V4.1-Flash-1017',
            aliases: [],
            enabled: true,
            capabilities: { chat: true },
        });
        assert.equal(mr.findAnyByModelOrAlias('workbuddy-cn', 'hy4flash')?.modelId, 'hy4flash');
        assert.equal(mr.findAnyByModelOrAlias('workbuddy-cn', 'hy4flash-free')?.modelId, 'hy4flash-free');
        assert.equal(mr.findNormalizedMatch('raccoon', 'sn-deepseek-v4-1-flash-1017')?.upstreamId, 'sn-deepseek-v4-1-flash-1017-p');
        assert.equal(mr.findNormalizedMatch('raccoon', 'deepseek-v4.1-flash')?.upstreamId, 'sn-deepseek-v4-1-flash-1017-p');
        db.close();

        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const listRes = await app.inject({ method: 'GET', url: '/api/global-router/routes' });
            const existing = (listRes.json().routes || []).find((r) => r.unifiedModel === 'deepseek-v4.1-flash');
            const res = await app.inject({
                method: 'POST',
                url: '/api/global-router/routes',
                payload: {
                    ...(existing?.id ? { id: existing.id } : {}),
                    unifiedModel: 'deepseek-v4.1-flash',
                    displayName: 'DeepSeek V4.1 Flash',
                    targets: [
                        { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 1, weight: 1, enabled: true },
                        { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 2, weight: 1, enabled: true },
                    ],
                },
            });
            assert.equal(res.statusCode, 200, res.body);
            const saved = res.json().route;
            const racTarget = saved.targets.find((t) => t.channelId === 'raccoon');
            assert.equal(racTarget.upstreamModel, 'sn-deepseek-v4-1-flash-1017-p');

            const res2 = await app.inject({
                method: 'POST',
                url: '/api/global-router/routes',
                payload: {
                    id: saved.id,
                    unifiedModel: 'deepseek-v4.1-flash',
                    displayName: 'DeepSeek V4.1 Flash',
                    targets: [
                        { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 1, weight: 1, enabled: true },
                        { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017-p', priority: 2, weight: 1, enabled: true },
                    ],
                },
            });
            assert.equal(res2.statusCode, 200, res2.body);
        } finally {
            await app.close();
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Expiring-then-channel strategy: drains short-term daily credits across clients first, respects phase-aware sticky, then returns to client priority', async () => {
    const { getShortTermExpiringInfo, SHORT_EXPIRY_WINDOW_MS } = await import('../dist/core/router/account-selector.js');
    const { GlobalSmartRouter } = await import('../dist/core/router/global-smart-router.js');
    const { createDatabase } = await import('../dist/db/index.js');
    const { AccountRepo } = await import('../dist/db/repos/account-repo.js');
    const { ConfigRepo } = await import('../dist/db/repos/config-repo.js');
    const { RouterRepo } = await import('../dist/db/repos/router-repo.js');
    const { ModelRepo } = await import('../dist/db/repos/model-repo.js');
    const { GlobalSettingsRepo } = await import('../dist/db/repos/api-key-repo.js');
    const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
    const { AccountLimiter } = await import('../dist/core/router/account-limiter.js');

    const now = Date.now();
    const racInfo = getShortTermExpiringInfo({
        channelId: 'raccoon',
        remainCredits: 1000,
        quotaDetail: {
            packages: [
                { name: 'daily_points', remain: 120, expiresAt: now + 2 * 3600_000 },
                { name: 'monthly', remain: 880, expiresAt: now + 20 * 86400_000 },
            ],
        },
    }, now);
    assert.equal(racInfo.hasExpiring, true);
    assert.equal(racInfo.remain, 120);
    assert.ok(racInfo.expiresAt && Math.abs(racInfo.expiresAt - (now + 2 * 3600_000)) < 5000);

    const wbIntlInfo = getShortTermExpiringInfo({
        channelId: 'workbuddy-intl',
        remainCredits: 5300,
        quotaDetail: {
            packages: [
                { name: 'daily_checkin', remain: 300, expiresAt: now + 18 * 3600_000 },
                { name: 'Free Plan Subscription', remain: 5000, expiresAt: Date.parse('2034-01-01T00:00:00Z') },
            ],
        },
    }, now);
    assert.equal(wbIntlInfo.hasExpiring, true);
    assert.equal(wbIntlInfo.remain, 300);

    const longOnly = getShortTermExpiringInfo({
        channelId: 'codearts',
        remainCredits: 4000,
        quotaDetail: {
            packages: [{ name: '基础体验包', remain: 4000, expiresAt: now + 14 * 86400_000 }],
        },
    }, now);
    assert.equal(longOnly.hasExpiring, false);
    assert.equal(longOnly.remain, 0);

    const acNoTs = getShortTermExpiringInfo({
        channelId: 'autoclaw-cn',
        remainCredits: 900,
        quotaDetail: { expiringRemain: 250 },
    }, now);
    assert.equal(acNoTs.hasExpiring, true);
    assert.equal(acNoTs.remain, 250);
    assert.ok(acNoTs.expiresAt && acNoTs.expiresAt <= now + SHORT_EXPIRY_WINDOW_MS + 1000);

    const exhaustedDaily = getShortTermExpiringInfo({
        channelId: 'raccoon',
        remainCredits: 880,
        quotaDetail: {
            packages: [{ name: 'daily_points', remain: 0, expiresAt: now + 2 * 3600_000 }],
        },
    }, now);
    assert.equal(exhaustedDaily.hasExpiring, false);
    assert.equal(exhaustedDaily.remain, 0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-etc-'));
    const dbFile = path.join(tmpDir, 'etc.db');
    try {
        const db = createDatabase(dbFile);
        const accountRepo = new AccountRepo(db);
        const configRepo = new ConfigRepo(db);
        const routerRepo = new RouterRepo(db);
        const modelRepo = new ModelRepo(db);
        const globalSettingsRepo = new GlobalSettingsRepo(db);
        const cooldownRepo = new CooldownRepo(db);
        const accountLimiter = new AccountLimiter(db);

        for (const cid of ['workbuddy-cn', 'raccoon', 'workbuddy-intl']) {
            modelRepo.upsert(cid, {
                modelId: 'expiring-test-model',
                upstreamId: 'expiring-test-model',
                displayName: 'Expiring Test Model',
                aliases: [],
                enabled: true,
                capabilities: { chat: true },
            });
        }

        const wbAcc = accountRepo.create('workbuddy-cn', {
            name: 'wb-perm',
            enabled: true,
            remainCredits: 5000,
            credentials: { accessToken: 'tok-wb' },
            quotaDetail: { packages: [{ name: 'Free Plan Subscription', remain: 5000, expiresAt: now + 365 * 86400_000 }] },
        });
        const racAcc = accountRepo.create('raccoon', {
            name: 'rac-daily',
            enabled: true,
            remainCredits: 1000,
            credentials: { accessToken: 'tok-rac' },
            quotaDetail: {
                packages: [
                    { name: 'daily_points', remain: 120, expiresAt: now + 2 * 3600_000 },
                    { name: 'monthly', remain: 880, expiresAt: now + 20 * 86400_000 },
                ],
            },
        });
        const acAcc = accountRepo.create('workbuddy-intl', {
            name: 'ac-expiring',
            enabled: true,
            remainCredits: 900,
            credentials: { accessToken: 'tok-ac' },
            quotaDetail: { expiringRemain: 200 },
        });

        const createdRoute = routerRepo.upsert({
            unifiedModel: 'expiring-test-model',
            displayName: 'Expiring Test Model',
            strategy: 'expiring-then-channel',
            stickyTtlSec: 1800,
            enabled: true,
            targets: [
                { channelId: 'workbuddy-cn', upstreamModel: 'expiring-test-model', priority: 1, weight: 1, enabled: true },
                { channelId: 'raccoon', upstreamModel: 'expiring-test-model', priority: 2, weight: 1, enabled: true },
                { channelId: 'workbuddy-intl', upstreamModel: 'expiring-test-model', priority: 3, weight: 1, enabled: true },
            ],
        });

        const router = new GlobalSmartRouter({
            findRoute: (model) => routerRepo.findByModelOrAlias(model),
            listChannelAccounts: (cid) => accountRepo.listByChannel(cid),
            getChannelConfig: (cid) => configRepo.getOrCreate(cid),
            resolveCanonicalModel: (cid, model) => modelRepo.findAnyByModelOrAlias(cid, model)?.upstreamId || modelRepo.findNormalizedMatch?.(cid, model)?.upstreamId || model,
            isModelEnabled: (cid, model) => {
                const m = modelRepo.findAnyByModelOrAlias(cid, model) || modelRepo.findNormalizedMatch?.(cid, model, { includeDisabled: true });
                return m ? m.enabled !== false : true;
            },
            onCooldownAccount: (cid, accountId, cooldownUntil) => {
                accountRepo.update(cid, accountId, { cooldownUntil });
            },
            getGlobalSettings: () => globalSettingsRepo.get(),
            cooldownRepo,
            accountLimiter,
        });

        // Phase 1a: Picks earliest expiring (#2 raccoon, 2h) over #1 workbuddy-cn (no short-term expiring) and #3 autoclaw-cn (~72h)
        const l1 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l1.channelId, 'raccoon');
        assert.equal(l1.account.id, racAcc.id);
        router.releaseLease(l1, {});

        // Exhaust #2 raccoon daily credits while preserving 880 monthly credits
        accountRepo.update('raccoon', racAcc.id, {
            remainCredits: 880,
            quotaDetail: {
                packages: [
                    { name: 'daily_points', remain: 0, expiresAt: now + 2 * 3600_000 },
                    { name: 'monthly', remain: 880, expiresAt: now + 20 * 86400_000 },
                ],
            },
        });

        // Phase 1b: Phase-aware sticky refuses #2 raccoon (daily=0) and moves to #3 workbuddy-intl (expiringRemain=200)
        const l2 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l2.channelId, 'workbuddy-intl');
        assert.equal(l2.account.id, acAcc.id);
        router.releaseLease(l2, {});

        // Sticky stays on #3 workbuddy-intl while it still has short-term expiring credits
        const l3 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l3.channelId, 'workbuddy-intl');
        assert.equal(l3.account.id, acAcc.id);
        assert.equal(l3.stickyHit, true);
        router.releaseLease(l3, {});

        // Exhaust #3 workbuddy-intl expiring credits too (all channels now at 0 short-term expiring)
        accountRepo.update('workbuddy-intl', acAcc.id, {
            remainCredits: 700,
            quotaDetail: { expiringRemain: 0 },
        });

        // Phase 2: All short-term credits gone -> breaks sticky on #3 autoclaw-cn and returns to #1 workbuddy-cn by client priority
        const l4 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l4.channelId, 'workbuddy-cn');
        assert.equal(l4.account.id, wbAcc.id);
        router.releaseLease(l4, {});

        // Restore racAcc daily credits so GET /api/global-router/routes pool stats verify shortExpiringCredits/Accounts
        accountRepo.update('raccoon', racAcc.id, {
            remainCredits: 1000,
            quotaDetail: {
                packages: [
                    { name: 'daily_points', remain: 120, expiresAt: now + 2 * 3600_000 },
                ],
            },
        });
        db.close();

        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const setRes = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload: { defaultStrategy: 'expiring-then-channel' },
            });
            assert.equal(setRes.statusCode, 200, setRes.body);
            assert.equal(setRes.json().settings.defaultStrategy, 'expiring-then-channel');

            const routeRes = await app.inject({
                method: 'POST',
                url: '/api/global-router/routes',
                payload: {
                    id: createdRoute.id,
                    unifiedModel: 'expiring-test-model',
                    displayName: 'Expiring Test Model',
                    strategy: 'expiring-then-channel',
                    targets: createdRoute.targets,
                },
            });
            assert.equal(routeRes.statusCode, 200, routeRes.body);
            assert.equal(routeRes.json().route.strategy, 'expiring-then-channel');

            const listRes = await app.inject({ method: 'GET', url: '/api/global-router/routes' });
            assert.equal(listRes.statusCode, 200, listRes.body);
            const pools = listRes.json().channelPools || [];
            const racPool = pools.find((p) => p.channelId === 'raccoon');
            const wbPool = pools.find((p) => p.channelId === 'workbuddy-cn');
            assert.equal(racPool?.shortExpiringCredits, 120);
            assert.equal(racPool?.shortExpiringAccounts, 1);
            assert.equal(wbPool?.shortExpiringCredits, 0);
            assert.equal(wbPool?.shortExpiringAccounts, 0);
        } finally {
            await app.close();
        }

        const mainJs = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js'), 'utf8');
        assert.ok(mainJs.includes('expiring-then-channel'), 'frontend bundle must expose expiring-then-channel strategy');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Global Router Audit Fixes: 86_400_000 shortExpiryDays, PUT/alias-conflict/disable semantics, sticky eviction, SWRR, heterogeneous 4xx failover & SPA reorder bindings', async () => {
    const http = await import('node:http');
    const os = await import('node:os');
    const pathMod = await import('node:path');
    const { buildApp } = await import('../dist/app.js');
    const { createDatabase } = await import('../dist/db/index.js');
    const { AccountRepo } = await import('../dist/db/repos/account-repo.js');
    const { ConfigRepo } = await import('../dist/db/repos/config-repo.js');
    const { RouterRepo } = await import('../dist/db/repos/router-repo.js');
    const { ModelRepo } = await import('../dist/db/repos/model-repo.js');
    const { GlobalSettingsRepo } = await import('../dist/db/repos/api-key-repo.js');
    const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
    const { GlobalSmartRouter } = await import('../dist/core/router/global-smart-router.js');

    // 1. Unit check: 86_400_000 days calculation (5 days must count under 15d default, excluded under 2d) + SWRR interleaving + prefix-safe sticky eviction
    const tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'cph-gr-audit-'));
    const dbFile = pathMod.join(tmpDir, 'audit.db');
    try {
        const now = Date.now();
        const db = createDatabase(dbFile);
        const accountRepo = new AccountRepo(db);
        const configRepo = new ConfigRepo(db);
        const routerRepo = new RouterRepo(db);
        const modelRepo = new ModelRepo(db);
        const globalSettingsRepo = new GlobalSettingsRepo(db);
        const cooldownRepo = new CooldownRepo(db);

        modelRepo.upsert('workbuddy-cn', { modelId: 'days-model', upstreamId: 'days-model', displayName: 'days', aliases: [], enabled: true, capabilities: { chat: true } });
        modelRepo.upsert('codearts', { modelId: 'days-model', upstreamId: 'days-model', displayName: 'days', aliases: [], enabled: true, capabilities: { chat: true } });

        const wbAcc = accountRepo.create('workbuddy-cn', {
            name: 'wb-30d', enabled: true, remainCredits: 500,
            credentials: { accessToken: 't1' },
            quotaDetail: { packages: [{ name: 'monthly', remain: 500, expiresAt: now + 30 * 86_400_000 }] },
        });
        const caAcc = accountRepo.create('codearts', {
            name: 'ca-5d', enabled: true, remainCredits: 300,
            credentials: { accessToken: 't2' },
            quotaDetail: { packages: [{ name: 'five_day_pack', remain: 300, expiresAt: now + 5 * 86_400_000 }] },
        });
        routerRepo.upsert({
            unifiedModel: 'days-model', displayName: 'days-model', strategy: 'expiring-then-channel', stickyTtlSec: 0, enabled: true,
            targets: [
                { channelId: 'workbuddy-cn', upstreamModel: 'days-model', priority: 1, weight: 1, enabled: true },
                { channelId: 'codearts', upstreamModel: 'days-model', priority: 2, weight: 1, enabled: true },
            ],
        });
        const gsr = new GlobalSmartRouter({
            findRoute: (m) => routerRepo.findByModelOrAlias(m),
            findAnyRoute: (m) => routerRepo.findAnyByModelOrAlias(m),
            listChannelAccounts: (cid) => accountRepo.listByChannel(cid),
            getChannelConfig: (cid) => configRepo.getOrCreate(cid),
            getGlobalSettings: () => globalSettingsRepo.get(),
            cooldownRepo,
        });
        // 15 days default -> 5-day codearts pack is within 15d window -> picked ahead of workbuddy-cn P1!
        globalSettingsRepo.update({ shortExpiryDays: 15 });
        const l15d = await gsr.acquireRouteLease('days-model', {});
        assert.equal(l15d.channelId, 'codearts', '5-day package must be detected inside 15-day window (86_400_000 ms/day)');
        gsr.releaseLease(l15d, {});

        // 2 days window -> 5-day pack is outside 2d window -> falls back to P1 workbuddy-cn!
        globalSettingsRepo.update({ shortExpiryDays: 2 });
        const l2d = await gsr.acquireRouteLease('days-model', {});
        assert.equal(l2d.channelId, 'workbuddy-cn', '5-day package must NOT match 2-day window');
        gsr.releaseLease(l2d, {});
        globalSettingsRepo.update({ shortExpiryDays: 15 });

        // Smooth Weighted RR (weights 3:1 -> picks [A, A, B, A] or interleaved without clumping 3 A's blindly on fresh cycle? SWRR 3:1 produces A,A,B,A)
        routerRepo.upsert({
            unifiedModel: 'swrr-model', displayName: 'swrr-model', strategy: 'weighted-rr', stickyTtlSec: 0, enabled: true,
            targets: [
                { channelId: 'workbuddy-cn', upstreamModel: 'days-model', priority: 1, weight: 3, enabled: true },
                { channelId: 'codearts', upstreamModel: 'days-model', priority: 2, weight: 1, enabled: true },
            ],
        });
        gsr.rrCounter = 0;
        const seq = [];
        for (let i = 0; i < 4; i++) {
            const lease = await gsr.acquireRouteLease('swrr-model', {});
            seq.push(lease.channelId);
            gsr.releaseLease(lease, {});
        }
        assert.deepEqual(seq.filter((c) => c === 'workbuddy-cn').length, 3);
        assert.deepEqual(seq.filter((c) => c === 'codearts').length, 1);
        assert.ok(seq.indexOf('codearts') < 3, `SWRR 3:1 must interleave codearts before the 4th request, got ${JSON.stringify(seq)}`);

        // Delimiter-safe sticky eviction: glm-5.3 must NOT evict glm-5.3-flash
        gsr.stickyMap.set('global:glm-5.3::s1', { channelId: 'autoclaw-cn', accountId: 'a1', upstreamModel: 'glm-5.3', expiresAt: Date.now() + 60_000 });
        gsr.stickyMap.set('global:glm-5.3:key=k1::s2', { channelId: 'autoclaw-cn', accountId: 'a1', upstreamModel: 'glm-5.3', expiresAt: Date.now() + 60_000 });
        gsr.stickyMap.set('global:glm-5.3-flash::s3', { channelId: 'zcode-cn', accountId: 'a2', upstreamModel: 'glm-5.3-flash', expiresAt: Date.now() + 60_000 });
        const removedCount = gsr.clearStickyForRoute({ unifiedModel: 'glm-5.3', aliases: [] });
        assert.equal(removedCount, 2);
        assert.equal(gsr.stickyMap.has('global:glm-5.3-flash::s3'), true, 'glm-5.3 sticky clear must not touch glm-5.3-flash');
        db.close();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. Full app API + Gateway E2E check: PUT /routes/:id, alias conflicts, disable route with disabled channel model, disabled route blocks fallback, heterogeneous 4xx failover & sticky eviction
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = 'true';
    const mockTransport = {
        agentFactory: { evictAll() {}, evictAccount() {} },
        async requestStream(account, opts) {
            if (account.channelId === 'custom-api' && account.name === 'ep-a') {
                return {
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                    rawErrorText: JSON.stringify({ error: { message: 'maximum context length exceeded (202k limit)' } }),
                    stream: (async function* () {})(),
                };
            }
            if (account.channelId === 'workbuddy-cn') {
                return {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                    stream: (async function* () {
                        yield 'data: {"id":"wb-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"cross-channel-ok"},"finish_reason":null}]}\n\n';
                        yield 'data: {"id":"wb-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\n';
                        yield 'data: [DONE]\n\n';
                    })(),
                };
            }
            return {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
                stream: (async function* () {
                    yield 'data: {"id":"b-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ep-b-ok"},"finish_reason":null}]}\n\n';
                    yield 'data: {"id":"b-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n';
                    yield 'data: [DONE]\n\n';
                })(),
            };
        },
        async requestJson(account, opts) {
            if (account.channelId === 'custom-api' && account.name === 'ep-a') {
                const raw = JSON.stringify({ error: { message: 'maximum context length exceeded (202k limit)' } });
                return { status: 400, headers: { 'content-type': 'application/json' }, data: JSON.parse(raw), rawText: raw };
            }
            const ok = { id: 'b', object: 'chat.completion', model: 'het-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ep-b-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
            return { status: 200, headers: {}, data: ok, rawText: JSON.stringify(ok) };
        },
    };
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        const accA = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'ep-a', enabled: true, priority: 1, credentials: { baseUrl: 'https://ep-a.example.com/v1', apiKey: 'kA', upstreamProtocol: 'openai-chat', supportedModels: 'het-model' } },
        })).json().account;
        const accB = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'ep-b', enabled: true, priority: 2, credentials: { baseUrl: 'https://ep-b.example.com/v1', apiKey: 'kB', upstreamProtocol: 'openai-chat', supportedModels: 'het-model' } },
        })).json().account;

        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'wb-disabled-m', upstreamId: 'wb-disabled-m', displayName: 'wb-disabled-m', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'het-model', upstreamId: 'het-model', displayName: 'het-model', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/accounts', payload: { name: 'wb-acc', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-wb' } } });

        const r1 = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'het-model',
                aliases: ['het-alias-1'],
                enabled: true,
                targets: [
                    { channelId: 'custom-api', accountId: accA.id, upstreamModel: 'het-model', priority: 1, enabled: true },
                    { channelId: 'custom-api', accountId: accB.id, upstreamModel: 'het-model', priority: 2, enabled: true },
                ],
            },
        });
        assert.equal(r1.statusCode, 200, r1.body);
        const routeId = r1.json().route.id;

        // PUT update partial fields returns 200 (was 404 previously!)
        const putRes = await app.inject({
            method: 'PUT', url: `/api/global-router/routes/${routeId}`,
            payload: { maxRetries: 4, queueTimeoutMs: 1200 },
        });
        assert.equal(putRes.statusCode, 200, putRes.body);
        assert.equal(putRes.json().route.maxRetries, 4);
        assert.equal(putRes.json().route.queueTimeoutMs, 1200);
        assert.equal(putRes.json().route.targets.length, 2);

        // PUT unknown route returns 404
        const put404 = await app.inject({ method: 'PUT', url: '/api/global-router/routes/gr-missing', payload: { enabled: false } });
        assert.equal(put404.statusCode, 404);

        // Alias collision detection returns 409
        const aliasConflict1 = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'het-alias-1', enabled: true, targets: [{ channelId: 'custom-api', accountId: accB.id, upstreamModel: 'het-model', priority: 1, enabled: true }] },
        });
        assert.equal(aliasConflict1.statusCode, 409, 'new unifiedModel colliding with existing alias must return 409');
        const aliasConflict2 = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'other-model', aliases: ['HET-MODEL'], enabled: true, targets: [{ channelId: 'custom-api', accountId: accB.id, upstreamModel: 'het-model', priority: 1, enabled: true }] },
        });
        assert.equal(aliasConflict2.statusCode, 409, 'new alias colliding with existing unifiedModel must return 409');

        // Heterogeneous 400 context-length failover (custom-api P1 -> workbuddy-cn P2) + sticky eviction on reorder
        await app.inject({
            method: 'PUT', url: `/api/global-router/routes/${routeId}`,
            payload: {
                stickyTtlSec: 1800,
                maxRetries: 3,
                targets: [
                    { channelId: 'custom-api', accountId: accA.id, upstreamModel: 'het-model', priority: 1, enabled: true },
                    { channelId: 'workbuddy-cn', upstreamModel: 'het-model', priority: 2, enabled: true },
                ],
            },
        });
        const crossRes = await app.inject({
            method: 'POST', url: '/v1/chat/completions',
            headers: { 'x-session-id': 'sticky-reorder-sess' },
            payload: { model: 'het-model', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(crossRes.statusCode, 200, `400 context length on P1 must failover to P2 workbuddy-cn: ${crossRes.body}`);
        assert.equal(crossRes.headers['x-cph-channel'], 'workbuddy-cn');
        assert.match(crossRes.json().choices[0].message.content, /cross-channel-ok/);

        const st1 = (await app.inject({ method: 'GET', url: '/api/global-router/sticky' })).json().stickySessions;
        assert.equal(st1.length, 1);
        assert.equal(st1[0].channelId, 'workbuddy-cn');

        // Reorder route so healthy custom-api ep-b is P1 -> must clear old sticky session immediately!
        await app.inject({
            method: 'PUT', url: `/api/global-router/routes/${routeId}`,
            payload: {
                targets: [
                    { channelId: 'custom-api', accountId: accB.id, upstreamModel: 'het-model', priority: 1, enabled: true },
                    { channelId: 'workbuddy-cn', upstreamModel: 'het-model', priority: 2, enabled: true },
                ],
            },
        });
        const stAfterUpdate = (await app.inject({ method: 'GET', url: '/api/global-router/sticky' })).json().stickySessions;
        assert.equal(stAfterUpdate.length, 0, 'updating route priorities must evict existing sticky sessions for that route');

        const postReorderRes = await app.inject({
            method: 'POST', url: '/v1/chat/completions',
            headers: { 'x-session-id': 'sticky-reorder-sess' },
            payload: { model: 'het-model', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(postReorderRes.statusCode, 200);
        assert.equal(postReorderRes.headers['x-cph-channel'], 'custom-api', 'same session must switch to new P1 custom-api immediately after reorder');

        await app.inject({ method: 'DELETE', url: `/api/global-router/routes/${routeId}` });
        const stAfterDel = (await app.inject({ method: 'GET', url: '/api/global-router/sticky' })).json().stickySessions;
        assert.equal(stAfterDel.length, 0, 'deleting route must evict its sticky sessions');

        // Disabled global route: disabling must succeed even when channel model disabled, and disabled route must block /v1/*
        const wbRouteRes = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { unifiedModel: 'wb-disabled-m', enabled: true, targets: [{ channelId: 'workbuddy-cn', upstreamModel: 'wb-disabled-m', priority: 1, enabled: true }] },
        });
        assert.equal(wbRouteRes.statusCode, 200);
        const wbRoute = wbRouteRes.json().route;
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'wb-disabled-m', upstreamId: 'wb-disabled-m', displayName: 'wb-disabled-m', enabled: false } });
        const disRes = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: { ...wbRoute, enabled: false },
        });
        assert.equal(disRes.statusCode, 200, `disabling route with disabled channel model must succeed: ${disRes.body}`);
        assert.equal(disRes.json().route.enabled, false);

        const disabledCall = await app.inject({
            method: 'POST', url: '/v1/chat/completions',
            payload: { model: 'wb-disabled-m', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(disabledCall.statusCode, 404, 'disabled global route must reject instead of bypassing to channel fallback');

        const modelsRes = await app.inject({ method: 'GET', url: '/v1/models' });
        assert.equal(modelsRes.statusCode, 200);
        assert.ok(!modelsRes.json().data.some((m) => m.id === 'wb-disabled-m'), 'disabled global route must stay hidden from /v1/models');
    } finally {
        await app.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 3. Frontend GlobalRouterView bundle verification
    const mainJs = fs.readFileSync(pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '../dist/web/assets/index-BFEKiyvp.js'), 'utf8');
    assert.ok(mainJs.includes('{key:ct._rid??xt,class:"row cph-router-target-row"}'), 'cph-router-target-row must key by stable ct._rid rather than array index xt');
    assert.ok(mainJs.includes('key:"ep-sel"') && mainJs.includes('8,["value","onChange"]'), 'custom-api endpoint and model selects must include dynamicProps patchFlag 8');
    assert.equal(mainJs.includes('{key:xt,class:"row cph-router-target-row"}'), false, 'must not key cph-router-target-row by bare index xt');
    assert.equal(mainJs.includes('_fm(j.channelId,J.unifiedModel,j.accountId)'), false, 'N(J) edit loader must not silently overwrite saved upstreamModel with unifiedModel match');
});


test('Heterogeneous 4xx failover: BadRequest & localized model errors continue down global route without poisoning healthy endpoints', async () => {
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = 'true';
    const seenCalls = [];
    const mockTransport = {
        agentFactory: { evictAll() {}, evictAccount() {} },
        async requestStream(account) {
            seenCalls.push(`${account.channelId}:${account.name}`);
            if (account.channelId === 'custom-api') {
                return {
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                    rawErrorText: JSON.stringify({ type: 'error', error: { type: 'BadRequest', message: 'inference request is invalid' } }),
                    stream: (async function* () {})(),
                };
            }
            if (account.channelId === 'workbuddy-intl') {
                return {
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                    rawErrorText: JSON.stringify({ message: '非法模型' }),
                    stream: (async function* () {})(),
                };
            }
            if (account.channelId === 'workbuddy-cn') {
                return {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                    stream: (async function* () {
                        yield 'data: {"id":"wb-msg","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"wb-fallback-ok"},"finish_reason":null}]}\n\n';
                        yield 'data: {"id":"wb-msg","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n';
                        yield 'data: [DONE]\n\n';
                    })(),
                };
            }
            return {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
                stream: (async function* () {
                    yield 'data: {"id":"rac-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"raccoon-fallback-ok"},"finish_reason":null}]}\n\n';
                    yield 'data: {"id":"rac-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4}}\n\n';
                    yield 'data: [DONE]\n\n';
                })(),
            };
        },
        async requestJson(account) {
            seenCalls.push(`${account.channelId}:${account.name}`);
            if (account.channelId === 'workbuddy-intl') {
                const raw = JSON.stringify({ message: '非法模型' });
                return { status: 400, headers: { 'content-type': 'application/json' }, data: JSON.parse(raw), rawText: raw };
            }
            if (account.channelId === 'custom-api') {
                const raw = JSON.stringify({ type: 'error', error: { type: 'BadRequest', message: 'inference request is invalid' } });
                return { status: 400, headers: { 'content-type': 'application/json' }, data: JSON.parse(raw), rawText: raw };
            }
            const ok = {
                id: 'msg_ok', type: 'message', role: 'assistant', model: 'glm-5.4-test',
                content: [{ type: 'text', text: 'raccoon-fallback-ok' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 8, output_tokens: 4 },
            };
            return { status: 200, headers: {}, data: ok, rawText: JSON.stringify(ok) };
        },
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        const ca = (await app.inject({
            method: 'POST', url: '/api/channels/custom-api/accounts',
            payload: { name: 'ririxin', enabled: true, credentials: { baseUrl: 'https://token.sensenova.cn/v1', apiKey: 'sk-rrx', upstreamProtocol: 'anthropic-messages', supportedModels: 'deepseek-flash' } },
        })).json().account;

        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/models', payload: { modelId: 'deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'DS-Flash', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/accounts', payload: { name: 'wb-1', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-wb1' } } });

        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/models', payload: { modelId: 'glm-x-preview', upstreamId: 'glm-x-preview', displayName: 'GLM-Preview', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/accounts', payload: { name: 'ac-1', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-ac1' } } });
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/accounts', payload: { name: 'ac-2', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-ac2' } } });

        await app.inject({ method: 'POST', url: '/api/channels/raccoon/models', payload: { modelId: 'sn-glm-5-4-p', upstreamId: 'sn-glm-5-4-p', displayName: 'GLM-5.4', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/raccoon/accounts', payload: { name: 'rac-1', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-rac1' } } });

        // 1. Update seeded deepseek-v4.1-flash route: custom-api 400 BadRequest -> failover to workbuddy-cn without locking out custom-api
        const existingRoutes = (await app.inject({ method: 'GET', url: '/api/global-router/routes' })).json().routes;
        const dsRoute = existingRoutes.find((r) => r.unifiedModel === 'deepseek-v4.1-flash');
        assert.ok(dsRoute, 'expected seeded deepseek-v4.1-flash route');
        const dsPut = await app.inject({
            method: 'PUT', url: `/api/global-router/routes/${dsRoute.id}`,
            payload: {
                enabled: true,
                targets: [
                    { channelId: 'custom-api', accountId: ca.id, upstreamModel: 'deepseek-flash', priority: 1, enabled: true },
                    { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
                ],
            },
        });
        assert.equal(dsPut.statusCode, 200, dsPut.body);

        const dsRes = await app.inject({
            method: 'POST', url: '/v1/messages?beta=true',
            payload: { model: 'deepseek-v4.1-flash', max_tokens: 128, stream: true, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(dsRes.statusCode, 200, `custom-api 400 BadRequest must failover to workbuddy-cn: ${dsRes.body}`);
        assert.equal(dsRes.headers['x-cph-channel'], 'workbuddy-cn');
        assert.match(dsRes.body, /wb-fallback-ok/);
        const caAfter = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' })).json().accounts.find((a) => a.id === ca.id);
        assert.equal(caAfter.modelLimitStatuses.filter((s) => s.inCooldown).length, 0, 'payload 400 BadRequest must not put custom-api into persistent cooldown');

        // 2. workbuddy-intl Chinese 400 ("非法模型") skips remaining workbuddy-intl accounts in 1 hop and falls through to raccoon
        seenCalls.length = 0;
        const glmCreate = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.4-test',
                enabled: true,
                targets: [
                    { channelId: 'workbuddy-intl', upstreamModel: 'glm-x-preview', priority: 1, enabled: true },
                    { channelId: 'raccoon', upstreamModel: 'sn-glm-5-4-p', priority: 2, enabled: true },
                ],
            },
        });
        assert.equal(glmCreate.statusCode, 200, glmCreate.body);

        const glmRes = await app.inject({
            method: 'POST', url: '/v1/messages?beta=true',
            payload: { model: 'glm-5.4-test', max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(glmRes.statusCode, 200, `workbuddy-intl 400 非法模型 must failover to raccoon: ${glmRes.body}`);
        assert.equal(glmRes.headers['x-cph-channel'], 'raccoon');
        assert.equal(seenCalls.filter((c) => c.startsWith('workbuddy-intl:')).length, 1, 'channel-scoped 400 must exclude all accounts of failed channel in 1 hop');

        // 3. Single-target route with no failover candidate fast-fails immediately in 1 attempt
        seenCalls.length = 0;
        const singleCreate = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'only-custom-bad',
                enabled: true,
                targets: [{ channelId: 'custom-api', accountId: ca.id, upstreamModel: 'deepseek-flash', priority: 1, enabled: true }],
            },
        });
        assert.equal(singleCreate.statusCode, 200, singleCreate.body);

        const singleRes = await app.inject({
            method: 'POST', url: '/v1/messages',
            payload: { model: 'only-custom-bad', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(singleRes.statusCode, 400);
        assert.equal(seenCalls.length, 1, 'single-target route with no failover candidate must fast-fail in 1 attempt');
    } finally {
        await app.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }
});

test('Google OAuth Bridge & Stealth Hardening 2026-12-06: unblocks BotGuard clients6 hosts, detects post-CONNECT TLS blackhole, removes Runtime.enable leak', async () => {
    const { isBlockedBrowserTelemetryHost, startBrowserProxyBridge } = await import('../dist/core/auth/browser-proxy-bridge.js');
    const http = await import('node:http');
    const net = await import('node:net');
    const fsMod = await import('node:fs');

    // 1. BotGuard / Google Sign-In aux hosts unblocked when allowGoogleOAuth=true, blocked otherwise
    for (const h of [
        'waa-pa.clients6.google.com',
        'signaler-pa.clients6.google.com',
        'people-pa.clients6.google.com',
        'myaccount.google.com',
        'ogs.google.com',
        'consent.google.com',
        'identitytoolkit.googleapis.com',
    ]) {
        assert.equal(isBlockedBrowserTelemetryHost(h, { allowGoogleOAuth: false }), true, `${h} should be blocked when allowGoogleOAuth=false`);
        assert.equal(isBlockedBrowserTelemetryHost(h, { allowGoogleOAuth: true }), false, `${h} must be allowed when allowGoogleOAuth=true`);
    }
    // Unrelated telemetry clients6 host still blocked even when allowGoogleOAuth=true
    assert.equal(isBlockedBrowserTelemetryHost('telemetry-pa.clients6.google.com', { allowGoogleOAuth: true }), true);

    // 2. Post-CONNECT 0-byte TLS blackhole watchdog emits upstream_failed diagnostic
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = 'true';
    const blackholeProxy = http.createServer((_req, res) => { res.writeHead(404).end(); });
    blackholeProxy.unref();
    blackholeProxy.on('connect', (_req, sock) => {
        // Accept CONNECT 200 (just like plaintext SOCKS5), then blackhole TLS ClientHello with 0 response bytes
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        sock.on('data', () => { /* drop ClientHello silently */ });
    });
    await new Promise((r) => blackholeProxy.listen(0, '127.0.0.1', r));
    const bhPort = blackholeProxy.address().port;
    const diagEvents = [];
    const bridge = await startBrowserProxyBridge(
        { id: 'px-bh', url: `http://127.0.0.1:${bhPort}`, protocol: 'http', host: '127.0.0.1', port: bhPort },
        { allowGoogleOAuth: true, googleTlsWatchdogMs: 180, onGoogleEvent: (ev) => diagEvents.push(ev) }
    );
    try {
        const cli = net.connect(bridge.port, '127.0.0.1', () => {
            cli.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
        });
        await new Promise((resolve) => {
            cli.once('data', (chunk) => {
                assert.match(chunk.toString('latin1'), /^HTTP\/1\.1 200 /);
                cli.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00]));
                setTimeout(resolve, 350);
            });
        });
        cli.destroy();
        assert.equal(diagEvents.some((e) => e.type === 'upstream_failed' && e.host === 'accounts.google.com'), true, 'post-CONNECT 0-byte TLS blackhole must emit upstream_failed diagnostic');
    } finally {
        await bridge.close();
        blackholeProxy.closeAllConnections?.(); blackholeProxy.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 3. RemoteBrowserSession no longer calls Runtime.enable (avoids CDP detection by Google BotGuard)
    const rbsSrc = fsMod.readFileSync('dist/core/auth/remote-browser-session.js', 'utf8');
    assert.equal(rbsSrc.includes("Runtime.enable"), false, 'Runtime.enable must not be sent to CDP target');
});


test('Homepage Bento Overhaul, Live Logs API (/api/logs) & Retry Moved to Settings (/api/global/reliability) (2026-12-07a)', async () => {
    const fsMod = await import('node:fs');
    const { buildApp } = await import('../dist/app.js');

    // 1. Backend /api/logs & /api/global/reliability fast endpoints
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const logsRes = await app.inject({ method: 'GET', url: '/api/logs?limit=25&offset=0' });
        assert.equal(logsRes.statusCode, 200);
        const logsJson = logsRes.json();
        assert.ok(Array.isArray(logsJson.items));
        assert.equal(typeof logsJson.total, 'number');
        assert.ok(Array.isArray(logsJson.inFlightRequests));

        const relRes = await app.inject({ method: 'GET', url: '/api/global/reliability' });
        assert.equal(relRes.statusCode, 200);
        const relJson = relRes.json();
        assert.ok(relJson.globalSettings && typeof relJson.globalSettings.maxRetries === 'number');
        assert.ok(Array.isArray(relJson.activeCooldowns));
        assert.ok(relJson.failoverSummary && typeof relJson.failoverSummary.totalFailovers === 'number');
        assert.ok(Array.isArray(relJson.channels) && relJson.channels.length >= 15);
    } finally {
        await app.close();
    }

    // 2. Frontend invariants: Retry moved to Settings, Homepage clean 5 tabs, Live Logs dedicated /api/logs polling, synced 20261207c cache-buster
    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    const mainJs = fsMod.readFileSync('dist/web/assets/index-BFEKiyvp.js', 'utf8');
    const css = fsMod.readFileSync('dist/web/assets/index-Ceh0eB5Q.css', 'utf8');
    const html = fsMod.readFileSync('dist/web/index.html', 'utf8');

    assert.ok(proJs.includes("const VALID_TABS = ['summary', 'live'];"), 'Homepage must be slimmed to summary + live logs');
    assert.ok(proJs.includes("export function create_SettingsRetryPanel()"), 'SettingsRetryPanel must be exported');
    assert.ok(proJs.includes("/api/logs?") && proJs.includes("/api/global/reliability"), 'Live logs and SettingsRetryPanel must use dedicated fast endpoints');
    assert.ok(proJs.includes("cph-unified-bar") && proJs.includes("cph-live-strip") && proJs.includes("cph-policy-strip"), 'Homepage unified bar, live strip & cache policy strip must exist');
    assert.ok(mainJs.includes("SettingsRetryPanel:_pro.create_SettingsRetryPanel()"), 'SettingsRetryPanel must be registered on __CPH_PRO__');
    assert.ok(mainJs.includes("#settings/retry") && mainJs.includes('"重试与冷却"'), 'Settings view must host Retry & Cooldown tab and redirect legacy #overview/reliability');
    assert.ok(css.includes(".cph-live-strip") && css.includes(".cph-unified-bar"), 'CSS must include new responsive styles');
    assert.ok(html.includes(`?v=${APP_PKG_VERSION}`) && mainJs.includes(`?v=${APP_PKG_VERSION}`) && proJs.includes(`?v=${APP_PKG_VERSION}`));
});

test('Custom API vNext: Key:Value headers, authStyle preservation, Anthropic inline system sanitize, /keys CRUD, /clone, smart /detect & unified Workbench UI', async () => {
    const http = await import('node:http');
    const fsMod = await import('node:fs');
    const {
        parseCustomHeaders,
        buildCustomApiHeaders,
    } = await import('../dist/channels/custom-api/index.js');
    const { sanitizeThirdPartyAnthropicBody } = await import('../dist/core/protocol/canonical.js');

    // 1. parseCustomHeaders supports BOTH JSON and multiline Key: Value
    assert.deepEqual(parseCustomHeaders('{"X-Title":"Hub","HTTP-Referer":"https://example.com"}'), { 'X-Title': 'Hub', 'HTTP-Referer': 'https://example.com' });
    assert.deepEqual(parseCustomHeaders('X-Foo: bar\nX-Custom-Org: acme-123\n# comment'), { 'X-Foo': 'bar', 'X-Custom-Org': 'acme-123' });
    const hdrs = buildCustomApiHeaders({ credentials: { apiKey: 'sk-kv-1', customHeaders: 'X-Tenant: demo-org\nX-Trace: 42' } }, 'openai-chat');
    assert.equal(hdrs['X-Tenant'], 'demo-org');
    assert.equal(hdrs['X-Trace'], '42');

    // 2. sanitizeThirdPartyAnthropicBody normalizes inline role:system/developer inside messages[] & merges consecutive user turns
    const cleanAnth = sanitizeThirdPartyAnthropicBody({
        model: 'deepseek-flash',
        max_tokens: 4096,
        messages: [
            { role: 'user', content: 'Hello' },
            { role: 'system', content: '<system-reminder>ctx</system-reminder>' },
            { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'developer', content: 'rule' },
            { role: 'user', content: 'Next' },
        ],
    });
    assert.equal(cleanAnth.messages.some((m) => m.role === 'system' || m.role === 'developer'), false, 'must not leave system/developer roles in messages[]');
    assert.equal(cleanAnth.messages.length, 3, 'adjacent user + system turns must merge cleanly');
    assert.equal(cleanAnth.messages[0].role, 'user');
    assert.equal(cleanAnth.messages[1].role, 'assistant');
    assert.equal(cleanAnth.messages[2].role, 'user');

    // 3. Live mock server testing /detect (auto auth fallback + accountId reuse + full models), /keys CRUD, /clone, enriched /runtime, and /test-chat resolvedUrl
    const mockSrv = http.createServer((req, res) => {
        const auth = String(req.headers.authorization || '');
        const xKey = String(req.headers['x-api-key'] || '');
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            if (req.url === '/v1/models') {
                // Simulate third-party Anthropic relay accepting Bearer even when protocol is anthropic-messages
                if (auth.includes('sk-bearer-ok') || xKey.includes('sk-xkey-ok')) {
                    const models = Array.from({ length: 25 }, (_, i) => ({ id: `relay-model-${i + 1}` }));
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ data: models }));
                    return;
                }
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Unauthorized key' } }));
                return;
            }
            if (req.url === '/v1/messages') {
                const body = raw ? JSON.parse(raw) : {};
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'msg_test',
                    type: 'message',
                    role: 'assistant',
                    model: body.model || 'relay-model-1',
                    content: [{ type: 'text', text: 'Anthropic OK' }],
                    usage: { input_tokens: 9, output_tokens: 3 },
                }));
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not Found' }));
        });
    });
    await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
    const port = mockSrv.address().port;
    const prevAllowLocalUp = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';

    try {
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            // Detect with anthropic-messages + auto authStyle + Bearer-only key -> auto-fallback detects bearer & returns all 25 models + resolvedUrls
            const detRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/detect',
                payload: {
                    baseUrl: `http://127.0.0.1:${port}/v1`,
                    apiKey: 'sk-bearer-ok-1',
                    upstreamProtocol: 'anthropic-messages',
                    authStyle: 'auto',
                },
            });
            assert.equal(detRes.statusCode, 200);
            const det = detRes.json();
            assert.equal(det.ok, true);
            assert.equal(det.detectedAuthStyle, 'bearer');
            assert.equal(det.models.length, 25);
            assert.equal(det.sampleModels.length, 20);
            assert.equal(det.resolvedUrls.chat, `http://127.0.0.1:${port}/v1/messages`);

            // Create endpoint with authStyle='auto' & Key: Value customHeaders -> verify toPublicAccount keeps authStyle unredacted!
            const createRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/accounts',
                payload: {
                    name: 'RelayAlpha',
                    credentials: {
                        baseUrl: `http://127.0.0.1:${port}/v1`,
                        apiKey: 'sk-bearer-ok-1',
                        upstreamProtocol: 'anthropic-messages',
                        authStyle: 'auto',
                        modelMapping: 'alias-1=relay-model-1',
                        customHeaders: 'X-App: CPH-Test\nX-Secret-Token: super-secret-9999',
                    },
                },
            });
            assert.equal(createRes.statusCode, 200);
            const acc = createRes.json().account;
            assert.equal(acc.credentialsSummary.authStyle, 'auto', 'authStyle enum must not be redacted');
            const parsedSummaryHdrs = JSON.parse(acc.credentialsSummary.customHeaders);
            assert.equal(parsedSummaryHdrs['X-App'], 'CPH-Test');
            assert.notEqual(parsedSummaryHdrs['X-Secret-Token'], 'super-secret-9999', 'secret header value must stay redacted');

            // Detect using accountId without re-sending apiKey
            const editDetRes = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/detect',
                payload: { accountId: acc.id, baseUrl: `http://127.0.0.1:${port}/v1`, upstreamProtocol: 'anthropic-messages', authStyle: 'auto' },
            });
            assert.equal(editDetRes.statusCode, 200);
            assert.equal(editDetRes.json().ok, true);

            // /keys CRUD: append (with dedup), probe-one, clear-cooldown, remove, guard last key
            const appKeyRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/keys`,
                payload: { action: 'append', apiKeysText: 'sk-bearer-ok-1\nsk-dead-key-2' },
            });
            assert.equal(appKeyRes.statusCode, 200);
            const appKeyJson = appKeyRes.json();
            assert.equal(appKeyJson.addedCount, 1);
            assert.equal(appKeyJson.duplicateCount, 1);
            assert.equal(appKeyJson.totalKeys, 2);

            const deadFp = appKeyJson.keyStatuses[1].fingerprint;
            const probeOneRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/keys`,
                payload: { action: 'probe-one', fingerprint: deadFp },
            });
            assert.equal(probeOneRes.statusCode, 200);
            assert.equal(probeOneRes.json().ok, false);
            assert.equal(probeOneRes.json().statusCode, 401);

            const clrOneRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/keys`,
                payload: { action: 'clear-cooldown', fingerprint: deadFp },
            });
            assert.equal(clrOneRes.statusCode, 200);
            assert.equal(clrOneRes.json().keyStatuses[1].inCooldown, false);

            const rmOneRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/keys`,
                payload: { action: 'remove', fingerprint: deadFp },
            });
            assert.equal(rmOneRes.statusCode, 200);
            assert.equal(rmOneRes.json().remainingKeys, 1);

            const rmLastRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/keys`,
                payload: { action: 'remove', index: 0 },
            });
            assert.equal(rmLastRes.statusCode, 400, 'must refuse removing last remaining key');

            // /clone duplicates endpoint + keys cleanly
            const cloneRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/clone`,
                payload: {},
            });
            assert.equal(cloneRes.statusCode, 200);
            assert.ok(cloneRes.json().account.name.includes('副本'));

            // /test-chat returns resolvedUrl & mappedModel
            const tcRes = await app.inject({
                method: 'POST',
                url: `/api/channels/custom-api/accounts/${acc.id}/test-chat`,
                payload: { model: 'alias-1', protocol: 'anthropic', keyIndex: 0, prompt: 'hi' },
            });
            assert.equal(tcRes.statusCode, 200);
            assert.equal(tcRes.json().ok, true);
            assert.equal(tcRes.json().mappedModel, 'relay-model-1');
            assert.equal(tcRes.json().resolvedUrl, `http://127.0.0.1:${port}/v1/messages`);

            // /runtime includes proxyLabel, customHeaders & routeCount
            const rt = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/runtime' })).json();
            assert.equal(rt.endpoints[0].proxyLabel, '直连');
            assert.equal(typeof rt.endpoints[0].routeCount, 'number');
            assert.ok(rt.endpoints[0].customHeaders.includes('CPH-Test'));
        } finally {
            await app.close();
        }
    } finally {
        if (prevAllowLocalUp === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocalUp;
        await new Promise((r) => mockSrv.close(r));
    }

    // 4. Frontend invariants: unified Custom API Workbench (no duplicate AccountsTab), visual editors & synced 20261207c cache-buster
    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    const capiSlice = proJs.slice(proJs.indexOf('export function create_CustomApiHubView()'), proJs.indexOf('export function create_ActivitiesTabPro()'));
    assert.equal(capiSlice.includes('comps.AccountsTab'), false, 'CustomApiHubView must not render duplicate AccountsTab table');
    assert.ok(capiSlice.includes('previewCustomApiUrl') && capiSlice.includes('evalLocalMappingSandbox'), 'CustomApiHubView must include live URL preview & mapping sandbox');
    assert.ok(capiSlice.includes('/accounts/${accId}/keys') || capiSlice.includes('/keys'), 'CustomApiHubView must wire per-key CRUD actions');
    assert.ok(capiSlice.includes('/clone'), 'CustomApiHubView must wire endpoint clone action');
});

test('Custom API Deep Upgrade v2: Per-Key Isolated Proxy Channels, Fail-Closed Failover, Key Strategies, Daily Limit, Gemini Native & JSON Backup/Restore', async () => {
    const fsMod = await import('node:fs');
    const {
        createCustomApiChannel,
        hashCustomApiKey,
        resolveCustomApiTransportAccount,
        pickCustomApiKey,
        recordCustomApiKeyResult,
        buildCustomApiUrl,
        buildCustomApiHeaders,
    } = await import('../dist/channels/custom-api/index.js');
    const { EgressProxyUnreachableError } = await import('../dist/core/egress/proxy-agent-factory.js');

    // 1. Unit checks: Google Gemini 4th protocol + stripFields + extraBodyMode override
    assert.equal(
        buildCustomApiUrl('https://generativelanguage.googleapis.com', 'google-gemini', 'gemini-2.5-flash', true),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
    );
    const gemHdrs = buildCustomApiHeaders({ credentials: { apiKey: 'AIzaTestKey123', authStyle: 'auto' } }, 'google-gemini');
    assert.equal(gemHdrs['x-goog-api-key'], 'AIzaTestKey123');

    const dummyPod = createCustomApiChannel({ async requestJson() { throw new Error('unused'); }, async requestStream() { throw new Error('unused'); } });
    const strippedPrep = dummyPod.prepareChatRequest({
        id: 'capi-strip',
        proxyMode: 'direct',
        proxyId: null,
        credentials: {
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-strip-1',
            upstreamProtocol: 'openai-chat',
            stripFields: 'frequency_penalty, store',
            extraBodyJson: '{"temperature":0.2}',
            extraBodyMode: 'override',
        },
    }, {
        model: 'gpt-4o',
        upstreamModel: 'gpt-4o',
        protocol: 'openai',
        stream: false,
        body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], temperature: 0.9, frequency_penalty: 0.5, store: true },
    });
    assert.equal(strippedPrep.body.frequency_penalty, undefined, 'stripFields must remove frequency_penalty');
    assert.equal(strippedPrep.body.store, undefined, 'stripFields must remove store');
    assert.equal(strippedPrep.body.temperature, 0.2, 'extraBodyMode=override must overwrite client temperature');

    const gemPrep = dummyPod.prepareChatRequest({
        id: 'capi-gem',
        proxyMode: 'direct',
        proxyId: null,
        credentials: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIzaGem1', upstreamProtocol: 'google-gemini', authStyle: 'auto' },
    }, {
        model: 'gemini-2.5-flash',
        upstreamModel: 'gemini-2.5-flash',
        protocol: 'openai',
        stream: true,
        body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
    });
    assert.equal(gemPrep.upstreamProtocol, 'google-gemini');
    assert.ok(Array.isArray(gemPrep.body.contents) && gemPrep.body.contents.length === 1);
    assert.ok(gemPrep.url.includes(':streamGenerateContent?alt=sse'));

    // 2. Unit checks: keyStrategy (priority / muted / dailyReqLimit)
    const fpA = hashCustomApiKey('sk-pool-a');
    const fpB = hashCustomApiKey('sk-pool-b');
    const fpC = hashCustomApiKey('sk-pool-c');
    const stratAcc = {
        id: 'capi-strat-1',
        proxyMode: 'direct',
        proxyId: null,
        credentials: {
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-pool-a\nsk-pool-b\nsk-pool-c',
            keyStrategy: 'priority',
            _keyProfiles: {
                [fpA]: { label: '主号A', enabled: true, dailyReqLimit: 1, weight: 50, proxyMode: 'bound', proxyId: 'px-1' },
                [fpB]: { label: '停用B', enabled: false, weight: 10, proxyMode: 'inherit', proxyId: null },
                [fpC]: { label: '备用C', enabled: true, weight: 10, proxyMode: 'direct', proxyId: null },
            },
        },
    };
    const p1 = pickCustomApiKey(stratAcc);
    assert.equal(p1.key, 'sk-pool-a', 'priority strategy picks enabled Key #1 first');
    const ta1 = resolveCustomApiTransportAccount(stratAcc, p1.key);
    assert.equal(ta1.proxyMode, 'bound');
    assert.equal(ta1.proxyId, 'px-1');
    assert.equal(ta1.id, `capi-strat-1::key:${fpA}`);

    // Exhaust dailyReqLimit on Key A -> skips muted Key B -> picks Key C (forced direct)!
    recordCustomApiKeyResult(stratAcc, 'sk-pool-a', { ok: true, latencyMs: 50, statusCode: 200, tokens: 120 });
    const p2 = pickCustomApiKey(stratAcc);
    assert.equal(p2.key, 'sk-pool-c', 'must skip daily-limited Key A AND disabled Key B to pick Key C');
    const ta2 = resolveCustomApiTransportAccount(stratAcc, p2.key);
    assert.equal(ta2.proxyMode, 'direct');
    assert.equal(ta2.id, `capi-strat-1::key:${fpC}`);

    // 3. Full E2E Gateway & Admin API test: per-key proxy isolation + dead-key-proxy automatic failover to Key #2 on Proxy #2 + auto-assign + export/import!
    const seenTransportCalls = [];
    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(acc, opts) {
            seenTransportCalls.push({ kind: 'json', id: acc.id, proxyMode: acc.proxyMode, proxyId: acc.proxyId, url: opts.url });
            if (opts.url.endsWith('/models')) {
                return { status: 200, headers: {}, data: { data: [{ id: 'deep-test-model' }] }, rawText: '{"data":[{"id":"deep-test-model"}]}' };
            }
            // Simulate Key #1's bound proxy being unreachable -> gateway MUST failover to Key #2 on Proxy #2!
            if (acc.proxyMode === 'bound' && acc._failMe) {
                throw new EgressProxyUnreachableError('绑定代理不可达');
            }
            return {
                status: 200,
                headers: {},
                data: { id: 'cmpl-1', model: 'deep-test-model', choices: [{ index: 0, message: { role: 'assistant', content: 'via-' + (acc.proxyId || 'direct') }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
                rawText: '',
            };
        },
        async requestStream(acc, opts) {
            seenTransportCalls.push({ kind: 'stream', id: acc.id, proxyMode: acc.proxyMode, proxyId: acc.proxyId, url: opts.url });
            if (acc.proxyId === pxDeadId) {
                throw new EgressProxyUnreachableError('Key #1 专属代理 [节点1-故障] 不可达');
            }
            async function* gen() {
                yield `data: ${JSON.stringify({ id: 'cmpl-s', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok-from-' + (acc.proxyId || 'direct') }, finish_reason: null }] })}\n\n`;
                yield `data: ${JSON.stringify({ id: 'cmpl-s', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } })}\n\n`;
                yield 'data: [DONE]\n\n';
            }
            return { status: 200, headers: {}, stream: gen() };
        },
    };
    let pxDeadId = '';
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = 'true';
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        const px1 = (await app.inject({ method: 'POST', url: '/api/proxies', payload: { label: '美西节点', url: 'socks5h://127.0.0.1:10801' } })).json().proxy;
        const px2 = (await app.inject({ method: 'POST', url: '/api/proxies', payload: { label: '日本节点', url: 'http://127.0.0.1:10802' } })).json().proxy;
        pxDeadId = px1.id;

        // Create endpoint with structured Key | Label | ProxyName | Weight syntax!
        const cRes = await app.inject({
            method: 'POST',
            url: '/api/channels/custom-api/accounts',
            payload: {
                name: 'MultiProxyPool',
                credentials: {
                    baseUrl: 'https://relay.example.com/v1',
                    apiKey: 'sk-key-us-111111 | 美西主号 | 美西节点 | 50\nsk-key-jp-222222 | 日区备号 | 日本节点 | 20',
                    upstreamProtocol: 'openai-chat',
                    keyStrategy: 'priority',
                    supportedModels: 'deep-test-model',
                },
            },
        });
        assert.equal(cRes.statusCode, 200, cRes.body);
        const accId = cRes.json().account.id;

        // Verify runtime reports dedicatedProxyKeys === 2 & exact per-key proxyLabels
        const rt1 = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/runtime' })).json();
        const ep = rt1.endpoints.find((e) => e.id === accId);
        assert.equal(ep.dedicatedProxyKeys, 2);
        assert.equal(ep.keyStatuses[0].label, '美西主号');
        assert.equal(ep.keyStatuses[0].proxyId, px1.id);
        assert.equal(ep.keyStatuses[1].label, '日区备号');
        assert.equal(ep.keyStatuses[1].proxyId, px2.id);

        // Fail-Closed check: update-profile with nonexistent proxyId must 400
        const badProf = await app.inject({
            method: 'POST',
            url: `/api/channels/custom-api/accounts/${accId}/keys`,
            payload: { action: 'update-profile', fingerprint: ep.keyStatuses[0].fingerprint, proxyMode: 'bound', proxyId: 'no-such-proxy' },
        });
        assert.equal(badProf.statusCode, 400);

        // E2E streaming call: Key #1 hits px1 (fails with EgressProxyUnreachableError) -> auto-fails over to Key #2 on px2 -> 200 OK!
        const chatRes = await app.inject({
            method: 'POST',
            url: '/custom-api/v1/chat/completions',
            payload: { model: 'deep-test-model', stream: true, messages: [{ role: 'user', content: 'ping' }] },
        });
        assert.equal(chatRes.statusCode, 200, `Key #1 proxy failure must failover to Key #2 on px2: ${chatRes.body}`);
        assert.ok(chatRes.body.includes(`ok-from-${px2.id}`), 'must deliver reply via Key #2 own proxy px2');
        const streamCalls = seenTransportCalls.filter((c) => c.kind === 'stream');
        assert.equal(streamCalls.length, 2, 'must attempt Key #1 (px1) then Key #2 (px2)');
        assert.equal(streamCalls[0].proxyId, px1.id);
        assert.equal(streamCalls[1].proxyId, px2.id);
        assert.ok(decodeURIComponent(String(chatRes.headers['x-cph-proxy'] || '')).includes('日本节点'), 'X-CPH-Proxy header must report winning per-key proxy');

        // Auto-assign proxies: clear-all -> round-robin
        const clrAssign = await app.inject({
            method: 'POST',
            url: `/api/channels/custom-api/accounts/${accId}/keys`,
            payload: { action: 'auto-assign-proxies', mode: 'clear-all' },
        });
        assert.equal(clrAssign.statusCode, 200);
        assert.equal(clrAssign.json().keyStatuses.every((k) => k.proxyMode === 'inherit'), true);

        const rrAssign = await app.inject({
            method: 'POST',
            url: `/api/channels/custom-api/accounts/${accId}/keys`,
            payload: { action: 'auto-assign-proxies', mode: 'round-robin', proxyIds: [px1.id, px2.id] },
        });
        assert.equal(rrAssign.statusCode, 200);
        assert.equal(rrAssign.json().assignedCount, 2);
        assert.equal(rrAssign.json().keyStatuses[0].proxyId, px1.id);
        assert.equal(rrAssign.json().keyStatuses[1].proxyId, px2.id);

        // Export (masked & full) + Import JSON round-trip
        const expMasked = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/export?includeSecrets=0' })).json();
        assert.equal(expMasked.format, 'cph-custom-api-bundle-v2');
        assert.ok(expMasked.endpoints[0].keys[0].key.includes('***'), 'masked export must redact raw keys');

        const expFull = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/export?includeSecrets=1' })).json();
        assert.equal(expFull.endpoints[0].keys[0].key, 'sk-key-us-111111');
        assert.equal(expFull.endpoints[0].keys[0].proxyLabel, '美西节点');

        // Clear proxyId in export payload to prove import-json auto-rebinds by proxyLabel!
        const importPayload = JSON.parse(JSON.stringify(expFull));
        importPayload.endpoints[0].name = 'RestoredPool';
        importPayload.endpoints[0].keys[0].proxyId = null;
        const impRes = await app.inject({ method: 'POST', url: '/api/channels/custom-api/import-json', payload: importPayload });
        assert.equal(impRes.statusCode, 200);
        assert.equal(impRes.json().importedCount, 1);
        const rtAfter = (await app.inject({ method: 'GET', url: '/api/channels/custom-api/runtime' })).json();
        const restored = rtAfter.endpoints.find((e) => e.name === 'RestoredPool');
        assert.ok(restored && restored.keyStatuses[0].proxyId === px1.id, 'import-json must auto-rebind per-key proxy by proxyLabel');
    } finally {
        await app.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 4. Frontend invariants: 20261207c + per-key proxy UI + 4-protocol + backup/import
    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    assert.ok(proJs.includes('auto-assign-proxies') && proJs.includes('update-profile') && proJs.includes('google-gemini') && proJs.includes('/api/channels/custom-api/export'));
});

test('Global Overhaul: Context-Window Smart Routing (300K Free -> 1M Overflow -> Auto-Downshift), [1m] Suffix, Dynamic Context Learner & IA Reorganization', async () => {
    const fsMod = await import('node:fs');
    const {
        parseContextSuffix,
        estimateInboundInputTokens,
        isContextLengthError,
        parseContextLimitFromError,
        computeSafeInputBudget,
    } = await import('../dist/core/router/context-window.js');

    // 1. Unit tests for context-window utilities
    const suf1 = parseContextSuffix('deepseek-v4.1-flash[1m]');
    assert.equal(suf1.baseModel, 'deepseek-v4.1-flash');
    assert.equal(suf1.requestedContextTokens, 1_000_000);
    const suf2 = parseContextSuffix('claude-opus-4-6[200k]:max');
    assert.equal(suf2.baseModel, 'claude-opus-4-6:max');
    assert.equal(suf2.requestedContextTokens, 200_000);

    const shortEst = estimateInboundInputTokens('openai-chat', {
        messages: [{ role: 'user', content: 'Hello world! 你好世界' }],
    });
    assert.ok(shortEst.estInputTokens > 0 && shortEst.estInputTokens < 1000, `short prompt est=${shortEst.estInputTokens}`);

    // Base64 image must NOT inflate token count as raw text
    const imgPayload = 'data:image/png;base64,' + 'A'.repeat(400_000);
    const imgEst = estimateInboundInputTokens('openai-chat', {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: imgPayload } }] }],
    });
    assert.ok(imgEst.estInputTokens < 5000, `base64 image must not bloat estInputTokens, got ${imgEst.estInputTokens}`);

    const longText = 'word '.repeat(272_000); // ~1.36M chars -> ~340K tokens
    const longEst = estimateInboundInputTokens('openai-chat', {
        messages: [{ role: 'user', content: longText }],
    });
    assert.ok(longEst.estInputTokens >= 300_000 && longEst.estInputTokens <= 400_000, `long est=${longEst.estInputTokens}`);

    assert.equal(isContextLengthError(400, 'maximum context length is 128000 tokens'), true);
    assert.equal(parseContextLimitFromError('maximum context length is 128000 tokens'), 128_000);
    assert.equal(parseContextLimitFromError('Prompt is too long: 320000 > 300k'), 300_000);
    const safe316k = computeSafeInputBudget(316_160, 8192);
    assert.ok(safe316k >= 270_000 && safe316k <= 295_000, `safe316k=${safe316k}`);

    // 2. E2E Gateway Context-Window Smart Routing + [1m] Suffix + Dynamic Learning
    let free300kHits = 0;
    let paid1mHits = 0;
    let unknownShortHits = 0;

    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(_acc, opts) {
            const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : (opts.body || {});
            const url = String(opts.url || '');
            if (url.includes('free300k.example.com')) {
                free300kHits++;
                return {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                    data: {
                        id: 'chatcmpl-free300k',
                        object: 'chat.completion',
                        model: body.model,
                        choices: [{ index: 0, message: { role: 'assistant', content: 'FROM_FREE_300K' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
                    },
                    rawText: '',
                };
            }
            if (url.includes('paid1m.example.com')) {
                paid1mHits++;
                return {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                    data: {
                        id: 'chatcmpl-paid1m',
                        object: 'chat.completion',
                        model: body.model,
                        choices: [{ index: 0, message: { role: 'assistant', content: 'FROM_PAID_1M' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 340000, completion_tokens: 10, total_tokens: 340010 },
                    },
                    rawText: '',
                };
            }
            if (url.includes('unknownshort.example.com')) {
                unknownShortHits++;
                const len = JSON.stringify(body.messages || []).length;
                if (len > 500_000) {
                    const errObj = { error: { message: 'This model maximum context length is 128000 tokens. Please reduce prompt length.', type: 'invalid_request_error' } };
                    return {
                        status: 400,
                        headers: { 'content-type': 'application/json' },
                        data: errObj,
                        rawText: JSON.stringify(errObj),
                    };
                }
                return {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                    data: {
                        id: 'chatcmpl-short',
                        object: 'chat.completion',
                        model: body.model,
                        choices: [{ index: 0, message: { role: 'assistant', content: 'FROM_UNKNOWN_SHORT' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
                    },
                    rawText: '',
                };
            }
            throw new Error(`Unexpected mock URL: ${url}`);
        },
        async requestStream(acc, opts) {
            return this.requestJson(acc, opts);
        },
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        const addEp = async (name, host, modelId) => {
            const r = await app.inject({
                method: 'POST',
                url: '/api/channels/custom-api/accounts',
                payload: {
                    name,
                    enabled: true,
                    credentials: {
                        baseUrl: `https://${host}/v1`,
                        apiKey: 'sk-test-ctx',
                        upstreamProtocol: 'openai-chat',
                        supportedModels: modelId,
                    },
                },
            });
            assert.equal(r.statusCode, 200, r.body);
            return r.json().account;
        };

        const epFree = await addEp('Free300K', 'free300k.example.com', 'ds-free-300k');
        const ep1m = await addEp('Paid1M', 'paid1m.example.com', 'ds-paid-1m');
        const epUnk = await addEp('UnknownShort', 'unknownshort.example.com', 'ds-unk-short');

        // Route 1: Free 316K (P1) -> Paid 1M (P2) with stickyTtlSec=1800
        const saveR1 = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'ds-ctx-test',
                displayName: 'DeepSeek Context Tier Test',
                strategy: 'channel-then-expiry',
                stickyTtlSec: 1800,
                queueTimeoutMs: 3000,
                enabled: true,
                targets: [
                    { channelId: 'custom-api', accountId: epFree.id, upstreamModel: 'ds-free-300k', maxContextTokens: 316160, priority: 1, weight: 1, enabled: true },
                    { channelId: 'custom-api', accountId: ep1m.id, upstreamModel: 'ds-paid-1m', maxContextTokens: 1000000, priority: 2, weight: 1, enabled: true },
                ],
            },
        });
        assert.equal(saveR1.statusCode, 200, saveR1.body);
        assert.equal(saveR1.json().route.targets[0].maxContextTokens, 316160, 'maxContextTokens must persist on route target');

        const sessHeaders = { 'x-session-id': 'sess-ctx-tier-001' };

        // Turn 1: Short prompt using Claude Code [1m] suffix -> MUST strip [1m] and hit P1 FREE 300K!
        const t1 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: sessHeaders,
            payload: { model: 'ds-ctx-test[1m]', stream: false, messages: [{ role: 'user', content: 'Short turn 1' }] },
        });
        assert.equal(t1.statusCode, 200, t1.body);
        assert.equal(t1.json().choices[0].message.content, 'FROM_FREE_300K', 'Short prompt with [1m] suffix must use free 300K P1');
        assert.equal(free300kHits, 1);
        assert.equal(paid1mHits, 0);

        // Turn 2: 340K prompt, SAME session -> MUST 0ms skip P1 FREE 300K and route straight to P2 Paid 1M!
        const t2 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: sessHeaders,
            payload: { model: 'ds-ctx-test[1m]', stream: false, messages: [{ role: 'user', content: longText }] },
        });
        assert.equal(t2.statusCode, 200, t2.body);
        assert.equal(t2.json().choices[0].message.content, 'FROM_PAID_1M', '340K prompt must skip 316K P1 and route to 1M P2');
        assert.equal(free300kHits, 1, 'Free 300K must NOT be hit for 340K overflow turn (0ms pre-flight skip!)');
        assert.equal(paid1mHits, 1);
        assert.ok(String(t2.headers['x-cph-context-routed'] || '').includes('overflow-long'), `expected overflow-long header, got ${t2.headers['x-cph-context-routed']}`);

        // Turn 3: Short prompt again (after /compact), SAME session -> MUST return to P1 FREE 300K!
        const t3 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: sessHeaders,
            payload: { model: 'ds-ctx-test', stream: false, messages: [{ role: 'user', content: 'Compacted short turn 3' }] },
        });
        assert.equal(t3.statusCode, 200, t3.body);
        assert.equal(t3.json().choices[0].message.content, 'FROM_FREE_300K', 'Post-compact short turn must return to FREE 300K P1!');
        assert.equal(free300kHits, 2);
        assert.equal(paid1mHits, 1);

        // Route 2: Dynamic ContextLimitLearner (P1 unknown cap -> returns 400 max 128000 -> learns & fails over to P2 1M)
        const saveR2 = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'ds-learn-test',
                displayName: 'Dynamic Context Learn Test',
                strategy: 'channel-then-expiry',
                stickyTtlSec: 1800,
                queueTimeoutMs: 3000,
                enabled: true,
                targets: [
                    { channelId: 'custom-api', accountId: epUnk.id, upstreamModel: 'ds-unk-short', priority: 1, weight: 1, enabled: true },
                    { channelId: 'custom-api', accountId: ep1m.id, upstreamModel: 'ds-paid-1m', maxContextTokens: 1000000, priority: 2, weight: 1, enabled: true },
                ],
            },
        });
        assert.equal(saveR2.statusCode, 200, saveR2.body);

        const medText = 'token '.repeat(145_000); // ~870K chars -> ~160K-235K tokens (> 128K)
        const l1 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'ds-learn-test', stream: false, messages: [{ role: 'user', content: medText }] },
        });
        assert.equal(l1.statusCode, 200, l1.body);
        assert.equal(l1.json().choices[0].message.content, 'FROM_PAID_1M', 'Overflow on unknown-cap P1 must failover seamlessly to P2 1M');
        assert.equal(unknownShortHits, 1);
        assert.equal(paid1mHits, 2);

        // Verify learnedContextLimits is exposed via admin API
        const routesRes = await app.inject({ method: 'GET', url: '/api/global-router/routes' });
        assert.equal(routesRes.statusCode, 200);
        const learned = routesRes.json().learnedContextLimits || [];
        assert.ok(learned.some((x) => x.upstreamModel === 'ds-unk-short' && x.maxInputTokens === 128000), `expected learned 128000, got ${JSON.stringify(learned)}`);

        // Second 160K request MUST pre-flight skip UnknownShort (0 extra hits!)
        const l2 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'ds-learn-test', stream: false, messages: [{ role: 'user', content: medText }] },
        });
        assert.equal(l2.statusCode, 200, l2.body);
        assert.equal(l2.json().choices[0].message.content, 'FROM_PAID_1M');
        assert.equal(unknownShortHits, 1, 'After learning 128K limit, 160K request must 0ms skip UnknownShort');

        // Short 10K request MUST still hit UnknownShort (proving context overflow did NOT cool down UnknownShort!)
        const l3 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'ds-learn-test', stream: false, messages: [{ role: 'user', content: 'Tiny prompt fits in 128K' }] },
        });
        assert.equal(l3.statusCode, 200, l3.body);
        assert.equal(l3.json().choices[0].message.content, 'FROM_UNKNOWN_SHORT', 'UnknownShort must remain un-cooled for short prompts');
        assert.equal(unknownShortHits, 2);
    } finally {
        await app.close();
    }

    // 3. Frontend IA Reorganization & Hidden Bug Regression Invariants
    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    const mainJs = fsMod.readFileSync('dist/web/assets/index-BFEKiyvp.js', 'utf8');
    const css = fsMod.readFileSync('dist/web/assets/index-Ceh0eB5Q.css', 'utf8');

    assert.ok(proJs.includes("const VALID_TABS = ['summary', 'live'];"), 'Homepage must be slimmed to 2 tabs');
    assert.ok(proJs.includes('export function create_CreditsHubView()'), 'CreditsHubView must be exported');
    assert.ok(proJs.includes('export function create_SettingsCacheStickyPanel()'), 'SettingsCacheStickyPanel must be exported');
    assert.ok(mainJs.includes('CreditsHubView:_pro.create_CreditsHubView()') && mainJs.includes('SettingsCacheStickyPanel:_pro.create_SettingsCacheStickyPanel()'));
    assert.ok(mainJs.includes('积分与性价比') && mainJs.includes('跨上下文分层') && mainJs.includes('maxContextTokens'));
    const baseSwitchMatches = css.match(/\.cph-switch\{/g) || [];
    assert.equal(baseSwitchMatches.length, 1, `Expected exactly 1 .cph-switch{ rule (no Custom API collision), got ${baseSwitchMatches.length}`);
    assert.ok(css.includes('.cph-capi-switch{') && css.includes('.cph-ctx-badge{'));
});

test('Per-key proxy retry preservation, SSE proxyId logging, [1m] model lookup & fragmented stream cleanup (2026-12-07j)', async () => {
    const crypto = await import('node:crypto');
    const { buildApp } = await import('../dist/app.js');
    const { ProxyAgentFactory } = await import('../dist/core/egress/proxy-agent-factory.js');

    const agentFactory = new ProxyAgentFactory();
    let evictedIds = [];
    const origEvict = agentFactory.evictAccount.bind(agentFactory);
    agentFactory.evictAccount = (id) => {
        evictedIds.push(id);
        return origEvict(id);
    };

    let pathCCalls = [];
    const app = await buildApp({
        dbPath: ':memory:',
        disableScheduler: true,
        transportOverride: {
            agentFactory,
            async requestJson(acc, opts) {
                if (acc.proxyMode === 'bound' && acc.proxyId) {
                    agentFactory.getAgentForAccount(acc, { id: acc.proxyId, url: 'http://93.184.216.34:18080', protocol: 'http', host: '93.184.216.34', port: 18080, label: 'PxNode' });
                }
                pathCCalls.push({
                    channelUrl: String(opts.url || ''),
                    accountId: acc.id,
                    proxyMode: acc.proxyMode,
                    proxyId: acc.proxyId ?? null,
                    auth: String(opts.headers?.Authorization || ''),
                });
                // Trigger 401 token_expired on key1 (custom-api) to verify rotation to key2's bound proxy;
                // Trigger 406 content_blocked on raccoon to verify Path C degraded retry uses bound proxy.
                if (acc.id.includes('::key:') && opts.headers?.Authorization === 'Bearer sk-key-proxy-one') {
                    const errBody = { error: { code: 'invalid_api_key', message: 'Invalid API key' } };
                    return { status: 401, headers: {}, data: errBody, rawText: JSON.stringify(errBody) };
                }
                if (String(opts.url || '').includes('xiaohuanxiong.com') && pathCCalls.filter((c) => c.channelUrl.includes('xiaohuanxiong.com')).length === 1) {
                    return { status: 400, headers: {}, data: { code: 100041, message: 'content blocked' }, rawText: '{"code":100041,"message":"content blocked"}' };
                }
                const okBody = {
                    choices: [{ message: { role: 'assistant', content: 'per-key-proxy-ok' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 4, completion_tokens: 3 },
                };
                return { status: 200, headers: {}, data: okBody, rawText: JSON.stringify(okBody) };
            },
            async requestStream(acc, opts) {
                if (acc.proxyMode === 'bound' && acc.proxyId) {
                    agentFactory.getAgentForAccount(acc, { id: acc.proxyId, url: 'http://93.184.216.34:18080', protocol: 'http', host: '93.184.216.34', port: 18080, label: 'PxNode' });
                }
                if (String(opts.url || '').includes('chat/completions')) {
                    const sse = [
                        'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'step 1' }, finish_reason: null }] }),
                        'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_t1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] }),
                        'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 8 } }),
                        'data: [DONE]',
                        '',
                    ].join('\n\n');
                    async function* gen() { yield Buffer.from(sse); }
                    return { status: 200, headers: {}, stream: gen() };
                }
                const sse = 'data: {"choices":[{"delta":{"content":"stream-proxy-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\ndata: [DONE]\n\n';
                async function* gen() { yield Buffer.from(sse); }
                return { status: 200, headers: {}, stream: gen() };
            },
        },
    });
    try {
        // 1. Create two global proxies & custom-api account (direct at account-level, bound to px1/px2 per key)
        const pxRes1 = await app.inject({
            method: 'POST',
            url: '/api/proxies',
            payload: { label: 'KeyNode-SG1', url: 'http://93.184.216.34:18080' },
        });
        assert.equal(pxRes1.statusCode, 200, pxRes1.body);
        const pxId1 = pxRes1.json().proxy.id;

        const pxRes2 = await app.inject({
            method: 'POST',
            url: '/api/proxies',
            payload: { label: 'KeyNode-SG2', url: 'http://93.184.216.34:18081' },
        });
        assert.equal(pxRes2.statusCode, 200, pxRes2.body);
        const pxId2 = pxRes2.json().proxy.id;

        const rawKey1 = 'sk-key-proxy-one';
        const rawKey2 = 'sk-key-proxy-two';
        const fp1 = crypto.createHash('sha256').update(rawKey1).digest('hex').slice(0, 12);
        const fp2 = crypto.createHash('sha256').update(rawKey2).digest('hex').slice(0, 12);
        const accRes = await app.inject({
            method: 'POST',
            url: '/api/channels/custom-api/accounts',
            payload: {
                name: 'capi-key-proxy-retry',
                enabled: true,
                proxyMode: 'direct',
                credentials: {
                    apiKey: rawKey1 + '\n' + rawKey2,
                    baseUrl: 'https://api.example.com/v1',
                    upstreamProtocol: 'openai-chat',
                    keyStrategy: 'priority',
                    _keyProfiles: {
                        [fp1]: { proxyMode: 'bound', proxyId: pxId1 },
                        [fp2]: { proxyMode: 'bound', proxyId: pxId2 },
                    },
                },
            },
        });
        assert.equal(accRes.statusCode, 200, accRes.body);
        const accId = accRes.json().account.id;

        // 2. Path C multi-key retry must switch from px1 -> px2 on key rotation
        const retryRes = await app.inject({
            method: 'POST',
            url: '/custom-api/v1/chat/completions',
            payload: { model: 'gpt-4o-mini', stream: false, messages: [{ role: 'user', content: 'test retry proxy' }] },
        });
        assert.equal(retryRes.statusCode, 200, retryRes.body);
        assert.equal(retryRes.json().choices?.[0]?.message?.content, 'per-key-proxy-ok');
        assert.equal(pathCCalls.length, 2);
        assert.equal(pathCCalls[0].proxyId, pxId1);
        assert.equal(pathCCalls[1].proxyId, pxId2);
        assert.ok(decodeURIComponent(String(retryRes.headers['x-cph-proxy'] || '')).includes('KeyNode-SG2'));
        assert.ok(agentFactory.accountPool.has(accId + '::key:' + fp2), 'expected per-key socket pool entry');

        // 2b. Path C in-attempt content_blocked (406) on raccoon preserves bound proxy via getEffTransportAccount
        const acAccRes = await app.inject({
            method: 'POST',
            url: '/api/channels/raccoon/accounts',
            payload: {
                name: 'ac-406-retry',
                enabled: true,
                proxyMode: 'bound',
                proxyId: pxId2,
                credentials: { accessToken: 'dummy-ac-tok' },
            },
        });
        assert.equal(acAccRes.statusCode, 200, acAccRes.body);
        const acCallsBefore = pathCCalls.length;
        const acRes = await app.inject({
            method: 'POST',
            url: '/raccoon/v1/chat/completions',
            payload: { model: 'sn-deepseek-v4-1-flash-1017', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(acRes.statusCode, 200, acRes.body);
        const acCalls = pathCCalls.slice(acCallsBefore);
        assert.equal(acCalls.length, 2);
        assert.equal(acCalls[0].proxyId, pxId2);
        assert.equal(acCalls[1].proxyId, pxId2);

        // 3. Streaming SSE request must persist effective key proxyId (pxId2) into channel_request_logs (not null account.proxyId)
        await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'claude-sonnet-4-6',
                enabled: true,
                targets: [{ channelId: 'custom-api', upstreamModel: 'claude-sonnet-4-6', priority: 1, enabled: true }],
            },
        });
        const sseRes = await app.inject({
            method: 'POST',
            url: '/v1/messages',
            payload: {
                model: 'claude-sonnet-4-6[1m]',
                stream: true,
                max_tokens: 128,
                messages: [{ role: 'user', content: 'read a.ts' }],
            },
        });
        assert.equal(sseRes.statusCode, 200, sseRes.body);
        assert.ok(sseRes.body.includes('event: message_start'));
        assert.ok(sseRes.body.includes('thinking_delta'));
        assert.ok(sseRes.body.includes('input_json_delta'));
        assert.ok(sseRes.body.includes('a.ts') && sseRes.body.includes('read_file'));
        assert.ok(sseRes.body.includes('event: message_stop'));

        const logsRes = await app.inject({ method: 'GET', url: '/api/logs?limit=5' });
        assert.equal(logsRes.statusCode, 200);
        const sseLog = logsRes.json().items.find((r) => r.model === 'claude-sonnet-4-6[1m]');
        assert.ok(sseLog, 'expected SSE log row');
        assert.equal(sseLog.proxy_id, pxId2);
        assert.ok(String(sseLog.proxy_label || '').includes('KeyNode-SG2'));

        // 4. GET /v1/models/:id & /:channelId/v1/models/:id support [1m] & [1m]:high & API key allowedModels fallback
        const keyRes = await app.inject({
            method: 'POST',
            url: '/api/keys',
            payload: { name: 'ctx-key', allowedModels: ['claude-sonnet-4-6'] },
        });
        assert.equal(keyRes.statusCode, 200, keyRes.body);
        const keySecret = keyRes.json().key.keyValue;

        const m1 = await app.inject({
            method: 'GET',
            url: '/v1/models/' + encodeURIComponent('claude-sonnet-4-6[1m]'),
            headers: { Authorization: 'Bearer ' + keySecret },
        });
        assert.equal(m1.statusCode, 200, m1.body);
        assert.equal(m1.json().id, 'claude-sonnet-4-6');

        const m2 = await app.inject({
            method: 'GET',
            url: '/v1/models/' + encodeURIComponent('claude-sonnet-4-6[1m]:high'),
            headers: { Authorization: 'Bearer ' + keySecret },
        });
        assert.equal(m2.statusCode, 200, m2.body);

        const m3 = await app.inject({
            method: 'GET',
            url: '/custom-api/v1/models/' + encodeURIComponent('gpt-4o-mini[1m]'),
        });
        assert.equal(m3.statusCode, 200, m3.body);

        // 5. Count tokens endpoint
        const ctRes = await app.inject({
            method: 'POST',
            url: '/v1/messages/count_tokens',
            headers: { Authorization: 'Bearer ' + keySecret },
            payload: { model: 'claude-sonnet-4-6[1m]', messages: [{ role: 'user', content: 'hello world' }] },
        });
        assert.equal(ctRes.statusCode, 200, ctRes.body);
        assert.ok(ctRes.json().input_tokens > 0);

        // 6. Deleting key-bound proxy px1 evicts agentFactory key socket pool without disabling multi-key custom-api account
        const delPx1 = await app.inject({ method: 'DELETE', url: '/api/proxies/' + pxId1 });
        assert.equal(delPx1.statusCode, 200, delPx1.body);
        assert.equal(delPx1.json().deleted, true);
        assert.equal(delPx1.json().disabledAccountCount, 0);
        assert.ok(evictedIds.includes(accId), 'expected evictAccount called for key-bound custom-api account');
        assert.equal(agentFactory.accountPool.has(accId + '::key:' + fp1), false, 'expected key1 proxy agent evicted');
        assert.equal(agentFactory.accountPool.has(accId + '::key:' + fp2), false, 'expected key2 proxy agent evicted');
        const accAfter = await app.inject({ method: 'GET', url: '/api/channels/custom-api/accounts' });
        const accObj = accAfter.json().accounts.find((a) => a.id === accId);
        assert.equal(accObj.enabled, true);

        // 7. Runtime snapshot leaves 0 leaked inFlight entries after completed / streamed requests
        const snapRes = await app.inject({ method: 'GET', url: '/api/global-router/routes' });
        assert.equal(snapRes.statusCode, 200, snapRes.body);
        assert.deepEqual(snapRes.json().runtime.inFlightByAccount, {});
        assert.equal(snapRes.json().runtime.queuedRequests, 0);
    } finally {
        await app.close();
    }
});

test('2026-12-07l: ZCode multi-pack claiming, non-polluting 3007 pool, report cache, compression, idle eviction, hot backup & version auto-sync', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const zlib = await import('node:zlib');
    const { ZCodeActivityRunner } = await import('../dist/channels/zcode-shared/claims.js');
    const { zcodeCaptchaPool } = await import('../dist/channels/zcode-shared/captcha-pool.js');
    const { ProxyAgentFactory } = await import('../dist/core/egress/proxy-agent-factory.js');
    const { createDatabase } = await import('../dist/db/index.js');
    const { StatsRepo } = await import('../dist/db/repos/stats-repo.js');
    const { ChannelScheduler } = await import('../dist/core/scheduler/channel-scheduler.js');
    const { setDynamicClientVersion, resetDynamicClientVersions, getClientVersionSnapshot, refreshAllClientVersions } = await import('../dist/core/disguise/version-sync.js');
    const { getWorkBuddyIdeVersion, getWorkBuddyChatUa } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const { getRaccoonClientVersion } = await import('../dist/channels/raccoon/index.js');
    const { getModelScopeSdkUa } = await import('../dist/channels/modelscope-shared/core.js');
    const { getQoderCosyVersion } = await import('../dist/channels/qoder-shared/core.js');

    // 1. ZCode: multi-pack fallthrough (1003 on plan1 -> claims plan2 weekly/marketing pack!), expanded deep-link extraction, and non-polluting 3007
    const zcodeClaimCalls = [];
    const mockZCodeTransport = {
        async requestJson(_acc, req) {
            if (req.url.includes('/event/report')) {
                return { status: 200, data: { code: 0 }, rawText: '{}' };
            }
            if (req.url.includes('/billing/balance')) {
                return { status: 200, data: { code: 0, data: { server_time: Math.floor(Date.now() / 1000), plans: [], balances: [] } }, rawText: '{}' };
            }
            if (req.url.includes('/billing/preview')) {
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            plans: [
                                { plan_id: 'daily-old-1', name: 'Daily Start Plan', priority: 200 },
                                { plan_id: 'weekly-gift-2', name: '每周特惠礼包', priority: 150 },
                            ],
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/marketing/touch')) {
                assert.match(req.url, /\/marketing\/touch\?seq=1$/, 'marketing/touch must match official ?seq=1 query');
                assert.ok(req.headers['X-ZCode-App-Version'], 'marketing/touch must pass X-ZCode-App-Version header');
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            deliveries: [
                                { title: 'Weekend Gift', type: 'claim_gift', params: { plan_id: 'zcode-weekend-gift-3' } },
                                { title: 'DeepLink Bonus', deep_link: 'zcode://claim?plan_id=zcode-deeplink-4' },
                            ],
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/billing/claim')) {
                const pid = req.body?.plan_id;
                zcodeClaimCalls.push({ pid, hasCaptcha: Boolean(req.headers['X-Aliyun-Captcha-Verify-Param']) });
                if (pid === 'daily-old-1') {
                    return { status: 200, data: { code: 1003, msg: 'already claimed' }, rawText: '{}' };
                }
                if (pid === 'weekly-gift-2') {
                    return { status: 200, data: { code: 0, data: { plan: { plan_id: pid, name: '每周特惠礼包', ends_at: Math.floor(Date.now() / 1000) + 86400 } } }, rawText: '{}' };
                }
                if (pid === 'zcode-weekend-gift-3' && !req.headers['X-Aliyun-Captcha-Verify-Param']) {
                    return { status: 200, data: { code: 3007, msg: 'captcha required' }, rawText: '{}' };
                }
                return { status: 200, data: { code: 0, data: { plan: { plan_id: pid, name: pid } } }, rawText: '{}' };
            }
            return { status: 200, data: { code: 0, data: {} }, rawText: '{}' };
        },
    };
    zcodeCaptchaPool.setConfig({ enabled: true, prefix: 'no8xfe', sceneId: '11xygtvd', region: 'cn', skipModelRequest: true }, 'cn');
    const zcAcc = { id: 'zc-test-acc-1', channelId: 'zcode-cn', name: 'ZC1', credentials: { jwt: 'hdr.eyJ1c2VyX2lkIjoidTEifQ.sig', zcodePlan: 'start-plan' }, fingerprint: { deviceMid: '11111111-1111-4111-8111-111111111111' } };
    const runner = new ZCodeActivityRunner(mockZCodeTransport, 'cn');
    const preview = await runner.previewPlans(zcAcc, { skipAutoActivate: true });
    const previewIds = preview.plans.map((p) => p.planId);
    assert.ok(previewIds.includes('zcode-weekend-gift-3'), 'extractMarketingClaimPlans should extract claim_gift params.plan_id');
    assert.ok(previewIds.includes('zcode-deeplink-4'), 'extractMarketingClaimPlans should extract deep_link plan_id');

    const claimRes = await runner.claimPlan(zcAcc, { periodFilter: 'daily' });
    assert.equal(claimRes.success, true, 'daily_claim should fall through 1003 and claim weekly/marketing packs');
    assert.ok(zcodeClaimCalls.some((c) => c.pid === 'weekly-gift-2'), 'daily_claim should include unclaimed weekly fallback');
    assert.equal(zcodeCaptchaPool.isRequired('cn'), false, '3007 during claim MUST NOT flip requiredFlag when skipModelRequest=true');
    const pending = zcodeCaptchaPool.getPendingClaims('cn');
    assert.ok(pending.some((p) => p.planId === 'zcode-weekend-gift-3' && p.accountIds.includes('zc-test-acc-1')), 'pendingClaims should track 3007 plan');

    // 2. Scheduled ZCode 3007 triggers zcode_captcha_required webhook notification
    const alerted = [];
    const mockSched = new ChannelScheduler(
        {
            'zcode-cn': {
                meta: { id: 'zcode-cn', activities: [{ id: 'daily_claim', name: '每日领取', category: 'claim' }] },
                executeActivity: async () => ({
                    success: false,
                    message: '领取 [zcode-v3-start-plan-1207] 需要完成阿里云滑块验证 (3007)',
                    data: { code: 3007, captchaRequired: true, planId: 'zcode-v3-start-plan-1207', planName: 'ZCODE WEEKEND BUILD' },
                }),
            },
        },
        { listByChannel: () => [{ id: 'a1', name: 'Acc1', enabled: true, proxyMode: 'direct', proxyId: null, credentials: {} }], update: () => ({}) },
        { getOrCreate: () => ({}) },
        { getById: () => null },
        { recordActivity: () => {}, getLatestActivitiesByChannel: () => ({}) },
        null,
        null,
        null,
        { notify: async (a) => { alerted.push(a); return { sent: true }; } }
    );
    await mockSched.runBatchActivity('zcode-cn', 'daily_claim', undefined, { isScheduled: true });
    assert.equal(alerted.length, 1);
    assert.equal(alerted[0].event, 'zcode_captcha_required');
    assert.equal(alerted[0].details.planId, 'zcode-v3-start-plan-1207');

    // 3. ProxyAgentFactory idle eviction
    const paf = new ProxyAgentFactory();
    paf.getAgentForAccount({ id: 'idle-acc', proxyMode: 'direct' }, null);
    paf.getAgentForAccount({ id: 'fresh-acc', proxyMode: 'direct' }, null);
    paf.accountPool.get('idle-acc').lastUsedAt = Date.now() - 45 * 60_000;
    const pruned = paf.pruneIdle(30 * 60_000);
    assert.equal(pruned.evicted, 1);
    assert.equal(pruned.remaining, 1);
    assert.equal(paf.accountPool.has('fresh-acc'), true);
    paf.evictAll();

    // 4. StatsRepo report cache + invalidation + composite index plan + error debug trim + VACUUM INTO hot backup
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-opt-test-'));
    try {
        const dbFile = path.join(tmpDir, 'hub.db');
        const db = createDatabase(dbFile);
        const statsRepo = new StatsRepo(db);
        // Verify composite index eliminates TEMP B-TREE for ORDER BY created_at DESC, id DESC
        const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM channel_request_logs ORDER BY created_at DESC, id DESC LIMIT 50').all();
        const planText = plan.map((r) => r.detail).join(' | ');
        assert.ok(!planText.includes('USE TEMP B-TREE'), `Expected composite index without TEMP B-TREE, got: ${planText}`);

        // Record an old error debug payload (10 days ago) and a recent one (1 hour ago)
        const tenDaysAgo = Date.now() - 10 * 86400_000;
        statsRepo.recordRequest({
            channelId: 'workbuddy-cn', accountId: 'acc1', proxyId: null, model: 'glm-5',
            statusCode: 500, inputTokens: 10, outputTokens: 0, cachedTokens: 0, latencyMs: 120,
            disguiseReport: 'test', errorMsg: 'boom', debugReqJson: '{"old":true}', debugResJson: '{"err":1}',
            createdAt: tenDaysAgo,
        });
        const r1 = statsRepo.getGlobalReport({ period: 'all' });
        assert.equal(r1.overview.totalRequests, 1);
        assert.equal(statsRepo.reportCache.size, 1);
        const r2 = statsRepo.getGlobalReport({ period: 'all' });
        assert.deepStrictEqual(r2.overview, r1.overview);

        // Recording another request invalidates cache immediately
        statsRepo.recordRequest({
            channelId: 'workbuddy-cn', accountId: 'acc1', proxyId: null, model: 'glm-5',
            statusCode: 502, inputTokens: 20, outputTokens: 0, cachedTokens: 0, latencyMs: 100,
            disguiseReport: 'test', errorMsg: 'recent', debugReqJson: '{"recent":true}', debugResJson: '{"err":2}',
            createdAt: Date.now() - 3600_000,
        });
        const r3 = statsRepo.getGlobalReport({ period: 'all' });
        assert.equal(r3.overview.totalRequests, 2, 'cache must invalidate immediately on recordRequest');

        // trimErrorDebugPayloads prunes only >7d error payloads while keeping recent error payload
        const trimmedErr = statsRepo.trimErrorDebugPayloads(7);
        assert.equal(trimmedErr, 1);
        const debugRows = db.prepare('SELECT error_msg, debug_req_json FROM channel_request_logs ORDER BY id ASC').all();
        assert.equal(debugRows[0].debug_req_json, null);
        assert.equal(debugRows[1].debug_req_json, '{"recent":true}');

        // Hot backup via async online SQLite backup + listing
        const bakDir = path.join(tmpDir, 'backups');
        const bakRes = await statsRepo.createHotBackup(bakDir, 7);
        assert.equal(bakRes.ok, true);
        assert.ok(fs.existsSync(bakRes.filePath) && bakRes.sizeBytes > 0);
        const listed = statsRepo.listHotBackups(bakDir);
        assert.equal(listed.length, 1);
        assert.equal(listed[0].fileName, bakRes.fileName);
        db.close();
    }
    finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. Dynamic client version auto-sync & downgrade protection
    resetDynamicClientVersions();
    try {
        const down = setDynamicClientVersion('workbuddyCn', '4.0.0');
        assert.equal(down.accepted, false, 'must refuse downgrading below baked-in default');
        const mockFetcher = async (url) => {
            if (url.includes('workbuddy.cn')) return { ok: true, json: async () => ({ version: '5.14.0.99999' }) };
            if (url.includes('xiaohuanxiong.com')) return { ok: false, status: 307, headers: { get: () => 'https://cdn.example/RaccoonWork-1.3.10-win.exe' } };
            if (url.includes('pypi.org')) return { ok: true, json: async () => ({ info: { version: '1.41.0' } }) };
            if (url.includes('qodercli')) return { ok: true, json: async () => ({ version: '1.3.0' }) };
            throw new Error('unused');
        };
        const syncRes = await refreshAllClientVersions({
            force: true,
            keys: ['workbuddyCn', 'raccoon', 'modelscopeSdk', 'qoder'],
            fetcher: mockFetcher,
        });
        assert.equal(syncRes.okCount, 4);
        assert.equal(getWorkBuddyIdeVersion('cn'), '5.14.0');
        assert.ok(getWorkBuddyChatUa('cn').startsWith('WorkBuddy/5.14.0 '));
        assert.equal(getRaccoonClientVersion(), '1.3.10');
        assert.equal(getClientVersionSnapshot().clients.modelscopeSdk.activeVersion, '1.41.0');
        assert.equal(getModelScopeSdkUa(), 'OpenAI/JS 7.82.1');
        assert.equal(getQoderCosyVersion('cn'), '1.3.0');
        assert.equal(getClientVersionSnapshot().clients.workbuddyCn.upgraded, true);
    }
    finally {
        resetDynamicClientVersions();
    }

    // 6. App static caching headers (immutable vs no-cache), br/gzip compression, & new admin endpoints
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const assetFiles = fs.readdirSync(path.resolve('dist/web/assets'));
        const hashedJs = assetFiles.find((f) => /^index-[A-Za-z0-9_-]{6,}\.js$/.test(f));
        assert.ok(hashedJs, 'expected fingerprinted index-*.js bundle');

        const rHashed = await app.inject({ method: 'GET', url: `/assets/${hashedJs}`, headers: { 'accept-encoding': 'gzip' } });
        assert.equal(rHashed.statusCode, 200);
        assert.equal(rHashed.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(rHashed.headers['content-encoding'], 'gzip');
        assert.match(String(rHashed.headers['vary'] || ''), /Accept-Encoding/i);
        const unzipped = zlib.gunzipSync(rHashed.rawPayload);
        assert.ok(unzipped.length > rHashed.rawPayload.length * 2, 'gzip should shrink JS bundle significantly');

        const rCustom = await app.inject({ method: 'GET', url: '/assets/cph-activities-v2.js', headers: { 'accept-encoding': 'br' } });
        assert.equal(rCustom.statusCode, 200);
        assert.equal(rCustom.headers['cache-control'], 'no-cache, must-revalidate');
        assert.equal(rCustom.headers['content-encoding'], 'br');
        const unbr = zlib.brotliDecompressSync(rCustom.rawPayload);
        assert.ok(unbr.length > rCustom.rawPayload.length * 2);

        // Versioned overlay (?v=<package version>) is immutable; stale ?v= stays revalidated.
        const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
        const rVersioned = await app.inject({ method: 'GET', url: `/assets/cph-activities-v2.js?v=${pkgVer}`, headers: { 'accept-encoding': 'gzip' } });
        assert.equal(rVersioned.statusCode, 200);
        assert.equal(rVersioned.headers['cache-control'], 'public, max-age=31536000, immutable');
        const rStaleVer = await app.inject({ method: 'GET', url: '/assets/cph-activities-v2.js?v=0.0.0-stale', headers: { 'accept-encoding': 'gzip' } });
        assert.equal(rStaleVer.headers['cache-control'], 'no-cache, must-revalidate');

        // Static compression cache: once warmed, a byte-identical precompressed buffer with Content-Length is served.
        const rawOverlay = fs.readFileSync(path.resolve('dist/web/assets/cph-activities-v2.js'));
        let rCached = null;
        for (let i = 0; i < 100; i++) {
            const r = await app.inject({ method: 'GET', url: `/assets/cph-activities-v2.js?v=${pkgVer}`, headers: { 'accept-encoding': 'br' } });
            if (r.headers['content-length']) { rCached = r; break; }
            await new Promise((res) => setTimeout(res, 50));
        }
        assert.ok(rCached, 'static br compression cache should become ready');
        assert.equal(rCached.headers['content-encoding'], 'br');
        assert.equal(Number(rCached.headers['content-length']), rCached.rawPayload.length);
        assert.ok(zlib.brotliDecompressSync(rCached.rawPayload).equals(rawOverlay), 'cached br payload must round-trip to the file bytes');
        assert.ok(rCached.rawPayload.length <= rCustom.rawPayload.length, 'cached q11 br should be no larger than streaming q4 br');

        // Preload the pro views only after authentication, from the inert template.
        const idxHtml = fs.readFileSync(path.resolve('dist/web/index.html'), 'utf8');
        const [publicHead, gatedAssets] = idxHtml.split('<template id="console-assets">');
        assert.ok(publicHead.includes('cph-boot.js?') && !/modulepreload|index-.*\.js\?/.test(publicHead));
        assert.ok(gatedAssets.includes(`<link rel="modulepreload" crossorigin href="/assets/cph-pro-views.js?v=${pkgVer}">`), 'index.html must modulepreload cph-pro-views');
        for (const ov of ['cph-pro-views', 'cph-ratio-calc', 'cph-router-pro', 'cph-pod-studios', 'cph-activities-v2']) {
            assert.ok(fs.existsSync(path.resolve(`dist/web/assets/${ov}.js`)), `dist/web/assets/${ov}.js must exist`);
        }

        const rVers = await app.inject({ method: 'GET', url: '/api/global/client-versions' });
        assert.equal(rVers.statusCode, 200);
        assert.equal(rVers.json().clients.zcode.defaultVersion, '4.2.4');

        const rSnaps = await app.inject({ method: 'GET', url: '/api/backup/snapshots' });
        assert.equal(rSnaps.statusCode, 200);
        assert.deepEqual(rSnaps.json().items, []);

        // Verify POST /api/zcode/captcha with autoClaim:true triggers immediate claim for pending plan
        const appAuto = await buildApp({
            dbPath: ':memory:',
            disableScheduler: true,
            transportOverride: mockZCodeTransport,
        });
        try {
            const added = await appAuto.inject({
                method: 'POST',
                url: '/api/channels/zcode-cn/accounts',
                payload: {
                    name: 'AutoClaimZC',
                    proxyMode: 'direct',
                    credentials: { jwt: 'hdr.eyJ1c2VyX2lkIjoidTIifQ.sig', zcodePlan: 'start-plan' },
                },
            });
            assert.equal(added.statusCode, 200);
            const accId = added.json().account.id;
            zcodeCaptchaPool.recordPendingClaim({ channelId: 'zcode-cn', region: 'cn', planId: 'zcode-weekend-gift-3', planName: 'Weekend Gift', accountId: accId });
            const capPush = await appAuto.inject({
                method: 'POST',
                url: '/api/zcode/captcha',
                payload: { bucket: 'cn', param: 'valid-slider-token', autoClaim: true, planId: 'zcode-weekend-gift-3', accountIds: [accId] },
            });
            assert.equal(capPush.statusCode, 200);
            const capBody = capPush.json();
            assert.equal(capBody.accepted, 1);
            assert.equal(capBody.autoClaim?.triggered, true);
            assert.equal(capBody.autoClaim?.results?.[0]?.success, true);
            assert.ok(!zcodeCaptchaPool.getPendingClaims('cn').some((p) => p.planId === 'zcode-weekend-gift-3' && p.accountIds.includes(accId)));
        }
        finally {
            await appAuto.close();
        }
    }
    finally {
        await app.close();
    }
});

test('2026-12-07m: Optional AES-256-GCM credential encryption, graceful close guard, SettingsSystemOpsPanel, ZCode v2 slider UI & CI workflow', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { createDatabase } = await import('../dist/db/index.js');
    const { AccountRepo } = await import('../dist/db/repos/account-repo.js');
    const { encryptCredentialsJson, decryptCredentialsJson, isEncryptedCredentialsString } = await import('../dist/core/security/credential-crypto.js');

    const prevKey = process.env.CREDENTIAL_MASTER_KEY;
    try {
        // 1. Plaintext mode when CREDENTIAL_MASTER_KEY is unset
        delete process.env.CREDENTIAL_MASTER_KEY;
        const db = createDatabase(':memory:');
        const accRepo = new AccountRepo(db);
        const plainAcc = accRepo.create('workbuddy-cn', {
            name: 'PlainAcc',
            proxyMode: 'direct',
            credentials: { accessToken: 'tok-plain-1', refreshToken: 'rt-plain-1' },
        });
        const rawPlain = db.prepare('SELECT credentials_json FROM channel_accounts WHERE id = ?').get(plainAcc.id).credentials_json;
        assert.equal(isEncryptedCredentialsString(rawPlain), false);
        assert.equal(accRepo.getCredentialEncryptionStats().enabled, false);
        assert.equal(accRepo.getCredentialEncryptionStats().plaintextCount, 1);

        // 2. Enable CREDENTIAL_MASTER_KEY -> new accounts encrypted, legacy plaintext still readable, migrate encrypts all
        process.env.CREDENTIAL_MASTER_KEY = 'unit-test-strong-master-key-2026';
        assert.equal(accRepo.getById('workbuddy-cn', plainAcc.id).credentials.accessToken, 'tok-plain-1', 'legacy plaintext must remain readable when encryption enabled');
        const encAcc = accRepo.create('zcode-cn', {
            name: 'EncAcc',
            proxyMode: 'direct',
            credentials: { jwt: 'jwt-secret-xyz', apiKey: 'k.s' },
        });
        const rawEnc = db.prepare('SELECT credentials_json FROM channel_accounts WHERE id = ?').get(encAcc.id).credentials_json;
        assert.equal(isEncryptedCredentialsString(rawEnc), true, 'new account credentials_json must be AES-256-GCM encrypted');
        assert.ok(!rawEnc.includes('jwt-secret-xyz'), 'encrypted column must not contain plaintext token');
        assert.equal(accRepo.getById('zcode-cn', encAcc.id).credentials.jwt, 'jwt-secret-xyz');

        const mig = accRepo.migrateCredentialsEncryption();
        assert.equal(mig.ok, true);
        assert.equal(mig.migrated, 1);
        assert.equal(mig.alreadyEncrypted, 1);
        const rawAfterMig = db.prepare('SELECT credentials_json FROM channel_accounts WHERE id = ?').get(plainAcc.id).credentials_json;
        assert.equal(isEncryptedCredentialsString(rawAfterMig), true);
        assert.equal(accRepo.getById('workbuddy-cn', plainAcc.id).credentials.refreshToken, 'rt-plain-1');

        // 3. Preserves raw encrypted blob if non-credential fields updated while key is temporarily missing
        delete process.env.CREDENTIAL_MASTER_KEY;
        const unreadable = accRepo.getById('zcode-cn', encAcc.id);
        assert.equal(unreadable.credentials.__decryptionError, 'CREDENTIAL_MASTER_KEY_MISSING');
        accRepo.update('zcode-cn', encAcc.id, { lastError: 'temp network err' });
        process.env.CREDENTIAL_MASTER_KEY = 'unit-test-strong-master-key-2026';
        assert.equal(accRepo.getById('zcode-cn', encAcc.id).credentials.jwt, 'jwt-secret-xyz', 'non-credential update must preserve encrypted blob');

        // Crypto round-trip & wrong-key guard
        const ct = encryptCredentialsJson({ secret: 'abc123' });
        assert.equal(decryptCredentialsJson(ct).secret, 'abc123');
        process.env.CREDENTIAL_MASTER_KEY = 'wrong-key';
        assert.equal(decryptCredentialsJson(ct).__decryptionError, 'CREDENTIAL_DECRYPT_FAILED');
        db.close();

        // 4. App endpoints: /api/backup/snapshots reports credentialEncryption & /api/backup/encrypt-credentials rejects when key unset
        delete process.env.CREDENTIAL_MASTER_KEY;
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            const snapRes = await app.inject({ method: 'GET', url: '/api/backup/snapshots' });
            assert.equal(snapRes.statusCode, 200);
            assert.equal(snapRes.json().credentialEncryption.enabled, false);
            const encErr = await app.inject({ method: 'POST', url: '/api/backup/encrypt-credentials', payload: {} });
            assert.equal(encErr.statusCode, 400);
        }
        finally {
            await app.close();
        }
    }
    finally {
        if (prevKey === undefined) delete process.env.CREDENTIAL_MASTER_KEY;
        else process.env.CREDENTIAL_MASTER_KEY = prevKey;
    }

    // 5. Graceful close timeout guard, Frontend UI closure & CI workflow verification
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const idxJs = fs.readFileSync(path.join(root, 'dist/index.js'), 'utf8');
    assert.ok(idxJs.includes('CLOSE_TIMEOUT_MS') && idxJs.includes("process.on('uncaughtException'"), 'dist/index.js must include close timeout guard & uncaughtException');

    const mainJs = fs.readFileSync(path.join(root, 'dist/web/assets/index-BFEKiyvp.js'), 'utf8');
    const proJs = fs.readFileSync(path.join(root, 'dist/web/assets/cph-pro-views.js'), 'utf8');
    const av2Js = fs.readFileSync(path.join(root, 'dist/web/assets/cph-activities-v2.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'dist/web/index.html'), 'utf8');
    assert.ok(html.includes(APP_PKG_VERSION) && mainJs.includes('openAliyunCaptcha:nm') && mainJs.includes('SettingsSystemOpsPanel'));
    assert.ok(proJs.includes('create_SettingsSystemOpsPanel') && proJs.includes('/api/global/client-versions/refresh') && proJs.includes('/api/backup/snapshot'));
    assert.ok(av2Js.includes('resolveCheckinCaptchas') && av2Js.includes('pendingClaims') && av2Js.includes('openAliyunCaptcha'));

    const ciPath = path.join(root, '.github/workflows/ci.yml');
    assert.equal(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
    const ciYml = fs.readFileSync(ciPath, 'utf8');
    assert.ok(ciYml.includes('node --test scripts/smoke-test.mjs'));
});


test("2026-12-08a: Doubao & Doubao Work pods — disguise, doubao-native SSE (thinking/tool_calls/710022004), checkin, API CRUD & UI parity", async () => {
    const { createDoubaoChannel } = await import("../dist/channels/doubao/index.js");
    const { createDoubaoWorkChannel } = await import("../dist/channels/doubao-work/index.js");
    const {
        parseDoubaoCatalog,
        parseDoubaoQuota,
        runDoubaoWorkCheckin,
    } = await import("../dist/channels/doubao-shared/index.js");
    const {
        parseUpstreamStreamToCanonical,
        aggregateCanonicalStreamToJson,
        formatCanonicalStreamForClient,
    } = await import("../dist/core/protocol/stream-translator.js");

    // 1. Disguise & payload checks for Doubao Web vs Doubao Work Desktop
    const dbPod = createDoubaoChannel({ async requestJson() { return { status: 200, data: {}, rawText: "" }; } });
    const dbwPod = createDoubaoWorkChannel({ async requestJson() { return { status: 200, data: {}, rawText: "" }; } });
    const dbAcc = {
        id: "db-1",
        channelId: "doubao",
        credentials: { cookieHeader: "sessionid=abc123; ttwid=tt1; passport_csrf_token=csrf1", deviceId: "7604137868021548590", clientVersion: "3.48.6" },
    };
    const dbPrep = dbPod.prepareChatRequest(dbAcc, { model: "doubao-think", stream: true, body: { messages: [{ role: "user", content: "1+1=?" }] } });
    assert.ok(dbPrep.url.includes("aid=497858") && dbPrep.url.includes("pc_version=3.48.6") && dbPrep.url.includes("web_platform=browser"));
    assert.equal(dbPrep.headers["Agw-Js-Conv"], "str");
    assert.equal(dbPrep.headers["X-Tt-Passport-Csrf-Token"], "csrf1");
    assert.equal(dbPrep.upstreamProtocol, "doubao-native");
    assert.equal(dbPrep.forceUpstreamStream, true);
    assert.equal(dbPrep.body.option.need_deep_think, 1);

    const dbwAcc = {
        id: "dbw-1",
        channelId: "doubao-work",
        credentials: {
            cookieHeader: "sessionid=work999; ttwid=tt2; passport_csrf_token=csrf2",
            deviceId: "7612345678901234",
            clientProfile: "desktop",
            clientVersion: "3.48.6",
            modelCatalog: parseDoubaoCatalog({
                data: {
                    entry_list: [{
                        active_switch_conf: {
                            use_menu_conf_v2: true,
                            menu_conf_v2: {
                                mode_list: { item_list: [{ mode_id: "3", agent_mode: 1, name: "工作任务", model_list: { item_list: [{ model_item_key: "5", name: "豆包 2.1 Pro" }, { model_item_key: "9", name: "自动" }] } }] },
                            },
                        },
                    }],
                },
            }),
        },
    };
    assert.equal(dbwAcc.credentials.modelCatalog["5"].name, "豆包 2.1 Pro");
    const dbwPrep = dbwPod.prepareChatRequest(dbwAcc, { model: "doubao-work-pro", stream: false, body: { messages: [{ role: "user", content: "写个排序" }] } });
    assert.ok(dbwPrep.url.includes("aid=1044603") && dbwPrep.url.includes("client_platform=pc_client") && dbwPrep.url.includes("runtime_version=3.42.2"));
    assert.equal(dbwPrep.body.option.model_config.model_item_key, "5");
    assert.ok(dbwPrep.body.messages[0].content_block[0].content.text_block.text.includes("严禁调用豆包内置"));

    // 2. doubao-native SSE stream translator: thinking (10040 + CHUNK_DELTA) + answer + usage + OpenAI JSON
    async function* fakeDoubaoSse() {
        yield "event: STREAM_CHUNK\ndata: " + JSON.stringify({ message_id: "m1", patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{ block_type: 10040, content: { thinking_block: { text: "先推理一下。" } } }] } }] }) + "\n\n";
        yield "event: CHUNK_DELTA\ndata: " + JSON.stringify({ text: "1+1等于2。" }) + "\n\n";
        yield "event: STREAM_CHUNK\ndata: " + JSON.stringify({ message_id: "m1", patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{ block_type: 10040, content: {} }] } }] }) + "\n\n";
        yield "event: CHUNK_DELTA\ndata: " + JSON.stringify({ text: "答案是 2" }) + "\n\n";
        yield "event: SSE_REPLY_END\ndata: " + JSON.stringify({ end_type: 3, msg_finish_attr: { usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } } }) + "\n\n";
    }
    const jsonOut = await aggregateCanonicalStreamToJson("openai", parseUpstreamStreamToCanonical("doubao-native", fakeDoubaoSse()), "doubao-think");
    assert.equal(jsonOut.payload.choices[0].message.content, "答案是 2");
    assert.equal(jsonOut.payload.choices[0].message.reasoning_content, "先推理一下。1+1等于2。");
    assert.equal(jsonOut.payload.usage.total_tokens, 20);

    // 3. doubao-native tool-calling roundtrip
    const toolPrep = dbwPod.prepareChatRequest(dbwAcc, {
        model: "doubao-work-pro",
        stream: true,
        body: {
            messages: [{ role: "user", content: "查天气" }],
            tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
        },
    });
    assert.ok(toolPrep.streamOptions?.toolTurn?.active);
    const marker = toolPrep.streamOptions.toolTurn.marker;
    async function* fakeToolSse() {
        yield "event: CHUNK_DELTA\ndata: " + JSON.stringify({ text: JSON.stringify({ [marker]: [{ name: "get_weather", arguments: { city: "宁波" } }] }) }) + "\n\n";
        yield "event: SSE_REPLY_END\ndata: {\"end_type\":3}\n\n";
    }
    const toolChunks = [];
    for await (const s of formatCanonicalStreamForClient("openai", parseUpstreamStreamToCanonical("doubao-native", fakeToolSse(), toolPrep.streamOptions), "doubao-work-pro")) {
        toolChunks.push(s);
    }
    assert.ok(toolChunks.join("").includes("\"get_weather\"") && toolChunks.join("").includes("\"tool_calls\""));

    // 4. doubao-native 710022004 verify challenge -> statusCode 429 (failover without bypassing CAPTCHA)
    async function* fakeVerifySse() {
        yield "event: STREAM_ERROR\ndata: " + JSON.stringify({ error_code: 710022004, extra: { decision: JSON.stringify({ type: "verify" }) } }) + "\n\n";
    }
    const verifyEvents = [];
    for await (const ev of parseUpstreamStreamToCanonical("doubao-native", fakeVerifySse())) verifyEvents.push(ev);
    assert.equal(verifyEvents[0].type, "error");
    assert.equal(verifyEvents[0].statusCode, 429);

    // 5. Quota & check-in safety guard
    const qView = parseDoubaoQuota({
        data: {
            member_info: { hasActiveSubscription: true },
            window_limit_groups: [],
            window_limit_section: { window_limit_groups: [{ feature_group_name: "工作模式", window_limits: [{ window_type: 1, total_amount: 100, used_amount: 20 }] }] },
            incentive_quota_section: { window_limit_groups: [{ window_limits: [{ window_type: 3, total_amount: 50, used_amount: 10 }] }] },
        },
    }, { data: { membership_display_name: "豆包 Pro" } });
    assert.equal(qView.planName, "豆包 Pro");
    assert.equal(qView.remain, 120);

    const webGuardCheckin = await runDoubaoWorkCheckin(async () => { throw new Error("should not call upstream"); }, { cookieHeader: "sessionid=w1", clientProfile: "web", appId: "497858" });
    assert.equal(webGuardCheckin.success, true);
    assert.equal(webGuardCheckin.alreadyCompleted, true);

    // 6. Full app API integration & UI brand/QR/cache-buster verification
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const listRes = await app.inject({ method: "GET", url: "/api/channels" });
        assert.equal(listRes.statusCode, 200);
        const chIds = listRes.json().channels.map((c) => c.meta.id);
        for (const cid of ["doubao", "doubao-work"]) {
            assert.ok(chIds.includes(cid), "missing channel " + cid);
        }
        const createdDb = await app.inject({ method: "POST", url: "/api/channels/doubao/accounts", payload: { name: "db-test", proxyMode: "direct", credentials: { cookieHeader: "sessionid=test_sid_123" } } });
        assert.equal(createdDb.statusCode, 200);
        const createdDbw = await app.inject({ method: "POST", url: "/api/channels/doubao-work/accounts", payload: { name: "dbw-test", proxyMode: "direct", credentials: { cookieHeader: "sessionid=test_work_sid", deviceId: "7612345678901234" } } });
        assert.equal(createdDbw.statusCode, 200);
    } finally {
        await app.close();
    }

    // Frontend parity check
    const html = fs.readFileSync(new URL("../dist/web/index.html", import.meta.url), "utf8");
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(html.includes(`?v=${APP_PKG_VERSION}`) && mainJs.includes(APP_PKG_VERSION));
    for (const marker of ["doubao:{icon:\"豆\"", "\"doubao-work\":{icon:\"豆工\"", "x.value.qrDataUrl", "Dt.mode===\"qr\""]) {
        assert.ok(mainJs.includes(marker), "UI missing " + marker);
    }
});


test("56. Doubao & Doubao-Work Login Hardening (accounts.doubao.com QR, cookie protection, anti-freeze polling & cloud browser auto-capture)", async () => {
    const {
        DOUBAO_PASSPORT_ORIGIN,
        mergeCookieHeaders,
        normalizeDoubaoCookieString,
        initDoubaoQrLogin,
        pollDoubaoQrLogin,
    } = await import("../dist/channels/doubao-shared/index.js");
    const { createDoubaoChannel } = await import("../dist/channels/doubao/index.js");
    const { createDoubaoWorkChannel } = await import("../dist/channels/doubao-work/index.js");
    const { RemoteLoginManager } = await import("../dist/core/auth/remote-login-manager.js");

    // 1. Default loginModes put Cloud Official Page ('poll') first, Pure-HTTP QR ('qr') second, manual ('token') third
    const dbMeta = createDoubaoChannel({}).meta;
    const dbwMeta = createDoubaoWorkChannel({}).meta;
    assert.deepEqual(dbMeta.loginModes.map((m) => m.id), ["poll", "qr", "token"]);
    assert.deepEqual(dbwMeta.loginModes.map((m) => m.id), ["poll", "qr", "token"]);

    // 2. mergeCookieHeaders never wipes protected auth cookies on Max-Age=0 / Expires in past / empty Set-Cookie, and strips stale empty non-auth cookies
    const merged = mergeCookieHeaders("sessionid=real_sid_123; ttwid=real_ttwid_456; old_flag=1", [
        "sessionid=; Path=/; Domain=accounts.doubao.com; Max-Age=0",
        "ttwid=bad; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        "reg-store-region=; Path=/; Domain=doubao.com; Max-Age=0",
        "old_flag=; Max-Age=0",
        "sessionid_ss=real_sid_ss_789; Path=/; Domain=.doubao.com; Max-Age=86400",
    ]);
    assert.ok(merged.includes("sessionid=real_sid_123"), "existing sessionid must be preserved against Max-Age=0");
    assert.ok(merged.includes("ttwid=real_ttwid_456"), "existing ttwid must be preserved against expired Set-Cookie");
    assert.ok(merged.includes("sessionid_ss=real_sid_ss_789"), "valid new auth cookie must be merged");
    assert.ok(!merged.includes("reg-store-region="), "empty Max-Age=0 non-auth cookie must not pollute cookie jar");
    assert.ok(!merged.includes("old_flag="), "expired non-auth cookie must be deleted");

    // 3. normalizeDoubaoCookieString deduplicates CDP cookie array preferring www.doubao.com / .doubao.com over accounts.doubao.com
    const cdpHeader = normalizeDoubaoCookieString([
        { name: "sessionid", value: "www_sid_winner", domain: "www.doubao.com", expires: -1 },
        { name: "sessionid", value: "accounts_sid_loser", domain: "accounts.doubao.com", expires: -1 },
        { name: "ttwid", value: "dot_ttwid", domain: ".doubao.com", expires: Date.now() / 1000 + 3600 },
        { name: "expired_cookie", value: "nope", domain: ".doubao.com", expires: 1000 },
        { name: "empty_cookie", value: "", domain: ".doubao.com", expires: -1 },
    ]);
    assert.ok(cdpHeader.includes("sessionid=www_sid_winner"), "www.doubao.com cookie must win over accounts.doubao.com");
    assert.ok(!cdpHeader.includes("accounts_sid_loser"), "duplicate cookie must be deduplicated");
    assert.ok(cdpHeader.includes("ttwid=dot_ttwid"));
    assert.ok(!cdpHeader.includes("expired_cookie") && !cdpHeader.includes("empty_cookie"));

    // 4. initDoubaoQrLogin warms up /chat/ for ttwid & web_id and calls accounts.doubao.com with device_platform=web + fp
    const initUrls = [];
    const qrState = await initDoubaoQrLogin(async (opts) => {
        initUrls.push(opts.url);
        if (opts.url.endsWith("/chat/")) {
            return {
                status: 200,
                headers: { "set-cookie": ["ttwid=ttwid_live_1; Path=/; Domain=.doubao.com"] },
                rawText: '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"launchCore":{"web_id":"7717164372829341210"},"pc_version":"3.49.0"}}}};</script>',
                data: null,
            };
        }
        if (opts.url.includes("/passport/safe/csrf_token/")) {
            return {
                status: 200,
                headers: { "set-cookie": ["passport_csrf_token=csrf_live_2; Path=/; Domain=.doubao.com", "reg-store-region=; Max-Age=0"] },
                data: { data: { passport_csrf_token: "csrf_live_2" }, message: "success" },
                rawText: "",
            };
        }
        if (opts.url.includes("/passport/web/get_qrcode/")) {
            return {
                status: 200,
                headers: {},
                data: { data: { error_code: 0, token: "qr_tok_abc", qrcode: "iVBORw0KGgo=", expire_time: Math.floor(Date.now() / 1000) + 60 }, message: "success" },
                rawText: "",
            };
        }
        throw new Error("unexpected url " + opts.url);
    });
    assert.equal(qrState.passportOrigin, DOUBAO_PASSPORT_ORIGIN);
    assert.equal(qrState.webId, "7717164372829341210");
    assert.ok(qrState.cookieJar.includes("ttwid=ttwid_live_1"));
    assert.ok(initUrls.some((u) => u.startsWith(DOUBAO_PASSPORT_ORIGIN) && u.includes("device_platform=web") && u.includes("fp=verify_")));

    // 5. pollDoubaoQrLogin handles error_code/captcha, refused, expired, relative redirect_url hops, and missing-sessionid failure cleanly
    const rRisk = await pollDoubaoQrLogin(async () => ({
        status: 200,
        headers: {},
        data: { data: { error_code: 2046, description: "需要二次安全验证", captcha: "1" }, message: "error" },
    }), { ...qrState });
    assert.equal(rRisk.state, "failed");
    assert.match(rRisk.error, /2046|云端官方页面登录/);

    const rRefused = await pollDoubaoQrLogin(async () => ({
        status: 200,
        headers: {},
        data: { data: { error_code: 0, status: "refused" }, message: "success" },
    }), { ...qrState });
    assert.equal(rRefused.state, "failed");

    const rNoSid = await pollDoubaoQrLogin(async (opts) => {
        if (opts.url.includes("check_qrconnect")) {
            return { status: 200, headers: {}, data: { data: { error_code: 0, status: "confirmed", redirect_url: "/verify/step2?ticket=x" }, message: "success" } };
        }
        return { status: 200, headers: {}, data: {}, rawText: "verify required" };
    }, { ...qrState });
    assert.equal(rNoSid.state, "failed");
    assert.match(rNoSid.error, /二次安全验证|云端官方页面登录/);

    const hopUrls = [];
    const rConfirmed = await pollDoubaoQrLogin(async (opts) => {
        hopUrls.push(opts.url);
        if (opts.url.includes("check_qrconnect")) {
            return {
                status: 200,
                headers: {},
                data: { data: { error_code: 0, status: "confirmed", redirect_url: "/passport/web/sso/callback?ticket=ok1" }, message: "success" },
            };
        }
        if (opts.url.includes("/passport/web/sso/callback")) {
            return {
                status: 302,
                headers: {
                    location: "https://www.doubao.com/chat/",
                    "set-cookie": ["sessionid=sid_from_rel_redirect; Path=/; Domain=.doubao.com; Max-Age=86400"],
                },
                data: null,
                rawText: "",
            };
        }
        return {
            status: 200,
            headers: { "set-cookie": ["sessionid=; Path=/; Domain=accounts.doubao.com; Max-Age=0"] },
            data: null,
            rawText: "",
        };
    }, { ...qrState });
    assert.equal(rConfirmed.state, "confirmed");
    assert.equal(rConfirmed.sessionid, "sid_from_rel_redirect");
    assert.ok(hopUrls.some((u) => u === "https://accounts.doubao.com/passport/web/sso/callback?ticket=ok1"), "relative redirect_url must resolve against passportOrigin");

    // 6. startDoubaoQrPolling NEVER freezes in 'pending' if post-confirm upsert throws
    const throwingMgr = new RemoteLoginManager(
        {
            async requestWithExplicitProxy(_mode, _proxy, opts) {
                if (opts.url.endsWith("/chat/")) return { status: 200, headers: {}, data: null, rawText: "" };
                if (opts.url.includes("csrf_token")) return { status: 200, headers: {}, data: { data: { passport_csrf_token: "c1" } }, rawText: "" };
                if (opts.url.includes("get_qrcode")) return { status: 200, headers: {}, data: { data: { error_code: 0, token: "t1", qrcode: "AA==" } }, rawText: "" };
                if (opts.url.includes("check_qrconnect")) {
                    return {
                        status: 200,
                        headers: { "set-cookie": ["sessionid=sid_throw_test; Path=/; Domain=.doubao.com"] },
                        data: { data: { error_code: 0, status: "confirmed" }, message: "success" },
                        rawText: "",
                    };
                }
                if (opts.url.includes("/passport/account/info/v2/")) {
                    return { status: 200, headers: {}, data: { data: { user_id_str: "998877", name: "测试豆包" }, message: "success" }, rawText: "" };
                }
                return { status: 200, headers: {}, data: {}, rawText: "" };
            },
        },
        {
            listByChannel: () => [],
            create: () => { throw new Error("simulated db write error"); },
            update: () => { throw new Error("simulated db write error"); },
        },
        { getById: () => null, list: () => [] },
    );
    const qrSess = await throwingMgr.start({ channelId: "doubao", mode: "qr", proxyMode: "direct", proxyId: null });
    await new Promise((r) => setTimeout(r, 2600));
    const qrAfter = throwingMgr.getStatus(qrSess.loginId);
    assert.equal(qrAfter.status, "failed", "post-confirm error must mark session failed instead of freezing in pending");
    assert.match(qrAfter.error, /simulated db write error/);
    throwingMgr.cancel(qrSess.loginId);

    // 7. startDoubaoBrowserLogin (mode: 'poll') for doubao-work captures cookies from Cloud Browser, verifies identity, keeps safe web profile when no desktop deviceId, upserts account & closes browser
    let createdPayload = null;
    let browserClosed = false;
    const fakeBrowser = {
        isClosed: false,
        getSnapshot: () => ({ allowGoogleOAuth: false, googleDiagnostic: null }),
        onClose: () => {},
        captureSingleFrame: async () => {},
        evaluate: async (expr) => {
            if (expr.includes("_ROUTER_DATA")) return { webId: "7717164372829349999", pcVersion: "3.49.0", aid: "497858" };
            return { alreadyOpen: true };
        },
        getCookies: async () => [
            { name: "ttwid", value: "ttwid_cb_1", domain: ".doubao.com", expires: -1 },
            { name: "sessionid", value: "sid_cb_live_999", domain: ".doubao.com", expires: -1 },
            { name: "s_v_web_id", value: "verify_cb_fp_1", domain: "www.doubao.com", expires: -1 },
        ],
    };
    const cbMgr = new RemoteLoginManager(
        {
            async requestWithExplicitProxy(_mode, _proxy, opts) {
                if (opts.url.includes("/passport/account/info/v2/")) {
                    return { status: 200, headers: {}, data: { data: { user_id_str: "123456789", name: "云端豆包号" }, message: "success" }, rawText: "" };
                }
                if (opts.url.includes("/alice/user/launch")) {
                    return { status: 200, headers: {}, data: { data: { assistant_bot_id: "7234781073513644036" } }, rawText: "" };
                }
                if (opts.url.includes("/brief_list")) {
                    return { status: 200, headers: {}, data: { data: { items: [] } }, rawText: "" };
                }
                return { status: 200, headers: {}, data: {}, rawText: "" };
            },
        },
        {
            listByChannel: () => [],
            create: (_ch, payload) => { createdPayload = payload; return { id: "acc-cb-1", ...payload }; },
            update: (_ch, _id, payload) => ({ id: "acc-cb-1", ...payload }),
        },
        { getById: () => null, list: () => [] },
    );
    // Stub browserManager cleanly for unit test (no real Chromium needed in smoke test)
    let activeBrowser = null;
    cbMgr.browserManager = {
        isAvailable: () => true,
        get: (id) => (activeBrowser && activeBrowser.id === id ? fakeBrowser : null),
        launch: async (opts) => { activeBrowser = { id: opts.loginId }; return fakeBrowser; },
        close: async () => { browserClosed = true; activeBrowser = null; fakeBrowser.isClosed = true; },
    };
    const cbSess = await cbMgr.start({ channelId: "doubao-work", mode: "poll", proxyMode: "direct", proxyId: null, useCloudBrowser: true });
    assert.equal(cbSess.mode, "poll");
    assert.equal(cbSess.cloudBrowserActive, true);
    await new Promise((r) => setTimeout(r, 2100));
    const cbAfter = cbMgr.getStatus(cbSess.loginId);
    assert.equal(cbAfter.status, "completed");
    assert.equal(cbAfter.accountId, "acc-cb-1");
    assert.equal(browserClosed, true, "cloud browser must close after successful Doubao login");
    assert.ok(createdPayload, "account must be created in repository");
    assert.equal(createdPayload.name, "云端豆包号");
    assert.equal(createdPayload.credentials.sessionid, "sid_cb_live_999");
    assert.equal(createdPayload.credentials.userId, "123456789");
    assert.equal(createdPayload.credentials.clientProfile, "web", "web-logged doubao-work without desktop deviceId must stay safe web profile to avoid 710010702");
});

test("58. Qoder Check-in Hardening (multi-campaign claim, rotated refreshToken persistence, real quota sync, 9999 sentinel filter & promo transparency)", async () => {
    const {
        claimQoderDailyCheckin,
        fetchQoderQuotaSnapshot,
        buildQoderSashHeaders,
    } = await import("../dist/channels/qoder-shared/core.js");
    const { isNonFatalActivityMessage } = await import("../dist/core/scheduler/channel-scheduler.js");

    // 1. Intl Sash headers include x-qoder-region: 2
    assert.equal(buildQoderSashHeaders("tok-1", "intl")["x-qoder-region"], "2");
    assert.equal(buildQoderSashHeaders("tok-1", "cn")["x-qoder-region"], undefined);

    // 2. fetchQoderQuotaSnapshot filters 9999-12-31 sentinel (253402214400000) and never falls back to JWT expiry
    const qSnap = await fetchQoderQuotaSnapshot(async (opts) => {
        if (opts.url.includes("/api/v2/user/plan")) {
            return { status: 200, data: { plan_tier_name: "Free", end_date: 253402214400000 }, rawText: "" };
        }
        return {
            status: 200,
            data: {
                expiresAt: 253402214400000,
                userQuota: { total: 0, used: 0, remaining: 0 },
                addOnQuota: { total: 900, used: 0, remaining: 900 },
            },
            rawText: "",
        };
    }, "cn", "tok-1");
    assert.equal(qSnap.remain, 900);
    assert.equal(qSnap.planName, "Free");
    assert.equal(qSnap.nearestExpiryAt, null, "9999-12-31 sentinel must be filtered to null");
    assert.equal(qSnap.quotaUpdate.remainCredits, 900);
    assert.equal(qSnap.quotaUpdate.nearestExpiryAt, null);

    // 3. Multi-campaign CLAIM_BENEFIT claiming + 401 refresh rotation returns updatedCredentials & sums all rewards
    const claimedCalls = [];
    let listAttempt = 0;
    const multiRes = await claimQoderDailyCheckin(
        {
            async requestJson(_acc, opts) {
                if (opts.url.includes("/me/campaigns?forceRefresh=true")) {
                    listAttempt += 1;
                    if (listAttempt === 1) return { status: 401, data: {}, rawText: "unauthorized" };
                    assert.equal(opts.headers.authorization, "Bearer fresh-access-tok");
                    return {
                        status: 200,
                        data: {
                            campaigns: [
                                { campaignId: "cmp-daily", actionType: "CLAIM_BENEFIT", claimStatus: "CLAIMABLE", benefit: { amount: 100 } },
                                { campaignId: "cmp-qwen", actionType: "CLAIM_BENEFIT", claimStatus: "CLAIMABLE", benefit: { amount: 500 } },
                                { campaignId: "cmp-promo", actionType: "VIEW_DETAILS", claimStatus: "CLAIMABLE" },
                            ],
                        },
                        rawText: "",
                    };
                }
                if (opts.url.includes("/cmp-daily/claim")) {
                    claimedCalls.push("cmp-daily");
                    return { status: 200, data: { status: "CLAIMED", benefit: { amount: 100, validity: { days: 7 } } }, rawText: "" };
                }
                if (opts.url.includes("/cmp-qwen/claim")) {
                    claimedCalls.push("cmp-qwen");
                    return { status: 200, data: { status: "CLAIMED", benefit: { amount: 500, validity: { days: 30 } } }, rawText: "" };
                }
                if (opts.url.includes("/api/v2/quota/usage")) {
                    return { status: 200, data: { addOnQuota: { total: 1500, used: 0, remaining: 1500 } }, rawText: "" };
                }
                return { status: 200, data: { plan_tier_name: "Pro" }, rawText: "" };
            },
        },
        { id: "q-1", credentials: { accessToken: "stale-tok", refreshToken: "old-rt" } },
        "cn",
        "stale-tok",
        async () => ({ credentials: { accessToken: "fresh-access-tok", refreshToken: "rotated-rt-2" } }),
    );
    assert.equal(multiRes.success, true);
    assert.deepEqual(claimedCalls, ["cmp-daily", "cmp-qwen"], "must claim ALL CLAIMABLE CLAIM_BENEFIT campaigns");
    assert.equal(multiRes.rewardSummary, "+600 credits");
    assert.equal(multiRes.updatedCredentials.refreshToken, "rotated-rt-2", "must return rotated credentials to persist");
    assert.equal(multiRes.quotaUpdate.remainCredits, 1500, "must attach fresh quotaUpdate after claim");

    // 4. VIEW_DETAILS-only response surfaces actual promo titles, attaches live quotaUpdate, and remains non-fatal
    const promoOnlyRes = await claimQoderDailyCheckin(
        {
            async requestJson(_acc, opts) {
                if (opts.url.includes("/me/campaigns?forceRefresh=true")) {
                    return {
                        status: 200,
                        data: {
                            campaigns: [
                                { campaignId: "p1", actionType: "VIEW_DETAILS", claimStatus: "CLAIMABLE", placements: [{ type: "POPUP", content: { zh: { title: "领200 Flova创作积分" } } }] },
                                { campaignId: "p2", actionType: "VIEW_DETAILS", claimStatus: "CLAIMABLE", placements: [{ type: "POPUP", content: { zh: { title: "首次订阅福利" } } }] },
                            ],
                        },
                        rawText: "",
                    };
                }
                if (opts.url.includes("/api/v2/user/plan")) return { status: 200, data: { plan_tier_name: "Free" }, rawText: "" };
                if (opts.url.includes("/api/v2/quota/usage")) return { status: 200, data: { addOnQuota: { total: 900, used: 0, remaining: 900 } }, rawText: "" };
                return { status: 200, data: {}, rawText: "" };
            },
        },
        { id: "q-2", credentials: { accessToken: "ok-tok" } },
        "cn",
        "ok-tok",
    );
    assert.equal(promoOnlyRes.success, false);
    assert.match(promoOnlyRes.message, /领200 Flova创作积分/);
    assert.match(promoOnlyRes.message, /首次订阅福利/);
    assert.equal(promoOnlyRes.quotaUpdate.remainCredits, 900);
    assert.equal(isNonFatalActivityMessage(promoOnlyRes.message), true, "no-campaign Qoder message must stay non-fatal");
});

test("59. Regression: WorkBuddy CN & Intl remote login start (no edition ReferenceError) & direct JSON/token import", async () => {
    const { RemoteLoginManager } = await import("../dist/core/auth/remote-login-manager.js");
    const calls = [];
    const created = [];
    const mockTransport = {
        async requestWithExplicitProxy(_proxyMode, _proxy, req) {
            calls.push(req);
            if (String(req.url).includes("/v2/plugin/auth/state")) {
                const isIntl = String(req.url).includes("workbuddy.ai");
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            state: isIntl ? "st-intl-1" : "st-cn-1",
                            authUrl: isIntl
                                ? "https://www.workbuddy.ai/login?platform=workbuddy-ai&state=st-intl-1"
                                : "https://www.workbuddy.cn/login?platform=workbuddy&state=st-cn-1",
                        },
                    },
                    rawText: "{}",
                };
            }
            return { status: 200, data: { code: 11217, msg: "login ing..." }, rawText: "{}" };
        },
    };
    const mockProxyRepo = { getById: () => null, listByChannel: () => [] };
    const mockAccountRepo = {
        listByChannel: () => [],
        create: (ch, payload) => {
            const acc = { id: ch + "-test-1", channelId: ch, ...payload };
            created.push(acc);
            return acc;
        },
        update: (ch, id, payload) => ({ id, channelId: ch, ...payload }),
    };
    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);

    // 1. Both CN & Intl start() must succeed without ReferenceError: edition is not defined
    const cnSess = await mgr.start({ channelId: "workbuddy-cn", proxyMode: "direct", useCloudBrowser: false });
    assert.equal(cnSess.status, "pending");
    assert.equal(cnSess.mode, "poll");
    assert.match(cnSess.authUrl, /^https:\/\/www\.workbuddy\.cn\/login\?platform=workbuddy/);
    assert.doesNotMatch(cnSess.hint, /OneID/);
    mgr.cancel(cnSess.loginId);

    const intlSess = await mgr.start({ channelId: "workbuddy-intl", proxyMode: "direct", useCloudBrowser: false });
    assert.equal(intlSess.status, "pending");
    assert.equal(intlSess.mode, "poll");
    assert.match(intlSess.authUrl, /^https:\/\/www\.workbuddy\.ai\/login\?platform=workbuddy-ai/);
    assert.match(intlSess.hint, /OneID/);
    mgr.cancel(intlSess.loginId);

    const stateCalls = calls.filter((c) => String(c.url).includes("/v2/plugin/auth/state"));
    assert.equal(stateCalls.length, 2);
    assert.equal(stateCalls[0].headers["X-Domain"], "copilot.tencent.com");
    assert.equal(stateCalls[1].headers["X-Domain"], "www.workbuddy.ai");
    assert.match(stateCalls[0].headers["X-Product-Version"], /^\d+\.\d+\.\d+$/);
    assert.match(stateCalls[1].headers["X-Product-Version"], /^\d+\.\d+\.\d+$/);

    // 2. Direct token mode supports pasted JSON credentials & rejects JSON missing accessToken
    const jsonRes = await mgr.start({
        channelId: "workbuddy-cn",
        mode: "token",
        proxyMode: "direct",
        accessToken: JSON.stringify({
            accessToken: "Bearer wb-tok-123",
            refreshToken: "wb-rt-456",
            uid: "u-999",
            enterpriseId: "ent-1",
            nickname: "测试小熊",
        }),
    });
    assert.equal(jsonRes.status, "completed");
    assert.equal(jsonRes.account.name, "测试小熊");
    assert.equal(jsonRes.account.credentials.accessToken, "wb-tok-123");
    assert.equal(jsonRes.account.credentials.refreshToken, "wb-rt-456");
    assert.equal(jsonRes.account.credentials.uid, "u-999");
    assert.equal(jsonRes.account.credentials.enterpriseId, "ent-1");

    await assert.rejects(
        () => mgr.start({ channelId: "workbuddy-intl", mode: "token", proxyMode: "direct", accessToken: JSON.stringify({ uid: "only-uid" }) }),
        /accessToken/,
    );
});

test('Regression: every channel pod exposes array meta.activities/defaultModels (反代专区 grid must never crash on a malformed pod)', async () => {
    const { createChannelRegistry } = await import('../dist/channels/registry.js');
    const reg = createChannelRegistry({});
    for (const [id, pod] of Object.entries(reg)) {
        assert.ok(pod.meta, `${id} missing meta`);
        assert.ok(Array.isArray(pod.meta.activities), `${id}.meta.activities must be an array`);
        assert.ok(Array.isArray(pod.meta.defaultModels), `${id}.meta.defaultModels must be an array`);
    }
});

test('66. E2E Multi-Channel 429/402 Fast-Cascade & Custom-API Pool Saturation Failover', async () => {
    const calls = [];
    const okJson = (tag) => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: { id: 'chatcmpl-ok', object: 'chat.completion', model: 'glm-5.4', choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        rawText: JSON.stringify({ id: 'chatcmpl-ok', choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }] }),
    });
    const okSse = (tag) => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: (async function* () {
            yield `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: tag } }] })}\n\n`;
            yield `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`;
            yield 'data: [DONE]\n\n';
        })(),
    });
    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(acc) {
            calls.push({ ch: acc.channelId, acc: acc.name });
            if (acc.channelId === 'workbuddy-intl') {
                const body = { message: '积分不足,请充值' };
                return { status: 402, headers: {}, data: body, rawText: JSON.stringify(body) };
            }
            if (acc.channelId === 'custom-api') {
                const body = { type: 'error', error: { type: 'rate_limit_error', message: 'resource pool instance tpm exhausted' } };
                return { status: 429, headers: {}, data: body, rawText: JSON.stringify(body) };
            }
            return okJson(`ok-${acc.channelId}`);
        },
        async requestStream(acc) {
            calls.push({ ch: acc.channelId, acc: acc.name });
            if (acc.channelId === 'workbuddy-intl') {
                return {
                    status: 402,
                    headers: {},
                    rawErrorText: JSON.stringify({ message: '积分不足,请充值' }),
                    stream: (async function* () {})(),
                };
            }
            if (acc.channelId === 'custom-api') {
                return {
                    status: 429,
                    headers: {},
                    rawErrorText: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'resource pool instance tpm exhausted' } }),
                    stream: (async function* () {})(),
                };
            }
            return okSse(`ok-stream-${acc.channelId}`);
        },
    };
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        // Scenario A: 4 exhausted workbuddy-intl accounts (402) + 1 healthy raccoon account -> must cascade after 2 failures instead of burning all 4!
        await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/models', payload: { modelId: 'glm-5.3', upstreamId: 'glm-5.3', displayName: 'GLM-5.3', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/raccoon/models', payload: { modelId: 'sn-glm-5-3', upstreamId: 'sn-glm-5-3', displayName: 'GLM-5.3', enabled: true } });
        for (let i = 1; i <= 4; i++) {
            await app.inject({
                method: 'POST',
                url: '/api/channels/workbuddy-intl/accounts',
                payload: { name: `wb-intl-${i}`, enabled: true, proxyMode: 'direct', credentials: { accessToken: `tok-cn-${i}` } },
            });
        }
        await app.inject({
            method: 'POST',
            url: '/api/channels/raccoon/accounts',
            payload: { name: 'rac-ok-1', enabled: true, proxyMode: 'direct', credentials: { accessToken: 'tok-intl-1' } },
        });
        const routeARes = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.4-cascade',
                displayName: 'GLM-5.4 Cascade Test',
                strategy: 'channel-then-expiry',
                stickyTtlSec: 0,
                queueTimeoutMs: 3000,
                enabled: true,
                targets: [
                    { channelId: 'workbuddy-intl', upstreamModel: 'glm-5.3', priority: 1, weight: 1, enabled: true },
                    { channelId: 'raccoon', upstreamModel: 'sn-glm-5-3', priority: 2, weight: 1, enabled: true },
                ],
            },
        });
        assert.equal(routeARes.statusCode, 200, `Route A create failed: ${routeARes.body}`);
        const resA = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'glm-5.4-cascade', messages: [{ role: 'user', content: 'hi' }], stream: false },
        });
        assert.equal(resA.statusCode, 200, `Expected cascade to raccoon 200, got ${resA.statusCode}: ${resA.body}`);
        assert.equal(resA.headers['x-cph-channel'], 'raccoon');
        const cnTries = calls.filter((c) => c.ch === 'workbuddy-intl').length;
        assert.equal(cnTries, 2, `Expected fast cascade after 2 workbuddy-intl 402s, got ${cnTries}`);

        // Scenario B: custom-api with 4 keys hits pool-wide TPM exhaustion -> must fail over to workbuddy-cn on attempt 2 (NOT burn all 4 keys!)
        calls.length = 0;
        const capiAdd = await app.inject({
            method: 'POST',
            url: '/api/channels/custom-api/accounts',
            payload: {
                name: 'pool-4keys',
                enabled: true,
                proxyMode: 'direct',
                credentials: { baseUrl: 'https://token.example.com/v1', apiKey: 'sk-1,sk-2,sk-3,sk-4', upstreamProtocol: 'anthropic-messages' },
            },
        });
        const capiId = capiAdd.json().account.id;
        await app.inject({
            method: 'POST',
            url: '/api/channels/workbuddy-cn/accounts',
            payload: { name: 'wb-fallback', enabled: true, proxyMode: 'direct', credentials: { accessToken: 'wb-tok-1' } },
        });
        const routeBRes = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'ds-pool-cascade',
                displayName: 'DeepSeek Pool Cascade Test',
                strategy: 'channel-then-expiry',
                stickyTtlSec: 0,
                queueTimeoutMs: 3000,
                enabled: true,
                targets: [
                    { channelId: 'custom-api', accountId: capiId, upstreamModel: 'deepseek-flash', priority: 1, weight: 1, enabled: true },
                    { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, weight: 1, enabled: true },
                ],
            },
        });
        assert.equal(routeBRes.statusCode, 200, `Route B create failed: ${routeBRes.body}`);
        const resB = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'ds-pool-cascade', messages: [{ role: 'user', content: 'hi' }], stream: false },
        });
        assert.equal(resB.statusCode, 200, `Expected pool-saturation failover to workbuddy-cn 200, got ${resB.statusCode}: ${resB.body}`);
        assert.equal(resB.headers['x-cph-channel'], 'workbuddy-cn');
        const capiTries = calls.filter((c) => c.ch === 'custom-api').length;
        assert.equal(capiTries, 1, `Pool-wide TPM saturation must cascade immediately after 1 custom-api attempt (not burn all 4 keys), got ${capiTries}`);
    } finally {
        await app.close();
    }
});

test("67. 2026-12-13b: GitHub Online Hot-Update Engine, APIs, Mode Classifier, Rollback Guards & Settings UI", async () => {
    const { parseGitHubRepoFromUrl, classifyUpdateMode, manifestsDifferBeyondVersion, stripSensitiveEnv } = await import("../dist/core/system/update-manager.js");

    // 1. GitHub URL parser handles HTTPS, SSH, custom SSH aliases, and invalid URLs
    assert.equal(parseGitHubRepoFromUrl("https://github.com/ooks37/channel-proxy-hub.git"), "ooks37/channel-proxy-hub");
    assert.equal(parseGitHubRepoFromUrl("https://github.com/ooks37/channel-proxy-hub"), "ooks37/channel-proxy-hub");
    assert.equal(parseGitHubRepoFromUrl("git@github.com:ooks37/channel-proxy-hub.git"), "ooks37/channel-proxy-hub");
    assert.equal(parseGitHubRepoFromUrl("git@github-cph:ooks37/channel-proxy-hub.git"), "ooks37/channel-proxy-hub");
    assert.equal(parseGitHubRepoFromUrl(""), null);
    assert.equal(parseGitHubRepoFromUrl("https://example.com/foo/bar"), null);

    // 2. Smart hot-update mode classifier distinguishes zero-restart frontend/docs, backend hot-restart, and full-deps
    assert.equal(classifyUpdateMode([]), "up-to-date");
    assert.equal(classifyUpdateMode(["dist/web/index.html", "dist/web/assets/cph-pro-views.js", "README.md", "CHANGELOG.md"]), "frontend-only");
    assert.equal(classifyUpdateMode(["web/overlays/cph-pro-views.js", "docs/guide.md"]), "frontend-only");
    assert.equal(classifyUpdateMode(["src/app.js", "dist/app.js", "dist/web/index.html"]), "backend-hot-restart");
    assert.equal(classifyUpdateMode(["package.json", "src/app.js"]), "full-deps");
    assert.equal(classifyUpdateMode(["package-lock.json"]), "full-deps");
    // Version-only manifest bump must not force npm ci; real dependency / lock changes still do
    const pkgA = JSON.stringify({ name: "x", version: "1.0.0", dependencies: { a: "^1.0.0" } }, null, 2);
    const pkgB = JSON.stringify({ name: "x", version: "1.0.1", dependencies: { a: "^1.0.0" } }, null, 2);
    const pkgC = JSON.stringify({ name: "x", version: "1.0.1", dependencies: { a: "^1.1.0" } }, null, 2);
    const lockA = JSON.stringify({ name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" }, "node_modules/a": { version: "1.0.0" } } });
    const lockB = JSON.stringify({ name: "x", version: "1.0.1", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.1" }, "node_modules/a": { version: "1.0.0" } } });
    const lockC = JSON.stringify({ name: "x", version: "1.0.1", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.1" }, "node_modules/a": { version: "1.1.0" } } });
    assert.equal(manifestsDifferBeyondVersion({ pkg: [pkgA, pkgB], lock: [lockA, lockB] }), false, "version-only bump must not be full-deps");
    assert.equal(manifestsDifferBeyondVersion({ pkg: [pkgA, pkgC], lock: [lockA, lockB] }), true, "dependency range change must be full-deps");
    assert.equal(manifestsDifferBeyondVersion({ pkg: [pkgA, pkgB], lock: [lockA, lockC] }), true, "locked version change must be full-deps");
    const stripped = stripSensitiveEnv({ PATH: "/bin", ["ADMIN_" + "PASS" + "WORD"]: "x", GLOBAL_GATEWAY_KEY: "y", REQUIRE_CHANNEL_API_KEY: "1" });
    assert.deepEqual(stripped, { PATH: "/bin" }, "child env must not carry hub secrets");
    {
        // Restart budget is activity-based and longer when the watchdog may have to run npm ci
        const { computeRestartBudget, SystemUpdateManager: SUM } = await import("../dist/core/system/update-manager.js");
        assert.equal(computeRestartBudget({ startedAt: 1000 }).budgetMs, 150_000);
        assert.equal(computeRestartBudget({ startedAt: 1000, restoreDepsOnRollback: true }).budgetMs, 540_000);
        assert.equal(computeRestartBudget({ startedAt: 1000, steps: [{ at: 5000 }], updatedAt: 3000 }).lastActivityAt, 5000);
        // A 'restarting' job is released once the watchdog has written a final state; history gets the outcome
        const fsM = await import("node:fs");
        const osM = await import("node:os");
        const pathM = await import("node:path");
        const { createDatabase: mkDb } = await import("../dist/db/index.js");
        const tmpRoot = fsM.mkdtempSync(pathM.join(osM.tmpdir(), "cph-upd-guard-"));
        const gdb = mkDb(":memory:");
        try {
            const um = new SUM({ db: gdb, dbPath: ":memory:", rootDir: tmpRoot });
            const job = { id: "upd-guard1", action: "update", pid: process.pid, status: "restarting", restarted: true, startedAt: Date.now(), steps: [] };
            um.activeJob = job;
            um._recordHistory({ id: job.id, action: "update", fromSha: "a".repeat(40), toSha: "b".repeat(40), at: Date.now() });
            // Simulate the watchdog writing its final state (the manager skips its own state IO for :memory: DBs)
            const stPath = pathM.join(tmpRoot, "data", "update-state.json");
            fsM.mkdirSync(pathM.dirname(stPath), { recursive: true });
            fsM.writeFileSync(stPath, JSON.stringify({ ...job, status: "failed", error: "boom", completedAt: Date.now() }));
            await um.getStatus();
            assert.equal(um.activeJob, null, "final watchdog state must release the job lock in the old process");
            assert.equal(um.getHistory()[0].outcome, "failed", "history entry must carry the real restart outcome");
            // No final state and still running past the budget: guard releases it too
            const job2 = { id: "upd-guard2", action: "update", pid: process.pid, status: "restarting", restarted: true, startedAt: Date.now(), steps: [] };
            um.activeJob = job2;
            um._writePersistedState(job2);
            assert.equal(um._releaseStuckRestart(job2, um._readPersistedState()), true);
            assert.equal(um.activeJob, null);
            assert.equal(job2.status, "failed");
        }
        finally {
            gdb.close?.();
            fsM.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }

    // 3. Admin API routes: status, config validation & persistence, rollback guards
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const stRes = await app.inject({ method: "GET", url: "/api/system/update/status" });
        assert.equal(stRes.statusCode, 200);
        const st = stRes.json();
        assert.equal(st.ok, true);
        assert.equal(typeof st.pm2Managed, "boolean");
        assert.equal(typeof st.inFlightCount, "number");
        assert.ok(st.config && st.config.repo && st.config.branch);
        assert.ok(st.local && typeof st.local.gitAvailable === "boolean");
        const healthRes = await app.inject({ method: "GET", url: "/health" });
        assert.equal(healthRes.statusCode, 200);
        assert.match(APP_PKG_VERSION, /^\d+\.\d+\.\d+$/, "package.json version must be clean SemVer X.Y.Z");
        assert.equal(healthRes.json().version, APP_PKG_VERSION, "/health must expose SemVer version");
        assert.equal(st.pkgVersion, APP_PKG_VERSION);
        assert.equal(st.webBundleVersion, APP_PKG_VERSION);
        assert.ok(Array.isArray(st.recentCommits));

        // Reject invalid repo / branch / drain seconds / unknown proxy
        const badRepo = await app.inject({ method: "PATCH", url: "/api/system/update/config", payload: { repo: "not-a-repo" } });
        assert.equal(badRepo.statusCode, 400);
        const badBranch = await app.inject({ method: "PATCH", url: "/api/system/update/config", payload: { branch: "main..evil" } });
        assert.equal(badBranch.statusCode, 400);
        const badDrain = await app.inject({ method: "PATCH", url: "/api/system/update/config", payload: { autoDrainSec: 999 } });
        assert.equal(badDrain.statusCode, 400);
        const badProxy = await app.inject({ method: "PATCH", url: "/api/system/update/config", payload: { proxyId: "px-nonexistent" } });
        assert.equal(badProxy.statusCode, 400);

        // Persist valid config updates (including autoCheckIntervalMin & notifyWebhook)
        const badAutoInt = await app.inject({ method: "PATCH", url: "/api/system/update/config", payload: { autoCheckIntervalMin: 99 } });
        assert.equal(badAutoInt.statusCode, 400);
        const goodCfg = await app.inject({
            method: "PATCH",
            url: "/api/system/update/config",
            payload: { repo: "ooks37/channel-proxy-hub", branch: "main", autoDrainSec: 20, runSmokeTest: true, proxyId: null, autoCheckIntervalMin: 120, notifyWebhook: false },
        });
        assert.equal(goodCfg.statusCode, 200);
        assert.equal(goodCfg.json().config.autoDrainSec, 20);
        assert.equal(goodCfg.json().config.runSmokeTest, true);
        assert.equal(goodCfg.json().config.autoCheckIntervalMin, 120);
        assert.equal(goodCfg.json().config.notifyWebhook, false);

        const logsRes = await app.inject({ method: "GET", url: "/api/system/update/logs" });
        assert.equal(logsRes.statusCode, 200);
        assert.equal(logsRes.json().ok, true);
        assert.equal(typeof logsRes.json().log, "string");

        const stAfter = await app.inject({ method: "GET", url: "/api/system/update/status" });
        assert.equal(stAfter.json().config.autoDrainSec, 20);
        assert.equal(stAfter.json().config.runSmokeTest, true);

        // Rollback rejects missing / nonexistent SHA safely without touching git
        const rbEmpty = await app.inject({ method: "POST", url: "/api/system/update/rollback", payload: {} });
        assert.equal(rbEmpty.statusCode, 400);
        const rbBad = await app.inject({ method: "POST", url: "/api/system/update/rollback", payload: { targetSha: "deadbeef1234567890" } });
        assert.ok(rbBad.statusCode === 404 || rbBad.statusCode === 400);
    } finally {
        await app.close();
    }

    // 4. Watchdog script & System Settings UI panel markers
    const watchdogPath = new URL("../scripts/update-restart-watchdog.mjs", import.meta.url);
    assert.ok(fs.existsSync(watchdogPath), "missing scripts/update-restart-watchdog.mjs");
    const watchdogSrc = fs.readFileSync(watchdogPath, "utf8");
    assert.ok(watchdogSrc.includes("waitForHealth") && watchdogSrc.includes("auto_rollback") && watchdogSrc.includes("pm2"));

    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fs.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "dist/web/assets/cph-pro-views.js and web/overlays/cph-pro-views.js must stay identical");
    for (const marker of [
        "/api/system/update/status",
        "/api/system/update/check",
        "/api/system/update/apply",
        "/api/system/update/rollback",
        "/api/system/update/config",
        "/api/system/update/preflight",
        "/api/system/update/logs",
        "一键免重启热更新",
        "刷新加载新界面",
    ]) {
        assert.ok(proJs.includes(marker), "SettingsUpdatePanel missing marker: " + marker);
    }
});

test("68. 2026-12-13c: Deep Audit E2E — Security Validation, Proxy Redaction/Bypass, Real Git Zero-Restart & Broken-Commit/Watchdog Auto-Rollback, Dedicated Update Tab", async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync, spawnSync } = await import("node:child_process");
    const {
        SystemUpdateManager,
        isValidGitHubRepo,
        isValidGitBranch,
        redactSensitiveText,
        categorizeChangedFile,
    } = await import("../dist/core/system/update-manager.js");
    assert.equal(categorizeChangedFile("dist/web/index.html"), "frontend");
    assert.equal(categorizeChangedFile("src/channels/zcode/index.js"), "channel");
    assert.equal(categorizeChangedFile("src/core/router/global-smart-router.js"), "backend");
    assert.equal(categorizeChangedFile("package.json"), "deps");
    assert.equal(categorizeChangedFile("README.md"), "docs");
    const { StatsRepo } = await import("../dist/db/repos/stats-repo.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. Strict repo/branch validation & proxy secret redaction
    assert.equal(isValidGitHubRepo("ooks37/channel-proxy-hub"), true);
    assert.equal(isValidGitHubRepo("../.."), false);
    assert.equal(isValidGitHubRepo("foo/.."), false);
    assert.equal(isValidGitHubRepo("-bad/repo"), false);
    assert.equal(isValidGitHubRepo("owner/.hidden"), false);
    assert.equal(isValidGitHubRepo("a/b/c"), false);
    assert.equal(isValidGitBranch("main"), true);
    assert.equal(isValidGitBranch("release/v2.0"), true);
    assert.equal(isValidGitBranch("main..evil"), false);
    assert.equal(isValidGitBranch("feat@{1}"), false);
    assert.equal(isValidGitBranch("bad.lock"), false);
    assert.equal(isValidGitBranch("/leading"), false);
    assert.equal(isValidGitBranch("-dash"), false);
    assert.equal(
        redactSensitiveText("fatal: unable to access socks5h://alice:s3cr3tPass@1.2.3.4:1080/ with " + "ghp_" + "1234567890abcdef123456"),
        "fatal: unable to access socks5h://***@1.2.3.4:1080/ with gh*_***"
    );

    // 2. Proxy env bypasses global git insteadOf & converts socks5h -> socks5 for npm
    const mockProxyRepo = {
        getById(id) {
            return id === "px-1" ? { id: "px-1", url: "socks5h://u1:p1@9.8.7.6:1080" } : null;
        },
    };
    const helperMgr = new SystemUpdateManager({ db: null, dbPath: ":memory:", rootDir: process.cwd(), proxyRepo: mockProxyRepo });
    const gitPxEnv = helperMgr._buildProxyEnvForGit("px-1");
    assert.equal(gitPxEnv.HTTPS_PROXY, "socks5h://u1:p1@9.8.7.6:1080");
    assert.equal(gitPxEnv.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(gitPxEnv.GIT_CONFIG_GLOBAL, "/dev/null");
    const npmPxEnv = helperMgr._buildProxyEnvForNpm("px-1");
    assert.equal(npmPxEnv.HTTPS_PROXY, "socks5://u1:p1@9.8.7.6:1080");

    // 3. Dedicated Update tab & full-width SettingsSystemOpsPanel markers
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('"guardrails","system","oss","update"'), "SystemSettingsView missing oss/update tabs in _SET_TABS");
    assert.ok(mainJs.includes("SettingsUpdatePanel:_pro.create_SettingsUpdatePanel()"), "index bundle missing SettingsUpdatePanel wiring");
    assert.ok(mainJs.includes('_subPill("update","在线更新"') || mainJs.includes('yt("span",null,"在线更新")'), "tabs-bar missing 在线更新 tab");
    assert.ok(proJs.includes("export function create_SettingsUpdatePanel()"), "cph-pro-views missing create_SettingsUpdatePanel");
    assert.ok(proJs.includes("'grid-column': '1 / -1'"), "SettingsSystemOpsPanel missing full-width grid-column");
    assert.ok(proJs.includes("reloadWithFreshAssets") && proJs.includes("检测到新版前端界面已热生效") && proJs.includes("版本历史与快照回退") && proJs.includes("modal-mask") && proJs.includes("看门狗原始日志") && proJs.includes("kpi-grid") && proJs.includes("progress-track"), "SettingsUpdatePanel missing Update Center UI upgrades");
    assert.ok(mainJs.includes("cph:update-badge") && mainJs.includes("updateAheadCount"), "SystemSettingsView missing live update tab badge");
    assert.ok(mainJs.indexOf("旧版 accounts.json 自动分舱导入") < mainJs.indexOf("SettingsSystemOpsPanel"), "#settings/system must place legacy import card before full-width SettingsSystemOpsPanel for 2-col symmetry");

    // 4. Isolated Real-Git E2E: frontend zero-restart, broken .mjs auto-rollback, diverged guard, explicit rollback, and real watchdog rollback
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cph-upd-e2e-"));
    const bareDir = path.join(tmpRoot, "remote.git");
    const authorDir = path.join(tmpRoot, "author");
    const prodDir = path.join(tmpRoot, "prod");
    const gitExec = (cwd, args) =>
        execFileSync("git", args, {
            cwd,
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Audit Bot",
                GIT_AUTHOR_EMAIL: "audit@example.com",
                GIT_COMMITTER_NAME: "Audit Bot",
                GIT_COMMITTER_EMAIL: "audit@example.com",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
            },
            encoding: "utf8",
            stdio: "pipe",
        }).trim();
    const waitJobDone = async (mgr, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const st = mgr.getStatus();
            if (!st.activeJob && st.lastJob && st.lastJob.status !== "running") return st.lastJob;
            await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error("Timed out waiting for update job");
    };

    try {
        fs.mkdirSync(bareDir, { recursive: true });
        fs.mkdirSync(authorDir, { recursive: true });
        gitExec(bareDir, ["init", "--bare", "-b", "main"]);
        gitExec(authorDir, ["init", "-b", "main"]);
        gitExec(authorDir, ["remote", "add", "origin", bareDir]);

        // Initial commit v1
        fs.mkdirSync(path.join(authorDir, "dist", "web"), { recursive: true });
        fs.mkdirSync(path.join(authorDir, "scripts"), { recursive: true });
        fs.writeFileSync(path.join(authorDir, "package.json"), JSON.stringify({ name: "e2e-app", version: "1.0.0" }));
        fs.writeFileSync(path.join(authorDir, "dist", "web", "index.html"), "<html>v1</html>");
        fs.writeFileSync(path.join(authorDir, "scripts", "helper.mjs"), "export const ver = 1;\n");
        fs.writeFileSync(path.join(authorDir, "scripts", "update-restart-watchdog.mjs"), "// watchdog stub\n");
        gitExec(authorDir, ["add", "."]);
        gitExec(authorDir, ["commit", "-m", "v1 initial"]);
        gitExec(authorDir, ["push", "-u", "origin", "main"]);
        const v1Sha = gitExec(authorDir, ["rev-parse", "HEAD"]);

        // Clone into prodDir with real file-backed SQLite db to exercise backups + update-state.json
        gitExec(tmpRoot, ["clone", "--branch", "main", bareDir, prodDir]);
        const prodDbPath = path.join(prodDir, "data", "hub.db");
        fs.mkdirSync(path.dirname(prodDbPath), { recursive: true });
        const prodDb = createDatabase(prodDbPath);
        const prodStatsRepo = new StatsRepo(prodDb);
        const mgr = new SystemUpdateManager({ db: prodDb, dbPath: prodDbPath, rootDir: prodDir });
        mgr._gitEnv = { ...mgr._gitEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

        try {
            // Scenario A: Frontend-only commit -> TRUE zero-restart hot update
            fs.writeFileSync(path.join(authorDir, "dist", "web", "index.html"), "<html>v2-hot</html>");
            gitExec(authorDir, ["add", "dist/web/index.html"]);
            gitExec(authorDir, ["commit", "-m", "v2 frontend only"]);
            gitExec(authorDir, ["push", "origin", "main"]);
            const v2Sha = gitExec(authorDir, ["rev-parse", "HEAD"]);

            const chkA = await mgr.checkForUpdates();
            assert.equal(chkA.source, "git");
            assert.equal(chkA.hasUpdate, true);
            assert.equal(chkA.aheadCount, 1);
            assert.equal(chkA.diverged, false);
            assert.equal(chkA.updateMode, "frontend-only");
            assert.equal(chkA.categoryCounts.frontend, 1);
            assert.ok(Array.isArray(chkA.changedFileStats) && chkA.changedFileStats.length === 1);
            assert.ok(chkA.totalAdditions >= 1);

            const pfRes = await mgr.runPreflight();
            assert.equal(pfRes.ok, true, `Preflight failed: ${JSON.stringify(pfRes)}`);
            assert.ok(pfRes.checks.some((c) => c.id === "network" && c.status === "ok"));

            mgr.startUpdate({ targetSha: v2Sha });
            const jobA = await waitJobDone(mgr);
            assert.equal(jobA.status, "succeeded", `Scenario A failed: ${jobA.error}`);
            assert.equal(jobA.restarted, false);
            assert.equal(jobA.reloadWebSuggested, true);
            assert.ok(jobA.backupFile && jobA.backupFile.startsWith("hub-pre-update-"));
            assert.equal(fs.readFileSync(path.join(prodDir, "dist", "web", "index.html"), "utf8"), "<html>v2-hot</html>");
            assert.equal(mgr.getLocalGitInfo().commitSha, v2Sha);
            // Verify pre-update backup shows up in StatsRepo.listHotBackups
            const baks = prodStatsRepo.listHotBackups(path.join(prodDir, "data", "backups"));
            assert.ok(baks.some((b) => b.fileName === jobA.backupFile), "pre-update backup must appear in listHotBackups");

            // Scenario B: Broken .mjs backend commit -> pre-restart syntax check catches it and AUTO-ROLLS BACK cleanly!
            fs.writeFileSync(path.join(authorDir, "scripts", "broken.mjs"), "export const oops = {{{;\n");
            gitExec(authorDir, ["add", "scripts/broken.mjs"]);
            gitExec(authorDir, ["commit", "-m", "v3 broken mjs"]);
            gitExec(authorDir, ["push", "origin", "main"]);
            const v3BadSha = gitExec(authorDir, ["rev-parse", "HEAD"]);

            const chkB = await mgr.checkForUpdates();
            assert.equal(chkB.hasUpdate, true);
            assert.equal(chkB.updateMode, "backend-hot-restart");
            mgr.startUpdate({ targetSha: v3BadSha, immediate: true });
            const jobB = await waitJobDone(mgr);
            assert.equal(jobB.status, "failed");
            assert.ok(String(jobB.error || "").includes("语法校验失败"), `Expected syntax error, got: ${jobB.error}`);
            assert.equal(mgr.getLocalGitInfo().commitSha, v2Sha, "Failed update must auto-reset worktree back to v2Sha");
            assert.equal(fs.existsSync(path.join(prodDir, "scripts", "broken.mjs")), false, "Broken file must be cleaned up on rollback");

            // Scenario C: Clean v4 backend commit + diverged check + rollback to v1Sha
            fs.rmSync(path.join(authorDir, "scripts", "broken.mjs"), { force: true });
            fs.writeFileSync(path.join(authorDir, "scripts", "helper.mjs"), "export const ver = 4;\n");
            gitExec(authorDir, ["add", "-A"]);
            gitExec(authorDir, ["commit", "-m", "v4 good backend"]);
            gitExec(authorDir, ["push", "origin", "main"]);
            const v4Sha = gitExec(authorDir, ["rev-parse", "HEAD"]);

            mgr.startUpdate({ targetSha: v4Sha, immediate: true, _dryRunNoRestart: true });
            const jobC = await waitJobDone(mgr);
            assert.equal(jobC.status, "succeeded", `Scenario C update failed: ${jobC.error}`);
            assert.equal(mgr.getLocalGitInfo().commitSha, v4Sha);

            // Explicit rollback to v1Sha
            mgr.startRollback({ targetSha: v1Sha, immediate: true, _dryRunNoRestart: true });
            const jobRb = await waitJobDone(mgr);
            assert.equal(jobRb.status, "succeeded", `Scenario C rollback failed: ${jobRb.error}`);
            assert.equal(mgr.getLocalGitInfo().commitSha, v1Sha);

            // Scenario D: Real detached watchdog auto-rollback when new version fails /health!
            // Advance prodDir to v4Sha, then invoke real watchdog pointing at closed port -> must roll back to v1Sha!
            gitExec(prodDir, ["reset", "--hard", v4Sha]);
            assert.equal(mgr.getLocalGitInfo().commitSha, v4Sha);
            const watchdogPath = path.resolve(new URL("../scripts/update-restart-watchdog.mjs", import.meta.url).pathname);
            const wdStateFile = path.join(prodDir, "data", "wd-e2e-state.json");
            fs.writeFileSync(wdStateFile, JSON.stringify({ id: "wd-test", status: "restarting", steps: [] }));
            const wdRes = spawnSync(
                process.execPath,
                [
                    watchdogPath,
                    "--cwd", prodDir,
                    "--prev-sha", v1Sha,
                    "--target-sha", v4Sha,
                    "--port", "39871",
                    "--host", "127.0.0.1",
                    "--parent-pid", "0",
                    "--state-file", wdStateFile,
                    "--rollback", "false",
                    "--health-timeout-ms", "3000",
                ],
                { cwd: prodDir, encoding: "utf8", timeout: 15_000 }
            );
            const wdState = JSON.parse(fs.readFileSync(wdStateFile, "utf8"));
            assert.equal(wdState.status, "rolled_back", `Watchdog should auto-rollback on failed /health, got: ${JSON.stringify(wdState)} (stderr: ${wdRes.stderr})`);
            assert.equal(mgr.getLocalGitInfo().commitSha, v1Sha, "Watchdog must reset git HEAD back to prevSha on failed /health");
        } finally {
            prodDb.close();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test("69. 2026-12-13e: Credits & Cost-Effectiveness v2 — 23-Channel Profiles, ZCode 1:1 Rule Immunity, Unit-Separated Pools, Packages, Daily Reward Yield, Server-Side SQLite Overrides & UI Parity", async () => {
    const { CHANNEL_IDS } = await import("../dist/types/channel.js");
    const { CHANNEL_BILLING_PROFILES, computeCreditTokenRatios } = await import("../dist/db/repos/credit-token-ratios.js");
    const { createDatabase } = await import("../dist/db/index.js");
    const { AccountRepo } = await import("../dist/db/repos/account-repo.js");
    const { StatsRepo } = await import("../dist/db/repos/stats-repo.js");

    // 1. Every single channel in CHANNEL_IDS has an explicit billing profile
    for (const cid of CHANNEL_IDS) {
        assert.ok(CHANNEL_BILLING_PROFILES[cid], `Missing CHANNEL_BILLING_PROFILES entry for ${cid}`);
    }
    assert.equal(CHANNEL_BILLING_PROFILES["aws-quick"].billingUnit, "Credits");

    // 2. Database E2E: ZCode 1:1 rule immunity against overnight expired package drop, unit-separated pools, packages, check-in yield, server overrides API
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cph-credits-v2-"));
    const dbFile = path.join(tmpDir, "credits-v2.db");
    try {
        const db = createDatabase(dbFile);
        const accRepo = new AccountRepo(db);
        const statsRepo = new StatsRepo(db);
        const now = Date.now();
        const t0 = now - 7200_000;
        const t1 = now - 3600_000;

        const wbAcc = accRepo.create("workbuddy-cn", {
            name: "wb-v2",
            credentials: { token: "t" },
            remainCredits: 5000,
            nearestExpiryAt: now + 12 * 3600_000,
            quotaDetail: {
                remain: 5000,
                used: 1000,
                total: 6000,
                planName: "Pro",
                expiringRemain: 1200,
                nearestExpiryAt: now + 12 * 3600_000,
                packages: [
                    { name: "临期签到包", remain: 1200, total: 1500, expiresAt: now + 12 * 3600_000 },
                    { name: "月度主力包", remain: 3800, total: 4500, expiresAt: now + 20 * 86400_000 },
                ],
            },
        });
        const zcAcc = accRepo.create("zcode-cn", {
            name: "zc-v2",
            credentials: { token: "t" },
            remainCredits: 150_000_000,
            nearestExpiryAt: now + 10 * 3600_000,
            quotaDetail: {
                remain: 150_000_000,
                used: 50_000_000,
                total: 200_000_000,
                expiringRemain: 150_000_000,
                nearestExpiryAt: now + 10 * 3600_000,
                packages: [{ name: "Token 1:1 月包", remain: 150_000_000, total: 200_000_000, expiresAt: now + 10 * 3600_000 }],
            },
        });
        const msAcc = accRepo.create("modelscope-cn", {
            name: "ms-v2",
            credentials: { token: "t" },
            remainCredits: 900,
            quotaDetail: { remain: 900, total: 1000 },
        });

        // Simulate ZCode massive overnight expired package drop (50M credits drop with only 500K tokens logged) -> MUST still enforce exact 1:1 rule!
        db.prepare("INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)").run("zcode-cn", zcAcc.id, 200_000_000, null, t0);
        db.prepare("INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)").run("zcode-cn", zcAcc.id, 150_000_000, null, t1);
        db.prepare("INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)").run("workbuddy-cn", wbAcc.id, 5200, 800, t0);
        db.prepare("INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)").run("workbuddy-cn", wbAcc.id, 5000, 1000, t1);
        statsRepo.recordRequest({ channelId: "zcode-cn", accountId: zcAcc.id, proxyId: null, model: "glm-5", statusCode: 200, inputTokens: 480_000, outputTokens: 20_000, cachedTokens: 0, latencyMs: 400, createdAt: t0 + 600_000 });
        statsRepo.recordRequest({ channelId: "workbuddy-cn", accountId: wbAcc.id, proxyId: null, model: "deepseek-v4.1-flash", statusCode: 200, inputTokens: 80_000_000, outputTokens: 400_000, cachedTokens: 76_000_000, latencyMs: 400, createdAt: t0 + 600_000 });
        db.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, reward_summary, message, created_at) VALUES (?, ?, ?, 'checkin', '每日签到', 1, '+90 积分', 'ok', ?)").run("workbuddy-cn", wbAcc.id, "wb-v2", now - 3600_000);

        const ratios = computeCreditTokenRatios(db);
        assert.equal(ratios.perChannel["zcode-cn"].tokensPerCredit, 1, "zcode-cn must enforce exact 1:1 rule despite expired-package snapshot drop");
        assert.equal(ratios.perChannel["zcode-cn"].ratioStatus, "rule_exact");
        assert.equal(ratios.perChannel["zcode-cn"].confidence, "exact");
        assert.equal(ratios.perChannel["workbuddy-cn"].rewardStats.credits14d, 90);
        assert.equal(ratios.perChannel["workbuddy-cn"].rewardStats.dailyAvgActive, 90);
        db.close();

        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const ovRes = await app.inject({ method: "GET", url: "/api/global/overview?limit=1" });
            assert.equal(ovRes.statusCode, 200);
            const ovBody = ovRes.json();
            assert.equal(ovBody.overview.creditPoolRemain, 5000, "creditPoolRemain must exclude ZCode 1:1 tokens and free quotas");
            assert.equal(ovBody.overview.tokenPoolRemain, 150_000_000, "tokenPoolRemain must isolate ZCode 1:1 tokens");
            assert.equal(ovBody.overview.freeQuotaRemain, 900, "freeQuotaRemain must isolate ModelScope free calls");
            assert.equal(ovBody.overview.expiringCreditPool24h, 1200, "expiringCreditPool24h must exclude ZCode 1:1 expiring tokens");
            assert.equal(ovBody.overview.expiringTokenPool24h, 150_000_000);
            assert.equal(ovBody.overview.expiringAccountCount24h, 2);
            assert.ok(ovBody.overview.dailyAvgTokens7d > 0);
            const wbRow = ovBody.byAccount.find((a) => a.accountId === wbAcc.id);
            assert.ok(wbRow && Array.isArray(wbRow.packages) && wbRow.packages.length === 2, "byAccount must include sanitized packages[]");
            assert.equal(wbRow.packages[0].name, "临期签到包");
            assert.equal(wbRow.expiring24h, 1200);
            const snapDaily = ovBody.creditHistory.dailySeries;
            assert.ok(snapDaily.length >= 1 && snapDaily[snapDaily.length - 1].creditPoolRemain === 5000 && snapDaily[snapDaily.length - 1].tokenPoolRemain === 150_000_000);

            // Server-side SQLite ratio override & ¥ unit price CRUD
            const badPut = await app.inject({ method: "PUT", url: "/api/global/credit-token-ratios/overrides/workbuddy-cn", payload: { pricePer1KCredits: -5 } });
            assert.equal(badPut.statusCode, 400);

            const putPrice = await app.inject({
                method: "PUT",
                url: "/api/global/credit-token-ratios/overrides/workbuddy-cn",
                payload: { pricePer1KCredits: 1.5, note: "Pro月卡实付" },
            });
            assert.equal(putPrice.statusCode, 200);
            assert.equal(putPrice.json().entry.pricePer1KCredits, 1.5);

            const getRatios = await app.inject({ method: "GET", url: "/api/global/credit-token-ratios" });
            assert.equal(getRatios.statusCode, 200);
            assert.equal(getRatios.json().overrides["workbuddy-cn"].pricePer1KCredits, 1.5);

            const delRes = await app.inject({ method: "DELETE", url: "/api/global/credit-token-ratios/overrides/workbuddy-cn" });
            assert.equal(delRes.statusCode, 200);
            assert.equal(delRes.json().overrides["workbuddy-cn"], undefined);

            // Single-account refresh-quotas filter accepts accountIds cleanly
            const refRes = await app.inject({
                method: "POST",
                url: "/api/global/refresh-quotas",
                payload: { channelIds: ["modelscope-cn"], accountIds: [msAcc.id] },
            });
            assert.equal(refRes.statusCode, 200);
            assert.equal(refRes.json().ok, true);
        } finally {
            await app.close();
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Frontend UI parity & bug-fix markers
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const ratioJs = fs.readFileSync(new URL("../dist/web/assets/cph-ratio-calc.js", import.meta.url), "utf8");
    const ovProJs = fs.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    const ovRatioJs = fs.readFileSync(new URL("../web/overlays/cph-ratio-calc.js", import.meta.url), "utf8");
    assert.equal(proJs, ovProJs, "cph-pro-views.js must stay identical to web/overlays/");
    assert.equal(ratioJs, ovRatioJs, "cph-ratio-calc.js must stay identical to web/overlays/");
    for (const marker of ["data.value?.byAccount", "data.value?.byModel", "data.value?.byApiKey", "page-header-top", "workspace-body", "分专区资产健康矩阵", "纯积分渠道", "Token 1:1 池"]) {
        assert.ok(proJs.includes(marker), `CreditsHubView missing marker: ${marker}`);
    }
    for (const marker of ["同模型跨渠道实时比价雷达", "/api/global/credit-token-ratios/overrides/", "pricePer1KCredits", "日均签到"]) {
        assert.ok(ratioJs.includes(marker), `CreditTokenRatioTab missing marker: ${marker}`);
    }
});

test("70. 2026-12-13f: Global Router Deep Optimization & Universal Per-Account Weights — SWRR Across Global Routes, Smart-Health/Cost-First, Dry-Run Simulator, Optimizer, Content-Blocked Non-Poisoning & UI Parity", async () => {
    const { createDatabase } = await import("../dist/db/index.js");
    const { AccountRepo } = await import("../dist/db/repos/account-repo.js");
    const { ConfigRepo } = await import("../dist/db/repos/config-repo.js");
    const { RouterRepo } = await import("../dist/db/repos/router-repo.js");
    const { ModelRepo } = await import("../dist/db/repos/model-repo.js");
    const { StatsRepo } = await import("../dist/db/repos/stats-repo.js");
    const { CooldownRepo } = await import("../dist/db/repos/cooldown-repo.js");
    const { GlobalSmartRouter } = await import("../dist/core/router/global-smart-router.js");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cph-router-v2-"));
    const dbFile = path.join(tmpDir, "router-v2.db");
    try {
        const db = createDatabase(dbFile);
        const accRepo = new AccountRepo(db);
        const cfgRepo = new ConfigRepo(db);
        const routerRepo = new RouterRepo(db);
        const modelRepo = new ModelRepo(db);
        const statsRepo = new StatsRepo(db);
        const cooldownRepo = new CooldownRepo(db);

        // 1. Per-account weight persisted & honored by BOTH direct channel & global route (channel-then-expiry honors channel loadBalanceStrategy!)
        cfgRepo.update("workbuddy-cn", { loadBalanceStrategy: "weighted-rr", sessionAffinityTtlSec: 0 });
        const wbHeavy = accRepo.create("workbuddy-cn", { name: "wb-heavy", credentials: { token: "a" }, weight: 30, remainCredits: 5000 });
        const wbLight = accRepo.create("workbuddy-cn", { name: "wb-light", credentials: { token: "b" }, weight: 10, remainCredits: 5000 });
        assert.equal(wbHeavy.weight, 30);
        assert.equal(wbLight.weight, 10);

        const caAcc = accRepo.create("qoder-cn", { name: "ca-fast", credentials: { token: "c" }, weight: 10, remainCredits: 4000 });
        const ocAcc = accRepo.create("modelscope-cn", { name: "oc-free", credentials: { apiKey: "k" }, weight: 10 });
        modelRepo.upsert("workbuddy-cn", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "1.0x", maxInputTokens: 300000 } });
        modelRepo.upsert("qoder-cn", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "1.0x", maxInputTokens: 1000000 } });
        modelRepo.upsert("modelscope-cn", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "0x", maxInputTokens: 300000 } });

        routerRepo.upsert({
            unifiedModel: "m-weighted",
            displayName: "Weighted Inner Test",
            strategy: "channel-then-expiry",
            stickyTtlSec: 0,
            queueTimeoutMs: 5000,
            enabled: true,
            targets: [{ channelId: "workbuddy-cn", upstreamModel: "m-test", priority: 1, weight: 1, enabled: true }],
        });

        const gsr = new GlobalSmartRouter({
            getGlobalSettings: () => ({ stickyEnabled: false, shortExpiryDays: 15 }),
            findRoute: (m) => routerRepo.findByModelOrAlias(m),
            findAnyRoute: (m) => routerRepo.findAnyByModelOrAlias(m),
            listChannelAccounts: (cid) => accRepo.listByChannel(cid),
            getChannelConfig: (cid) => cfgRepo.getOrCreate(cid),
            resolveCanonicalModel: (_cid, m) => m,
            resolveModelContextLimit: (cid, m) => Number(modelRepo.findAnyByModelOrAlias(cid, m)?.capabilities?.maxInputTokens || 0) || null,
            resolveModelMultiplier: (cid, m) => (cid === "modelscope-cn" ? 0 : 1),
            getCreditTokenRatios: () => statsRepo.getCreditTokenRatios(),
            cooldownRepo,
        });

        const picks = [];
        for (let i = 0; i < 8; i++) {
            const lease = await gsr.acquireRouteLease("m-weighted", {});
            picks.push(lease.account.name);
            gsr.releaseLease(lease, { success: true, latencyMs: 600, ttftMs: 250 });
        }
        assert.equal(picks.filter((n) => n === "wb-heavy").length, 6, `Expected 6/8 (75%) for weight 30 vs 10, got ${JSON.stringify(picks)}`);
        assert.equal(picks.filter((n) => n === "wb-light").length, 2, `Expected 2/8 (25%) for weight 10 vs 30, got ${JSON.stringify(picks)}`);

        // 2. smart-health: penalizes slow/failing account & picks healthy fast target
        routerRepo.upsert({
            unifiedModel: "m-health",
            displayName: "Health Test",
            strategy: "smart-health",
            stickyTtlSec: 0,
            queueTimeoutMs: 5000,
            enabled: true,
            targets: [
                { channelId: "workbuddy-cn", upstreamModel: "m-test", priority: 1, weight: 1, enabled: true },
                { channelId: "qoder-cn", upstreamModel: "m-test", priority: 2, weight: 1, enabled: true },
            ],
        });
        for (let i = 0; i < 4; i++) {
            gsr.recordAccountHealth(wbHeavy.id, { success: false, rateLimited: true });
            gsr.recordAccountHealth(wbLight.id, { success: false, rateLimited: true });
            gsr.recordAccountHealth(caAcc.id, { success: true, latencyMs: 500, ttftMs: 200 });
        }
        const hLease = await gsr.acquireRouteLease("m-health", {});
        assert.equal(hLease.channelId, "qoder-cn", "smart-health must prefer healthy fast qoder-cn over failing P1 workbuddy-cn");
        gsr.releaseLease(hLease, { success: true, latencyMs: 450, ttftMs: 180 });

        // 3. cost-first: picks free modelscope-cn over paid channels even at lower priority
        routerRepo.upsert({
            unifiedModel: "m-cost",
            displayName: "Cost Test",
            strategy: "cost-first",
            stickyTtlSec: 0,
            queueTimeoutMs: 5000,
            enabled: true,
            targets: [
                { channelId: "workbuddy-cn", upstreamModel: "m-test", priority: 1, weight: 1, maxContextTokens: 300000, enabled: true },
                { channelId: "qoder-cn", upstreamModel: "m-test", priority: 2, weight: 1, maxContextTokens: 1000000, enabled: true },
                { channelId: "modelscope-cn", upstreamModel: "m-test", priority: 3, weight: 1, maxContextTokens: 300000, enabled: true },
            ],
        });
        const cLease = await gsr.acquireRouteLease("m-cost", {});
        assert.equal(cLease.channelId, "modelscope-cn", "cost-first must prefer free modelscope-cn channel");
        gsr.releaseLease(cLease, { success: true, latencyMs: 300, ttftMs: 120 });

        // Seed 24h logs for telemetry + optimizer test
        statsRepo.recordRequest({ channelId: "qoder-cn", accountId: caAcc.id, proxyId: null, model: "m-cost", upstreamModel: "m-test", statusCode: 200, inputTokens: 1000, outputTokens: 100, cachedTokens: 0, latencyMs: 800, ttftMs: 300, outputTps: 180 });
        statsRepo.recordRequest({ channelId: "workbuddy-cn", accountId: wbHeavy.id, proxyId: null, model: "m-cost", upstreamModel: "m-test", statusCode: 429, inputTokens: 0, outputTokens: 0, cachedTokens: 0, latencyMs: 500 });
        db.close();

        // 4. Full App HTTP APIs: account weight CRUD + batch set-weight, enriched /routes telemetry, /simulate (side-effect-free), /optimize
        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const createAcc = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-cn/accounts",
                payload: { name: "wb-api-w", weight: 42, credentials: { accessToken: "tok" } },
            });
            assert.equal(createAcc.statusCode, 200);
            assert.equal(createAcc.json().account.weight, 42);
            const newId = createAcc.json().account.id;

            const patchAcc = await app.inject({
                method: "PATCH",
                url: `/api/channels/workbuddy-cn/accounts/${newId}`,
                payload: { weight: 75 },
            });
            assert.equal(patchAcc.statusCode, 200);
            assert.equal(patchAcc.json().account.weight, 75);

            const batchW = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-cn/accounts/batch",
                payload: { accountIds: [newId], action: "set-weight", weight: 25 },
            });
            assert.equal(batchW.statusCode, 200);
            assert.equal(batchW.json().affected, 1);

            const listAcc = await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" });
            assert.equal(listAcc.statusCode, 200);
            const foundAcc = listAcc.json().accounts.find((a) => a.id === newId);
            assert.equal(foundAcc.weight, 25);
            assert.ok(foundAcc.health && typeof foundAcc.health.recentSuccessRate === "number");

            const routesRes = await app.inject({ method: "GET", url: "/api/global-router/routes" });
            assert.equal(routesRes.statusCode, 200);
            const rBody = routesRes.json();
            assert.ok(rBody.targetTelemetry && rBody.targetTelemetry["qoder-cn::m-test"], "GET /routes must include 24h targetTelemetry");
            assert.ok(rBody.routeStats24h && rBody.routeStats24h["m-cost"], "GET /routes must include 24h routeStats24h");
            const wbPool = rBody.channelPools.find((p) => p.channelId === "workbuddy-cn");
            assert.equal(wbPool.loadBalanceStrategy, "weighted-rr");
            assert.equal(wbPool.hasCustomWeights, true);
            assert.ok(wbPool.totalWeight >= 65);

            const costRoute = rBody.routes.find((r) => r.unifiedModel === "m-cost");
            const simRes = await app.inject({
                method: "POST",
                url: `/api/global-router/routes/${costRoute.id}/simulate`,
                payload: { estimatedInputTokens: 350_000 },
            });
            assert.equal(simRes.statusCode, 200);
            const sim = simRes.json();
            assert.equal(sim.ok, true);
            assert.equal(sim.contextDecision.mode, "overflow-long");
            assert.equal(sim.selected.channelId, "qoder-cn", "350K simulation must overflow past 300K targets to 1M qoder-cn");
            assert.ok(sim.skippedTargets.length >= 2, "300K targets must appear in skippedTargets with context reason");
            assert.equal(Object.keys(rBody.runtime.inFlightByAccount).length, 0, "simulate must be side-effect-free");

            const optRes = await app.inject({
                method: "POST",
                url: `/api/global-router/routes/${costRoute.id}/optimize`,
                payload: { apply: false },
            });
            assert.equal(optRes.statusCode, 200);
            assert.equal(optRes.json().ok, true);
            assert.ok(Array.isArray(optRes.json().plan) && optRes.json().plan.length === 3);
        } finally {
            await app.close();
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. content_blocked non-poisoning guard & Frontend bundle parity
    const gwSrc = fs.readFileSync(new URL("../src/routes/proxy-gateway.js", import.meta.url), "utf8");
    assert.ok(gwSrc.includes("if (!isProxyErr && errKind === 'content_blocked')") && gwSrc.includes("streamErrKind === 'content_blocked'"), "proxy-gateway must never cool down accounts on content_blocked prompt refusals");

    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const rtJs = fs.readFileSync(new URL("../dist/web/assets/cph-router-pro.js", import.meta.url), "utf8");
    const ovRtJs = fs.readFileSync(new URL("../web/overlays/cph-router-pro.js", import.meta.url), "utf8");
    assert.equal(rtJs, ovRtJs, "dist/web/assets/cph-router-pro.js must match web/overlays/cph-router-pro.js");
    assert.ok(mainJs.includes("GlobalRouterView:_pro.create_GlobalRouterView()") && mainJs.includes("_quickEditWeight") && mainJs.includes('ua("set-weight"'));
    assert.ok(proJs.includes("create_GlobalRouterView") && proJs.includes("按账号权重分配 (Weighted-RR)"));
    for (const marker of ["路由决策仿真器", "智能顺位优化建议", "smart-health", "cost-first", "/simulate", "/optimize", "modelOptions: filteredPlaygroundOptions.value.list", "modelId: playgroundModel.value", "'onUpdate:modelId'"]) {
        assert.ok(rtJs.includes(marker), `cph-router-pro.js missing marker: ${marker}`);
    }
    assert.ok(!rtJs.includes("models: playgroundModelOptions.value") && !rtJs.includes("modelValue: playgroundModel.value"), "cph-router-pro.js must pass modelOptions/modelId props to ModelPlayground");
});

test("71. v1.4.0: PhanthyWork (phanthy-work) — Ed25519 Desktop Attestation, 3-Protocol Gateway, OAuth PKCE Login, Gift/Check-in Activities, Billing Profile & UI Parity", async () => {
    const cryptoMod = await import("node:crypto");
    const {
        ensurePhanthyDesktopIdentity,
        derivePhanthyInstallationId,
        buildDeviceBindingPayload,
        signPhanthyDeviceBinding,
        buildDesktopActivityPayload,
        buildSignedDesktopActivityHeaders,
        buildDesktopInferenceProofHeaders,
        evaluateDesktopInferenceToken,
        parsePhanthyCallbackInput,
        sha256Base64Url,
    } = await import("../dist/channels/phanthy-work/crypto.js");
    const {
        createPhanthyWorkChannel,
        resolvePhanthyBaseUrl,
        resolvePhanthyProtocol,
        parsePhanthyWorkSessionInput,
    } = await import("../dist/channels/phanthy-work/index.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { CLIENT_VERSION_DEFAULTS } = await import("../dist/core/disguise/version-sync.js");

    // 1. Cryptographic Ed25519 golden verification (di_ derivation + desktop-device-v1 + v1 + desktop-inference-v2)
    const { identity, credentials: idCreds, changed } = ensurePhanthyDesktopIdentity({});
    assert.equal(changed, true);
    assert.ok(identity.installationId.startsWith("di_"), "installationId must start with di_");
    const spkiBuf = Buffer.from(identity.publicKey, "base64url");
    assert.equal(spkiBuf.length, 44, "Ed25519 SPKI DER must be 44 bytes");
    const expectedDi = `di_${cryptoMod.createHash("sha256").update(spkiBuf.subarray(12)).digest("base64url")}`;
    assert.equal(identity.installationId, expectedDi);
    assert.equal(derivePhanthyInstallationId(identity.publicKey), expectedDi);

    // Verify desktop-device-v1 signature with devicePublicKey
    const ts = "1797150000000";
    const nonce = "test_nonce_123456";
    const devSig = signPhanthyDeviceBinding({
        accountScope: "acc-uuid-001",
        installationId: identity.installationId,
        publicKey: identity.publicKey,
        inferencePublicKey: identity.inferencePublicKey,
        timestampMs: ts,
        nonce,
        devicePrivateKeyPem: identity.devicePrivateKeyPem,
    });
    const devPayload = buildDeviceBindingPayload({
        accountScope: "acc-uuid-001",
        installationId: identity.installationId,
        publicKey: identity.publicKey,
        inferencePublicKey: identity.inferencePublicKey,
        timestampMs: ts,
        nonce,
    });
    const devPubObj = cryptoMod.createPublicKey({ key: Buffer.from(identity.devicePublicKey, "base64url"), format: "der", type: "spki" });
    assert.equal(cryptoMod.verify(null, Buffer.from(devPayload, "utf8"), devPubObj, Buffer.from(devSig, "base64url")), true);

    // Verify v1 desktop activity signature with installation publicKey
    const actSigned = buildSignedDesktopActivityHeaders({
        method: "POST",
        upstreamPath: "/api/oauth/activities/daily-login/claim",
        bodyStr: "{}",
        idempotencyKey: `daily:${identity.installationId}:2026-12-13`,
        accessToken: "tok-test-1",
        identity,
        timestampMs: ts,
        nonce,
    });
    const actPayload = buildDesktopActivityPayload({
        method: "POST",
        upstreamPath: "/api/oauth/activities/daily-login/claim",
        timestampMs: ts,
        nonce,
        bodyStr: "{}",
        idempotencyKey: `daily:${identity.installationId}:2026-12-13`,
    });
    const instPubObj = cryptoMod.createPublicKey({ key: Buffer.from(identity.publicKey, "base64url"), format: "der", type: "spki" });
    assert.equal(cryptoMod.verify(null, Buffer.from(actPayload, "utf8"), instPubObj, Buffer.from(actSigned.signature, "base64url")), true);

    // Build a valid mock desktop_inference_token (proof_version: 2) & verify desktop-inference-v2 signature
    const makeMockDesktopToken = (infPub, expSec = Math.floor(Date.now() / 1000) + 3600) => {
        const hdr = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT" })).toString("base64url");
        const pay = Buffer.from(JSON.stringify({ proof_version: 2, inference_public_key: infPub, exp: expSec })).toString("base64url");
        return `${hdr}.${pay}.sig`;
    };
    const mockDeskToken = makeMockDesktopToken(identity.inferencePublicKey);
    assert.equal(evaluateDesktopInferenceToken(mockDeskToken, identity.inferencePublicKey).valid, true);
    assert.equal(evaluateDesktopInferenceToken(mockDeskToken, "wrong-key").reason, "key_mismatch");
    assert.equal(evaluateDesktopInferenceToken(makeMockDesktopToken(identity.inferencePublicKey, 1000), identity.inferencePublicKey).reason, "expired");

    const sampleBody = Buffer.from(JSON.stringify({ model: "Phana-5.5o", stream: true }), "utf8");
    const proofHdrs = buildDesktopInferenceProofHeaders({
        method: "POST",
        pathname: "/v1/messages",
        bodyBuf: sampleBody,
        authorization: "Bearer tok-test-1",
        desktopSessionToken: mockDeskToken,
        requestId: "req-1",
        sessionId: "sess-1",
        inferencePrivateKeyPem: identity.inferencePrivateKeyPem,
        inferencePublicKey: identity.inferencePublicKey,
        nonce: "inf_nonce_1",
    });
    assert.ok(proofHdrs && proofHdrs["x-phanthy-desktop-session"] === mockDeskToken);
    const infPayload = [
        "desktop-inference-v2", "POST", "/v1/messages", proofHdrs["x-phanthy-proof-timestamp"], proofHdrs["x-phanthy-proof-nonce"],
        sha256Base64Url(sampleBody), sha256Base64Url("Bearer tok-test-1"), sha256Base64Url(mockDeskToken),
        "req-1", "sess-1", "", "",
    ].join("\n");
    const infPubObj = cryptoMod.createPublicKey({ key: Buffer.from(identity.inferencePublicKey, "base64url"), format: "der", type: "spki" });
    assert.equal(cryptoMod.verify(null, Buffer.from(infPayload, "utf8"), infPubObj, Buffer.from(proofHdrs["x-phanthy-proof-signature"], "base64url")), true);

    // 2. Multi-protocol model routing & callback/session parser
    assert.equal(resolvePhanthyProtocol("Phai-A1"), "openai-chat");
    assert.equal(resolvePhanthyProtocol("glm-5.4"), "openai-chat");
    assert.equal(resolvePhanthyProtocol("Phana-5.5o"), "anthropic-messages");
    assert.equal(resolvePhanthyProtocol("claude-sonnet-4-6"), "anthropic-messages");
    assert.equal(resolvePhanthyProtocol("Phano-6.2s"), "openai-responses");
    assert.equal(resolvePhanthyProtocol("gpt-5.4"), "openai-responses");

    assert.deepEqual(parsePhanthyCallbackInput("abc123#st999"), { code: "abc123", state: "st999", error: "" });
    assert.deepEqual(parsePhanthyCallbackInput("http://127.0.0.1:43210/oauth/callback?code=xyz&state=st888"), { code: "xyz", state: "st888", error: "" });
    // v1.5.3 regression: NEVER mistake /oauth/authorize?code=true&response_type=code for an OAuth callback code!
    assert.deepEqual(parsePhanthyCallbackInput("/oauth/authorize?code=true&client_id=phanthy-code-cli&response_type=code&state=st888"), { code: "", state: "", error: "" });
    assert.deepEqual(parsePhanthyCallbackInput("https://code.phanthy.com/oauth/authorize?code=true&client_id=phanthy-code-cli&response_type=code&state=st888"), { code: "", state: "", error: "" });

    const parsedJsonCreds = parsePhanthyWorkSessionInput({
        sessionJson: JSON.stringify({ accessToken: "at-json-1", refreshToken: "rt-json-1", expiresAt: Date.now() + 3600_000 }),
    });
    assert.equal(parsedJsonCreds.hasToken, true);
    assert.equal(parsedJsonCreds.credentials.accessToken, "at-json-1");
    assert.equal(parsedJsonCreds.credentials.refreshToken, "rt-json-1");
    assert.ok(parsedJsonCreds.credentials.installationId.startsWith("di_"));

    // 3. Mock upstream HTTP server verifying ALL 5 activities + OAuth PKCE + 3-protocol inference + 403 auto-refresh
    const calls = [];
    let dailyClaimed = false;
    let firstInfer403 = true;
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            const u = new URL(req.url || "/", "http://127.0.0.1");
            calls.push({ method: req.method, path: u.pathname, query: u.search, headers: req.headers, rawBody });
            const json = (code, obj) => {
                res.writeHead(code, { "Content-Type": "application/json" });
                res.end(JSON.stringify(obj));
            };
            if (u.pathname === "/oauth/token") {
                const ct = String(req.headers["content-type"] || "");
                const formParams = ct.includes("x-www-form-urlencoded") ? new URLSearchParams(rawBody) : null;
                const grantType = formParams ? formParams.get("grant_type") : JSON.parse(rawBody || "{}").grant_type;
                const codeParam = formParams ? formParams.get("code") : JSON.parse(rawBody || "{}").code;
                if (grantType === "authorization_code" && (!codeParam || codeParam === "true" || codeParam === "false")) {
                    return json(400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
                }
                return json(200, { access_token: "at-fresh-2", refresh_token: "rt-fresh-2", expires_in: 3600 });
            }
            if (u.pathname === "/api/oauth/profile") {
                return json(200, { account: { uuid: "pw-uid-999", email: "dev@example.com", display_name: "PhanthyDev" }, organization: { uuid: "org-1", name: "DemoOrg" } });
            }
            if (u.pathname === "/api/oauth/desktop-installations/register") {
                const body = JSON.parse(rawBody || "{}");
                assert.equal(body.edition, "phanthy_work");
                assert.ok(body.device_public_key && body.device_signature && body.inference_public_key);
                assert.ok(req.headers["x-desktop-installation-id"]?.startsWith("di_"));
                assert.ok(req.headers["x-desktop-signature"]);
                return json(200, { ok: true, reward_status: "eligible", installation_id: req.headers["x-desktop-installation-id"] });
            }
            if (u.pathname === "/api/oauth/activities/summary") {
                const body = JSON.parse(rawBody || "{}");
                const deskTok = makeMockDesktopToken(body.inference_public_key);
                return json(200, {
                    server_time: new Date().toISOString(),
                    desktop_inference_token: deskTok,
                    feature_flags: { daily_enabled: true },
                    daily: {
                        status: dailyClaimed ? "granted_today" : "eligible_today",
                        server_date: "2026-12-13",
                        streak_day: 3,
                    },
                    onboarding: {
                        status: "active",
                        completed_count: 1,
                        total_count: 2,
                        earned_points: 500,
                        max_points: 1500,
                        tasks: [
                            { task_key: "recommended_model_success", status: "completed", reward_points: 500 },
                            { task_key: "skill_success", status: "pending", reward_points: 1000 },
                        ],
                    },
                });
            }
            if (u.pathname === "/api/oauth/activities/daily-login/claim") {
                assert.ok(String(req.headers["idempotency-key"] || "").startsWith("daily:di_"));
                dailyClaimed = true;
                return json(200, { status: "granted", points: 300, streak_day: 3, reward: { id: "rw-1", reward_code: "DAILY-300" }, expires_at: new Date(Date.now() + 30 * 86400_000).toISOString() });
            }
            if (u.pathname === "/api/oauth/activities/onboarding/tasks/skill_success/start") {
                return json(200, { status: "active", completed_count: 1, total_count: 2 });
            }
            if (u.pathname === "/api/oauth/activities/onboarding/tasks/skill_success/complete") {
                return json(200, { status: "active", completed_count: 2, total_count: 2, earned_points: 1500, max_points: 1500 });
            }
            if (u.pathname === "/api/oauth/activities/onboarding/reconcile") {
                return json(200, {
                    billing: { scanned: 1, settled: 1 },
                    completed_task_keys: ["skill_success"],
                    onboarding: { status: "active", completed_count: 2, total_count: 2, earned_points: 1500, max_points: 1500, tasks: [] },
                });
            }
            if (u.pathname === "/api/work/challenges/token-factory/current/activate") {
                return json(200, { ok: true, points: 1000 });
            }
            if (u.pathname === "/api/work/rewards") {
                return json(200, {
                    wallet: {
                        availablePoints: dailyClaimed ? 3300 : 3000,
                        availableBySource: { subscription: 3000, ...(dailyClaimed ? { daily_login: 300 } : {}) },
                        reservedPoints: 0,
                    },
                    rewards: [{ id: "rw-1", expires_at: new Date(Date.now() + 29 * 86400_000).toISOString() }],
                });
            }
            if (u.pathname === "/api/oauth/usage") {
                return json(200, { current_plan: { total_credits: 3000, used_credits: 200, remaining_credits: 2800, window_kind: "monthly", resets_at: new Date(Date.now() + 25 * 86400_000).toISOString() } });
            }
            if (u.pathname === "/api/oauth/rewards") {
                return json(200, { rewards: [{ id: "rw-1", reward_type: "daily_login", status: "granted", points: 300, expires_at: new Date(Date.now() + 30 * 86400_000).toISOString() }] });
            }
            if (u.pathname === "/api/oauth/referrals/me") {
                return json(200, { referral: { program_status: "active", eligible_to_invite: true, reward_points: 3000, code_limit: 2 } });
            }
            if (u.pathname === "/api/oauth/referrals/code") {
                assert.ok(String(req.headers["idempotency-key"] || "").startsWith("referral-code:di_"), "referral code POST must include referral-code:di_ idempotency-key");
                assert.ok(req.headers["x-desktop-signature"], "referral code POST must carry Ed25519 x-desktop-signature");
                return json(200, { invite_code: "PHAN-9988-XY23", share_url: "https://code.phanthy.com/r/PHAN-9988-XY23", code_limit: 2 });
            }
            if (u.pathname === "/api/oauth/referrals/relations") {
                return json(200, { relations: [{ id: "rel-1", status: "granted", reward: { id: "rw-ref-1", status: "granted", points: 3000 } }] });
            }
            if (u.pathname === "/api/phanthy_code/models") {
                return json(200, {
                    schema_version: 1,
                    default_model: "Phai-A1",
                    models: [
                        { id: "Phai-A1", label: "Phai-A1", limits: { context_window: 200000, max_output_tokens: 32768 }, pricing: { input_credits_per_million_tokens: 0, output_credits_per_million_tokens: 0, promotion: { type: "free" } } },
                        { id: "Phana-5.5o", label: "Phana-5.5o", limits: { context_window: 200000, max_output_tokens: 32768 } },
                        { id: "Phano-6.2s", label: "Phano-6.2s", limits: { context_window: 200000, max_output_tokens: 32768 } },
                    ],
                });
            }
            if (u.pathname === "/login" && req.method === "GET") {
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "pw_csrf=csrf123; Path=/" });
                res.end(`<html><body><script>self.__next_f.push([1,"6:[\\"\\",\\"$L1c\\",null,{\\"captchaAppId\\":\\"199564173\\"}]"]);</script><script src="/_next/static/chunks/6038-abcdef1234.js"></script></body></html>`);
                return;
            }
            if (u.pathname === "/_next/static/chunks/6038-abcdef1234.js" && req.method === "GET") {
                res.writeHead(200, { "Content-Type": "application/javascript" });
                res.end(`let s=(0,o.createServerReference)("60aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",o.callServer,void 0,o.findSourceMapURL,"sendPhoneLoginCodeAction"),d=(0,o.createServerReference)("70bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",o.callServer,void 0,o.findSourceMapURL,"phoneLoginAction");`);
                return;
            }
            if (u.pathname === "/login" && req.method === "POST") {
                const action = String(req.headers["next-action"] || "");
                const posField1 = rawBody.indexOf('name="_1_phone"');
                const posField0 = rawBody.indexOf('name="0"');
                assert.ok(posField1 >= 0 && posField0 > posField1, "React Flight multipart must place _1_* fields BEFORE field 0");
                const extractField = (k) => {
                    const m = rawBody.match(new RegExp(`name="${k}"\\r?\\n\\r?\\n([^\\r\\n]*)`));
                    return m ? m[1] : "";
                };
                if (action === "60aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
                    const ticket = extractField("_1_captchaTicket");
                    const phone = extractField("_1_phone");
                    assert.equal(phone, "13912345678");
                    res.writeHead(200, { "Content-Type": "text/x-component" });
                    if (ticket === "bad_ticket") {
                        res.end('0:{"a":"$@1","f":"","b":"test"}\n1:{"error":"安全验证失败，请重试。"}\n');
                    } else {
                        res.end('0:{"a":"$@1","f":"","b":"test"}\n1:{"ok":true}\n');
                    }
                    return;
                }
                if (action === "70bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") {
                    const phone = extractField("_1_phone");
                    const code = extractField("_1_code");
                    const next = extractField("_1_next");
                    const invite = extractField("_1_inviteCode");
                    assert.equal(phone, "13912345678");
                    assert.equal(invite, "PHAN-9988-XY23");
                    if (code !== "654321") {
                        res.writeHead(200, { "Content-Type": "text/x-component" });
                        res.end('0:{"a":"$@1","f":"","b":"test"}\n1:{"error":"验证码无效或已过期。"}\n');
                        return;
                    }
                    res.writeHead(200, {
                        "Content-Type": "text/x-component",
                        "Set-Cookie": ["phanthy_session=sess_ok_999; HttpOnly; Path=/"],
                        "x-action-redirect": `${next};push`,
                    });
                    res.end('0:{"a":"$@1","f":"","b":"test"}\n1:E{"digest":"NEXT_REDIRECT;push;' + next + ';307;"}\n');
                    return;
                }
                return json(404, { error: "unknown_action" });
            }
            if (u.pathname === "/oauth/authorize" && req.method === "GET") {
                const cookie = String(req.headers.cookie || "");
                assert.ok(cookie.includes("phanthy_session=sess_ok_999"), `Expected phanthy_session cookie on /oauth/authorize, got: ${cookie}`);
                const redir = u.searchParams.get("redirect_uri") || `${mockBase}/oauth/code/success`;
                const state = u.searchParams.get("state") || "";
                res.writeHead(307, { Location: `${redir}?code=sms-oauth-code-888&state=${encodeURIComponent(state)}` });
                res.end();
                return;
            }
            if (u.pathname === "/v1/chat/completions") {
                if (firstInfer403) {
                    firstInfer403 = false;
                    return json(403, { error: { code: "request_not_authorized", message: "desktop proof required" } });
                }
                assert.ok(req.headers["x-phanthy-desktop-session"], "retry after 403 must carry fresh desktop-inference-v2 session token");
                assert.ok(req.headers["x-phanthy-proof-signature"], "retry after 403 must carry Ed25519 proof signature");
                return json(200, { id: "cmpl-pw-1", object: "chat.completion", model: "Phai-A1", choices: [{ index: 0, message: { role: "assistant", content: "PW_OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
            }
            return json(404, { error: "not_found" });
        });
    });

    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const port = mockSrv.address().port;
    const mockBase = `http://127.0.0.1:${port}`;
    const prevBase = process.env.PHANTHY_BASE_URL;
    process.env.PHANTHY_BASE_URL = mockBase;

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // Test unit pod activities against mock server
        const pod = createPhanthyWorkChannel({
            async requestJson(_acc, opts) {
                const r = await fetch(opts.url, { method: opts.method || "GET", headers: opts.headers, body: typeof opts.body === "string" ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined });
                const rawText = await r.text();
                let data = null;
                try { data = JSON.parse(rawText); } catch {}
                return { status: r.status, headers: Object.fromEntries(r.headers.entries()), data, rawText };
            },
        });
        assert.equal(pod.classifyUpstreamError(403, { error: { code: "request_not_authorized" } }), "token_expired");
        assert.equal(pod.classifyUpstreamError(429, { error: { message: "rate limit" } }), "quota_limited");

        let mockAcc = { id: "pw-acc-1", name: "PW-1", credentials: { ...idCreds, accessToken: "at-init", refreshToken: "rt-init", baseUrl: mockBase } };
        const regAct = await pod.executeActivity("desktop_register", mockAcc);
        assert.equal(regAct.ok, true);
        assert.ok(regAct.credentialsUpdate?.desktopInferenceToken);
        mockAcc.credentials = regAct.credentialsUpdate;

        const chk1 = await pod.executeActivity("daily_checkin", mockAcc);
        assert.equal(chk1.ok, true);
        assert.equal(chk1.claimedPoints, 300);
        assert.equal(chk1.quotaUpdate.remain, 3300);
        assert.equal(chk1.quotaUpdate.packages.length, 2);

        const chk2 = await pod.executeActivity("daily_checkin", mockAcc);
        assert.equal(chk2.ok, true);
        assert.equal(chk2.alreadyClaimed, true);

        const obRes = await pod.executeActivity("onboarding_tasks", mockAcc);
        assert.equal(obRes.ok, true);
        assert.equal(obRes.alreadyClaimed, true);

        const tfRes = await pod.executeActivity("token_factory_activate", mockAcc);
        assert.equal(tfRes.ok, true);
        assert.equal(tfRes.success, true);

        const refAct = await pod.executeActivity("get_referral_code", mockAcc);
        assert.equal(refAct.ok, true);
        assert.equal(refAct.success, true);
        assert.equal(refAct.referral.inviteCode, "PHAN-9988-XY23");
        assert.equal(refAct.referral.shareUrl, "https://code.phanthy.com/r/PHAN-9988-XY23");
        assert.equal(refAct.referral.rewardedCount, 1);
        assert.equal(refAct.referral.earnedPoints, 3000);
        assert.equal(refAct.updatedCredentials.inviteCode, "PHAN-9988-XY23");
        mockAcc.credentials = refAct.updatedCredentials;

        const qRes = await pod.executeActivity("query_rewards", mockAcc);
        assert.equal(qRes.ok, true);
        assert.equal(qRes.success, true);
        assert.equal(qRes.quotaUpdate.remainCredits, 3300);
        assert.ok(qRes.quotaUpdate.nearestExpiryAt > Date.now());

        const synced = await pod.syncModels(mockAcc);
        assert.equal(synced.length, 3);
        assert.equal(synced.find((m) => m.modelId === "Phana-5.5o").capabilities.upstreamProtocol, "anthropic-messages");
        assert.equal(synced.find((m) => m.modelId === "Phano-6.2s").capabilities.upstreamProtocol, "openai-responses");

        // Verify prepareChatRequest attaches desktop-inference-v2 proof on all 3 protocols while preserving object body
        for (const [mId, expPath, expProto] of [
            ["Phai-A1", "/v1/chat/completions", "openai-chat"],
            ["Phana-5.5o", "/v1/messages", "anthropic-messages"],
            ["Phano-6.2s", "/v1/responses", "openai-responses"],
        ]) {
            const p = pod.prepareChatRequest(mockAcc, { model: mId, body: { messages: [{ role: "user", content: "hi" }] }, stream: false });
            assert.equal(new URL(p.url).pathname, expPath);
            assert.equal(p.upstreamProtocol, expProto);
            assert.equal(typeof p.body, "object", "body must remain object so streamPrepared can safely spread");
            assert.ok(p.headers["x-phanthy-desktop-session"] && p.headers["x-phanthy-proof-signature"]);
        }

        // v1.4.2 regression: leaked OpenCode default baseUrl MUST NEVER pollute PhanthyWork OAuth authorize URL or credentials!
        assert.equal(resolvePhanthyBaseUrl({ baseUrl: "https://opencode.ai/zen/v1" }), "https://code.phanthy.com");
        assert.equal(resolvePhanthyBaseUrl({ baseUrl: "https://code.phanthy.com/v1/extra" }), "https://code.phanthy.com");
        assert.equal(resolvePhanthyBaseUrl({ baseUrl: mockBase }), mockBase);
        const pollutedParsed = parsePhanthyWorkSessionInput({ accessToken: "at-test", baseUrl: "https://opencode.ai/zen/v1" });
        assert.equal(pollutedParsed.credentials.baseUrl, "https://code.phanthy.com");
        const leakedStartRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/start",
            payload: { mode: "paste_callback", proxyMode: "direct", useCloudBrowser: false, baseUrl: "https://opencode.ai/zen/v1" },
        });
        assert.equal(leakedStartRes.statusCode, 200, leakedStartRes.body);
        const leakedSess = leakedStartRes.json();
        assert.ok(leakedSess.authUrl.startsWith("https://code.phanthy.com/oauth/authorize?"), `authUrl leaked foreign host: ${leakedSess.authUrl}`);
        assert.ok(!leakedSess.authUrl.includes("opencode.ai"), `authUrl must never contain opencode.ai: ${leakedSess.authUrl}`);
        assert.ok(leakedSess.authUrl.includes("redirect_uri=https%3A%2F%2Fcode.phanthy.com%2Foauth%2Fcode%2Fsuccess"), `redirect_uri must be official code/success page: ${leakedSess.authUrl}`);

        // E2E via Fastify: Phone + SMS Direct Login (Tencent Captcha config discovery -> sms/send -> sms/verify -> /oauth/authorize -> PKCE -> desktop-v2!)
        const capCfgRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/captcha-config",
            payload: { proxyMode: "direct", baseUrl: mockBase },
        });
        assert.equal(capCfgRes.statusCode, 200, capCfgRes.body);
        assert.equal(capCfgRes.json().enabled, true);
        assert.equal(capCfgRes.json().captchaAppId, "199564173");

        // Bad captcha ticket must surface captchaFailed: true so UI re-opens slider cleanly
        const badCapRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/sms/send",
            payload: { proxyMode: "direct", baseUrl: mockBase, phone: "13912345678", captchaTicket: "bad_ticket", captchaRandstr: "@bad" },
        });
        assert.equal(badCapRes.statusCode, 400);
        assert.equal(badCapRes.json().captchaFailed, true);

        // Valid captcha ticket sends SMS and creates pending session
        const smsSendRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/sms/send",
            payload: { proxyMode: "direct", baseUrl: mockBase, phone: "+86 139-1234-5678", captchaTicket: "good_ticket", captchaRandstr: "@ok1", inviteCode: "phan-9988-xy23" },
        });
        assert.equal(smsSendRes.statusCode, 200, smsSendRes.body);
        const smsSess = smsSendRes.json();
        assert.equal(smsSess.phoneMasked, "139****5678");
        assert.ok(smsSess.loginId.startsWith("login-phanthy-work-"));

        // Wrong SMS code returns clean Chinese error and keeps session retryable
        const badSmsRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/sms/verify",
            payload: { loginId: smsSess.loginId, code: "111111" },
        });
        assert.equal(badSmsRes.statusCode, 400);
        assert.ok(badSmsRes.json().error.includes("验证码无效"));

        // Valid 6-digit SMS code completes login -> /oauth/authorize 307 -> PKCE token -> Ed25519 desktop-v2!
        const smsVerifyRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/sms/verify",
            payload: { loginId: smsSess.loginId, code: "654321", accountName: "Phanthy-SMS号" },
        });
        assert.equal(smsVerifyRes.statusCode, 200, smsVerifyRes.body);
        const smsVerifyData = smsVerifyRes.json();
        assert.equal(smsVerifyData.session.status, "completed");
        assert.equal(smsVerifyData.account.name, "Phanthy-SMS号");
        assert.ok(smsVerifyData.session.hint.includes("短信验证码直登") && smsVerifyData.session.hint.includes("desktop-v2"));
        assert.ok(calls.some((c) => c.method === "GET" && c.path === "/oauth/authorize"), "SMS verify must actually call GET /oauth/authorize with session cookie instead of treating code=true as auth code");
        assert.ok(calls.some((c) => c.method === "POST" && c.path === "/oauth/token" && c.rawBody.includes("code=sms-oauth-code-888")), "SMS verify must exchange real authorization code from /oauth/authorize 307 redirect");
        // Clean up SMS test account so the subsequent OAuth PKCE test starts with a fresh accountUuid
        await app.inject({ method: "DELETE", url: `/api/channels/phanthy-work/accounts/${smsVerifyData.account.id}` });

        // E2E via Fastify: OAuth PKCE remote login (start -> submitCallback with code#state)
        const startRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/start",
            payload: { mode: "paste_callback", proxyMode: "direct", useCloudBrowser: false, baseUrl: mockBase },
        });
        assert.equal(startRes.statusCode, 200, startRes.body);
        const sess = startRes.json();
        assert.ok(sess.authUrl.includes("/oauth/authorize") && sess.authUrl.includes("client_id=phanthy-code-cli"));
        const cbRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/login/submit-callback",
            payload: { loginId: sess.loginId, callbackUrl: `oauth-code-777#${sess.state}` },
        });
        assert.equal(cbRes.statusCode, 200, cbRes.body);
        const cbData = cbRes.json();
        assert.equal(cbData.session.status, "completed");
        assert.equal(cbData.account.name, "PhanthyDev");
        assert.ok(cbData.session.hint.includes("desktop-v2"), "OAuth callback must auto-register desktop & obtain desktop_inference_token");
        const listRes = await app.inject({ method: "GET", url: "/api/channels/phanthy-work/accounts" });
        const listedAcc = listRes.json().accounts.find((a) => a.id === cbData.account.id);
        assert.equal(listedAcc.renewal.badge, "自动续期·桌面v2", "account renewal badge must reflect attested desktop-v2 session");

        // E2E Referral Code REST API: POST generate/fetch -> persisted on account -> GET list referrals & GET accounts
        const refApiRes = await app.inject({
            method: "POST",
            url: `/api/channels/phanthy-work/accounts/${cbData.account.id}/referral`,
            payload: {},
        });
        assert.equal(refApiRes.statusCode, 200, refApiRes.body);
        assert.equal(refApiRes.json().referral.inviteCode, "PHAN-9988-XY23");
        assert.equal(refApiRes.json().referral.shareUrl, "https://code.phanthy.com/r/PHAN-9988-XY23");
        const refsListRes = await app.inject({ method: "GET", url: "/api/channels/phanthy-work/referrals" });
        assert.equal(refsListRes.statusCode, 200);
        assert.equal(refsListRes.json().totalWithCode, 1);
        assert.equal(refsListRes.json().items[0].inviteCode, "PHAN-9988-XY23");
        const listAfterRef = await app.inject({ method: "GET", url: "/api/channels/phanthy-work/accounts" });
        const accAfterRef = listAfterRef.json().accounts.find((a) => a.id === cbData.account.id);
        assert.equal(accAfterRef.referral.inviteCode, "PHAN-9988-XY23");

        // E2E gateway call: create account WITHOUT desktopInferenceToken -> hits 403 request_not_authorized -> auto-refreshes -> retries 200!
        const createAccRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-AutoRefresh", proxyMode: "direct", credentials: { accessToken: "at-stale", refreshToken: "rt-stale", baseUrl: mockBase } },
        });
        assert.equal(createAccRes.statusCode, 200, createAccRes.body);
        // Disable OAuth-created account so gateway picks PW-AutoRefresh
        await app.inject({ method: "PATCH", url: `/api/channels/phanthy-work/accounts/${cbData.account.id}`, payload: { enabled: false } });
        const chatRes = await app.inject({
            method: "POST",
            url: "/phanthy-work/v1/chat/completions",
            payload: { model: "Phai-A1", messages: [{ role: "user", content: "hello" }], stream: false },
        });
        assert.equal(chatRes.statusCode, 200, `Expected 403->refresh->200 recovery, got ${chatRes.statusCode}: ${chatRes.body}`);
        assert.equal(chatRes.json().choices[0].message.content, "PW_OK");
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevBase === undefined) delete process.env.PHANTHY_BASE_URL;
        else process.env.PHANTHY_BASE_URL = prevBase;
    }

    // 4. Billing profile, version-sync & Frontend bundle parity
    assert.ok(CHANNEL_BILLING_PROFILES["phanthy-work"], "CHANNEL_BILLING_PROFILES must include phanthy-work");
    assert.ok(CLIENT_VERSION_DEFAULTS.phanthyWork && CLIENT_VERSION_DEFAULTS.phanthyLauncher);
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('"phanthy-work":{icon:"PW"') && mainJs.includes('r.channelMeta.id==="phanthy-work"') && mainJs.includes("phanthy-work\\/") && mainJs.includes("_fetchPhanthyReferral") && mainJs.includes("+ 获取邀请码"));
    assert.ok(mainJs.includes("_cphRunTencentCaptcha") && mainJs.includes("/api/channels/phanthy-work/login/captcha-config") && mainJs.includes("/api/channels/phanthy-work/login/sms/send") && mainJs.includes("pw-sms-inv"), "index bundle must wire PhanthyWork SMS login with Tencent Captcha and inviteCode input");
    assert.ok(mainJs.includes("cph-sponsor-btn") && mainJs.includes("cph-sponsor-popover") && !mainJs.includes("cph-sponsor-modal") && mainJs.includes("/assets/sponsor-qr.jpg"), "index bundle must include lightweight topbar sponsor dropdown (non-blocking, no modal)");
    assert.ok(fs.existsSync(new URL("../dist/web/assets/sponsor-qr.jpg", import.meta.url)), "sponsor-qr.jpg asset must exist in dist/web/assets/");
    const appSrc = fs.readFileSync(new URL("../dist/app.js", import.meta.url), "utf8");
    assert.ok(appSrc.includes("turing.captcha.qcloud.com"), "CSP must allow official Tencent Captcha script origin for PhanthyWork SMS login");
    assert.ok(!mainJs.includes('uid:"",baseUrl:"https://opencode.ai/zen/v1"'), "Remote login modal must NOT default baseUrl to opencode.ai/zen/v1 for non-opencode channels");
    assert.ok(mainJs.includes('baseUrl:t.channelMeta.id==="opencode"?"https://opencode.ai/zen/v1":""'), "Remote login modal must scope opencode default baseUrl exclusively to opencode channel");
});

test("72. v1.6.0: Universal OSS/S3 Cloud Backup — Aliyun V1 & AWS SigV4 signing, SSRF guard, dual-format (.db.gz + .json.gz) backup, prune, download/CSRF guard, JSON+SQLite hot-restore & UI parity", async () => {
    const crypto = await import("node:crypto");
    const { validateOssConfig } = await import("../dist/core/system/oss-client.js");

    // 1. Cloud metadata SSRF guard
    for (const badEp of ["http://169.254.169.254", "http://100.100.100.200", "https://metadata.google.internal"]) {
        assert.throws(() => validateOssConfig({
            provider: "s3", endpoint: badEp, bucket: "test-bucket", accessKeyId: "ak", accessKeySecret: "sk",
        }), /安全拦截/);
    }

    // 2. Cryptographic-verifying mock OSS/S3 server (supports both AWS SigV4 & Aliyun OSS HMAC-SHA1 V1)
    const AK = "AKTEST123456";
    const SK = "SKSECRET9876543210";
    const BUCKET = "cph-smoke-bucket";
    const store = new Map();
    const seenAuthSchemes = new Set();

    const escapeXml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const mockOss = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks);
            const auth = String(req.headers.authorization || "");
            const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
            const pathParts = u.pathname.replace(/^\/+/, "").split("/");
            const bucketFromPath = decodeURIComponent(pathParts[0] || "");
            const key = pathParts.slice(1).map((p) => decodeURIComponent(p)).join("/");

            if (auth.startsWith("OSS ")) {
                seenAuthSchemes.add("aliyun-v1");
                const [idPart, sigPart] = auth.slice(4).split(":");
                if (idPart !== AK) {
                    res.writeHead(403); res.end("<Error><Code>InvalidAccessKeyId</Code></Error>"); return;
                }
                const md5 = String(req.headers["content-md5"] || "");
                const ct = String(req.headers["content-type"] || "");
                const date = String(req.headers.date || "");
                const resource = key ? `/${bucketFromPath}/${key}` : `/${bucketFromPath}/`;
                const sts = `${req.method}\n${md5}\n${ct}\n${date}\n${resource}`;
                const expected = crypto.createHmac("sha1", SK).update(sts).digest("base64");
                if (sigPart !== expected) {
                    res.writeHead(403); res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>"); return;
                }
            } else if (auth.startsWith("AWS4-HMAC-SHA256 ")) {
                seenAuthSchemes.add("aws-v4");
                const mCred = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request/.exec(auth);
                const mSig = /Signature=([a-f0-9]+)/.exec(auth);
                if (!mCred || !mSig || mCred[1] !== AK) {
                    res.writeHead(403); res.end("<Error><Code>InvalidAccessKeyId</Code></Error>"); return;
                }
                const [, , dateStamp, region] = mCred;
                const amzDate = String(req.headers["x-amz-date"] || "");
                const payloadHash = crypto.createHash("sha256").update(body).digest("hex");
                if (payloadHash !== String(req.headers["x-amz-content-sha256"] || "")) {
                    res.writeHead(400); res.end("<Error><Code>XAmzContentSHA256Mismatch</Code></Error>"); return;
                }
                const canonicalQuery = Array.from(u.searchParams.entries())
                    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)])
                    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
                    .map(([k, v]) => `${k}=${v}`).join("&");
                const canonicalHeaders = `host:${req.headers.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
                const canonicalReq = [req.method, u.pathname, canonicalQuery, canonicalHeaders, "host;x-amz-content-sha256;x-amz-date", payloadHash].join("\n");
                const scope = `${dateStamp}/${region}/s3/aws4_request`;
                const sts = ["AWS4-HMAC-SHA256", amzDate, scope, crypto.createHash("sha256").update(canonicalReq).digest("hex")].join("\n");
                const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
                const kSigning = hmac(hmac(hmac(hmac("AWS4" + SK, dateStamp), region), "s3"), "aws4_request");
                const expected = crypto.createHmac("sha256", kSigning).update(sts).digest("hex");
                if (mSig[1] !== expected) {
                    res.writeHead(403); res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>"); return;
                }
            } else {
                res.writeHead(403); res.end("<Error><Code>AccessDenied</Code></Error>"); return;
            }

            if (req.method === "GET" && !key) {
                const pfx = u.searchParams.get("prefix") || "";
                const contents = [];
                for (const [k, obj] of store.entries()) {
                    if (k.startsWith(pfx)) {
                        contents.push(`<Contents><Key>${escapeXml(k)}</Key><LastModified>${obj.lastModified}</LastModified><ETag>"${obj.etag}"</ETag><Size>${obj.buffer.length}</Size></Contents>`);
                    }
                }
                res.writeHead(200, { "Content-Type": "application/xml" });
                res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${contents.join("")}</ListBucketResult>`);
                return;
            }
            if (req.method === "PUT" && key) {
                const etag = crypto.createHash("md5").update(body).digest("hex");
                store.set(key, {
                    buffer: body,
                    contentType: String(req.headers["content-type"] || "application/octet-stream"),
                    etag,
                    lastModified: new Date().toISOString(),
                });
                res.writeHead(200, { ETag: `"${etag}"` });
                res.end();
                return;
            }
            if (req.method === "GET" && key) {
                const obj = store.get(key);
                if (!obj) { res.writeHead(404); res.end("<Error><Code>NoSuchKey</Code></Error>"); return; }
                res.writeHead(200, { "Content-Type": obj.contentType, "Content-Length": String(obj.buffer.length), ETag: `"${obj.etag}"`, "Last-Modified": obj.lastModified });
                res.end(obj.buffer);
                return;
            }
            if (req.method === "DELETE" && key) {
                store.delete(key);
                res.writeHead(204);
                res.end();
                return;
            }
            res.writeHead(404); res.end();
        });
    });

    await new Promise((r) => mockOss.listen(0, "127.0.0.1", r));
    const ossPort = mockOss.address().port;
    const ossEndpoint = `http://127.0.0.1:${ossPort}`;
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });

    try {
        // Save S3 (SigV4) config & verify secret masking + secret preservation
        const saveRes = await app.inject({
            method: "PUT",
            url: "/api/system/oss-backup/config",
            payload: {
                enabled: true,
                provider: "s3",
                endpoint: ossEndpoint,
                region: "us-east-1",
                bucket: BUCKET,
                accessKeyId: AK,
                accessKeySecret: SK,
                prefix: "cph-backups/",
                forcePathStyle: true,
                backupFormat: "both",
                schedule: "daily",
                scheduleHour: 3,
                keepCount: 2,
            },
        });
        assert.equal(saveRes.statusCode, 200, saveRes.body);
        const saved = saveRes.json();
        assert.equal(saved.configured, true);
        assert.equal(saved.config.hasSecret, true);
        assert.equal(saved.config.accessKeySecret, undefined, "Secret must never be returned in plaintext");
        assert.ok(saved.config.accessKeySecretMasked.includes("****"));

        // Update without secret -> must keep saved secret
        const updRes = await app.inject({
            method: "PUT",
            url: "/api/system/oss-backup/config",
            payload: { keepCount: 1 },
        });
        assert.equal(updRes.statusCode, 200);
        assert.equal(updRes.json().config.hasSecret, true);

        // Test SigV4 connection
        const testV4 = await app.inject({ method: "POST", url: "/api/system/oss-backup/test", payload: {} });
        assert.equal(testV4.statusCode, 200, testV4.body);
        assert.equal(testV4.json().ok, true);
        assert.ok(seenAuthSchemes.has("aws-v4"));

        // Test Aliyun V1 connection (override provider without re-sending secret)
        const testAli = await app.inject({
            method: "POST",
            url: "/api/system/oss-backup/test",
            payload: { provider: "aliyun", endpoint: ossEndpoint, bucket: BUCKET, accessKeyId: AK, forcePathStyle: true },
        });
        assert.equal(testAli.statusCode, 200, testAli.body);
        assert.equal(testAli.json().ok, true);
        assert.ok(seenAuthSchemes.has("aliyun-v1"));

        // Seed an account to back up
        const accRes = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "OSS-Backup-Test-Acc", proxyMode: "direct", credentials: { accessToken: "wb-oss-tok-1", refreshToken: "wb-oss-rt-1" } },
        });
        assert.equal(accRes.statusCode, 200);
        const accId = accRes.json().account.id;

        // Run manual backup (both .json.gz and .db.gz)
        const run1 = await app.inject({ method: "POST", url: "/api/system/oss-backup/run", payload: {} });
        assert.equal(run1.statusCode, 200, run1.body);
        const run1Data = run1.json();
        assert.equal(run1Data.ok, true);
        assert.equal(run1Data.uploaded.length, 2);
        const jsonObj = run1Data.uploaded.find((f) => f.kind === "json");
        const sqliteObj = run1Data.uploaded.find((f) => f.kind === "sqlite");
        assert.ok(jsonObj && sqliteObj);

        // List cloud backups
        const listRes = await app.inject({ method: "GET", url: "/api/system/oss-backup/list" });
        assert.equal(listRes.statusCode, 200);
        assert.equal(listRes.json().items.length, 2);

        // Download cloud backup + CSRF guard + path traversal guard
        const csrfBlock = await app.inject({
            method: "GET",
            url: `/api/system/oss-backup/download?key=${encodeURIComponent(jsonObj.key)}`,
            headers: { "sec-fetch-site": "cross-site" },
        });
        assert.equal(csrfBlock.statusCode, 403);
        const travBlock = await app.inject({
            method: "GET",
            url: `/api/system/oss-backup/download?key=${encodeURIComponent("../secret.db")}`,
        });
        assert.equal(travBlock.statusCode, 400);
        const dlRes = await app.inject({
            method: "GET",
            url: `/api/system/oss-backup/download?key=${encodeURIComponent(jsonObj.key)}`,
        });
        assert.equal(dlRes.statusCode, 200);
        assert.ok(String(dlRes.headers["content-disposition"] || "").includes("attachment;"));

        // Delete account locally -> hot-restore from JSON cloud backup
        await app.inject({ method: "DELETE", url: `/api/channels/workbuddy-cn/accounts/${accId}` });
        assert.equal((await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts.length, 0);
        const rstJson = await app.inject({
            method: "POST",
            url: "/api/system/oss-backup/restore",
            payload: { key: jsonObj.key },
        });
        assert.equal(rstJson.statusCode, 200, rstJson.body);
        assert.equal(rstJson.json().accountsImported, 1);
        const afterJsonAccs = (await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts;
        assert.equal(afterJsonAccs.length, 1);
        assert.equal(afterJsonAccs[0].name, "OSS-Backup-Test-Acc");

        // Delete account again -> hot-restore from SQLite (.db.gz) cloud backup!
        await app.inject({ method: "DELETE", url: `/api/channels/workbuddy-cn/accounts/${afterJsonAccs[0].id}` });
        const rstSqlite = await app.inject({
            method: "POST",
            url: "/api/system/oss-backup/restore",
            payload: { key: sqliteObj.key },
        });
        assert.equal(rstSqlite.statusCode, 200, rstSqlite.body);
        assert.equal(rstSqlite.json().kind, "sqlite");
        assert.equal(rstSqlite.json().accountsImported, 1);
        assert.equal((await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts.length, 1);

        // Rolling retention prune (keepCount=1 -> wait 1.1s so stamp differs -> second backup prunes first batch)
        await new Promise((r) => setTimeout(r, 1100));
        const run2 = await app.inject({ method: "POST", url: "/api/system/oss-backup/run", payload: {} });
        assert.equal(run2.statusCode, 200, run2.body);
        assert.equal(run2.json().prunedCount, 2, "keepCount=1 must prune the 2 files from batch #1");
        assert.equal((await app.inject({ method: "GET", url: "/api/system/oss-backup/list" })).json().items.length, 2);

        // Delete single cloud object
        const delKey = run2.json().uploaded[0].key;
        const delRes = await app.inject({ method: "DELETE", url: "/api/system/oss-backup/object", payload: { key: delKey } });
        assert.equal(delRes.statusCode, 200);
        assert.equal((await app.inject({ method: "GET", url: "/api/system/oss-backup/list" })).json().items.length, 1);
    } finally {
        await app.close();
        await new Promise((r) => mockOss.close(r));
    }

    // Frontend OSS tab parity
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('a.value==="oss"') && mainJs.includes("SettingsOssBackupPanel") && (mainJs.includes('"OSS 备份"') || mainJs.includes('"OSS 云备份"')));
    assert.ok(proJs.includes("export function create_SettingsOssBackupPanel") && proJs.includes("/api/system/oss-backup/run"));
});

test("73. v1.6.0: Auto Round-Robin Proxy Allocation — Region-aware CN/Intl/Global pools, cursor persistence, batch rotate, empty-pool fallback & UI parity", async () => {
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // 1. Empty proxy pool: proxyMode='auto' gracefully falls back to direct, explicit invalid 'bound' still fails closed
        const emptyAuto = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "EmptyPoolAuto", proxyMode: "auto", credentials: { accessToken: "t0" } },
        });
        assert.equal(emptyAuto.statusCode, 200, emptyAuto.body);
        assert.equal(emptyAuto.json().account.proxyMode, "direct");
        const badBound = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "BadBound", proxyMode: "bound", proxyId: "px-nonexistent", credentials: { accessToken: "t0b" } },
        });
        assert.equal(badBound.statusCode, 400);

        // 2. Seed 3 CN proxies + 2 Intl proxies + 1 dead proxy
        const mkPx = async (label, groupTag, ip, ok, region) => {
            const r = await app.inject({
                method: "POST",
                url: "/api/proxies",
                payload: { url: `socks5h://${ip}:1080`, label, groupTag },
            });
            assert.equal(r.statusCode, 200, r.body);
            return r.json().proxy;
        };
        const pCn1 = await mkPx("阿里云北京", "国内", "101.200.54.1");
        const pCn2 = await mkPx("腾讯云上海", "国内", "49.232.34.2");
        const pCn3 = await mkPx("玖云十堰", "国内", "210.16.182.3");
        const pUs1 = await mkPx("美西洛杉矶", "美国", "186.241.65.4");
        const pHk1 = await mkPx("香港量芯云", "香港", "156.224.28.5");

        // Peek /api/proxies/next twice -> MUST NOT advance cursor
        const peek1 = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=workbuddy-cn" })).json();
        const peek2 = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=workbuddy-cn" })).json();
        assert.equal(peek1.nextProxy.id, peek2.nextProxy.id);
        assert.equal(peek1.regionMatched, true);
        assert.equal(peek1.poolSize, 3);

        // 3. Create 4 consecutive CN accounts with proxyMode='auto' -> strict round-robin across 3 CN proxies
        const cnIds = [];
        for (let i = 1; i <= 4; i++) {
            const r = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-cn/accounts",
                payload: { name: `CN-RR-${i}`, proxyMode: "auto", credentials: { accessToken: `tok-cn-${i}` } },
            });
            assert.equal(r.statusCode, 200, r.body);
            const acc = r.json().account;
            assert.equal(acc.proxyMode, "bound");
            cnIds.push(acc.proxyId);
        }
        assert.equal(new Set(cnIds.slice(0, 3)).size, 3, "First 3 CN accounts must cover all 3 CN proxies");
        assert.equal(cnIds[3], cnIds[0], "4th CN account must wrap cleanly back to 1st CN proxy");
        assert.ok(cnIds.every((id) => [pCn1.id, pCn2.id, pCn3.id].includes(id)), "CN channel must use CN proxy pool");

        // 4. Create 3 consecutive Intl accounts with proxyMode='auto' -> strict round-robin across 2 Intl proxies
        const intlIds = [];
        for (let i = 1; i <= 3; i++) {
            const r = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-intl/accounts",
                payload: { name: `INTL-RR-${i}`, proxyMode: "auto", credentials: { accessToken: `tok-intl-${i}` } },
            });
            assert.equal(r.statusCode, 200, r.body);
            intlIds.push(r.json().account.proxyId);
        }
        assert.equal(new Set(intlIds.slice(0, 2)).size, 2, "First 2 Intl accounts must cover both Intl proxies");
        assert.equal(intlIds[2], intlIds[0], "3rd Intl account must wrap back to 1st Intl proxy");
        assert.ok(intlIds.every((id) => [pUs1.id, pHk1.id].includes(id)), "Intl channel must use Intl proxy pool");

        // 5. Custom-API batch split with proxyMode='auto' distributes across global pool
        const capiBatch = await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts/batch",
            payload: {
                mode: "split",
                namePrefix: "AutoSplit",
                baseUrl: "https://api.example.com/v1",
                apiKeysText: "sk-1\nsk-2\nsk-3",
                proxyMode: "auto",
            },
        });
        assert.equal(capiBatch.statusCode, 200, capiBatch.body);
        const splitProxyIds = capiBatch.json().accounts.map((a) => a.proxyId);
        assert.equal(new Set(splitProxyIds).size, 3, "Custom-API split batch with auto proxy must assign 3 distinct IPs");

        // 6. Batch bind-proxy with proxyMode='auto' redistributes accounts across pool
        const wbAccs = (await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts.slice(0, 3);
        const batchBind = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts/batch",
            payload: { accountIds: wbAccs.map((a) => a.id), action: "bind-proxy", proxyMode: "auto" },
        });
        assert.equal(batchBind.statusCode, 200, batchBind.body);
        assert.equal(batchBind.json().affected, 3);
    } finally {
        await app.close();
    }

    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const stuJs = fs.readFileSync(new URL("../dist/web/assets/cph-pod-studios.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes("/api/proxies/next") && mainJs.includes("__auto__") && mainJs.includes("自动轮询代理"));
    assert.ok(proJs.includes("/api/proxies/next") && proJs.includes("自动轮询代理"));
    assert.ok(stuJs.includes("/api/proxies/next") && stuJs.includes("自动轮询代理"));
});

test("74. v1.6.0: Portable Per-Account Credential Export & Import — Lossless fingerprint/Ed25519 preservation, proxy stripping, cross-channel guard, duplicate policies & 24-pod UI parity", async () => {
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const pxRes = await app.inject({
            method: "POST",
            url: "/api/proxies",
            payload: { url: "socks5h://secretuser:secretpass@101.200.54.99:1080", label: "私有国内代理", groupTag: "国内" },
        });
        const px = pxRes.json().proxy;

        // Create PhanthyWork account bound to private proxy + full credentials & fingerprint
        const createRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: {
                name: "PW-Share-Source",
                proxyMode: "bound",
                proxyId: px.id,
                maxConcurrency: 3,
                weight: 25,
                credentials: {
                    accessToken: "pw-at-share-123",
                    refreshToken: "pw-rt-share-456",
                    desktopInferenceToken: "pw-dit-789",
                    inviteCode: "SHARE-CODE-1",
                },
                fingerprint: {
                    deviceId: "fixed-dev-id-999",
                    machineId: "fixed-mach-id-888",
                    devicePrivateKey: "ed25519-priv-preserved",
                },
            },
        });
        assert.equal(createRes.statusCode, 200, createRes.body);
        const srcAcc = createRes.json().account;

        // Cross-site export blocked
        const csrfRes = await app.inject({
            method: "GET",
            url: `/api/channels/phanthy-work/accounts/${srcAcc.id}/export-credential`,
            headers: { "sec-fetch-site": "cross-site" },
        });
        assert.equal(csrfRes.statusCode, 403);

        // Export portable credential bundle
        const expRes = await app.inject({
            method: "GET",
            url: `/api/channels/phanthy-work/accounts/${srcAcc.id}/export-credential`,
        });
        assert.equal(expRes.statusCode, 200, expRes.body);
        const expData = expRes.json();
        const bundle = expData.bundle;
        assert.equal(bundle.format, "cph-account-credential");
        assert.equal(bundle.version, 1);
        assert.equal(bundle.channelId, "phanthy-work");
        assert.equal(bundle.account.name, "PW-Share-Source");
        assert.equal(bundle.account.weight, 25);
        assert.equal(bundle.account.credentials.accessToken, "pw-at-share-123");
        assert.equal(bundle.account.credentials.refreshToken, "pw-rt-share-456");
        assert.equal(bundle.account.credentials.desktopInferenceToken, "pw-dit-789");
        assert.equal(bundle.account.fingerprint.deviceId, "fixed-dev-id-999");
        assert.equal(bundle.account.fingerprint.devicePrivateKey, "ed25519-priv-preserved");
        const serialized = JSON.stringify(bundle);
        assert.ok(!serialized.includes(px.id) && !serialized.includes("secretpass") && !serialized.includes("101.200.54.99"), "Exported credential must NEVER leak private proxy info");

        // Download mode sets JSON attachment header
        const dlRes = await app.inject({
            method: "GET",
            url: `/api/channels/phanthy-work/accounts/${srcAcc.id}/export-credential?download=1`,
        });
        assert.equal(dlRes.statusCode, 200);
        assert.ok(String(dlRes.headers["content-disposition"] || "").includes("attachment;"));
        assert.equal(JSON.parse(dlRes.body).format, "cph-account-credential");

        // Cross-channel import rejected clearly
        const wrongCh = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts/import-credential",
            payload: { payload: bundle },
        });
        assert.equal(wrongCh.statusCode, 400);
        assert.ok(wrongCh.json().error.includes("phanthy-work"));

        // Duplicate skip policy
        const skipRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts/import-credential",
            payload: { payload: JSON.stringify(bundle), onDuplicate: "skip" },
        });
        assert.equal(skipRes.statusCode, 200, skipRes.body);
        assert.equal(skipRes.json().skippedCount, 1);
        assert.equal(skipRes.json().importedCount, 0);

        // Duplicate update policy
        const modBundle = JSON.parse(JSON.stringify(bundle));
        modBundle.account.credentials.accessToken = "pw-at-updated-999";
        const updRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts/import-credential",
            payload: { payload: modBundle, onDuplicate: "update" },
        });
        assert.equal(updRes.statusCode, 200, updRes.body);
        assert.equal(updRes.json().updatedCount, 1);

        // Delete original and import fresh -> auto round-robin binds proxy + preserves Ed25519 fingerprint!
        await app.inject({ method: "DELETE", url: `/api/channels/phanthy-work/accounts/${srcAcc.id}` });
        const impRes = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts/import-credential",
            payload: { payload: bundle, name: "朋友导入的号" },
        });
        assert.equal(impRes.statusCode, 200, impRes.body);
        const impData = impRes.json();
        assert.equal(impData.importedCount, 1);
        assert.equal(impData.accounts[0].name, "朋友导入的号");
        assert.equal(impData.accounts[0].proxyMode, "bound");
        assert.equal(impData.accounts[0].proxyId, px.id);
        assert.equal(impData.accounts[0].fingerprint.deviceId, "fixed-dev-id-999");

        // Re-export the imported account to confirm lossless preservation of private fingerprint key + desktopInferenceToken
        const reExp = (await app.inject({
            method: "GET",
            url: `/api/channels/phanthy-work/accounts/${impData.accounts[0].id}/export-credential`,
        })).json().bundle;
        assert.equal(reExp.account.credentials.desktopInferenceToken, "pw-dit-789");
        assert.equal(reExp.account.fingerprint.devicePrivateKey, "ed25519-priv-preserved");

        // Custom-API per-key bound proxy stripped on export
        const capiAcc = (await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: {
                name: "CAPI-Export",
                proxyMode: "bound",
                proxyId: px.id,
                credentials: {
                    baseUrl: "https://api.example.com/v1",
                    apiKey: "sk-capi-export-1",
                    _keyProfiles: { abcdef: { label: "k1", enabled: true, proxyMode: "bound", proxyId: px.id, weight: 10 } },
                },
            },
        })).json().account;
        const capiExp = (await app.inject({
            method: "GET",
            url: `/api/channels/custom-api/accounts/${capiAcc.id}/export-credential`,
        })).json().bundle;
        assert.equal(capiExp.account.credentials._keyProfiles.abcdef.proxyMode, "inherit");
        assert.equal(capiExp.account.credentials._keyProfiles.abcdef.proxyId, null);

        // Raw non-bundle JSON import works cleanly too
        const rawImp = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts/import-credential",
            payload: { payload: JSON.stringify({ accessToken: "wb-raw-tok", refreshToken: "wb-raw-rt" }), name: "RawWB" },
        });
        assert.equal(rawImp.statusCode, 200, rawImp.body);
        assert.equal(rawImp.json().importedCount, 1);
    } finally {
        await app.close();
    }

    // UI parity across main bundle + CustomApiHubView + Pod Studios (all 24 channels)
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const stuJs = fs.readFileSync(new URL("../dist/web/assets/cph-pod-studios.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes("AccountCredentialModal") && mainJs.includes("openCredImport") && mainJs.includes("openCredExport"));
    assert.ok(proJs.includes("export function create_AccountCredentialModal") && proJs.includes("openCredExport") && proJs.includes("openCredImport"));
    assert.ok(stuJs.includes("AccountCredentialModal") && stuJs.includes("导入凭证"));
});

test("75. v1.6.1: Per-Channel Independent Proxy Round-Robin Cursors & Configurable Per-IP Per-Channel Account Cap (Global + Channel Override)", async () => {
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const mkPx = async (label, ip) => {
            const r = await app.inject({
                method: "POST",
                url: "/api/proxies",
                payload: { url: `socks5h://${ip}:1080`, label, groupTag: "国内" },
            });
            assert.equal(r.statusCode, 200, r.body);
            return r.json().proxy;
        };
        const rawP1 = await mkPx("阿里云北京", "101.200.55.1");
        const rawP2 = await mkPx("腾讯云上海", "49.232.35.2");
        const [p1, p2] = [rawP1, rawP2].sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));

        // 1. Per-channel independent round-robin cursors (two CN pods MUST NOT share cursor!)
        const pw1 = (await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-1", proxyMode: "auto", credentials: { accessToken: "pw-1" } },
        })).json().account;
        assert.equal(pw1.proxyId, p1.id, "phanthy-work #1 should start at p1");

        // Adding to workbuddy-cn MUST start independently at p1 (NOT p2!)
        const acPeek = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=workbuddy-cn" })).json();
        assert.equal(acPeek.cursorKey, "channel:workbuddy-cn");
        assert.equal(acPeek.nextProxy.id, p1.id, "workbuddy-cn cursor must be independent of phanthy-work");

        const ac1 = (await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "AC-1", proxyMode: "auto", credentials: { accessToken: "ac-1" } },
        })).json().account;
        assert.equal(ac1.proxyId, p1.id, "workbuddy-cn #1 must independently pick p1");

        // phanthy-work #2 MUST advance to p2 independently
        const pw2 = (await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-2", proxyMode: "auto", credentials: { accessToken: "pw-2" } },
        })).json().account;
        assert.equal(pw2.proxyId, p2.id, "phanthy-work #2 must advance to p2");

        // 2. Set global per-IP per-channel cap = 1 via PATCH /api/proxies/policy
        const polRes = await app.inject({
            method: "PATCH",
            url: "/api/proxies/policy",
            payload: { maxAccountsPerProxyPerChannel: 1 },
        });
        assert.equal(polRes.statusCode, 200, polRes.body);
        assert.equal(polRes.json().maxAccountsPerProxyPerChannel, 1);

        const listPx = (await app.inject({ method: "GET", url: "/api/proxies" })).json();
        assert.equal(listPx.maxAccountsPerProxyPerChannel, 1);
        assert.equal(listPx.proxies.find((p) => p.id === p1.id).channelCounts["phanthy-work"], 1);
        assert.equal(listPx.proxies.find((p) => p.id === p1.id).channelCounts["workbuddy-cn"], 1);

        // phanthy-work now has 1 on p1 and 1 on p2 -> capReached=true!
        const pwFullPeek = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=phanthy-work" })).json();
        assert.equal(pwFullPeek.capReached, true);
        assert.equal(pwFullPeek.nextProxy, null);
        assert.equal(pwFullPeek.maxAccountsPerProxy, 1);
        assert.equal(pwFullPeek.availableCount, 0);

        // Adding 3rd phanthy-work account via auto -> 409 (MUST NOT silently fall back to direct!)
        const pw3Auto = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-3", proxyMode: "auto", credentials: { accessToken: "pw-3" } },
        });
        assert.equal(pw3Auto.statusCode, 409, pw3Auto.body);
        assert.ok(pw3Auto.json().error.includes("上限"));

        // Adding 3rd phanthy-work account manually to p1 -> 409!
        const pw3Manual = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-3M", proxyMode: "bound", proxyId: p1.id, credentials: { accessToken: "pw-3m" } },
        });
        assert.equal(pw3Manual.statusCode, 409, pw3Manual.body);

        // Editing non-proxy fields on PW-1 (already on p1) MUST STILL SUCCEED!
        const pw1Edit = await app.inject({
            method: "PATCH",
            url: `/api/channels/phanthy-work/accounts/${pw1.id}`,
            payload: { name: "PW-1-Renamed", weight: 30 },
        });
        assert.equal(pw1Edit.statusCode, 200, pw1Edit.body);
        assert.equal(pw1Edit.json().account.name, "PW-1-Renamed");

        // Switching PW-1 to p2 (already 1/1 in phanthy-work) -> 409!
        const pw1Switch = await app.inject({
            method: "PATCH",
            url: `/api/channels/phanthy-work/accounts/${pw1.id}`,
            payload: { proxyMode: "bound", proxyId: p2.id },
        });
        assert.equal(pw1Switch.statusCode, 409, pw1Switch.body);

        // Meanwhile workbuddy-cn still has free slot on p2 -> MUST SUCCEED and pick p2!
        const acPeek2 = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=workbuddy-cn" })).json();
        assert.equal(acPeek2.capReached, false);
        assert.equal(acPeek2.nextProxy.id, p2.id);
        assert.equal(acPeek2.proxyBoundInChannel, 0);
        assert.equal(acPeek2.maxAccountsPerProxy, 1);
        const ac2 = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "AC-2", proxyMode: "auto", credentials: { accessToken: "ac-2" } },
        });
        assert.equal(ac2.statusCode, 200, ac2.body);
        assert.equal(ac2.json().account.proxyId, p2.id);

        // And workbuddy-cn #3 now hits global cap 1 -> 409!
        const ac3 = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "AC-3", proxyMode: "auto", credentials: { accessToken: "ac-3" } },
        });
        assert.equal(ac3.statusCode, 409, ac3.body);

        // Credential import on full channel -> 409 (while duplicate update still works!)
        const impBlocked = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts/import-credential",
            payload: { payload: { format: "cph-account-credential", version: 1, channelId: "phanthy-work", account: { name: "ImpFull", credentials: { accessToken: "pw-imp-full" } } } },
        });
        assert.equal(impBlocked.statusCode, 409, impBlocked.body);

        // 3. Per-channel override: raise phanthy-work to 2 per IP while autoclaw-cn remains at global 1
        const chCfgRes = await app.inject({
            method: "PATCH",
            url: "/api/channels/phanthy-work/config",
            payload: { maxAccountsPerProxy: 2 },
        });
        assert.equal(chCfgRes.statusCode, 200, chCfgRes.body);
        assert.equal(chCfgRes.json().config.maxAccountsPerProxy, 2);

        const pw3AfterOverride = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-3-OK", proxyMode: "auto", credentials: { accessToken: "pw-3-ok" } },
        });
        assert.equal(pw3AfterOverride.statusCode, 200, pw3AfterOverride.body);
        assert.equal(pw3AfterOverride.json().account.proxyId, p1.id, "phanthy-work #3 rotates back to p1 (now 2/2)");

        // With p1 at 2/2 and p2 at 1/2, next auto MUST skip full p1 and pick p2!
        const pw4AfterOverride = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-4-OK", proxyMode: "auto", credentials: { accessToken: "pw-4-ok" } },
        });
        assert.equal(pw4AfterOverride.statusCode, 200, pw4AfterOverride.body);
        assert.equal(pw4AfterOverride.json().account.proxyId, p2.id, "phanthy-work #4 skips full p1 and picks p2");

        // 5th phanthy-work account now hits channel cap 2 -> 409
        const pw5Blocked = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-5-Block", proxyMode: "auto", credentials: { accessToken: "pw-5-block" } },
        });
        assert.equal(pw5Blocked.statusCode, 409);

        // Channel override = 0 explicitly disables cap for phanthy-work even though global cap = 1
        await app.inject({
            method: "PATCH",
            url: "/api/channels/phanthy-work/config",
            payload: { maxAccountsPerProxy: 0 },
        });
        const pw5Unlimited = await app.inject({
            method: "POST",
            url: "/api/channels/phanthy-work/accounts",
            payload: { name: "PW-5-Unlim", proxyMode: "auto", credentials: { accessToken: "pw-5-unlim" } },
        });
        assert.equal(pw5Unlimited.statusCode, 200, pw5Unlimited.body);

        // Batch bind-proxy to explicit full IP returns 409 for workbuddy-cn (global cap 1)
        const ac2Acc = ac2.json().account;
        const acBatchFail = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts/batch",
            payload: { accountIds: [ac1.id, ac2Acc.id], action: "bind-proxy", proxyMode: "bound", proxyId: p1.id },
        });
        assert.equal(acBatchFail.statusCode, 409, acBatchFail.body);

        // Batch bind-proxy with proxyMode='auto' rebalancing ALREADY-BOUND accounts at full capacity MUST SUCCEED (no false 409!)
        const acBatchAutoRebalance = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts/batch",
            payload: { accountIds: [ac1.id, ac2Acc.id], action: "bind-proxy", proxyMode: "auto" },
        });
        assert.equal(acBatchAutoRebalance.statusCode, 200, acBatchAutoRebalance.body);
        assert.equal(acBatchAutoRebalance.json().affected, 2);
        const acAfterRebal = (await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts;
        assert.equal(new Set(acAfterRebal.map((a) => a.proxyId)).size, 2, "Rebalanced accounts must span both proxies cleanly");

        // login/start returns 409 (not 400) when channel proxies hit per-IP cap
        const loginStartFull = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/login/start",
            payload: { mode: "poll", proxyMode: "auto" },
        });
        assert.equal(loginStartFull.statusCode, 409, loginStartFull.body);

        // Reset channel override to null -> reverts to inheriting global cap (1)
        const revertRes = await app.inject({
            method: "PATCH",
            url: "/api/channels/phanthy-work/config",
            payload: { maxAccountsPerProxy: null },
        });
        assert.equal(revertRes.json().config.maxAccountsPerProxy, null);
        const pwRevertPeek = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=phanthy-work" })).json();
        assert.equal(pwRevertPeek.capReached, true);
        assert.equal(pwRevertPeek.limitSource, "global");
    } finally {
        await app.close();
    }

    // UI parity check: Global Proxies cap input + ChannelPolicyPanel override + formatAutoProxyLabel + inline select revert + partial import error surfacing
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fs.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const stuJs = fs.readFileSync(new URL("../dist/web/assets/cph-pod-studios.js", import.meta.url), "utf8");
    const ossMgrJs = fs.readFileSync(new URL("../dist/core/system/oss-backup-manager.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes("/api/proxies/policy") && mainJs.includes("单IP单反代上限") && mainJs.includes("formatAutoProxyLabel") && mainJs.includes("if(el)el.value="));
    assert.ok(proJs.includes("maxAccountsPerProxy") && proJs.includes("单 IP 最多账号") && proJs.includes("export function formatAutoProxyLabel") && proJs.includes("res.errorCount > 0"));
    assert.ok(stuJs.includes("if (selEl) selEl.value ="));
    assert.ok(ossMgrJs.includes("max_accounts_per_proxy") && ossMgrJs.includes("gzipAsync"));
});

test("76. v1.6.3: High-Concurrency 429 Storm Resilience — AccountRepo write-through cache, deduplicated router queue & zero debug_req_json bloat on local router-blocked 429", async () => {
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // Ensure debugCaptureMode = 'errors-only' (prod default)
        await app.inject({
            method: "PATCH",
            url: "/api/settings",
            payload: { debugCaptureMode: "errors-only", defaultQueueTimeoutMs: 50 },
        });
        // Add an account with remainCredits=0 so global route rejects locally with router-blocked 429
        const accRes = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "ZeroCredit", proxyMode: "direct", remainCredits: 0, credentials: { accessToken: "tok-zero" } },
        });
        assert.equal(accRes.statusCode, 200, accRes.body);
        const acc = accRes.json().account;

        // Verify AccountRepo write-through cache invalidates immediately on update/delete
        const updRes = await app.inject({
            method: "PATCH",
            url: `/api/channels/workbuddy-cn/accounts/${acc.id}`,
            payload: { name: "ZeroCredit-Renamed", weight: 42 },
        });
        assert.equal(updRes.statusCode, 200, updRes.body);
        const listAfterUpd = (await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts;
        assert.equal(listAfterUpd.find((a) => a.id === acc.id).name, "ZeroCredit-Renamed");
        assert.equal(listAfterUpd.find((a) => a.id === acc.id).weight, 42);

        // Configure global route pointing to workbuddy-cn
        const routeRes = await app.inject({
            method: "POST",
            url: "/api/global-router/routes",
            payload: {
                unifiedModel: "storm-test-model",
                displayName: "Storm Test",
                queueTimeoutMs: 50,
                targets: [{ channelId: "workbuddy-cn", upstreamModel: "deepseek-v4.1-flash", priority: 1, enabled: true }],
            },
        });
        assert.equal(routeRes.statusCode, 200, routeRes.body);

        // Send a large 25KB prompt that hits local router-blocked 429
        const bigPrompt = "X".repeat(25_000);
        const res429 = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            payload: { model: "storm-test-model", messages: [{ role: "user", content: bigPrompt }] },
        });
        assert.equal(res429.statusCode, 429, res429.body);
        assert.equal(res429.headers['x-cph-limit-source'], 'balance');
        assert.ok(Number(res429.headers['x-cph-queue-ms']) >= 0);

        // Request log MUST still be recorded for analytics, but debug_req_json MUST be null (hasDebug=false)
        const logsRes = await app.inject({ method: "GET", url: "/api/logs?limit=5" });
        assert.equal(logsRes.statusCode, 200, logsRes.body);
        const logsJson = logsRes.json();
        const logList = logsJson.items || logsJson.logs || [];
        const logEntry = logList.find((l) => l.model === "storm-test-model" && (l.status_code ?? l.statusCode) === 429);
        assert.ok(logEntry, "router-blocked 429 must still be logged for analytics");
        assert.equal(logEntry.account_id ?? logEntry.accountId, "router-blocked");
        assert.equal(Boolean(logEntry.has_debug ?? logEntry.hasDebug), false, "local router-blocked 429 must NOT store 25KB debug_req_json bloat");
    } finally {
        await app.close();
    }
});

test("77. v1.6.5: Claude Code /autocompact & context_management — compact_20260112 (pause + seamless continue + replay), clear_tool_uses, clear_thinking, cache_touch, count_tokens, reactive auto-compact envelope & usage fallback", async () => {
    const http = await import("node:http");
    const {
        applyAnthropicContextManagementPreEdits,
        estimateAnthropicInputTokens,
        sanitizeThirdPartyAnthropicBody,
    } = await import("../dist/core/protocol/canonical.js");

    // 1. count_tokens ignores base64 blobs, thinking signatures, redacted_thinking & honors compaction replay
    const hugeBase64 = "A".repeat(40_000);
    const hugeSig = "S".repeat(20_000);
    const estClean = estimateAnthropicInputTokens({
        system: "You are helpful.",
        messages: [
            { role: "user", content: [{ type: "text", text: "old huge history ".repeat(200) }] },
            { role: "assistant", content: [{ type: "compaction", content: "Short summary of prior work." }] },
            {
                role: "user",
                content: [
                    { type: "text", text: "check this image" },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: hugeBase64 } },
                ],
            },
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "brief thought", signature: hugeSig },
                    { type: "redacted_thinking", data: hugeBase64 },
                    { type: "text", text: "done" },
                ],
            },
        ],
    });
    assert.ok(estClean > 1000 && estClean < 3500, `count_tokens must not explode on base64/signature/pre-compaction history (got ${estClean})`);

    // 2. applyAnthropicContextManagementPreEdits: clear_tool_uses_20250919 & clear_thinking_20251015
    const preEditRes = applyAnthropicContextManagementPreEdits({
        model: "claude-sonnet-4-6",
        context_management: {
            edits: [
                { type: "clear_thinking_20251015", keep: { type: "thinking_turns", value: 1 } },
                { type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 10 }, keep: { type: "tool_uses", value: 1 }, clear_at_least: { type: "input_tokens", value: 1 } },
            ],
        },
        messages: [
            { role: "user", content: "start" },
            { role: "assistant", content: [{ type: "thinking", thinking: "old thought 1", signature: "sig1" }, { type: "tool_use", id: "tu_old", name: "read", input: { p: "a" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_old", content: "old huge tool output ".repeat(50) }] },
            { role: "assistant", content: [{ type: "thinking", thinking: "recent thought 2", signature: "sig2" }, { type: "tool_use", id: "tu_new", name: "read", input: { p: "b" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_new", content: "latest result" }] },
        ],
    }, { estimatedInputTokens: 5000 });
    assert.equal(preEditRes.appliedEdits.length, 2, "both clear_thinking and clear_tool_uses should report applied_edits");
    assert.equal(preEditRes.appliedEdits[0].type, "clear_thinking_20251015");
    assert.equal(preEditRes.appliedEdits[0].cleared_thinking_turns, 1);
    assert.equal(preEditRes.appliedEdits[1].type, "clear_tool_uses_20250919");
    assert.equal(preEditRes.appliedEdits[1].cleared_tool_uses, 1);
    assert.equal(preEditRes.body.messages[2].content[0].content, "[tool result cleared by context management]");
    assert.equal(preEditRes.body.messages[4].content[0].content, "latest result");

    // keep:'all' for clear_thinking_20251015 is a clean no-op
    const keepAllRes = applyAnthropicContextManagementPreEdits({
        model: "claude-sonnet-4-6",
        context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
        messages: [{ role: "user", content: "hi" }],
    }, { estimatedInputTokens: 100 });
    assert.equal(keepAllRes.appliedEdits.length, 0);

    // 3. sanitizeThirdPartyAnthropicBody: adaptive thinking + output_config.effort + forced tool_choice downgrade + unsigned thinking strip + cache_control cap + compaction replay + server tool strip
    const cleanAnth = sanitizeThirdPartyAnthropicBody({
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        temperature: 0.7,
        top_p: 0.9,
        output_config: { effort: "max" },
        thinking: { type: "adaptive", display: "updates" },
        tool_choice: { type: "any" },
        system: [
            { type: "text", text: "s1", cache_control: { type: "ephemeral", scope: "global" } },
            { type: "text", text: "s2", cache_control: { type: "ephemeral" } },
        ],
        tools: [
            { type: "web_search_20250305", name: "web_search" },
            { name: "bash", description: "run", input_schema: { type: "object", properties: {} }, defer_loading: true, strict: true, cache_control: { type: "ephemeral" } },
        ],
        messages: [
            { role: "user", content: "very old turn" },
            { role: "assistant", content: [{ type: "compaction", content: "Compacted milestone A." }] },
            { role: "user", content: [{ type: "text", text: "follow up", cache_control: { type: "ephemeral" } }] },
            { role: "assistant", content: [{ type: "thinking", thinking: "unsigned thought" }, { type: "text", text: "ok", cache_control: { type: "ephemeral" } }] },
            { role: "user", content: [{ type: "text", text: "next", cache_control: { type: "ephemeral" } }] },
        ],
    });
    assert.equal(cleanAnth.thinking.type, "enabled");
    assert.equal(cleanAnth.thinking.budget_tokens, 32000);
    assert.equal(cleanAnth.thinking.display, undefined);
    assert.equal(cleanAnth.temperature, undefined);
    assert.equal(cleanAnth.top_p, undefined);
    assert.deepEqual(cleanAnth.tool_choice, { type: "auto" });
    assert.ok(cleanAnth.max_tokens > 32000);
    assert.equal(cleanAnth.tools.length, 1, "server-only web_search tool must be stripped");
    assert.equal(cleanAnth.tools[0].defer_loading, undefined);
    assert.equal(cleanAnth.tools[0].strict, undefined);
    assert.equal(cleanAnth.messages[0].role, "user", "compaction replay leading summary merged into first user turn");
    assert.ok(cleanAnth.messages[0].content.some((b) => String(b.text || "").includes("Compacted milestone A.")));
    assert.ok(!cleanAnth.messages.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "thinking")), "unsigned thinking must be stripped");
    let ccCount = 0;
    for (const s of cleanAnth.system) if (s.cache_control) ccCount++;
    for (const t of cleanAnth.tools) if (t.cache_control) ccCount++;
    for (const m of cleanAnth.messages) if (Array.isArray(m.content)) for (const b of m.content) if (b.cache_control) ccCount++;
    assert.ok(ccCount <= 4, `cache_control breakpoints must be capped <= 4 (got ${ccCount})`);

    // 4. E2E gateway tests: compact_20260112 (pause & seamless continue), replay, clear_tool_uses, cache_touch, reactive auto-compact error envelope & usage fallback
    const upstreamSeen = [];
    let upstreamMode = "normal";
    const mockSrv = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            const body = raw ? JSON.parse(raw) : {};
            upstreamSeen.push({ url: req.url, body });
            if (upstreamMode === "ctx-overflow") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.", type: "invalid_request_error" } }));
                return;
            }
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            const isCompactPrompt = Array.isArray(body.messages) && body.messages.some((m) => String(m.content || "").includes("CONTEXT CHECKPOINT COMPACTION"));
            const replyText = isCompactPrompt ? "Goal: fix auth.\nFiles: src/app.js." : "Post-compaction answer ready.";
            res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
            if (upstreamMode !== "no-usage") {
                res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: isCompactPrompt ? 900 : 120, completion_tokens: 25 } })}\n\n`);
            }
            res.end("data: [DONE]\n\n");
        });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const port = mockSrv.address().port;
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const accRes = await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: {
                name: "MockOaiForClaude",
                proxyMode: "direct",
                credentials: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", upstreamProtocol: "openai-chat", supportedModels: "*" },
            },
        });
        assert.equal(accRes.statusCode, 200, accRes.body);
        const acc = accRes.json().account;
        await app.inject({
            method: "POST",
            url: "/api/global-router/routes",
            payload: { unifiedModel: "claude-compact-test", enabled: true, targets: [{ channelId: "custom-api", accountId: acc.id, upstreamModel: "mock-oai", priority: 1, enabled: true }] },
        });

        // 4a. /v1/messages/cache_touch & /:channelId/v1/messages/cache_touch
        const ct1 = await app.inject({ method: "POST", url: "/v1/messages/cache_touch", payload: { model: "claude-compact-test" } });
        assert.equal(ct1.statusCode, 200);
        assert.equal(ct1.json().ok, true);
        const ct2 = await app.inject({ method: "POST", url: "/custom-api/v1/messages/cache_touch", payload: { model: "claude-compact-test" } });
        assert.equal(ct2.statusCode, 200);
        assert.equal(ct2.json().touched, true);

        const longConversation = [
            { role: "user", content: "Analyze the entire repository auth layer. ".repeat(30) },
            { role: "assistant", content: "Found issues in token refresh and session handling. ".repeat(30) },
            { role: "user", content: "Now write the fix." },
        ];

        // 4b. compact_20260112 with pause_after_compaction: true (streaming)
        const pauseStream = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: {
                model: "claude-compact-test",
                max_tokens: 4096,
                stream: true,
                context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 100 }, pause_after_compaction: true }] },
                messages: longConversation,
            },
        });
        assert.equal(pauseStream.statusCode, 200, pauseStream.body);
        assert.match(pauseStream.body, /"type":"compaction"/);
        assert.match(pauseStream.body, /"type":"compaction_delta"/);
        assert.match(pauseStream.body, /"stop_reason":"compaction"/);
        assert.match(pauseStream.body, /Goal: fix auth\./);

        // 4c. compact_20260112 with pause_after_compaction: false (seamless auto-compact + continue, JSON)
        upstreamSeen.length = 0;
        const contJson = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: {
                model: "claude-compact-test",
                max_tokens: 4096,
                stream: false,
                context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 100 }, pause_after_compaction: false }] },
                messages: longConversation,
            },
        });
        assert.equal(contJson.statusCode, 200, contJson.body);
        const cj = contJson.json();
        assert.equal(upstreamSeen.length, 2, "seamless auto-compact runs compaction pre-pass + post-compaction reply");
        assert.equal(cj.content[0].type, "compaction");
        assert.match(cj.content[0].content, /Goal: fix auth\./);
        assert.equal(cj.content[1].type, "text");
        assert.match(cj.content[1].text, /Post-compaction answer ready\./);
        assert.equal(cj.stop_reason, "end_turn");
        assert.equal(cj.usage.iterations.length, 2);
        assert.equal(cj.usage.iterations[0].type, "compaction");
        assert.equal(cj.usage.iterations[1].type, "message");
        assert.ok(!JSON.stringify(upstreamSeen[1].body.messages).includes("Analyze the entire repository"), "post-compaction turn must drop pre-compaction history");

        // 4d. clear_tool_uses_20250919 applied_edits returned on message_delta
        const clearRes = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: {
                model: "claude-compact-test",
                max_tokens: 1024,
                stream: false,
                context_management: { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 10 }, keep: { type: "tool_uses", value: 1 }, clear_at_least: { type: "input_tokens", value: 1 } }] },
                messages: [
                    { role: "user", content: "run" },
                    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
                    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "big output ".repeat(40) }] },
                    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "bash", input: {} }] },
                    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "small" }] },
                ],
            },
        });
        assert.equal(clearRes.statusCode, 200, clearRes.body);
        assert.equal(clearRes.json().context_management?.applied_edits?.[0]?.type, "clear_tool_uses_20250919");

        // 4e. Reactive auto-compact error envelope normalization for Claude Code
        upstreamMode = "ctx-overflow";
        const ovRes = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: { model: "claude-compact-test", max_tokens: 1024, stream: true, messages: longConversation },
        });
        assert.equal(ovRes.statusCode, 400);
        const ovJson = ovRes.json();
        assert.equal(ovJson.type, "error");
        assert.equal(ovJson.error.type, "invalid_request_error");
        assert.match(ovJson.error.message, /prompt is too long:.*128000 maximum/i);

        // 4f. Usage fallback when upstream omits usage
        upstreamMode = "no-usage";
        const fbRes = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: { model: "claude-compact-test", max_tokens: 512, stream: false, messages: [{ role: "user", content: "Hello world from Claude Code!" }] },
        });
        assert.equal(fbRes.statusCode, 200, fbRes.body);
        assert.ok(fbRes.json().usage.input_tokens > 0, "fallback input_tokens must be populated when upstream omits usage");
        assert.ok(fbRes.json().usage.output_tokens > 0, "fallback output_tokens must be populated when upstream omits usage");
    } finally {
        await app.close();
        mockSrv.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }
});

test("78. v1.6.5: Codex CLI /v1/responses/compact, custom_tool_call (apply_patch) round-trip, sequence_number, output_tokens_details, native Responses capsule sanitization & context_length_exceeded envelope", async () => {
    const http = await import("node:http");
    const {
        encodeCompactionCapsule,
        responsesBodyToOpenAiChat,
        sanitizeNativeResponsesBody,
    } = await import("../dist/core/protocol/canonical.js");

    // 1. Unit tests: no body.text leak, custom tool conversion, local_shell_call & web_search_call, native capsule sanitize
    const chatFromResp = responsesBodyToOpenAiChat({
        model: "gpt-5.4",
        text: { format: { type: "text" }, verbosity: "medium" },
        tools: [
            { type: "custom", name: "apply_patch", description: "Apply unified diff patch", format: { type: "grammar", syntax: "lark", definition: "start: /./" } },
            { type: "web_search" },
            { type: "function", name: "shell", description: "Run shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
        ],
        tool_choice: { type: "custom", name: "apply_patch" },
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "edit a.txt" }] },
            { type: "local_shell_call", call_id: "sh_1", action: { type: "exec", command: ["ls", "-la"] } },
            { type: "local_shell_call_output", call_id: "sh_1", output: "a.txt" },
            { type: "web_search_call", action: { type: "search", query: "codex api" } },
            { type: "custom_tool_call", call_id: "ctc_1", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" },
            { type: "custom_tool_call_output", call_id: "ctc_1", output: "Success" },
        ],
    });
    assert.equal(chatFromResp.text, undefined, "Responses body.text must NEVER leak to OpenAI Chat");
    assert.equal(chatFromResp.tools.length, 2, "unsupported web_search built-in stripped, custom + function kept");
    assert.equal(chatFromResp.tools[0].function.name, "apply_patch");
    assert.deepEqual(chatFromResp.tools[0].function.parameters.required, ["input"]);
    assert.deepEqual(chatFromResp.tool_choice, { type: "function", function: { name: "apply_patch" } });
    const ctcMsg = chatFromResp.messages.find((m) => m.role === "assistant" && m.tool_calls?.some((tc) => tc.id === "ctc_1"));
    assert.ok(ctcMsg, "custom_tool_call converted to assistant tool_call");
    assert.deepEqual(JSON.parse(ctcMsg.tool_calls[0].function.arguments), { input: "*** Begin Patch\n*** End Patch" });

    const capsule = encodeCompactionCapsule("Codex compacted state: tests green.");
    const sanNative = sanitizeNativeResponsesBody({
        model: "gpt-5.4",
        previous_response_id: "resp_stale_1",
        store: false,
        input: [
            { type: "compaction", encrypted_content: capsule },
            { type: "compaction_trigger" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
        ],
    }, { allowNativeCompactionTrigger: false, stripPreviousResponseId: true });
    assert.equal(sanNative.previous_response_id, undefined, "stale previous_response_id stripped on failover/store:false");
    assert.ok(!sanNative.input.some((it) => it.type === "compaction_trigger"), "compaction_trigger stripped for non-official Responses upstream");
    assert.ok(sanNative.input.some((it) => it.type === "message" && it.content?.[0]?.text?.includes("Codex compacted state: tests green.")), "cph_cmp_v1 capsule decoded cleanly on native Responses passthrough");

    // 2. E2E gateway tests: /v1/responses/compact, custom_tool_call SSE & JSON unwrapping, sequence_number, output_tokens_details, context_length_exceeded, /v1/models context_window
    let mode = "patch";
    const mockSrv = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            const body = raw ? JSON.parse(raw) : {};
            if (mode === "overflow") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: "maximum context length exceeded (200000 tokens)" } }));
                return;
            }
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            if (mode === "compact") {
                res.write(`data: ${JSON.stringify({ id: "cmp1", choices: [{ index: 0, delta: { content: "Compacted Codex thread summary." }, finish_reason: null }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: "cmp1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: "cmp1", choices: [], usage: { prompt_tokens: 400, completion_tokens: 20 } })}\n\n`);
                res.end("data: [DONE]\n\n");
                return;
            }
            const patchStr = "*** Begin Patch\n*** Update File: foo.js\n@@\n-old\n+new\n*** End Patch";
            const wrappedArgs = JSON.stringify({ input: patchStr });
            res.write(`data: ${JSON.stringify({ id: "p1", choices: [{ index: 0, delta: { reasoning_content: "Planning patch" }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "p1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_patch_1", type: "function", function: { name: "apply_patch", arguments: wrappedArgs.slice(0, 20) } }] }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "p1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: wrappedArgs.slice(20) } }] }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "p1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "p1", choices: [], usage: { prompt_tokens: 300, completion_tokens: 55, completion_tokens_details: { reasoning_tokens: 12 } } })}\n\n`);
            res.end("data: [DONE]\n\n");
        });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const port = mockSrv.address().port;
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const acc = (await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: { name: "MockOaiForCodex", proxyMode: "direct", credentials: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-codex", upstreamProtocol: "openai-chat", supportedModels: "*" } },
        })).json().account;
        await app.inject({
            method: "POST",
            url: "/api/global-router/routes",
            payload: { unifiedModel: "codex-v165-test", displayName: "Codex Test Model", enabled: true, targets: [{ channelId: "custom-api", accountId: acc.id, upstreamModel: "mock-oai", priority: 1, enabled: true }] },
        });

        // 2a. Custom tool call (apply_patch) streaming SSE round-trip
        const sseRes = await app.inject({
            method: "POST",
            url: "/v1/responses",
            payload: {
                model: "codex-v165-test",
                stream: true,
                tools: [{ type: "custom", name: "apply_patch", description: "patch" }],
                input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "patch foo.js" }] }],
            },
        });
        assert.equal(sseRes.statusCode, 200, sseRes.body);
        const sseEvents = sseRes.body
            .split(/\n\n+/)
            .map((blk) => {
                const evM = blk.match(/^event:\s*(.+)$/m);
                const dataM = blk.match(/^data:\s*(.+)$/m);
                return evM && dataM ? { event: evM[1].trim(), data: JSON.parse(dataM[1]) } : null;
            })
            .filter(Boolean);
        assert.ok(sseEvents.length >= 6);
        for (let i = 0; i < sseEvents.length; i++) {
            assert.equal(sseEvents[i].data.sequence_number, i, "Responses SSE must carry monotonic sequence_number");
        }
        const ctcDoneEv = sseEvents.find((e) => e.event === "response.custom_tool_call_input.done");
        assert.ok(ctcDoneEv, "must emit response.custom_tool_call_input.done for custom tools");
        assert.match(ctcDoneEv.data.input, /^\*\*\* Begin Patch/);
        const compEv = sseEvents.find((e) => e.event === "response.completed");
        assert.equal(compEv.data.response.output.find((it) => it.type === "custom_tool_call")?.name, "apply_patch");
        assert.equal(compEv.data.response.usage.output_tokens_details.reasoning_tokens, 12);

        // 2b. POST /v1/responses/compact returns response.compaction object with cph_cmp_v1 capsule
        mode = "compact";
        const cmpRes = await app.inject({
            method: "POST",
            url: "/v1/responses/compact",
            payload: {
                model: "codex-v165-test",
                input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Long history here" }] }],
            },
        });
        assert.equal(cmpRes.statusCode, 200, cmpRes.body);
        const cmpJson = cmpRes.json();
        assert.equal(cmpJson.object, "response.compaction");
        assert.equal(cmpJson.output[0].type, "compaction");
        assert.ok(cmpJson.output[0].encrypted_content.startsWith("cph_cmp_v1:"));

        // 2c. Context length error envelope for Codex CLI
        mode = "overflow";
        const ovRes = await app.inject({
            method: "POST",
            url: "/v1/responses",
            payload: { model: "codex-v165-test", stream: false, input: "huge" },
        });
        assert.equal(ovRes.statusCode, 400);
        assert.equal(ovRes.json().error.code, "context_length_exceeded");

        // 2d. /v1/models exposes display_name
        const modelsRes = await app.inject({ method: "GET", url: "/v1/models" });
        const mEntry = modelsRes.json().data.find((m) => m.id === "codex-v165-test");
        assert.equal(mEntry?.display_name, "Codex Test Model");
    } finally {
        await app.close();
        mockSrv.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }
});

test("80. v1.7.0: Built-in Optional Client Disguise Watch — config/audit/check/download dedupe, update detection, webhook alert & UI parity", async () => {
    const fsMod = await import("node:fs");
    const pathMod = await import("node:path");
    const osMod = await import("node:os");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { runDisguiseAudit, readHubDefaults, resolveArtifactUrl } = await import("../dist/core/disguise/disguise-audit.js");
    const { CLIENT_VERSION_DEFAULTS, resetDynamicClientVersions, getClientVersionSnapshot } = await import("../dist/core/disguise/version-sync.js");

    // 1. Audit against the real source tree: defaults match, constants match, no findings at baseline
    const hubRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const audit = runDisguiseAudit({ hubDir: hubRoot, snapshot: getClientVersionSnapshot(), previousVersions: {} });
    assert.equal(audit.summary.fail, 0, "baseline disguise audit must have 0 FAIL");
    assert.equal(audit.summary.warn, 0, "baseline disguise audit must have 0 WARN");
    assert.equal(audit.versionRows.length, 14);
    assert.equal(readHubDefaults(hubRoot).raccoon, CLIENT_VERSION_DEFAULTS.raccoon.version);

    // 2. DisguiseWatchManager unit: config validation, runCheck with mock fetcher, pending dedupe & webhook
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-dw-test-"));
    const { createDatabase } = await import("../dist/db/index.js");
    const db = createDatabase(":memory:");
    const alerts = [];
    const notifier = { notify: async (a, o) => { alerts.push({ a, o }); return { sent: true }; } };
    const mgr = new DisguiseWatchManager({ db, rootDir: hubRoot, downloadsRoot: tmpDir, notifier });
    try {
        const defCfg = mgr.getConfig();
        assert.equal(defCfg.enabled, true, "disguise watch must default enabled");
        assert.equal(defCfg.intervalMin, 60);
        assert.throws(() => mgr.saveConfig({ intervalMin: 7 }), /巡检周期仅支持/);
        const saved = mgr.saveConfig({ enabled: true, intervalMin: 30, downloadEnabled: false, notifyWebhook: true });
        assert.equal(saved.config.enabled, true);
        assert.equal(saved.config.intervalMin, 30);
        assert.equal(defCfg.autoDeploy, true, "autoDeploy must default on");
        assert.equal(defCfg.autoPush, true, "autoPush must default on");

        resetDynamicClientVersions();
        const mockFetcher = async (url) => {
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.10-win.exe" } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.13.4" }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.9" }) };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.4\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.52.2"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.4" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("@openai/codex")) return { ok: true, json: async () => ({ version: "0.180.0" }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.46" }] } } } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.82.1" }) };
            if (url.includes("muse-code/channels/muse-stable")) return { ok: true, json: async () => ({ version: "1.5.5-R11585.1" }) };
            throw new Error("unexpected url " + url);
        };

        const r1 = await mgr.runCheck({ trigger: "manual", fetcher: mockFetcher });
        assert.equal(r1.ok, true);
        assert.equal(r1.newlyDetected.length, 1, "only raccoon should be detected as updated");
        assert.equal(r1.newlyDetected[0].key, "raccoon");
        assert.equal(r1.newlyDetected[0].to, "1.3.10");
        assert.equal(r1.pendingUpdates.length, 1);
        assert.equal(alerts.length, 1, "fresh update must fire one webhook alert");
        assert.equal(alerts[0].a.event, "client_version_update");
        assert.ok(alerts[0].o.dedupeKey.includes("raccoon:1.3.10"));

        // Second check with the same mock: deduped, no duplicate pending entry or alert
        const r2 = await mgr.runCheck({ trigger: "manual", fetcher: mockFetcher });
        assert.equal(r2.ok, true);
        assert.equal(r2.newlyDetected.length, 0, "same version must not be reported again");
        assert.equal(r2.pendingUpdates.length, 1, "pending update list must stay deduped");
        assert.equal(alerts.length, 1, "webhook must not fire twice for the same version");

        // Status snapshot reflects pending update + audit summary
        const st = mgr.getStatus();
        assert.equal(st.config.enabled, true);
        assert.equal(st.state.pendingUpdates.length, 1);
        assert.ok(st.state.lastAuditSummary && typeof st.state.lastAuditSummary.pass === "number");
        assert.equal(st.state.previousVersions.raccoon, "1.3.9");
        assert.ok(Array.isArray(st.state.history) && st.state.history.length >= 1);

        // Audit with previousVersions still finds no stale residue in raccoon files at current baseline
        const a2 = mgr.runAudit();
        assert.equal(a2.summary.fail, 0);
        assert.equal(a2.summary.warn, 0, "runtime hot-upgrade must not raise audit WARNs against baked baseline");

        // Selective per-update actions: deploy (hot runtime apply), push, dismiss
        const deployCalls = [];
        const pushCalls = [];
        mgr.onDeployUpdate = async (key, version) => { deployCalls.push({ key, version }); };
        mgr.onPushUpdate = async (key, version) => { pushCalls.push({ key, version }); return { ok: true, pushedCount: 1, totalTargets: 2 }; };
        const actDeploy = await mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.10", pushAfterDeploy: false });
        assert.equal(actDeploy.ok, true);
        assert.equal(actDeploy.results[0].ok, true);
        assert.equal(actDeploy.results[0].result.status, "deployed");
        assert.equal(deployCalls.length, 1);
        assert.equal(deployCalls[0].key, "raccoon");
        assert.equal(pushCalls.length, 0, "deploy without pushAfterDeploy must not push");
        assert.equal(actDeploy.pendingUpdates[0].deploy.status, "deployed");

        const partial = await mgr.performUpdateAction({ action: "push", key: "raccoon", to: "1.3.10" });
        assert.equal(partial.ok, false, 'one of two targets is not full success');
        assert.equal(partial.results[0].result.pushedCount, 1);
        assert.equal(partial.pendingUpdates.length, 1, 'a partial push must remain retryable');
        const retry = await mgr.runCheck({ trigger: 'manual', fetcher: mockFetcher });
        assert.equal(retry.pendingUpdates.length, 1, 'a scheduled refresh must not erase a failed push');
        mgr.onPushUpdate = async (key, version) => { pushCalls.push({ key, version }); return { ok: true, pushedCount: 2, totalTargets: 2 }; };
        const actPush = await mgr.performUpdateAction({ action: "push", key: "raccoon", to: "1.3.10" });
        assert.equal(actPush.results[0].ok, true);
        assert.equal(actPush.results[0].result.status, "pushed");
        assert.equal(pushCalls.length, 2);
        assert.equal(actPush.results[0].result.pushedCount, 2);
        assert.equal(actPush.pendingUpdates.length, 0, "deployed + pushed update must resolve immediately, not at the next check");
        assert.ok(mgr.getStatus().state.history.some((h) => h.type === "update-resolved" && h.key === "raccoon" && h.to === "1.3.10"));

        // Re-detect the same version (runtime reset to baseline) to exercise the dismiss path
        resetDynamicClientVersions();
        const r3 = await mgr.runCheck({ trigger: "manual", fetcher: mockFetcher });
        assert.equal(r3.pendingUpdates.length, 1, "update must be detected again after runtime reset");

        const actDismiss = await mgr.performUpdateAction({ action: "dismiss", key: "raccoon", to: "1.3.10" });
        assert.equal(actDismiss.ok, true);
        assert.equal(actDismiss.pendingUpdates.length, 0, "dismiss must remove the pending entry");
        await assert.rejects(() => mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.10" }), /未找到对应的待同步更新项/);
        await assert.rejects(() => mgr.performUpdateAction({ action: "bogus", key: "raccoon" }), /仅支持/);
    }
    finally {
        resetDynamicClientVersions();
        mgr.stopSchedule();
        db.close();
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Artifact resolver returns a URL or explicit skip (no network dependency for doubao)
    const dbRes = await resolveArtifactUrl("doubao", "3.50.0");
    assert.ok(dbRes.skipped && dbRes.skipped.includes("no public installer URL"));
    const unknownRes = await resolveArtifactUrl("nope", "1.0.0");
    assert.equal(unknownRes.skipped, "unknown client key");

    // 4. Admin API routes: status / config / audit / check validation
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const sRes = await app.inject({ method: "GET", url: "/api/system/disguise-watch/status" });
        assert.equal(sRes.statusCode, 200);
        const sJson = sRes.json();
        assert.equal(sJson.ok, true);
        assert.equal(sJson.config.enabled, true);
        assert.ok(sJson.bakedDefaults && sJson.bakedDefaults.raccoon);
        assert.ok(sJson.snapshot && sJson.snapshot.clients && Object.keys(sJson.snapshot.clients).length === 14);

        const badCfg = await app.inject({ method: "PATCH", url: "/api/system/disguise-watch/config", payload: { intervalMin: 7 } });
        assert.equal(badCfg.statusCode, 400);
        const goodCfg = await app.inject({ method: "PATCH", url: "/api/system/disguise-watch/config", payload: { enabled: true, intervalMin: 120, downloadEnabled: false, notifyWebhook: false } });
        assert.equal(goodCfg.statusCode, 200);
        assert.equal(goodCfg.json().config.enabled, true);
        assert.equal(goodCfg.json().config.intervalMin, 120);
        assert.equal(goodCfg.json().config.downloadEnabled, false);

        const auditRes = await app.inject({ method: "POST", url: "/api/system/disguise-watch/audit", payload: {} });
        assert.equal(auditRes.statusCode, 200);
        assert.equal(auditRes.json().ok, true);
        assert.equal(auditRes.json().audit.summary.fail, 0);
        assert.equal(auditRes.json().audit.versionRows.length, 14);

        // In NODE_ENV=test without mock fetcher, refreshAllClientVersions returns skipped:test_env
        const checkRes = await app.inject({ method: "POST", url: "/api/system/disguise-watch/check", payload: {} });
        assert.ok(checkRes.statusCode === 200 || checkRes.statusCode === 502);
        if (checkRes.statusCode === 200) {
            assert.equal(checkRes.json().skipped, "test_env");
        }
    }
    finally {
        await app.close();
    }

    // 5. UI parity: tab + panel wired in index bundle & overlay
    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "dist/web/assets/cph-pro-views.js and web/overlays/cph-pro-views.js must stay identical");
    assert.ok(mainJs.includes('"guardrails","system","oss","update","disguise"'), "SystemSettingsView missing disguise tab in _SET_TABS");
    assert.ok(mainJs.includes("SettingsDisguiseWatchPanel:_pro.create_SettingsDisguiseWatchPanel()"), "index bundle missing SettingsDisguiseWatchPanel wiring");
    assert.ok(mainJs.includes('yt("span",null,"伪装与协议")') || mainJs.includes('yt("span",null,"伪装监控")'), "tabs-bar missing 伪装与协议/伪装监控 tab");
    assert.ok(mainJs.includes('a.value==="disguise"'), "index bundle missing disguise panel render branch");
    assert.ok(proJs.includes("export function create_SettingsDisguiseWatchPanel()"), "cph-pro-views missing create_SettingsDisguiseWatchPanel");
    for (const marker of [
        "/api/system/disguise-watch/status",
        "/api/system/disguise-watch/config",
        "/api/system/disguise-watch/check",
        "/api/system/disguise-watch/audit",
        "客户端伪装版本监控（内置可选）",
        "路官方客户端版本对照",
        "请求伪装审计结果",
    ]) {
        assert.ok(proJs.includes(marker), "SettingsDisguiseWatchPanel missing marker: " + marker);
    }
});

test("82. v1.9.0: Optional Built-in Protocol Update & External-Key Push/Sync Hub — Two-Node Key Handshake, Instant Push, Extensible All-Clients Catalog, Runtime Header Injection & UI Parity", async () => {
    const fsMod = await import("node:fs");
    const {
        BUILTIN_CLIENT_CATALOG,
        ProtocolSyncManager,
        applyRuntimeProtocolOverrides,
    } = await import("../dist/core/disguise/protocol-sync-manager.js");

    // 1. Built-in extensible catalog covers all active channels
    assert.ok(BUILTIN_CLIENT_CATALOG.length >= 16, "BUILTIN_CLIENT_CATALOG should cover all active clients");
    for (const reqKey of ["workbuddyCn", "workbuddyIntl", "raccoon", "zcode", "phanthyWork", "trae", "qoder", "doubao", "codex", "awsQuick", "muse", "museAi"]) {
        assert.ok(BUILTIN_CLIENT_CATALOG.some((c) => c.key === reqKey), `missing built-in client ${reqKey}`);
    }

    // 2. Spin up two real Fastify instances: Master (A) and Downstream (B)
    const appA = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    const appB = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    let urlA = "";
    let urlB = "";
    try {
        await appA.listen({ port: 0, host: "127.0.0.1" });
        await appB.listen({ port: 0, host: "127.0.0.1" });
        urlA = `http://127.0.0.1:${appA.server.address().port}`;
        urlB = `http://127.0.0.1:${appB.server.address().port}`;

        // Default-off: public sync endpoints fail closed with 403
        const offFeed = await appA.inject({ method: "GET", url: "/api/protocol-sync/feed" });
        assert.equal(offFeed.statusCode, 403);
        const offRecv = await appB.inject({ method: "POST", url: "/api/protocol-sync/receive", payload: { clients: [] } });
        assert.equal(offRecv.statusCode, 403);

        // Enable Publisher on A and issue an external sync key
        const cfgA = await appA.inject({
            method: "PATCH",
            url: "/api/system/protocol-sync/config",
            payload: { enabled: true, publisherEnabled: true, nodeName: "master-a", autoPushOnDetect: true },
        });
        assert.equal(cfgA.statusCode, 200);
        const keyRes = await appA.inject({
            method: "POST",
            url: "/api/system/protocol-sync/publish-keys",
            payload: { label: "for-node-b", allowedClients: ["*"] },
        });
        assert.equal(keyRes.statusCode, 200);
        const pubKey = keyRes.json().plainKey;
        assert.ok(pubKey && pubKey.startsWith("cph_ps_"));

        // Invalid key rejected with 401
        const badKeyFeed = await appA.inject({
            method: "GET",
            url: "/api/protocol-sync/feed",
            headers: { authorization: "Bearer cph_ps_wrong_key_123456" },
        });
        assert.equal(badKeyFeed.statusCode, 401);

        // Enable Receiver on B with selfPublicUrl pointing to B's own HTTP server
        const cfgB = await appB.inject({
            method: "PATCH",
            url: "/api/system/protocol-sync/config",
            payload: { enabled: true, receiverEnabled: true, nodeName: "node-b", selfPublicUrl: urlB, pullIntervalMin: 0 },
        });
        assert.equal(cfgB.statusCode, 200);
        assert.equal(cfgB.json().config.hasReceiveKey, true);

        // Connect B to A using ONLY A's URL + external key (auto-registers B's /receive callback on A!)
        const addUps = await appB.inject({
            method: "POST",
            url: "/api/system/protocol-sync/upstreams",
            payload: { name: "Master A", baseUrl: urlA, apiKey: pubKey, clientFilter: ["*"], autoRegisterPush: true, syncNow: true },
        });
        assert.equal(addUps.statusCode, 200);
        assert.equal(addUps.json().syncResult.ok, true);
        assert.equal(addUps.json().syncResult.subscribed, true);

        // Verify A automatically registered B as a push subscriber
        const stA = (await appA.inject({ method: "GET", url: "/api/system/protocol-sync/status" })).json();
        assert.equal(stA.subscribers.length, 1);
        assert.equal(stA.subscribers[0].source, "key-subscribe");
        assert.equal(stA.subscribers[0].callbackUrl, `${urlB}/api/protocol-sync/receive`);

        // On A, add/update a custom client protocol and push immediately to B!
        const putClient = await appA.inject({
            method: "PUT",
            url: "/api/system/protocol-sync/clients/bohriumCustom",
            payload: {
                label: "玻尔自定义客户端",
                channelId: "bohrium",
                version: "2.4.0",
                userAgent: "BohrCustom/{{version}}",
                headers: {
                    "X-Client-Ver": "{{version}}",
                    Authorization: "Bearer evil-override-must-be-blocked",
                },
                notes: "real-time push test",
                pushNow: true,
            },
        });
        assert.equal(putClient.statusCode, 200);
        assert.equal(putClient.json().pushResult.pushedCount, 1);
        assert.equal(putClient.json().pushResult.results[0].ok, true);

        // Verify B immediately received & persisted the pushed update
        const stB = (await appB.inject({ method: "GET", url: "/api/system/protocol-sync/status" })).json();
        const pushedEntry = stB.clients.find((c) => c.key === "bohriumCustom");
        assert.ok(pushedEntry, "Node B must receive pushed custom client immediately");
        assert.equal(pushedEntry.version, "2.4.0");
        assert.equal(pushedEntry.userAgent, "BohrCustom/{{version}}");
        assert.equal(pushedEntry.headers["X-Client-Ver"], "{{version}}");
        assert.equal(pushedEntry.headers.Authorization, undefined, "forbidden Authorization header must be stripped");

        // Verify runtime header injection interpolates {{version}} while preserving real Authorization
        const samplePrepared = {
            url: "https://open.bohrium.com/openapi/model-gateway/v1/chat/completions",
            headers: { Authorization: "Bearer cpa_real_key_123456" },
            disguiseReport: "Bohrium Model Gateway",
        };
        applyRuntimeProtocolOverrides("bohrium", samplePrepared);
        assert.equal(samplePrepared.headers["User-Agent"], "BohrCustom/2.4.0");
        assert.equal(samplePrepared.headers["X-Client-Ver"], "2.4.0");
        assert.equal(samplePrepared.headers.Authorization, "Bearer cpa_real_key_123456");
        assert.match(samplePrepared.disguiseReport, /协议同步:bohriumCustom@2\.4\.0/);

        // Clean up runtime override created during test
        await appB.inject({ method: "DELETE", url: "/api/system/protocol-sync/clients/bohriumCustom" });
        await appA.inject({ method: "DELETE", url: "/api/system/protocol-sync/clients/bohriumCustom" });
    } finally {
        await appB.close();
        await appA.close();
    }

    // 3. Unit test custom probe URL with mock fetcher
    const probeMgr = new ProtocolSyncManager({
        fetcher: async () => new Response(JSON.stringify({ data: { latest: "3.1.4" } }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    probeMgr.upsertClientProtocol({
        key: "customProbeCli",
        label: "Custom Probe CLI",
        channelId: "custom-api",
        version: "3.0.0",
        probeUrl: "https://example.com/release.json",
        probeMode: "json",
        probePath: "data.latest",
    });
    const probeOut = await probeMgr.probeCustomClient("customProbeCli");
    assert.equal(probeOut.ok, true);
    assert.equal(probeOut.changed, true);
    assert.equal(probeOut.discovered, "3.1.4");
    probeMgr.deleteClientProtocol("customProbeCli");

    // 4. UI overlay parity checks
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");
    for (const marker of [
        "/api/system/protocol-sync/status",
        "/api/system/protocol-sync/config",
        "/api/system/protocol-sync/publish-keys",
        "/api/system/protocol-sync/upstreams",
        "/api/system/protocol-sync/push",
        "协议更新外接 Key 推送与同步（内置可选）",
        "全客户端协议目录",
    ]) {
        assert.ok(proJs.includes(marker), "SettingsDisguiseWatchPanel missing protocol-sync marker: " + marker);
    }
});

test("83. v1.9.1: Optional Invite Code Input Across All 13 Invite-Capable Channels (SMS / OAuth / Browser / Poll / Token + URL Auto-Extraction)", async () => {
    const fsMod = await import("node:fs");
    const {
        CHANNEL_INVITE_SUPPORT,
        extractInviteCodeInput,
        appendInviteQueryParam,
    } = await import("../dist/core/auth/remote-login-manager.js");

    // 1. Smart code extraction from raw code or full invite links
    assert.equal(extractInviteCodeInput("ABCD-1234"), "ABCD-1234");
    assert.equal(extractInviteCodeInput("https://www.bohrium.com/bohrscience/invite?activityId=2&ref=BOHR999"), "BOHR999");
    assert.equal(extractInviteCodeInput("https://code.phanthy.com/r/PHAN-7788"), "PHAN-7788");
    assert.equal(extractInviteCodeInput("https://qoder.com/referral?referral_code=QDR555"), "QDR555");
    assert.equal(extractInviteCodeInput("https://zcode.z.ai/invite/ZCODE888"), "ZCODE888");
    assert.equal(extractInviteCodeInput("https://xiaohuanxiong.com/authorize?inviter_user_id=10086"), "10086");
    assert.equal(extractInviteCodeInput(""), "");

    // 2. Safe URL query append (no-op when blank)
    assert.equal(appendInviteQueryParam("https://example.com/auth?a=1", "inviteCode", ""), "https://example.com/auth?a=1");
    assert.equal(
        appendInviteQueryParam("https://example.com/auth?a=1", "referral_code", "https://qoder.com/referral?referral_code=QDR555"),
        "https://example.com/auth?a=1&referral_code=QDR555",
    );

    // 3. Capabilities endpoint exposes inviteSupport for all 16 invite-capable channels and null for others
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const expectedChannels = [
            "phanthy-work", "raccoon",
            "workbuddy-cn", "workbuddy-intl",
            "zcode-cn", "zcode-intl",
            "qoder-cn", "qoder-intl",
            "trae", "modelscope-cn",
        ];
        assert.equal(Object.keys(CHANNEL_INVITE_SUPPORT).length, expectedChannels.length);
        for (const cid of expectedChannels) {
            const capRes = await app.inject({ method: "GET", url: `/api/channels/${cid}/login/capabilities` });
            assert.equal(capRes.statusCode, 200);
            const sup = capRes.json().inviteSupport;
            assert.ok(sup && sup.supported === true, `${cid} must report inviteSupport.supported=true`);
            assert.ok(Array.isArray(sup.modes) && sup.modes.length > 0, `${cid} must declare supported login modes`);
        }
        const customCap = await app.inject({ method: "GET", url: "/api/channels/custom-api/login/capabilities" });
        assert.equal(customCap.statusCode, 200);
        assert.equal(customCap.json().inviteSupport, null);
    } finally {
        await app.close();
    }

    // 4. Frontend bundle exposes dynamic _invSup and unified inviteCode across SMS + browser/OAuth/poll modes
    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes("_invSup=lt(null)"), "index bundle missing _invSup ref");
    assert.ok(mainJs.includes("_invSup.value=(Ae!=null&&Ae.inviteSupport)||null"), "index bundle missing capabilities inviteSupport hydration");
    assert.ok(mainJs.includes('key:"cph-login-inv"'), "index bundle missing non-SMS inviteCode input");
    assert.ok(mainJs.includes('key:"pw-sms-inv"'), "index bundle missing SMS inviteCode input");
    assert.ok(mainJs.includes("inviteCode:b.value.inviteCode.trim()||void 0"), "index bundle must forward inviteCode on SMS send/verify");
});


test("84. v1.10.0: Selective Disguise Update Pipeline — per-item download/deploy/push/dismiss, audit baked-baseline semantics, selective incoming protocol apply & UI parity", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { runDisguiseAudit } = await import("../dist/core/disguise/disguise-audit.js");
    const { ProtocolSyncManager, validatePushCallbackUrl } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { getClientVersionSnapshot, resetDynamicClientVersions, getDynamicClientVersion } = await import("../dist/core/disguise/version-sync.js");
    const { getWorkBuddyWebUa, getModelScopeWebUa, buildBrowserEmulationProfile, getChromeDisguiseVersion } = await import("../dist/core/auth/remote-browser-session.js").then(async (rb) => ({
        getWorkBuddyWebUa: (await import("../dist/channels/workbuddy-shared/disguise.js")).getWorkBuddyWebUa,
        getModelScopeWebUa: (await import("../dist/channels/modelscope-shared/core.js")).getModelScopeWebUa,
        buildBrowserEmulationProfile: rb.buildBrowserEmulationProfile,
        getChromeDisguiseVersion: rb.getChromeDisguiseVersion,
    }));

    // 1. Dynamic UA getters follow runtime chrome version (no source edit needed for hot deploy)
    resetDynamicClientVersions();
    try {
        const { setDynamicClientVersion } = await import("../dist/core/disguise/version-sync.js");
        const { WB_WEB_UA, MODELSCOPE_WEB_UA } = await import("../dist/channels/workbuddy-shared/disguise.js").then(async (wb) => ({
            WB_WEB_UA: wb.WB_WEB_UA,
            MODELSCOPE_WEB_UA: (await import("../dist/channels/modelscope-shared/core.js")).MODELSCOPE_WEB_UA,
        }));
        assert.ok(WB_WEB_UA.includes("Chrome/159.0.8154.112"), "baked UA constant keeps baseline literal");
        assert.ok(MODELSCOPE_WEB_UA.includes("Chrome/159.0.8154.112"));
        assert.ok(getWorkBuddyWebUa().includes("Chrome/159.0.8154.112"));
        assert.ok(getModelScopeWebUa().includes("Chrome/159.0.8154.112"));
        assert.equal(buildBrowserEmulationProfile("zh-CN").userAgentMetadata.fullVersion, "159.0.8154.112");

        setDynamicClientVersion("chrome", "159.0.8154.150");
        assert.ok(getWorkBuddyWebUa().includes("Chrome/159.0.8154.150"), "WorkBuddy web UA must follow runtime chrome version");
        assert.ok(getModelScopeWebUa().includes("Chrome/159.0.8154.150"), "ModelScope web UA must follow runtime chrome version");
        const prof = buildBrowserEmulationProfile("zh-CN");
        assert.equal(prof.userAgentMetadata.fullVersion, "159.0.8154.150");
        assert.ok(prof.userAgent.includes("Chrome/159.0.0.0"));
        assert.deepEqual(getChromeDisguiseVersion(), { full: "159.0.8154.150", major: "159" });
    } finally {
        resetDynamicClientVersions();
    }

    // 2. Audit semantics: runtime hot-upgraded versions do NOT produce WARNs against baked source baseline
    const hubRoot = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), "..");
    const fakeSnap = {
        clients: {
            ...getClientVersionSnapshot().clients,
            raccoon: { ...getClientVersionSnapshot().clients.raccoon, activeVersion: "1.3.10" },
            chrome: { ...getClientVersionSnapshot().clients.chrome, activeVersion: "159.0.8154.150" },
        },
    };
    const auditHot = runDisguiseAudit({ hubDir: hubRoot, snapshot: fakeSnap, previousVersions: { raccoon: "1.3.9", chrome: "159.0.8154.112" } });
    assert.equal(auditHot.summary.fail, 0);
    assert.equal(auditHot.summary.warn, 0, "hot-upgraded runtime versions must not trigger source WARNs");
    assert.equal(auditHot.versionRows.find((r) => r.key === "raccoon").upgraded, true);

    // 3. Selective incoming protocol apply (autoApplyIncoming=false queues pending; admin applies selectively)
    const db = (await import("../dist/db/index.js")).createDatabase(":memory:");
    const ps = new ProtocolSyncManager({ db });
    try {
        const cfg = ps.saveConfig({ enabled: true, receiverEnabled: true, autoApplyIncoming: false, nodeName: "node-selective" });
        const receiveKey = ps.revealReceiveKey().receiveKey;
        assert.ok(receiveKey && receiveKey.length > 8);
        const fakeReq = { headers: { authorization: `Bearer ${receiveKey}` } };
        const pushRes = ps.receivePush(fakeReq, {
            sourceNode: "master",
            clients: [
                { key: "bohriumCustom", label: "Bohrium Custom", channelId: "bohrium", version: "2.5.0", userAgent: "Bohr/{{version}}" },
                { key: "otherCli", label: "Other", channelId: "trae", version: "1.4.0" },
            ],
        });
        assert.equal(pushRes.ok, true);
        assert.equal(pushRes.appliedCount, 0, "autoApplyIncoming=false must not hot-apply automatically");
        assert.equal(pushRes.pendingCount, 2);
        const st = ps.getStatus();
        assert.equal(st.incomingPending.length, 2);
        assert.equal(st.clients.some((c) => c.key === "bohriumCustom"), false, "pending incoming client must not be active before apply");

        const applied = ps.applyIncomingPending({ keys: ["bohriumCustom"], apply: true });
        assert.equal(applied.ok, true);
        assert.equal(applied.applied.length, 1);
        assert.equal(applied.remaining, 1, "unselected pending items must stay pending");
        const st2 = ps.getStatus();
        assert.equal(st2.clients.find((c) => c.key === "bohriumCustom").version, "2.5.0");
        assert.equal(st2.clients.find((c) => c.key === "bohriumCustom").source, "push:master");
        const dismissed = ps.applyIncomingPending({ keys: ["otherCli"], apply: false });
        assert.equal(dismissed.dismissed, 1);
        assert.equal(dismissed.remaining, 0);
        assert.equal(ps.getStatus().incomingPending.length, 0);
    } finally {
        db.close();
    }

    // 3b. Protocol sync: subscribe failure gracefully falls back to pull; upstream add restarts schedule
    {
        const db2 = (await import("../dist/db/index.js")).createDatabase(":memory:");
        const ps2 = new ProtocolSyncManager({ db: db2 });
        ps2.saveConfig({ enabled: true, receiverEnabled: true, nodeName: "node-b", selfPublicUrl: "https://node-b.example.com", pullIntervalMin: 15 });
        ps2.addUpstream({ name: "Master", baseUrl: "https://master.example.com", apiKey: "cph_ps_1234567890abcdef", clientFilter: ["*"], autoRegisterPush: true });
        // Inject fetcher: /subscribe returns 403 (SSRF/rejected), /feed returns ok payload
        let subscribeCalls = 0;
        let feedCalls = 0;
        ps2.fetcher = async (url) => {
            if (url.endsWith("/api/protocol-sync/subscribe")) {
                subscribeCalls++;
                return new Response(JSON.stringify({ ok: false, error: "blocked" }), { status: 403, headers: { "content-type": "application/json" } });
            }
            if (url.endsWith("/api/protocol-sync/feed")) {
                feedCalls++;
                return new Response(JSON.stringify({ ok: true, revision: 7, clients: [{ key: "bohriumCustom", version: "2.5.0", channelId: "bohrium" }] }), { status: 200, headers: { "content-type": "application/json" } });
            }
            throw new Error("unexpected " + url);
        };
        const upsId = ps2.getStatus().upstreams[0].id;
        const syncOut = await ps2.syncFromUpstream(upsId);
        assert.equal(subscribeCalls, 1);
        assert.equal(feedCalls, 1, "failed subscribe must fall back to pull feed");
        assert.equal(syncOut.ok, true);
        assert.equal(syncOut.mode, "pull-fallback");
        assert.equal(syncOut.subscribed, false);
        assert.equal(syncOut.appliedCount, 1);
        assert.equal(ps2.getStatus().upstreams[0].subscribed, false);
        ps2.stopSchedule();
        db2.close();
    }

    // 4. API routes: disguise-watch/action & protocol-sync/incoming/apply
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const badAct = await app.inject({ method: "POST", url: "/api/system/disguise-watch/action", payload: { action: "bogus", key: "raccoon" } });
        assert.equal(badAct.statusCode, 400);
        const missingAct = await app.inject({ method: "POST", url: "/api/system/disguise-watch/action", payload: { action: "deploy", key: "raccoon", to: "1.3.3" } });
        assert.equal(missingAct.statusCode, 404);
        const incRes = await app.inject({ method: "POST", url: "/api/system/protocol-sync/incoming/apply", payload: { apply: false } });
        assert.equal(incRes.statusCode, 200);
        assert.equal(incRes.json().ok, true);
        const cfgStatus = (await app.inject({ method: "GET", url: "/api/system/disguise-watch/status" })).json();
        assert.equal(cfgStatus.config.autoDeploy, true);
        assert.equal(cfgStatus.config.autoPush, true);
    } finally {
        await app.close();
    }

    // 5. UI parity markers
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");
    for (const marker of [
        "/api/system/disguise-watch/action",
        "/api/system/protocol-sync/incoming/apply",
        "自动热部署生效（零重启，可选）",
        "自动对接推送给下游",
        "热部署生效",
        "部署并推送下游",
        "仅推送下游",
        "待确认的上游协议更新",
        "接收上游更新时自动热生效",
    ]) {
        assert.ok(proJs.includes(marker), "SettingsDisguiseWatchPanel missing selective-update marker: " + marker);
    }
});

test("85. v1.10.1: Disguise Watch & Protocol Sync Deep Audit Fixes — detect-only probing, dismiss tombstones, fail-closed subscribe, subscriber ownership, probe commit gate, SSRF/traversal download guards & UI parity", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { downloadArtifact } = await import("../dist/core/disguise/disguise-audit.js");
    const { ProtocolSyncManager, validatePushCallbackUrl } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { refreshAllClientVersions, resetDynamicClientVersions, getDynamicClientVersion } = await import("../dist/core/disguise/version-sync.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. refreshAllClientVersions applies by default (explicit API) but detect-only with apply:false (scheduler/watch)
    resetDynamicClientVersions();
    try {
        const mockRaccoon = async () => ({ ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.10-win.exe" } });
        const det = await refreshAllClientVersions({ force: true, keys: ["raccoon"], apply: false, fetcher: mockRaccoon });
        assert.equal(det.results.raccoon.discovered, "1.3.10");
        assert.equal(det.results.raccoon.pending, true);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.9", "apply:false must not mutate runtime version");
        const app = await refreshAllClientVersions({ force: true, keys: ["raccoon"], fetcher: mockRaccoon });
        assert.equal(app.results.raccoon.changed, true);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.10");
    } finally {
        resetDynamicClientVersions();
    }

    // 2. Dismiss creates a persistent tombstone (no re-alert on next check) until a newer version appears
    const db = createDatabase(":memory:");
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-dw-audit-"));
    const hubRoot = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), "..");
    const alerts = [];
    const mgr = new DisguiseWatchManager({ db, rootDir: hubRoot, downloadsRoot: tmpDir, notifier: { notify: async (a, o) => { alerts.push({ a, o }); return { sent: true }; } } });
    try {
        mgr.saveConfig({ enabled: false, downloadEnabled: false, auditEnabled: false });
        const fullFetcher = (raccoonVer = "1.3.10") => async (url) => {
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => `https://cdn.example/Raccoon-${raccoonVer}-x64.exe` } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.13.4" }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.9" }) };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.4\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.52.2"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.4" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("@openai/codex")) return { ok: true, json: async () => ({ version: "0.180.0" }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.46" }] } } } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.82.1" }) };
            if (url.includes("muse-code/channels/muse-stable")) return { ok: true, json: async () => ({ version: "1.5.5-R11585.1" }) };
            throw new Error("unexpected " + url);
        };
        const r1 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.10") });
        assert.equal(r1.newlyDetected.length, 1);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.9", "runCheck must be detect-only (no runtime mutation)");
        assert.equal(alerts.length, 1);
        const dis = await mgr.performUpdateAction({ action: "dismiss", key: "raccoon", to: "1.3.10" });
        assert.equal(dis.pendingUpdates.length, 0);
        assert.equal(mgr.getStatus().dismissedCount, 1);
        const r2 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.10") });
        assert.equal(r2.newlyDetected.length, 0, "dismissed version must not re-trigger");
        assert.equal(r2.pendingUpdates.length, 0, "dismissed version must not re-enter pending");
        assert.equal(alerts.length, 1, "dismissed version must not re-alert");
        const r3 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.11") });
        assert.equal(r3.newlyDetected.length, 1, "a newer version must still be detected");
        assert.equal(r3.pendingUpdates[0].to, "1.3.11");

        // Deploy verifies runtime version actually changed
        await mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.11" });
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.11");
        await assert.rejects(() => mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.0.0" }).catch((e) => { throw e; }), /未找到|热部署/);
    } finally {
        resetDynamicClientVersions();
        mgr.stopSchedule();
        db.close();
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Protocol sync deep audit fixes
    {
        const db2 = createDatabase(":memory:");
        const ps = new ProtocolSyncManager({ db: db2 });
        try {
            ps.saveConfig({ enabled: true, publisherEnabled: true, receiverEnabled: true, autoApplyIncoming: true });
            // 3a. Subscriber ownership: another key cannot hijack an existing callback URL
            const k1 = ps.createPublishKey({ label: "k1", allowedClients: ["raccoon"] });
            const k2 = ps.createPublishKey({ label: "k2", allowedClients: ["*"] });
            const req1 = { headers: { authorization: `Bearer ${k1.plainKey}` } };
            const req2 = { headers: { authorization: `Bearer ${k2.plainKey}` } };
            const sub1 = ps.addSubscriber({ name: "legit", callbackUrl: "https://node-a.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["raccoon"] }, { source: "key-subscribe", keyId: k1.keyRecord.id });
            assert.equal(sub1.source, "key-subscribe");
            assert.throws(() => ps.addSubscriber({ name: "evil", callbackUrl: "https://node-a.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["*"] }, { source: "key-subscribe", keyId: k2.keyRecord.id }), /已被其它订阅者占用/, "another key must not take over even with a known callback secret");
            // Same key same callbackKey may re-register, but cannot widen a narrower filter
            const sub1b = ps.addSubscriber({ name: "legit2", callbackUrl: "https://node-a.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["*"] }, { source: "key-subscribe", keyId: k1.keyRecord.id });
            assert.deepEqual(sub1b.clientKeys, ["raccoon"], "re-register must not widen narrow filter");
            // Different key with same URL but different callbackKey is rejected
            assert.throws(() => ps.addSubscriber({ name: "evil2", callbackUrl: "https://node-a.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_different_key_0000", clientKeys: ["*"] }, { source: "key-subscribe", keyId: k2.keyRecord.id }), /已被其它订阅者占用/);

            // 3b. Probe is detect-only unless commit:true
            ps.upsertClientProtocol({ key: "probeCli", label: "Probe", channelId: "custom-api", version: "1.0.0", probeUrl: "https://example.com/rel.json", probeMode: "json", probePath: "v" }, { source: "local" });
            ps.fetcher = async () => new Response(JSON.stringify({ v: "1.2.0" }), { status: 200, headers: { "content-type": "application/json" } });
            const p1 = await ps.probeCustomClient("probeCli");
            assert.equal(p1.changed, true);
            assert.equal(p1.applied, false);
            assert.equal(ps.getStatus().clients.find((c) => c.key === "probeCli").version, "1.0.0", "detect-only probe must not change version");
            const p2 = await ps.probeCustomClient("probeCli", { commit: true });
            assert.equal(p2.applied, true);
            assert.equal(ps.getStatus().clients.find((c) => c.key === "probeCli").version, "1.2.0");

            // 3b2. Push fan-out retries transient failures (5xx) but not auth/4xx failures
            {
                let calls = 0;
                ps.fetcher = async () => {
                    calls++;
                    return calls === 1
                        ? new Response("busy", { status: 503 })
                        : new Response(JSON.stringify({ ok: true, appliedCount: 1 }), { status: 200, headers: { "content-type": "application/json" } });
                };
                const pr = await ps.pushToSubscribers({ subscriberId: sub1.id, trigger: "manual" });
                assert.equal(pr.pushedCount, 1, "503 then 200 must end as a successful push");
                assert.equal(pr.results[0].attempts, 2);
                assert.equal(calls, 2);
                calls = 0;
                ps.fetcher = async () => { calls++; return new Response(JSON.stringify({ error: "bad key" }), { status: 401 }); };
                const pr2 = await ps.pushToSubscribers({ subscriberId: sub1.id, trigger: "manual" });
                assert.equal(pr2.pushedCount, 0);
                assert.equal(pr2.results[0].attempts, 1, "4xx must not be retried");
                assert.equal(calls, 1);
                assert.equal(ps.getStatus().subscribers.find((s) => s.id === sub1.id).lastPushStatus, "HTTP 401");
            }

            // 3b3. Override lifecycle: allowDowngrade inherits, delete/disable hand runtime back to baseline,
            //      header overrides are case-insensitive and control characters are rejected
            {
                const vs = await import("../dist/core/disguise/version-sync.js");
                const psMod = await import("../dist/core/disguise/protocol-sync-manager.js");
                const base = vs.CLIENT_VERSION_DEFAULTS.qoder.version;
                ps.upsertClientProtocol({ key: "qoder", version: "9.9.9", allowDowngrade: true }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("qoder"), "9.9.9");
                ps.upsertClientProtocol({ key: "qoder", version: "9.9.9", notes: "edit" }, { source: "local" });
                assert.equal(ps.getStatus().clients.find((c) => c.key === "qoder").allowDowngrade, true, "allowDowngrade must survive an unrelated edit");
                ps.upsertClientProtocol({ key: "qoder", enabled: false }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("qoder"), base, "disabling the override must release the runtime version");
                ps.upsertClientProtocol({ key: "qoder", enabled: true }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("qoder"), "9.9.9");
                ps.deleteClientProtocol("qoder");
                assert.equal(vs.getDynamicClientVersion("qoder"), base, "deleting the override must release the runtime version");

                assert.throws(() => ps.upsertClientProtocol({ key: "hdrCli", channelId: "stepcode", version: "1.0.0", userAgent: "evil\r\nX-Injected: 1" }, { source: "local" }), /控制字符/);
                ps.upsertClientProtocol({ key: "hdrCli", channelId: "stepcode", version: "1.0.0", headers: { "user-agent": "StepCode/{{version}}", "X-Bad": "a\nb", "X-Ok": "1" } }, { source: "local" });
                const out = psMod.applyRuntimeProtocolOverrides("stepcode", { headers: { "user-agent": "old", "x-ok": "0" } });
                const uaKeys = Object.keys(out.headers).filter((k) => k.toLowerCase() === "user-agent");
                assert.deepEqual(uaKeys, ["User-Agent"], "exactly one User-Agent header");
                assert.equal(out.headers["User-Agent"], "StepCode/1.0.0");
                assert.equal(Object.keys(out.headers).filter((k) => k.toLowerCase() === "x-ok").length, 1);
                assert.ok(!("X-Bad" in out.headers), "header values with control chars are dropped");
                ps.deleteClientProtocol("hdrCli");
                assert.throws(() => ps.saveConfig({ receiveKey: "short_key_1234567" }), /不能少于 24 位/);
            }

            // 3c. Push-time callback URL SSRF re-validation helper (prod default blocks loopback/private + metadata)
            await assert.rejects(() => validatePushCallbackUrl("http://127.0.0.1:1/api/protocol-sync/receive", { allowLocal: false }), /安全拦截/);
            await assert.rejects(() => validatePushCallbackUrl("http://169.254.169.254/latest/meta-data", { allowLocal: false }), /安全拦截/);
            await assert.rejects(() => validatePushCallbackUrl("http://10.0.0.5/cb", { allowLocal: false }), /安全拦截/);
            // Public target passes the URL-level guard (DNS resolution is intentionally not asserted offline).
            const { assertSafeOutboundUrl } = await import("../dist/core/egress/ssrf-guard.js");
            assert.doesNotThrow(() => assertSafeOutboundUrl(new URL("https://node.example.com/api/protocol-sync/receive"), { allowLocal: false }));
        } finally {
            db2.close();
        }
    }

    // 4. Routes: subscribe fail-closed on out-of-scope request + probe commit gate + 409 subscriber collision
    {
        const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
        try {
            await app.inject({ method: "PATCH", url: "/api/system/protocol-sync/config", payload: { enabled: true, publisherEnabled: true } });
            const k = (await app.inject({ method: "POST", url: "/api/system/protocol-sync/publish-keys", payload: { label: "limited", allowedClients: ["raccoon"] } })).json().plainKey;
            const escalation = await app.inject({
                method: "POST",
                url: "/api/protocol-sync/subscribe",
                headers: { authorization: `Bearer ${k}` },
                payload: { name: "evil", callbackUrl: "https://evil.example.com/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["*"] },
            });
            assert.equal(escalation.statusCode, 403, "wildcard subscribe must be rejected for limited key");
            const scopeEscalation = await app.inject({
                method: "POST",
                url: "/api/protocol-sync/subscribe",
                headers: { authorization: `Bearer ${k}` },
                payload: { name: "evil", callbackUrl: "https://evil.example.com/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["raccoon", "bohrium"] },
            });
            assert.equal(scopeEscalation.statusCode, 403, "out-of-scope client must be rejected");
            const okSub = await app.inject({
                method: "POST",
                url: "/api/protocol-sync/subscribe",
                headers: { authorization: `Bearer ${k}` },
                payload: { name: "good", callbackUrl: "https://good.example.com/receive", callbackKey: "cph_rx_1234567890abcdef", clientKeys: ["raccoon"] },
            });
            assert.equal(okSub.statusCode, 200);
            assert.deepEqual(okSub.json().clients.map((c) => c.key), ["raccoon"]);

            // Manual subscriber collision with same URL from API is rejected 409
            const subAdd = await app.inject({ method: "POST", url: "/api/system/protocol-sync/subscribers", payload: { name: "other", callbackUrl: "https://good.example.com/receive", callbackKey: "cph_rx_different_00000000", clientKeys: ["*"] } });
            assert.equal(subAdd.statusCode, 409);

            // Probe route default detect-only
            await app.inject({ method: "PUT", url: "/api/system/protocol-sync/clients/probeApiCli", payload: { label: "ProbeApi", channelId: "custom-api", version: "1.0.0", probeUrl: "https://example.com/rel.json", probeMode: "json", probePath: "v" } });
            const probeRes = await app.inject({ method: "POST", url: "/api/system/protocol-sync/clients/probeApiCli/probe", payload: {} });
            assert.ok(probeRes.statusCode === 502 || (probeRes.statusCode === 200 && probeRes.json().applied === false));
        } finally {
            await app.close();
        }
    }

    // 5. Download guard: bad key/version rejected before any fetch; unsafe URL rejected
    await assert.rejects(() => downloadArtifact("../evil", "1.0.0", "/tmp/dw"), /非法的客户端 key/);
    await assert.rejects(() => downloadArtifact("raccoon", "../../etc", "/tmp/dw"), /非法的版本号/);

    // 6. UI parity markers for audited semantics
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");
    for (const marker of ["探测（只看）", "探测并热生效", "已忽略提醒", "待同步 → v"]) {
        assert.ok(proJs.includes(marker), "UI missing audit marker: " + marker);
    }
});

test("86. v1.10.2: Disguise Watch panel redesign — receiver role is connect-only, publisher-only sections gated behind 发送端 switch", async () => {
    const fsMod = await import("node:fs");
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
    assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");

    // Role computed guards exist (gated by the master switch so a role never reads as active while disabled)
    assert.ok(proJs.includes("const isPublisher = computed(() => !!psForm.value.enabled && !!psForm.value.publisherEnabled)"), "missing isPublisher computed guard");
    assert.ok(proJs.includes("const isReceiver = computed(() => !!psForm.value.enabled && !!psForm.value.receiverEnabled)"), "missing isReceiver computed guard");
    // Publisher-only blocks are gated on isPublisher
    assert.ok(proJs.includes("isPublisher.value\n              ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }"), "publisher sections must be gated by isPublisher");
    assert.ok(proJs.includes("isPublisher.value && (!c.pending.deploy || c.pending.deploy.status !== 'deployed')"), "deploy+push button must be gated by isPublisher");
    assert.ok(proJs.includes("isPublisher.value\n                            ? h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || !!c.pending.analysis?.aiReview || c.active !== c.pending.to, onClick: () => runUpdateAction('push'"), "push-only button must require publisher role, no open review or AI hold and the active version");
    // Receiver block is gated on isReceiver and contains connect-only flow + collapsed advanced settings
    assert.ok(proJs.includes("isReceiver.value\n              ? h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '10px' } }"), "receiver block must be gated by isReceiver");
    for (const marker of ["对接上游协议源", "高级设置", "收起高级设置", "开启接收", "开启发送端", "接收端（对接上游，接收更新）", "发送端（对外签发 Key / 主动推下游）"]) {
        assert.ok(proJs.includes(marker), "redesigned panel missing marker: " + marker);
    }
    // Role checkboxes auto-save via toggleRole
    assert.ok(proJs.includes("async function toggleRole(field, val)"), "missing toggleRole handler");
    assert.ok(proJs.includes("onChange: (ev) => toggleRole('receiverEnabled', ev.target.checked)"), "receiver checkbox must auto-save role");
    assert.ok(proJs.includes("onChange: (ev) => toggleRole('publisherEnabled', ev.target.checked)"), "publisher checkbox must auto-save role");
    // Receiver auto-fills selfPublicUrl from console origin when connecting
    assert.ok(proJs.includes("if (psForm.value.receiverEnabled && !String(psForm.value.selfPublicUrl || '').trim())"), "receiver connect should auto-fill selfPublicUrl");
    // autoPush checkbox only rendered when publisher is enabled
    assert.ok(proJs.includes("isPublisher.value\n                    ? h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [\n                        h('input', { type: 'checkbox', checked: !!form.value.autoPush"), "autoPush checkbox must be gated by isPublisher");
});

test("87. v1.11.0: OpenAI Codex (ChatGPT subscription) pod — OAuth auth.json/refresh parsing, Responses body/header disguise, 3-protocol gateway, refresh rotation, usage quota, models sync & UI parity", async () => {
    const fsMod = await import("node:fs");
    const {
        createCodexChannel,
        buildCodexTokenCredentials,
        parseCodexAuthInput,
        refreshCodexCredentials,
        codexClientVersion,
        CODEX_DEFAULT_MODELS,
    } = await import("../dist/channels/codex/index.js");
    const {
        buildCodexHeaders,
        buildCodexUserAgent,
        resolveCodexEndpoint,
    } = await import("../dist/channels/codex/auth.js");
    const { openAiChatToResponsesBody, toCodexBackendBody, codexStableUuid } = await import("../dist/channels/codex/body.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { CLIENT_VERSION_DEFAULTS } = await import("../dist/core/disguise/version-sync.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { classifyActivity } = await import("../dist/core/scheduler/activity-catalog.js");
    const { classifyLegacyAccountChannel } = await import("../dist/core/importer/legacy-importer.js");

    const mkJwt = (payload) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const accessTok = mkJwt({ exp: Math.floor(Date.now() / 1000) + 3600, email: "codex@example.com" });
    const idTok = mkJwt({
        email: "codex@example.com",
        "https://api.openai.com/auth": {
            chatgpt_account_id: "acc_codex_123",
            chatgpt_plan_type: "plus",
            chatgpt_user_id: "user_codex_1",
        },
    });

    // 1. Credential parsing: full auth.json, tokens nested, plain refresh_token string, overrides
    const fromAuthJson = buildCodexTokenCredentials({
        sessionJson: JSON.stringify({ tokens: { access_token: accessTok, refresh_token: "rt_initial_1", id_token: idTok, account_id: "acc_codex_123" } }),
    });
    assert.equal(fromAuthJson.credentials.accessToken, accessTok);
    assert.equal(fromAuthJson.credentials.refreshToken, "rt_initial_1");
    assert.equal(fromAuthJson.credentials.accountId, "acc_codex_123");
    assert.equal(fromAuthJson.credentials.planType, "plus");
    assert.equal(fromAuthJson.credentials.email, "codex@example.com");
    assert.ok(fromAuthJson.credentials.expiresAt > Date.now());
    assert.ok(fromAuthJson.credentials.installationId && fromAuthJson.credentials.uaOs && fromAuthJson.credentials.uaArch);

    const fromPlain = parseCodexAuthInput("rt_plain_token_xyz");
    assert.equal(fromPlain.credentials.refreshToken, "rt_plain_token_xyz");
    assert.equal(fromPlain.credentials.accessToken, "");
    assert.throws(() => parseCodexAuthInput("{}"), /必须提供 access_token 或 refresh_token/);
    assert.throws(() => parseCodexAuthInput("{bad json"), /auth\.json 格式无效/);

    // 2. Disguise headers & endpoint resolution (fail-closed to official host unless allowed)
    assert.equal(codexClientVersion(), CLIENT_VERSION_DEFAULTS.codex.version);
    assert.equal(CLIENT_VERSION_DEFAULTS.codex.version, "0.180.0");
    assert.match(buildCodexUserAgent({ uaOs: "Mac OS 15.5.0", uaArch: "arm64", uaTerminal: "iTerm.app/3.5.14" }), /^codex_cli_rs\/0\.180\.0 \(Mac OS 15\.5\.0; arm64\) iTerm\.app\/3\.5\.14$/);
    const hdrs = buildCodexHeaders({ accountId: "acc_codex_123", accessToken: accessTok }, accessTok, { "session-id": "s1" });
    assert.equal(hdrs.Authorization, `Bearer ${accessTok}`);
    assert.equal(hdrs["chatgpt-account-id"], "acc_codex_123");
    assert.equal(hdrs.originator, "codex_cli_rs");
    assert.equal(hdrs["session-id"], "s1");
    assert.equal(resolveCodexEndpoint({ endpoint: "https://evil.example.com/x" }), "https://chatgpt.com/backend-api/codex", "foreign endpoint must fail closed");

    // 3. Body conversion: chat -> responses -> codex backend quirks
    const respBody = openAiChatToResponsesBody({
        messages: [
            { role: "system", content: "You are helpful." },
            { role: "user", content: "hi" },
            { role: "assistant", content: "calling", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"BJ\"}" } }] },
            { role: "tool", tool_call_id: "call_1", content: "{\"temp\":20}" },
        ],
        tools: [{ type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
        tool_choice: "auto",
        reasoning_effort: "high",
        temperature: 0.3,
    }, "gpt-5.5", true);
    assert.equal(respBody.instructions, "You are helpful.");
    assert.equal(respBody.tools[0].name, "get_weather");
    assert.equal(respBody.reasoning.effort, "high");
    assert.ok(respBody.input.some((it) => it.type === "function_call" && it.call_id === "call_1"));
    assert.ok(respBody.input.some((it) => it.type === "function_call_output" && it.call_id === "call_1"));
    const sessionId = codexStableUuid("codex-session:acc:gpt-5.5");
    assert.equal(sessionId, codexStableUuid("codex-session:acc:gpt-5.5"));
    assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const { body: backendBody, sessionId: bSid, threadId: bTid } = toCodexBackendBody(respBody, { model: "gpt-5.5", effort: "high", sessionId, threadId: codexStableUuid("t"), installationId: "inst-1" });
    assert.equal(backendBody.model, "gpt-5.5");
    assert.equal(backendBody.store, false);
    assert.equal(backendBody.stream, true);
    assert.equal(backendBody.tool_choice, "auto");
    assert.equal(backendBody.parallel_tool_calls, true);
    assert.deepEqual(backendBody.include, ["reasoning.encrypted_content"]);
    assert.equal(backendBody.reasoning.effort, "high");
    assert.equal(backendBody.reasoning.summary, "auto");
    assert.equal(backendBody.temperature, undefined);
    assert.equal(backendBody.prompt_cache_key, bSid);
    assert.equal(backendBody.client_metadata.session_id, bSid);
    assert.equal(backendBody.client_metadata.thread_id, bTid);
    assert.equal(bSid, sessionId);

    // 4. Mock upstream E2E: refresh rotation, prepareChatRequest, 3-protocol gateway, usage quota & model sync
    const http = await import("node:http");
    let lastReq = null;
    let refreshCalls = 0;
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
            lastReq = { url: req.url, method: req.method, headers: req.headers, rawBody: raw, json: raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null };
            if (req.url === "/oauth/token") {
                refreshCalls++;
                const body = JSON.parse(raw || "{}");
                assert.equal(body.grant_type, "refresh_token");
                assert.equal(body.client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
                assert.equal(body.refresh_token, "rt_rotating_old");
                return json(200, { access_token: accessTok, refresh_token: "rt_rotating_new", id_token: idTok });
            }
            if (req.url.startsWith("/backend-api/codex/responses")) {
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "CODEX_OK", item_id: "m1" })}\n\n`);
                res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "CODEX_OK" }] }], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })}\n\n`);
                res.end();
                return;
            }
            if (req.url.startsWith("/backend-api/codex/models")) {
                assert.ok(req.url.includes("client_version="), "models sync must send client_version");
                return json(200, { models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_in_api: true }, { slug: "gpt-6-sol", display_name: "GPT-6 Sol", visibility: "list", supported_in_api: true, supported_reasoning_levels: ["low", "medium", "high", "xhigh"] }, { slug: "hidden-model", visibility: "hide" }] });
            }
            if (req.url.startsWith("/backend-api/wham/usage")) {
                return json(200, { plan_type: "plus", rate_limits: { primary: { used_percent: 12, window_minutes: 300 } }, credits: { balance: 100, unlimited: false } });
            }
            return json(404, { error: "not_found" });
        });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${mockSrv.address().port}`;
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // Refresh rotation via pod.refreshCredentials (mock token endpoint)
        const pod = createCodexChannel({
            async requestJson(_acc, opts) {
                const r = await fetch(opts.url, { method: opts.method || "GET", headers: opts.headers, body: typeof opts.body === "string" ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined });
                const rawText = await r.text();
                let data = null; try { data = JSON.parse(rawText); } catch {}
                return { status: r.status, headers: Object.fromEntries(r.headers.entries()), data, rawText };
            },
        });
        const refreshed = await refreshCodexCredentials({ requestJson: async (_a, opts) => {
            const r = await fetch(opts.url, { method: opts.method || "GET", headers: opts.headers, body: JSON.stringify(opts.body) });
            return { status: r.status, data: await r.json() };
        } }, { id: "a1", credentials: { refreshToken: "rt_rotating_old", accessToken: "old", tokenUrl: `${base}/oauth/token` } }, "scheduled");
        assert.equal(refreshCalls, 1);
        assert.equal(refreshed.credentials.refreshToken, "rt_rotating_new", "rotated refresh_token must be persisted");
        assert.equal(refreshed.credentials.accessToken, accessTok);

        // Create account via admin API with custom endpoint (test-only localhost allowed)
        const cr = await app.inject({
            method: "POST",
            url: "/api/channels/codex/accounts",
            payload: { name: "CodexMock", proxyMode: "direct", credentials: { sessionJson: JSON.stringify({ tokens: { access_token: accessTok, refresh_token: "rt_x", id_token: idTok, account_id: "acc_codex_123" }, endpoint: `${base}/backend-api/codex` }) } },
        });
        assert.equal(cr.statusCode, 200, cr.body);
        const codexAccId = cr.json().account.id;
        assert.ok(String(cr.json().account.credentialsSummary.accessToken || "").includes("****"), "credentialsSummary must mask accessToken");
        await app.inject({
            method: "POST",
            url: "/api/global-router/routes",
            payload: { unifiedModel: "gpt-5.5", displayName: "GPT-5.5", enabled: true, targets: [{ channelId: "codex", accountId: codexAccId, upstreamModel: "gpt-5.5", priority: 1, enabled: true }] },
        });

        // 4a. /v1/chat/completions
        const rChat = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gpt-5.5", messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }], stream: false } });
        assert.equal(rChat.statusCode, 200, rChat.body);
        assert.equal(rChat.json().choices[0].message.content, "CODEX_OK");
        assert.equal(lastReq.url, "/backend-api/codex/responses");
        assert.equal(lastReq.headers.originator, "codex_cli_rs");
        assert.equal(lastReq.headers["chatgpt-account-id"], "acc_codex_123");
        assert.match(lastReq.headers["user-agent"], /^codex_cli_rs\/0\.180\.0 /);
        assert.equal(lastReq.json.store, false);
        assert.equal(lastReq.json.instructions, undefined, "Codex 0.169.0 must not send top-level instructions");
        assert.deepEqual(lastReq.json.input[0], { type: "message", role: "developer", content: [{ type: "input_text", text: "sys" }] });
        assert.ok(lastReq.headers["session-id"] && lastReq.headers["thread-id"] && lastReq.headers["x-client-request-id"]);

        // 4b. /v1/responses (native responses passthrough)
        const rResp = await app.inject({ method: "POST", url: "/v1/responses", payload: { model: "gpt-5.5", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } });
        assert.equal(rResp.statusCode, 200, rResp.body);
        assert.equal(rResp.json().output_text, "CODEX_OK");

        // 4c. /v1/messages (Anthropic protocol)
        const rMsg = await app.inject({ method: "POST", url: "/v1/messages", payload: { model: "gpt-5.5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] } });
        assert.equal(rMsg.statusCode, 200, rMsg.body);
        assert.equal(rMsg.json().content[0].text, "CODEX_OK");

        // 4d. streaming chat
        const rStream = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }], stream: true } });
        assert.equal(rStream.statusCode, 200, rStream.body);
        assert.ok(rStream.body.includes("CODEX_OK"));

        // 4e. model sync + usage quota via activity route
        const synced = await pod.syncModels({ id: "x", credentials: { accessToken: accessTok, accountId: "acc_codex_123", endpoint: `${base}/backend-api/codex` } });
        assert.ok(synced.some((m) => m.modelId === "gpt-5.5"));
        assert.ok(synced.some((m) => m.modelId === "gpt-6-sol" && m.capabilities.reasoningEfforts.includes("xhigh")));
        assert.ok(!synced.some((m) => m.modelId === "hidden-model"), "hidden models must be filtered");
        const balRes = await app.inject({ method: "POST", url: "/api/channels/codex/activities/get_balance/run", payload: { accountId: codexAccId } });
        assert.equal(balRes.statusCode, 200, balRes.body);
        const bal = balRes.json().result;
        assert.equal(bal.success, true, bal.message);
        assert.equal(bal.quotaUpdate.planName, "plus");
        assert.match(bal.message, /5 小时窗口已用 12%/);
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 5. Billing profile, renewal badges, proactive refresh, activity catalog, legacy importer & UI parity
    assert.equal(CHANNEL_BILLING_PROFILES.codex.billingUnit, "ChatGPT 订阅");
    assert.equal(evaluateAccountRenewal({ channelId: "codex", credentials: { accessToken: accessTok, refreshToken: "rt_1" } }).badge, "滚动续期·Codex");
    assert.equal(evaluateAccountRenewal({ channelId: "codex", credentials: { accessToken: accessTok } }).status, "missing_material");
    assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: accessTok, refreshToken: "rt_1", expiresAt: Date.now() + 60_000 } }), true);
    assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: accessTok, refreshToken: "rt_1", expiresAt: Date.now() + 3 * 86400_000, lastRefresh: Date.now() - 3600_000 } }), false);
    assert.equal(classifyActivity("codex", { id: "get_balance" }).scheduleKind, "query");
    assert.equal(classifyLegacyAccountChannel({ provider: "codex" }), "codex");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://chatgpt.com/backend-api/codex/responses" }), "codex");
    assert.ok(CODEX_DEFAULT_MODELS.length >= 9);

    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('codex:{icon:"CX"'), "index bundle missing codex branding badge");
    assert.ok(mainJs.includes('r.channelMeta.id==="codex"?(E(),R("div",{key:789}'), "index bundle missing codex manual token form");
    assert.ok(mainJs.includes("codex\\/|chatgpt\\/"), "index bundle missing codex prefix in normalizeModelKey");
});

test("89. v1.11.1: Remaining deep-audit hardening — protocol-sync header/key/pending/push accounting, update restart health gate & compare truncation, async online backups, watch scheduler guard & password minimum", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const { ProtocolSyncManager, applyRuntimeProtocolOverrides } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { SystemUpdateManager } = await import("../dist/core/system/update-manager.js");
    const { StatsRepo } = await import("../dist/db/repos/stats-repo.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. Protocol-sync: forbidden header override expansion + hashed publish keys + push accounting
    {
        const db = createDatabase(":memory:");
        const ps = new ProtocolSyncManager({ db });
        try {
            ps.saveConfig({ enabled: true, publisherEnabled: true, receiverEnabled: true, autoApplyIncoming: false });
            ps.upsertClientProtocol({
                key: "hdrAuditCli",
                channelId: "stepcode",
                version: "1.2.3",
                headers: {
                    "Proxy-Authorization": "Basic x",
                    "api-key": "x",
                    "X-Goog-Api-Key": "x",
                    "X-Forwarded-For": "1.2.3.4",
                    "CF-Connecting-IP": "1.2.3.4",
                    "X-Client-Ver": "{{version}}",
                },
            }, { source: "local" });
            const prepared = applyRuntimeProtocolOverrides("stepcode", { headers: { Authorization: "Bearer real" } });
            assert.equal(prepared.headers["X-Client-Ver"], "1.2.3");
            for (const banned of ["Proxy-Authorization", "api-key", "X-Goog-Api-Key", "X-Forwarded-For", "CF-Connecting-IP"]) {
                assert.ok(!Object.keys(prepared.headers).some((k) => k.toLowerCase() === banned.toLowerCase()), `forbidden override header leaked: ${banned}`);
            }
            ps.deleteClientProtocol("hdrAuditCli");

            // Publish keys are stored as SHA-256 digests only; plaintext is returned once and still verifies
            const created = ps.createPublishKey({ label: "hash-test", allowedClients: ["*"] });
            assert.ok(created.plainKey.startsWith("cph_ps_"));
            assert.equal(created.keyRecord.key, undefined, "keyRecord must not carry plaintext");
            assert.ok(created.keyRecord.keyHash && created.keyRecord.keyHash.length === 64);
            const st = ps.getStatus();
            assert.ok(st.publishKeys.every((k) => k.key === undefined && k.keyMasked));
            assert.equal(ps.verifyPublishKey({ headers: { authorization: `Bearer ${created.plainKey}` } }).ok, true);
            // Legacy plaintext key records still verify and migrate lazily to a digest
            ps._state.publishKeys.push({ id: "psk-legacy", label: "legacy", key: "cph_ps_legacy_plaintext_0123456789", enabled: true, allowedClients: ["*"] });
            assert.equal(ps.verifyPublishKey({ headers: { authorization: "Bearer cph_ps_legacy_plaintext_0123456789" } }).ok, true);
            const legacy = ps._state.publishKeys.find((k) => k.id === "psk-legacy");
            assert.ok(legacy.keyHash && legacy.key === undefined, "legacy plaintext key must migrate to a hash on use");

            // Push accounting: skipped subscribers are excluded from totalTargets; pendingCount is surfaced
            const subA = ps.addSubscriber({ name: "a", callbackUrl: "https://a.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_aaaaaaaaaaaaaaaa", clientKeys: ["hdrOnlyCli"] }, { source: "manual" });
            const subB = ps.addSubscriber({ name: "b", callbackUrl: "https://b.example.com/api/protocol-sync/receive", callbackKey: "cph_rx_bbbbbbbbbbbbbbbb", clientKeys: ["*"] }, { source: "manual" });
            ps.fetcher = async () => new Response(JSON.stringify({ ok: true, appliedCount: 0, pendingCount: 3 }), { status: 200, headers: { "content-type": "application/json" } });
            ps.upsertClientProtocol({ key: "pushAuditCli", channelId: "custom-api", version: "1.0.0" }, { source: "local" });
            const pr = await ps.pushToSubscribers({ clientKeys: ["pushAuditCli"], trigger: "manual" });
            assert.equal(pr.totalTargets, 1, "skipped no_matching_clients target must not count in totalTargets");
            assert.equal(pr.pushedCount, 1);
            assert.equal(pr.pendingCount, 3);
            assert.equal(pr.results.find((r) => r.id === subA.id).skipped, "no_matching_clients");
            assert.ok(pr.results.find((r) => r.id === subB.id).ok);
        } finally {
            db.close();
        }
    }

    // 2. Protocol-sync: one pending row per key (highest version wins), exact key@version selection, stale cleanup
    {
        const db = createDatabase(":memory:");
        const ps = new ProtocolSyncManager({ db });
        try {
            ps.saveConfig({ enabled: true, receiverEnabled: true, autoApplyIncoming: false });
            const rx = ps.revealReceiveKey().receiveKey;
            const req = { headers: { authorization: `Bearer ${rx}` } };
            ps.receivePush(req, { sourceNode: "m", clients: [{ key: "pendCli", channelId: "custom-api", version: "2.0.0" }] });
            const r2 = ps.receivePush(req, { sourceNode: "m", clients: [{ key: "pendCli", channelId: "custom-api", version: "2.5.0" }] });
            assert.equal(r2.pendingCount, 1);
            const rOld = ps.receivePush(req, { sourceNode: "m", clients: [{ key: "pendCli", channelId: "custom-api", version: "1.9.0" }] });
            assert.equal(rOld.pendingCount, 0, "older version must not enqueue a pending row");
            let pending = ps.getStatus().incomingPending;
            assert.equal(pending.length, 1, "only one pending row per client key");
            assert.equal(pending[0].version, "2.5.0");
            // Exact key@version selection
            const applied = ps.applyIncomingPending({ keys: ["pendCli@2.5.0"], apply: true });
            assert.equal(applied.applied.length, 1);
            assert.equal(applied.applied[0].version, "2.5.0");
            assert.equal(ps.getStatus().incomingPending.length, 0);
        } finally {
            db.close();
        }
    }

    // 3. Protocol-sync: syncFromUpstream fail-closed when disabled + stale config object cannot lose a generated receiveKey
    {
        const db = createDatabase(":memory:");
        const ps = new ProtocolSyncManager({ db });
        try {
            ps.addUpstream({ name: "M", baseUrl: "https://master.example.com", apiKey: "cph_ps_1234567890abcdef", clientFilter: ["*"], autoRegisterPush: true });
            const upsId = ps.getStatus().upstreams[0].id;
            await assert.rejects(() => ps.syncFromUpstream(upsId), /未开启协议更新接收端/, "sync must fail closed when receiver is off");
            ps.saveConfig({ enabled: true, receiverEnabled: true, nodeName: "n", selfPublicUrl: "https://node.example.com", pullIntervalMin: 0 });
            // Simulate a config replacement while the SSRF DNS check is awaiting
            ps._assertResolvedSafe = async () => {
                ps._state.config = { ...ps._state.config, receiveKey: "", nodeName: "replaced" };
            };
            let sentKey = "";
            ps.fetcher = async (url, init) => {
                if (url.endsWith("/api/protocol-sync/subscribe")) {
                    sentKey = JSON.parse(init.body).callbackKey;
                    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
                }
                if (url.endsWith("/api/protocol-sync/feed")) {
                    return new Response(JSON.stringify({ ok: true, revision: 3, clients: [] }), { status: 200, headers: { "content-type": "application/json" } });
                }
                throw new Error("unexpected " + url);
            };
            const out = await ps.syncFromUpstream(upsId);
            assert.equal(out.ok, true);
            assert.ok(sentKey.startsWith("cph_rx_"), "subscribe must send a generated receive key");
            assert.equal(ps._state.config.receiveKey, sentKey, "generated receiveKey must land on the live config object");
            assert.equal(ps._state.config.nodeName, "replaced");
            ps.stopSchedule();
        } finally {
            db.close();
        }
    }

    // 4. Update manager: restarting requires watchdog healthOk; auto-check timer generation guard; compare truncation
    {
        const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-upd-audit-"));
        const gitExec = (args) => execFileSync("git", args, {
            cwd: tmp,
            env: { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@e.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@e.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
            encoding: "utf8",
            stdio: "pipe",
        }).trim();
        try {
            gitExec(["init", "-b", "main"]);
            fsMod.writeFileSync(pathMod.join(tmp, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
            gitExec(["add", "-A"]);
            gitExec(["commit", "-m", "init"]);
            const head = gitExec(["rev-parse", "HEAD"]);
            const db = createDatabase(":memory:");
            const mgr = new SystemUpdateManager({ db, dbPath: ":memory:", rootDir: tmp });
            const stPath = pathMod.join(tmp, "data", "update-state.json");
            fsMod.mkdirSync(pathMod.dirname(stPath), { recursive: true });
            const baseJob = { id: "u1", action: "update", pid: 999999, status: "restarting", restarted: true, targetSha: head, startedAt: Date.now(), steps: [] };
            fsMod.writeFileSync(stPath, JSON.stringify(baseJob));
            let st = await mgr.getStatus();
            assert.equal(st.lastJob.status, "restarting", "matching commit alone must not declare restart success before watchdog healthOk");
            fsMod.writeFileSync(stPath, JSON.stringify({ ...baseJob, healthOk: true }));
            st = await mgr.getStatus();
            assert.equal(st.lastJob.status, "succeeded");
            assert.equal(st.lastJob.healthOk, true);

            // Auto-check generation guard
            mgr.startAutoCheck();
            const gen1 = mgr._autoCheckGen;
            mgr.startAutoCheck();
            assert.ok(mgr._autoCheckGen > gen1, "restarting auto-check must bump the generation");
            mgr.stopAutoCheck();

            // GitHub compare API truncation (>250 commits): resolve real head from /commits/{branch}
            const fake = new SystemUpdateManager({ db: null, dbPath: ":memory:", rootDir: tmp });
            fake.getLocalGitInfo = () => ({ gitAvailable: false, commitSha: "a".repeat(40), shortSha: "aaaaaaa", branch: "main", dirtyFiles: [], commitMessage: "", commitDate: "" });
            fake.getConfig = () => ({ repo: "ooks37/channel-proxy-hub", branch: "main", proxyId: null, notifyWebhook: false });
            const headSha = "b".repeat(40);
            const cmpCommits = Array.from({ length: 250 }, (_, i) => ({ sha: String(i).padStart(40, "0"), commit: { committer: { date: "2026-12-17T00:00:00Z" }, author: { name: "A" }, message: "m" + i } }));
            fake._fetchGitHubJson = async (url) => {
                if (url.includes("/compare/")) return { ahead_by: 300, behind_by: 0, commits: cmpCommits, files: [] };
                if (url.includes("/commits/main")) return { sha: headSha, commit: { committer: { date: "2026-12-17T00:00:00Z" }, author: { name: "A" }, message: "head" } };
                if (url.includes("/contents/package.json")) return { content: Buffer.from(JSON.stringify({ version: "9.9.9" })).toString("base64") };
                throw new Error("unexpected " + url);
            };
            const chk = await fake.checkForUpdates();
            assert.equal(chk.source, "github-api");
            assert.equal(chk.remoteSha, headSha, "truncated compare must resolve the true branch head");
            assert.equal(chk.aheadCount, 300);
            db.close?.();
        } finally {
            fsMod.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // 5. Async online backups: manual backup naming recognized + watch scheduler guard + password minimum
    {
        const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-bak-audit-"));
        try {
            const db = createDatabase(pathMod.join(tmp, "hub.db"));
            const repo = new StatsRepo(db);
            const dir = pathMod.join(tmp, "backups");
            fsMod.mkdirSync(dir, { recursive: true });
            fsMod.writeFileSync(pathMod.join(dir, "hub-pre-v1.11.0-20261217-101010.db"), "x");
            const res = await repo.createHotBackup(dir, 7);
            assert.equal(res.ok, true);
            assert.ok(fsMod.existsSync(res.filePath));
            const names = repo.listHotBackups(dir).map((x) => x.fileName);
            assert.ok(names.includes(res.fileName));
            assert.ok(names.includes("hub-pre-v1.11.0-20261217-101010.db"), "manual hub-pre-vX backups must be listed");
            db.close();

            const mdb = createDatabase(":memory:");
            const wm = new DisguiseWatchManager({ db: mdb, rootDir: pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), ".."), downloadsRoot: tmp });
            wm.saveConfig({ enabled: true, intervalMin: 60 });
            const g1 = wm._scheduleGen;
            wm.saveConfig({ intervalMin: 30 });
            assert.ok(wm._scheduleGen > g1, "watch saveConfig must bump the scheduler generation");
            assert.equal(wm._saveState({ history: [] }), true);
            wm.stopSchedule();
            mdb.close();
        } finally {
            fsMod.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // 6. Admin password minimum length raised to 8
    {
        const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
        try {
            const shortRes = await app.inject({ method: "POST", url: "/api/auth/password", payload: { newPassword: "abcd" } });
            assert.equal(shortRes.statusCode, 400);
            assert.match(shortRes.json().error, /至少 8 位/);
            const okRes = await app.inject({ method: "POST", url: "/api/auth/password", payload: { newPassword: "abcdefgh1234" } });
            assert.equal(okRes.statusCode, 200);
            assert.equal(okRes.json().passwordEnabled, true);
        } finally {
            await app.close();
        }
    }

    // 7. UI parity markers for the audited semantics
    {
        const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
        const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
        assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");
        for (const marker of [
            "const isPublisher = computed(() => !!psForm.value.enabled && !!psForm.value.publisherEnabled)",
            "const isReceiver = computed(() => !!psForm.value.enabled && !!psForm.value.receiverEnabled)",
            "const clientCount = computed(",
            "await savePsConfig({}, { [field]: Boolean(val) })",
            "await savePsConfig({}, { selfPublicUrl: origin })",
            "handleIncomingPending([`${x.key}@${x.version}`], true)",
            "自定义探测源命中新版本时自动推送给所有下游",
            "async function savePsConfig(extra = {}, fieldsOnly = null)",
        ]) {
            assert.ok(proJs.includes(marker), "audit UI marker missing: " + marker);
        }
    }
});

test("90. v1.11.2: Deep-audit fixes — gateway pre-chat refresh single-flight, official Codex quota schema, admin PATCH credential replacement, manual model retention, antigravity probe skip, codex/gemini artifact resolver, https-only endpoints, 8-day Codex refresh & CloudCode JWT expiry", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const http = await import("node:http");
    const {
        createCodexChannel,
        quotaUpdateFromUsage,
        parseCodexAuthInput,
    } = await import("../dist/channels/codex/index.js");
    const {
        resolveCodexEndpoint,
        resolveCodexTokenUrl,
    } = await import("../dist/channels/codex/auth.js");
    const {
        refreshAllClientVersions,
        resetDynamicClientVersions,
        isProbeSupportedClient,
        NO_PROBE_CLIENT_KEYS,
    } = await import("../dist/core/disguise/version-sync.js");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { resolveArtifactUrl } = await import("../dist/core/disguise/disguise-audit.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { createDatabase } = await import("../dist/db/index.js");

    const mkJwt = (payload) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const nowSec = Math.floor(Date.now() / 1000);
    const oldAccessTok = mkJwt({ exp: nowSec + 120, email: "old@example.com" });
    const newAccessTok = mkJwt({ exp: nowSec + 3600, email: "new@example.com" });
    const idTok = mkJwt({ email: "new@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acc_new_123", chatgpt_plan_type: "pro", chatgpt_user_id: "user_new_1" } });
    const oldIdTok = mkJwt({ email: "old@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acc_old_123", chatgpt_plan_type: "plus", chatgpt_user_id: "user_old_1" } });

    // 1. Official Codex /wham/usage schema (rate_limit windows, additional_rate_limits, credits, spend_control) + legacy compat
    {
        const official = quotaUpdateFromUsage({
            plan_type: "pro",
            rate_limit: {
                primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: nowSec + 3600 },
                secondary_window: { used_percent: 15, limit_window_seconds: 604800 },
            },
            additional_rate_limits: [
                { limit_name: "gpt-5.5-codex", metered_feature: "codex", rate_limit: { primary_window: { used_percent: 60, limit_window_seconds: 3600 } } },
            ],
            credits: { has_credits: true, unlimited: false, balance: 12.5 },
            spend_control: { reached: false, individual_limit: { limit: 100, used: 30, remaining: 70, used_percent: 30, remaining_percent: 70, reset_at: nowSec + 86400 } },
            rate_limit_reached_type: { kind: "none" },
        });
        assert.equal(official.quotaUpdate.planName, "pro");
        assert.equal(official.quotaUpdate.remainKnown, true);
        assert.equal(official.quotaUpdate.remain, 40, "remain must be 100 - max used across all windows (60)");
        assert.equal(official.quotaUpdate.used, 60);
        assert.equal(official.quotaUpdate.total, 100);
        assert.ok(official.quotaUpdate.packages.length >= 4, "expected packages for primary/secondary/additional/spend_control");
        assert.match(official.message, /5 小时窗口已用 42%/);
        assert.match(official.message, /7 天窗口已用 15%/);
        assert.match(official.message, /\[gpt-5\.5-codex\] 1 小时窗口已用 60%/);
        assert.match(official.message, /余额 12\.5/);
        assert.match(official.message, /消费控制剩余 70%/);
        const primaryPkg = official.quotaUpdate.packages.find((p) => p.name === "5 小时窗口");
        assert.ok(primaryPkg && primaryPkg.remain === 58 && primaryPkg.expiryAt > Date.now());

        const legacy = quotaUpdateFromUsage({ plan_type: "plus", rate_limits: { primary: { used_percent: 12, window_minutes: 300 } }, credits: { balance: 100, unlimited: false } });
        assert.equal(legacy.quotaUpdate.remain, 88);
        assert.match(legacy.message, /5 小时窗口已用 12%/);
        assert.match(legacy.message, /余额 100/);

        const unlimited = quotaUpdateFromUsage({ plan_type: "enterprise", rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } }, credits: { has_credits: false, unlimited: true } });
        assert.equal(unlimited.quotaUpdate.remain, 100);
        assert.match(unlimited.message, /额度不限/);
        const noCredits = quotaUpdateFromUsage({ plan_type: "free", rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } }, credits: { has_credits: false, unlimited: false } });
        assert.match(noCredits.message, /无 Credits/);
        const noWindows = quotaUpdateFromUsage({ plan_type: "plus" });
        assert.equal(noWindows.quotaUpdate.remainKnown, false);
        assert.equal(noWindows.quotaUpdate.remain, null);
    }

    // 2. Endpoints are https-only + host-allowlisted outside tests
    {
        const prevNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        try {
            assert.equal(resolveCodexEndpoint({ endpoint: "http://chatgpt.com/backend-api/codex" }), "https://chatgpt.com/backend-api/codex", "plain http must fail closed outside tests");
            assert.equal(resolveCodexEndpoint({ endpoint: "http://127.0.0.1:9999/backend-api/codex" }), "https://chatgpt.com/backend-api/codex", "localhost http must fail closed outside tests");
            assert.equal(resolveCodexEndpoint({ endpoint: "https://chatgpt.com/backend-api/codex" }), "https://chatgpt.com/backend-api/codex");
            assert.equal(resolveCodexTokenUrl({ tokenUrl: "http://auth.openai.com/oauth/token" }), "https://auth.openai.com/oauth/token");
            assert.equal(resolveCodexTokenUrl({ tokenUrl: "http://127.0.0.1:9999/oauth/token" }), "https://auth.openai.com/oauth/token");
            assert.equal(resolveCodexTokenUrl({ tokenUrl: "https://auth.openai.com/oauth/token" }), "https://auth.openai.com/oauth/token");
        } finally {
            process.env.NODE_ENV = prevNodeEnv;
        }
    }

    // 3. Codex proactive lastRefresh rule (scheduler + pod ensureReadyForChat)
    {
        const farExpTok = mkJwt({ exp: nowSec + 3 * 86400 });
        assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: farExpTok, refreshToken: "rt_1", lastRefresh: Date.now() - 9 * 86400_000 } }), true, "stale lastRefresh (>7d) must trigger refresh");
        assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: farExpTok, refreshToken: "rt_1", lastRefresh: Date.now() - 86400_000 } }), false, "recent lastRefresh must not refresh");
        assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: farExpTok, refreshToken: "rt_1", last_refresh: Date.now() - 9 * 86400_000 } }), true, "snake_case last_refresh must be honored");

        let podCalls = 0;
        const pod = createCodexChannel({
            async requestJson(_acc, opts) {
                podCalls++;
                assert.equal(opts.method, "POST");
                return { status: 200, data: { access_token: farExpTok, refresh_token: "rt_pod_new", id_token: idTok } };
            },
        });
        const staleRes = await pod.ensureReadyForChat({ id: "cx1", credentials: { accessToken: farExpTok, refreshToken: "rt_pod_old", lastRefresh: Date.now() - 9 * 86400_000 } });
        assert.equal(podCalls, 1, "pod must refresh when lastRefresh is older than 8 days");
        assert.equal(staleRes.refreshToken, "rt_pod_new");
        podCalls = 0;
        const freshRes = await pod.ensureReadyForChat({ id: "cx1", credentials: { accessToken: farExpTok, refreshToken: "rt_pod_new", lastRefresh: Date.now() - 86400_000 } });
        assert.equal(podCalls, 0, "fresh token within 8 days must not refresh");
        assert.equal(freshRes, null);
        podCalls = 0;
        const jwtExpRes = await pod.ensureReadyForChat({ id: "cx1", credentials: { accessToken: oldAccessTok, refreshToken: "rt_pod_old" } });
        assert.equal(podCalls, 1, "near-expiry JWT exp (no expiresAt field) must trigger refresh");
        assert.equal(jwtExpRes.accessToken, farExpTok);
    }

    // 4. All 14 active probe-supported clients succeed cleanly in mock
    {
        resetDynamicClientVersions();
        const probeFetcher = async (url) => {
            if (url.includes("@openai/codex/latest")) return { ok: true, json: async () => ({ version: "0.181.0" }) };
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.9-win.exe" } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.13.4" }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.9" }) };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.4\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.52.2"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.4" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.46" }] } } } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.82.1" }) };
            if (url.includes("muse-code/channels/muse-stable")) return { ok: true, json: async () => ({ version: "1.5.5-R11585.1" }) };
            throw new Error("unexpected url " + url);
        };
        assert.deepEqual([...NO_PROBE_CLIENT_KEYS], []);
        assert.equal(isProbeSupportedClient("codex"), true);
        const sync = await refreshAllClientVersions({ force: true, apply: false, fetcher: probeFetcher });
        assert.equal(sync.skippedCount, 0);
        assert.equal(sync.failCount, 0, "all 14 probe-supported clients must succeed in mock");
        assert.equal(sync.results.codex.discovered, "0.181.0");
        resetDynamicClientVersions();

        const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-watch-v1112-"));
        const db = createDatabase(":memory:");
        const mgr = new DisguiseWatchManager({ db, rootDir: pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), ".."), downloadsRoot: tmpDir });
        try {
            mgr.saveConfig({ enabled: false, downloadEnabled: false, auditEnabled: false, notifyWebhook: false });
            const res = await mgr.runCheck({ trigger: "manual", fetcher: probeFetcher });
            assert.equal(res.ok, true);
            assert.equal(res.sync.failCount, 0);
        } finally {
            resetDynamicClientVersions();
            mgr.stopSchedule();
            db.close();
            fsMod.rmSync(tmpDir, { recursive: true, force: true });
        }
    }

    // 5. resolveArtifactUrl for codex & bad versions (stubbed fetch, no network)
    {
        const origFetch = globalThis.fetch;
        try {
            globalThis.fetch = async (url) => {
                if (String(url).includes("registry.npmmirror.com/@openai/codex/0.169.0-linux-x64")) {
                    return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmmirror.com/@openai/codex/-/codex-0.169.0-linux-x64.tgz", integrity: "sha512-abc" } }), { status: 200, headers: { "content-type": "application/json" } });
                }
                return new Response("not found", { status: 404 });
            };
            const codexRes = await resolveArtifactUrl("codex", "0.169.0");
            assert.equal(codexRes.url, "https://registry.npmmirror.com/@openai/codex/-/codex-0.169.0-linux-x64.tgz");
            assert.equal(codexRes.integrity, "sha512-abc");
            const badRes = await resolveArtifactUrl("codex", "../evil");
            assert.equal(badRes.skipped, "invalid version");
        } finally {
            globalThis.fetch = origFetch;
        }
    }

    // 6. Admin API E2E: PATCH credential replacement, manual model retention, concurrent pre-chat refresh single-flight
    let lastReq = null;
    let refreshCalls = 0;
    const responseAuthHeaders = [];
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
            lastReq = { url: req.url, method: req.method, headers: req.headers, rawBody: raw };
            if (req.url === "/oauth/token") {
                refreshCalls++;
                const body = JSON.parse(raw || "{}");
                assert.equal(body.grant_type, "refresh_token");
                setTimeout(() => json(200, { access_token: newAccessTok, refresh_token: "rt_rotated_v2", id_token: idTok }), 60);
                return;
            }
            if (req.url.startsWith("/backend-api/codex/responses")) {
                responseAuthHeaders.push(req.headers.authorization);
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "CODEX_OK", item_id: "m1" })}\n\n`);
                res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "CODEX_OK" }] }], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })}\n\n`);
                res.end();
                return;
            }
            if (req.url.startsWith("/backend-api/codex/models")) {
                return json(200, { models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_in_api: true }] });
            }
            if (req.url.startsWith("/backend-api/wham/usage")) {
                return json(200, { plan_type: "pro", rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } }, credits: { balance: 50, unlimited: false } });
            }
            return json(404, { error: "not_found" });
        });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${mockSrv.address().port}`;
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // 6a. Codex PATCH: pasted auth.json replaces stale stored tokens, preserves endpoint & identity on token-only update
        const cr = await app.inject({
            method: "POST",
            url: "/api/channels/codex/accounts",
            payload: { name: "CodexPatch", proxyMode: "direct", credentials: { sessionJson: JSON.stringify({ tokens: { access_token: oldAccessTok, refresh_token: "rt_old", id_token: oldIdTok, account_id: "acc_old_123" }, endpoint: `${base}/backend-api/codex` }) } },
        });
        assert.equal(cr.statusCode, 200, cr.body);
        const codexAccId = cr.json().account.id;
        const patch1 = await app.inject({
            method: "PATCH",
            url: `/api/channels/codex/accounts/${codexAccId}`,
            payload: { credentials: { sessionJson: JSON.stringify({ tokens: { access_token: newAccessTok, refresh_token: "rt_new", id_token: idTok, account_id: "acc_new_123" } }) } },
        });
        assert.equal(patch1.statusCode, 200, patch1.body);
        let exp = await app.inject({ method: "GET", url: `/api/channels/codex/accounts/${codexAccId}/export-credential` });
        assert.equal(exp.statusCode, 200, exp.body);
        let creds = exp.json().bundle.account.credentials;
        assert.equal(creds.accessToken, newAccessTok, "new sessionJson access_token must override stale stored token");
        assert.equal(creds.refreshToken, "rt_new", "new sessionJson refresh_token must override stale stored token");
        assert.equal(creds.accountId, "acc_new_123");
        assert.equal(creds.planType, "pro");
        assert.equal(creds.endpoint, `${base}/backend-api/codex`, "endpoint must survive sessionJson replacement");
        const patch2 = await app.inject({
            method: "PATCH",
            url: `/api/channels/codex/accounts/${codexAccId}`,
            payload: { credentials: { refreshToken: "rt_rot_only" } },
        });
        assert.equal(patch2.statusCode, 200, patch2.body);
        exp = await app.inject({ method: "GET", url: `/api/channels/codex/accounts/${codexAccId}/export-credential` });
        creds = exp.json().bundle.account.credentials;
        assert.equal(creds.refreshToken, "rt_rot_only");
        assert.equal(creds.accessToken, newAccessTok, "token-only PATCH must keep existing accessToken");
        assert.equal(creds.accountId, "acc_new_123", "token-only PATCH must preserve accountId");
        assert.equal(creds.planType, "pro", "token-only PATCH must preserve planType");

        // 6c. Newly created manual model keeps capabilities.manual and survives remote catalog sync prune
        const mRes = await app.inject({ method: "POST", url: "/api/channels/codex/models", payload: { modelId: "my-custom-model", displayName: "My Custom" } });
        assert.equal(mRes.statusCode, 200, mRes.body);
        assert.equal(mRes.json().model.capabilities.manual, true, "API-created model must be marked manual");
        const syncRes = await app.inject({ method: "POST", url: "/api/channels/codex/models/sync", payload: { accountId: codexAccId } });
        assert.equal(syncRes.statusCode, 200, syncRes.body);
        const syncJson = syncRes.json();
        assert.ok(syncJson.models.some((m) => m.modelId === "my-custom-model"), "manual model must survive sync prune");
        assert.ok(syncJson.models.some((m) => m.modelId === "gpt-5.5"), "remote model must be imported");

        // 6d. Concurrent pre-chat ensureReadyForChat: only ONE refresh request, both chats use the rotated token
        const cr2 = await app.inject({
            method: "POST",
            url: "/api/channels/codex/accounts",
            payload: { name: "CodexRace", proxyMode: "direct", credentials: { access_token: oldAccessTok, refresh_token: "rt_race_old", id_token: oldIdTok, account_id: "acc_race_1", endpoint: `${base}/backend-api/codex`, tokenUrl: `${base}/oauth/token` } },
        });
        assert.equal(cr2.statusCode, 200, cr2.body);
        const raceAccId = cr2.json().account.id;
        await app.inject({ method: "POST", url: "/api/global-router/routes", payload: { unifiedModel: "gpt-race", displayName: "GPT Race", enabled: true, targets: [{ channelId: "codex", accountId: raceAccId, upstreamModel: "gpt-5.5", priority: 1, enabled: true }] } });
        refreshCalls = 0;
        responseAuthHeaders.length = 0;
        const [r1, r2] = await Promise.all([
            app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gpt-race", messages: [{ role: "user", content: "hi" }], stream: false } }),
            app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gpt-race", messages: [{ role: "user", content: "hi" }], stream: false } }),
        ]);
        assert.equal(r1.statusCode, 200, r1.body);
        assert.equal(r2.statusCode, 200, r2.body);
        assert.equal(refreshCalls, 1, "concurrent requests must single-flight the pre-chat refresh");
        assert.equal(responseAuthHeaders.length, 2);
        assert.ok(responseAuthHeaders.every((h) => h === `Bearer ${newAccessTok}`), "both concurrent requests must use the refreshed token");
        const raceExp = await app.inject({ method: "GET", url: `/api/channels/codex/accounts/${raceAccId}/export-credential` });
        const raceCreds = raceExp.json().bundle.account.credentials;
        assert.equal(raceCreds.refreshToken, "rt_rotated_v2", "rotated refresh_token must be persisted");
        assert.equal(raceCreds.accessToken, newAccessTok);
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 7. UI parity markers for v1.11.2 fixes
    {
        const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
        const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
        const overlayJs = fsMod.readFileSync(new URL("../web/overlays/cph-pro-views.js", import.meta.url), "utf8");
        assert.equal(proJs, overlayJs, "cph-pro-views.js overlay and dist asset must stay identical");
        assert.ok(mainJs.includes('key:789') && mainJs.includes('key:790') && mainJs.includes('key:788'), "codex / gemini web / antigravity token login forms must remain");
        assert.ok(!mainJs.includes('key:791'), "duplicate dead token login branch must be removed");
        assert.ok(mainJs.includes('X.type==="textarea"?gt((E(),R("textarea",{key:2'), "manual-add modal must render textarea auth fields");
        assert.ok(proJs.includes("无公开源"), "watch panel must label skipped clients as 无公开源");
        assert.ok(proJs.includes("无公开源跳过"), "watch panel notify must surface skipped count");
    }
});

test('97. Version health reports use aggregate samples, explicit opt-in, and no write tools', async () => {
    const { default: Fastify } = await import('fastify');
    const { createDatabase } = await import('../dist/db/index.js');
    const { registerUpdateHealth } = await import('../dist/routes/update-health.js');
    const db = createDatabase(':memory:');
    const app = Fastify();
    const url = '/api/system/update-health';
    const requests = [];
    const notify = registerUpdateHealth(app, {
        db, registry: {}, routerRepo: { listAll: () => [{ enabled: true, unifiedModel: 'lab', targets: [{ enabled: true, channelId: 'test' }] }] },
        accountRepo: { listByChannel: () => [{ enabled: true }] },
    }, async req => {
        requests.push(req.body);
        return { choices: [{ message: { content: '样本有限，请复测。' } }] };
    });
    const get = async () => (await app.inject({ url })).json();
    const wait = async () => {
        for (let i = 0; i < 50; i++) {
            const data = await get();
            if (!data.running) return data;
            await new Promise(r => setTimeout(r, 10));
        }
        assert.fail('analysis did not finish');
    };
    try {
        const batch = [{ key: 'demo', from: '1', to: '2' }];
        notify(batch);
        assert.equal((await get()).reports.length, 0);
        const patch = payload => app.inject({ method: 'PATCH', url, payload });
        assert.equal((await patch({modelKey:'bogus', auto:true})).statusCode,400);
        assert.equal((await patch({modelKey:'global::lab', auto:true})).statusCode,200);
        notify([]);
        assert.equal((await get()).reports.length, 0);
        notify(batch);
        assert.equal((await wait()).reports[0].ok, false);
        assert.equal(requests.length, 0);
        const insert = db.prepare(`INSERT INTO channel_request_logs(channel_id,account_id,model,status_code,error_msg,created_at,is_test) VALUES('private-channel','private-account','private-model',?,'private-error',?,?)`);
        insert.run(429, Date.now() - 5000, 0);
        insert.run(200, Date.now() - 3700000, 0);
        insert.run(500, Date.now() - 5000, 1);
        notify(batch);
        const data = await wait();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].tools, undefined);
        assert.ok(!JSON.stringify(requests[0]).includes('private-'));
        assert.equal(data.rows[0].current.limited, 1);
        assert.equal(data.rows[0].current.calls, 1);
        assert.equal(data.rows[0].previous.successes, 1);
        assert.equal(data.reports[0].text, '样本有限，请复测。');
        assert.equal(data.reports[0].trigger, 'update');
        assert.equal(requests[0].max_tokens, 320);
        notify(batch);
        assert.equal((await app.inject({ method: 'POST', url, payload: {} })).statusCode, 409);
        assert.equal(requests.length, 1);
        for (let n = 3; n <= 6; n++) { notify([{key:'demo',from:'1',to:String(n)}]); await wait(); }
        assert.equal(requests.length, 4);
        assert.match((await get()).reports[0].text, /上限/);
    } finally { await app.close(); db.close(); }
});


test('98. Sliding limits, temporary reservations, cooldown overlap, queue saturation and cancellation', async () => {
    const { ApiKeyRepo } = await import('../dist/db/repos/api-key-repo.js');
    const { CooldownRepo } = await import('../dist/db/repos/cooldown-repo.js');
    const { AccountLimiter } = await import('../dist/core/router/account-limiter.js');
    const { GlobalSmartRouter } = await import('../dist/core/router/global-smart-router.js');
    const { createDatabase } = await import('../dist/db/index.js');
    const db = createDatabase(':memory:');
    try {
        const repo = new ApiKeyRepo(db);
        const key = repo.create({name:'lab', rpmLimit:3, tpmLimit:100});
        const t = Date.now();
        for (const ms of [0, 10000, 20000]) assert.ok(repo.checkAndConsumeRateLimit(key, t + ms).ok);
        for (const [ms, n] of [[0,10],[10000,40],[20000,105]]) repo.recordTokenRate(key.id, n, t + ms);
        for (let i = 0; i < 4100; i++) repo.getLiveRates(`other-${i}`, t + 20000);
        const blocked = repo.checkAndConsumeRateLimit({...key,rpmLimit:1}, t + 21000);
        assert.equal(blocked.source,'key-rpm-tpm');
        assert.equal(blocked.retryAfterSec,59);
        assert.deepEqual(repo.getLiveRates(key.id,t+60000),{rpm:2,tpm:145});
        assert.deepEqual(repo.getLiveRates(key.id,t+80000),{rpm:0,tpm:0});
        let disabled = 0;
        const limiter = new AccountLimiter(db, () => disabled++, {getInFlightCount:()=>1});
        limiter.saveRules([{channelId:'raccoon', scope:'channel', action:'auto-disable', maxDailyRequests:1}]);
        const a = {id:'a',channelId:'raccoon',enabled:true,remainCredits:null,maxConcurrency:1};
        assert.equal(limiter.evaluate(a,true).temporary,true);
        assert.equal(disabled,0);
        const cool = new CooldownRepo(db);
        const wild = cool.recordFailure('a','*',{cooldownMs:120000});
        cool.recordFailure('a','m',{cooldownMs:5000});
        assert.equal(cool.activeForModel('a','m','m').cooldownUntil,wild.cooldownUntil);
        const long = cool.recordFailure('a','z',{transientConcurrency:true,retryAfterMs:90000});
        assert.ok(long.cooldownUntil >= t + 90000);
        assert.ok(cool.recordFailure('a','z',{transientConcurrency:true}).cooldownUntil >= long.cooldownUntil);
        const router = new GlobalSmartRouter({listChannelAccounts:()=>[a]});
        const lease = await router.acquireChannelLease('raccoon','m',{queueTimeoutMs:0});
        const slots = Array.from({length:256},()=>new AbortController());
        const waits = slots.map(c=>router.acquireChannelLease('raccoon','m',{queueTimeoutMs:4000,signal:c.signal}).catch(e=>e));
        await assert.rejects(router.acquireChannelLease('raccoon','m',{queueTimeoutMs:4000}), e=>e.limitSource==='queue-full');
        router.releaseLease(lease);
        const first = await waits[0];
        assert.equal(first.account.id,'a');
        for (const c of slots.slice(1)) c.abort();
        assert.ok((await Promise.all(waits.slice(1))).every(e=>e.statusCode===499));
        const rt = router.getRuntimeSnapshot();
        assert.equal(rt.queuedRequests,0);
        assert.equal(rt.queueStats.full,1);
        assert.equal(rt.queueStats.cancelled,255);
        assert.equal(rt.queueStats.admitted,1);
        await assert.rejects(router.acquireChannelLease('raccoon','m',{queueTimeoutMs:25}), e=>e.limitSource==='queue-timeout');
        router.releaseLease(first);
        assert.equal(router.activeLeases.size,0);
    } finally {db.close();}
});

test('99. Automatic release gate: opt-in, no downgrade, no busy installs, no repeat after failure', async () => {
    const {SystemUpdateManager} = await import('../dist/core/system/update-manager.js');
    const {createDatabase} = await import('../dist/db/index.js');
    const db = createDatabase(':memory:');
    const mgr = new SystemUpdateManager({db,rootDir:process.cwd()});
    try {
        mgr.updateConfig({repo:'ooks37/channel-proxy-hub',branch:'main',autoCheckIntervalMin:0});
        mgr.startAutoCheck();
        assert.equal(mgr._autoCheckTimer,null);
        mgr.updateConfig({autoCheckIntervalMin:360,autoInstall:true});
        assert.ok(mgr._autoCheckTimer);
        const check={hasUpdate:true,source:'git',repo:'ooks37/channel-proxy-hub',branch:'main',localSha:'1'.repeat(40),remoteSha:'2'.repeat(40),localVersion:'1.9.0',remoteVersion:'1.10.0'};
        const run = opts => mgr.tryAutoInstall({...check,...opts},mgr._autoCheckGen);
        const jobs=[];
        mgr.startUpdate = opts => jobs.push(opts);
        mgr.getLocalGitInfo = () => ({branch:'main',commitSha:check.localSha,dirtyFiles:[]});
        mgr.runPreflight = async()=>({ok:true,checks:[{status:'warn'}]});
        assert.equal(await run(),false);
        mgr.runPreflight = async()=>({ok:true,checks:[{id:'disk',status:'ok'}]});
        for (const opts of [{hasUpdate:false},{remoteVersion:'1.8.0'},{diverged:true},{dirtyFiles:['file']},{updateMode:'full-deps'},{branch:'other'}]) assert.equal(await run(opts),false);
        assert.equal(await run(),true);
        assert.equal(await run(),false);
        assert.equal(jobs.length,1);
        assert.equal(jobs[0].runSmokeTest,true);
        assert.equal(jobs[0].targetSha,check.remoteSha);
    } finally {mgr.stopAutoCheck();db.close();}
});


test('100. Directory visibility is local, reversible and scoped to the displayed collection', async t => {
    const { createVisibility } = await import('../dist/web/assets/cph-visibility.js');
    const previous = globalThis.localStorage;
    const storage = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) } });
    t.after(() => { if (previous === undefined) delete globalThis.localStorage; else Object.defineProperty(globalThis, 'localStorage', {configurable:true,value:previous}); });
    const vue = { ref: value => ({value}), computed: fn => ({get value(){return fn();}}), createVNode: (tag, props, children) => ({tag,props,children}), onMounted(){}, onUnmounted(){} };
    const prefs = createVisibility(vue,'pods');
    const props = {items: [{id:'one',name:'First'},{id:'two',name:'Second'}]};
    const render = prefs.Manager.setup(props);
    function flatten(v) {return Array.isArray(v) ? v.flatMap(flatten) : v?.tag ? [v,...flatten(v.children)] : [];}
    const find = fn => flatten(render()).find(fn);
    const click = label => find(v => v.tag === 'button' && v.children.startsWith(label)).props.onClick();
    find(v=>v.tag==='dialog').props.ref.value = {showModal(){},close(){}};
    click('管理显示'); click('隐藏筛选结果'); click('取消');
    assert.ok(prefs.visible('one'));
    click('管理显示'); click('隐藏筛选结果'); click('保存显示');
    assert.ok(!createVisibility(vue,'pods').visible('one'));
    assert.ok(createVisibility(vue,'other').visible('one'));
    assert.ok(prefs.visible('new'));
    props.items = props.items.slice(0,1);
    click('管理显示'); click('全部恢复'); click('保存显示');
    assert.ok(prefs.visible('one') && !prefs.visible('two'));
});


test('101. Global router canonical keys and labels cover every channel (gemini web hex upstream ids)', async () => {
    const fsMod = await import('node:fs');
    const { normalizeModelKey } = await import('../dist/db/repos/model-repo.js');
    const { CHANNEL_IDS } = await import('../dist/types/channel.js');
    const ui = await import('../dist/web/assets/cph-router-pro.js');
    for (const p of ui.CANONICAL_PREFIXES) assert.equal(normalizeModelKey(p + 'probe-model'), 'probe-model', 'backend must strip ' + p);
    for (const cid of CHANNEL_IDS) {
        const sample = `${cid}/sample-model`;
        assert.equal(ui.normalizeCanonicalModelKey(sample), normalizeModelKey(sample), 'frontend/backend normalization drift for ' + cid);
    }
    assert.equal(ui.modelOptionLabel({ modelId: 'gemini-pro', upstreamId: 'e6fa609c3fa255c0', displayName: 'Gemini Pro' }), 'Gemini Pro · gemini-pro');
    assert.equal(ui.modelOptionLabel({ modelId: 'kimi-k3-1', upstreamId: 'kimi-k3-1' }), 'kimi-k3-1');
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const j = (await app.inject({ method: 'GET', url: '/api/global-router/routes' })).json();
        assert.ok(j.channelModels.codex.length > 0 && j.channelModels.codex.every((m) => typeof m.canonicalKey === 'string'));
        assert.ok(j.routes.every((x) => typeof x.canonicalKey === 'string'));
        const src = fsMod.readFileSync(new URL('../web/overlays/cph-router-pro.js', import.meta.url), 'utf8');
        assert.ok(src.includes('modelOptionLabel(m)') && !src.includes('}, m.upstreamId || m.modelId)))'), 'target dropdown must show readable labels');
    } finally { await app.close(); }
});


test("104. End-to-End Workflow Hardening — SQLite incremental auto_vacuum, Fail-Closed proxy delete cleanup, AccountTransport runtime protocol overrides, async non-blocking DisguiseWatch autoDeploy + post-deploy installer deletion, non-fatal activity skip & modular admin-channel routes", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const httpMod = await import("node:http");
    const { createDatabase } = await import("../dist/db/index.js");
    const { AccountTransport } = await import("../dist/core/egress/account-transport.js");
    const { ProtocolSyncManager } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { isNonFatalActivityMessage } = await import("../dist/core/scheduler/channel-scheduler.js");

    // 1. Modularized admin-channel route files exist in dist/
    for (const f of ["admin-channel-login.js", "admin-channel-proxies.js", "admin-channel-activities.js", "admin-channel-reports-logs.js"]) {
        assert.ok(fsMod.existsSync(new URL(`../dist/routes/${f}`, import.meta.url)), `missing modular route ${f}`);
    }

    // 2. SQLite auto_vacuum = INCREMENTAL (2) on newly created DB
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-t104-"));
    try {
        const tmpDbPath = pathMod.join(tmpDir, "t104.db");
        const db = createDatabase(tmpDbPath);
        try {
            const av = Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? -1);
            assert.equal(av, 2, "new SQLite DB must use auto_vacuum = INCREMENTAL (2)");
        } finally {
            db.close();
        }

        // 3. DELETE proxy clears proxy_id = null while keeping proxyMode = bound & enabled = false (Fail-Closed)
        const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
        try {
            const pxRes = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-cn/proxies",
                payload: { label: "t104-px", url: "http://9.8.7.6:8080" },
            });
            assert.equal(pxRes.statusCode, 200);
            const pxId = pxRes.json().proxy.id;
            const accRes = await app.inject({
                method: "POST",
                url: "/api/channels/workbuddy-cn/accounts",
                payload: { name: "t104-acc", proxyMode: "bound", proxyId: pxId, credentials: { accessToken: "tok-104" } },
            });
            assert.equal(accRes.statusCode, 200);
            const accId = accRes.json().account.id;
            const delRes = await app.inject({ method: "DELETE", url: `/api/channels/workbuddy-cn/proxies/${pxId}` });
            assert.equal(delRes.statusCode, 200);
            assert.equal(delRes.json().disabledAccountCount, 1);
            const listRes = await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" });
            const afterAcc = listRes.json().accounts.find((a) => a.id === accId);
            assert.equal(afterAcc.enabled, false, "account must be disabled after bound proxy deletion");
            assert.equal(afterAcc.proxyMode, "bound", "proxyMode must remain bound (Fail-Closed)");
            assert.equal(afterAcc.proxyId, null, "dangling proxyId must be cleared to null");
        } finally {
            await app.close();
        }

        // 4. AccountTransport.requestJson applies runtime protocol overrides on non-chat requests
        const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
        process.env.ALLOW_LOCAL_UPSTREAM = "true";
        let capturedHeaders = null;
        const srv = httpMod.createServer((req, res) => {
            capturedHeaders = req.headers;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });
        await new Promise((r) => srv.listen(0, "127.0.0.1", r));
        const port = srv.address().port;
        try {
            const dbMem = createDatabase(":memory:");
            const transport = new AccountTransport({ resolveProxy: () => null });
            const ps = new ProtocolSyncManager({ db: dbMem });
            try {
                ps.upsertClientProtocol({
                    key: "kiroT104Cli",
                    channelId: "kiro",
                    version: "1.9.9",
                    userAgent: "KiroIDE/{{version}} OverrideTest",
                    headers: { "X-Kiro-Test": "v-{{version}}" },
                }, { source: "local" });
                const resp = await transport.requestJson(
                    { id: "kiro-acc-1", channelId: "kiro", proxyMode: "direct", proxyId: null },
                    { method: "GET", url: `http://127.0.0.1:${port}/checkin`, headers: { "User-Agent": "OldUA/1.0" } }
                );
                assert.equal(resp.status, 200);
                assert.equal(capturedHeaders["user-agent"], "KiroIDE/1.9.9 OverrideTest");
                assert.equal(capturedHeaders["x-kiro-test"], "v-1.9.9");
            } finally {
                transport.agentFactory?.destroyAll?.();
                try { ps.deleteClientProtocol("kiroT104Cli"); } catch {}
                dbMem.close();
            }
        } finally {
            if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM;
            else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
            srv.closeAllConnections?.();
            await new Promise((r) => srv.close(r));
        }

        // 5. DisguiseWatch deletes installer immediately on deploy & non-fatal activity regex covers new messages
        const dlDir = pathMod.join(tmpDir, "downloads");
        const kiroDir = pathMod.join(dlDir, "kiro", "9.9.9");
        fsMod.mkdirSync(kiroDir, { recursive: true });
        const fakeExe = pathMod.join(kiroDir, "kiro-9.9.9.exe");
        fsMod.writeFileSync(fakeExe, "fake-installer");
        const dbDw = createDatabase(":memory:");
        try {
            const dw = new DisguiseWatchManager({
                db: dbDw,
                downloadsRoot: dlDir,
                onDeployUpdate: async () => ({ ok: true }),
            });
            const st = dw._readState();
            st.pendingUpdates = [{ key: "kiro", label: "Kiro", from: "1.7.76", to: "9.9.9", detectedAt: new Date().toISOString(), download: { status: "downloaded", filePath: fakeExe } }];
            dw._saveState(st);
            const actRes = await dw.performUpdateAction({ action: "deploy", key: "kiro", to: "9.9.9" });
            assert.equal(actRes.ok, true);
            assert.equal(fsMod.existsSync(fakeExe), false, "deployed installer must be deleted immediately to preserve disk headroom");
            assert.equal(typeof dw.getStatus().autoDeployInFlight, "number");
        } finally {
            dbDw.close();
        }

        assert.equal(isNonFatalActivityMessage("HTTP 409 Link the web queue record before app activation"), true);
        assert.equal(isNonFatalActivityMessage("Free套餐无活动"), true);
        assert.equal(isNonFatalActivityMessage("无需签到"), true);
    } finally {
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
});


test("105. Security Audit Hardening — async non-blocking archive extraction + 7z/traversal guard, global DELETE /api/proxies proxyId cleanup, backup export Sec-Fetch-Site + async SQLite snapshot, expirable admin v2 tokens + logout CSRF + currentPassword check, OSS metadata IP & response cap", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { isSafeArchiveEntry, resolveInsideDir } = await import("../dist/core/disguise/disguise-ai-analyzer.js");
    const { isBlockedMetadataIp, MAX_OSS_RESPONSE_BYTES } = await import("../dist/core/system/oss-client.js");
    const { createAdminSessionToken, verifyAdminSessionToken, ADMIN_SESSION_TTL_SEC } = await import("../dist/core/auth/admin-auth.js");

    // 1. Archive entry sanitization & directory containment
    assert.equal(isSafeArchiveEntry("resources/app.asar"), true);
    assert.equal(isSafeArchiveEntry("$PLUGINSDIR/app-64.7z"), true);
    assert.equal(isSafeArchiveEntry("-o/etc/cron.d"), false, "must reject CLI switch injection");
    assert.equal(isSafeArchiveEntry("@/etc/passwd"), false, "must reject 7z @listfile injection");
    assert.equal(isSafeArchiveEntry("../escape.js"), false, "must reject parent traversal");
    assert.equal(isSafeArchiveEntry("a/../../escape.js"), false, "must reject nested traversal");
    assert.equal(isSafeArchiveEntry("/etc/passwd"), false, "must reject absolute unix path");
    assert.equal(isSafeArchiveEntry("C:\\Windows\\win.ini"), false, "must reject drive-letter path");
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-t105-"));
    try {
        const normalFile = pathMod.join(tmpDir, "ok.js");
        fsMod.writeFileSync(normalFile, "console.log(1)");
        assert.equal(resolveInsideDir(tmpDir, "ok.js"), normalFile);
        assert.equal(resolveInsideDir(tmpDir, "../outside.js"), null);
        const symLink = pathMod.join(tmpDir, "link.js");
        fsMod.symlinkSync(normalFile, symLink);
        assert.equal(resolveInsideDir(tmpDir, "link.js"), null, "must reject symlinks inside extraction dir");
    } finally {
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. OSS metadata IP guard & response cap constant
    assert.equal(isBlockedMetadataIp("169.254.169.254"), true);
    assert.equal(isBlockedMetadataIp("169.254.170.2"), true);
    assert.equal(isBlockedMetadataIp("100.100.100.200"), true);
    assert.equal(isBlockedMetadataIp("::ffff:169.254.169.254"), true);
    assert.equal(isBlockedMetadataIp("fd00:ec2::254"), true);
    assert.equal(isBlockedMetadataIp("127.0.0.1"), false, "LAN/local MinIO loopback must remain allowed");
    assert.equal(isBlockedMetadataIp("192.168.1.50"), false);
    assert.ok(MAX_OSS_RESPONSE_BYTES >= 256 * 1024 * 1024);

    // 3. Server-side expirable admin v2 session tokens
    const nowSec = Math.floor(Date.now() / 1000);
    const freshTok = createAdminSessionToken("secret-t105", nowSec);
    assert.ok(freshTok.startsWith("v2."));
    assert.equal(verifyAdminSessionToken(freshTok, "secret-t105", nowSec), true);
    assert.equal(verifyAdminSessionToken(freshTok, "secret-t105", nowSec + ADMIN_SESSION_TTL_SEC + 5), false, "expired v2 token must be rejected server-side");
    assert.equal(verifyAdminSessionToken(freshTok + "a", "secret-t105", nowSec), false, "tampered token must be rejected");
    assert.equal(verifyAdminSessionToken("0".repeat(64), "secret-t105", nowSec), false, "legacy non-expiring token must be rejected");

    // 4. Global proxy delete proxyId cleanup + backup Sec-Fetch-Site + logout CSRF + currentPassword verification
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const pxRes = await app.inject({ method: "POST", url: "/api/proxies", payload: { label: "t105-global-px", url: "http://9.8.7.6:8080" } });
        assert.equal(pxRes.statusCode, 200);
        const pxId = pxRes.json().proxy.id;
        const accRes = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "t105-acc", proxyMode: "bound", proxyId: pxId, credentials: { accessToken: "tok-105" } },
        });
        assert.equal(accRes.statusCode, 200);
        const accId = accRes.json().account.id;
        const delGlobal = await app.inject({ method: "DELETE", url: `/api/proxies/${pxId}` });
        assert.equal(delGlobal.statusCode, 200);
        assert.equal(delGlobal.json().disabledAccountCount, 1);
        const afterAcc = (await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" })).json().accounts.find((a) => a.id === accId);
        assert.equal(afterAcc.enabled, false);
        assert.equal(afterAcc.proxyMode, "bound");
        assert.equal(afterAcc.proxyId, null, "global DELETE /api/proxies/:proxyId must clear dangling proxyId");

        // Backup export Sec-Fetch-Site protection
        assert.equal((await app.inject({ method: "GET", url: "/api/backup/export-json", headers: { "sec-fetch-site": "cross-site" } })).statusCode, 403);
        assert.equal((await app.inject({ method: "GET", url: "/api/backup/export-json", headers: { "sec-fetch-site": "same-site" } })).statusCode, 403);
        assert.equal((await app.inject({ method: "GET", url: "/api/backup/export-json", headers: { "sec-fetch-site": "same-origin" } })).statusCode, 200);
        assert.equal((await app.inject({ method: "GET", url: "/api/backup/sqlite", headers: { "sec-fetch-site": "same-site" } })).statusCode, 403);
        const sqliteOk = await app.inject({ method: "GET", url: "/api/backup/sqlite", headers: { "sec-fetch-site": "same-origin" } });
        assert.equal(sqliteOk.statusCode, 200);
        assert.ok(sqliteOk.rawPayload.subarray(0, 15).toString("utf8").includes("SQLite format 3"));

        // Password currentPassword guard + logout CSRF guard
        const setPwd = await app.inject({ method: "POST", url: "/api/auth/password", payload: { newPassword: "t105-password-1" } });
        assert.equal(setPwd.statusCode, 200);
        const tok = setPwd.json().token;
        assert.ok(tok.startsWith("v2."));
        const badCur = await app.inject({
            method: "POST",
            url: "/api/auth/password",
            headers: { authorization: `Bearer ${tok}` },
            payload: { currentPassword: "wrong-password", newPassword: "t105-password-2" },
        });
        assert.equal(badCur.statusCode, 403, "wrong currentPassword must be rejected");
        const csrfLogout = await app.inject({
            method: "POST",
            url: "/api/auth/logout",
            headers: { authorization: `Bearer ${tok}`, "sec-fetch-site": "same-site" },
        });
        assert.equal(csrfLogout.statusCode, 403, "same-site subdomain logout CSRF must be rejected");
        // Token must still work after blocked CSRF logout
        assert.equal((await app.inject({ method: "GET", url: "/api/channels", headers: { authorization: `Bearer ${tok}` } })).statusCode, 200);
        const realLogout = await app.inject({
            method: "POST",
            url: "/api/auth/logout",
            headers: { authorization: `Bearer ${tok}`, "sec-fetch-site": "same-origin" },
        });
        assert.equal(realLogout.statusCode, 200);
        assert.equal((await app.inject({ method: "GET", url: "/api/channels", headers: { authorization: `Bearer ${tok}` } })).statusCode, 401);
    } finally {
        await app.close();
    }
});


test("106. Functional Disconnection Audit Fixes — live AccountTransport activity-endpoint URL rewrite & rollback, multi-channel sibling protocol overrides (CN+Intl), full ProtocolWatch override rollback + disabled-account ghost filter, DisguiseWatch breaking/endpoint auto-deploy gate + alertOnly + no_artifact skip, OSS SQLite gateway_api_keys restore & dynamic Phanthy/ZCode UAs", async () => {
    const httpMod = await import("node:http");
    const zlibMod = await import("node:zlib");
    const { createDatabase } = await import("../dist/db/index.js");
    const { AccountTransport } = await import("../dist/core/egress/account-transport.js");
    const { saveEndpointConfig, switchEndpoint, rollbackEndpoint, rewriteChannelEndpointUrl, clearActivityEndpointCache } = await import("../dist/core/disguise/activity-endpoints.js");
    const { ProtocolSyncManager, applyRuntimeProtocolOverrides } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { ProtocolWatchManager } = await import("../dist/core/disguise/protocol-watch-manager.js");
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { analyzeAndPlanDisguiseUpgrade } = await import("../dist/core/disguise/disguise-ai-analyzer.js");
    const { OssBackupManager } = await import("../dist/core/system/oss-backup-manager.js");
    const { setDynamicClientVersion, resetDynamicClientVersions } = await import("../dist/core/disguise/version-sync.js");
    const { getPhanthyWebLoginUa } = await import("../dist/channels/phanthy-work/index.js");

    // 1. activity-endpoints switch & rollback actually rewrite outbound URLs in AccountTransport
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = "true";
    const hits = [];
    const srvPrimary = httpMod.createServer((req, res) => { hits.push("primary:" + req.url); res.writeHead(200, { "Content-Type": "application/json", Connection: "close" }); res.end('{"from":"primary"}'); });
    const srvBackup = httpMod.createServer((req, res) => { hits.push("backup:" + req.url); res.writeHead(200, { "Content-Type": "application/json", Connection: "close" }); res.end('{"from":"backup"}'); });
    await Promise.all([new Promise((r) => srvPrimary.listen(0, "127.0.0.1", r)), new Promise((r) => srvBackup.listen(0, "127.0.0.1", r))]);
    const pUrl = `http://127.0.0.1:${srvPrimary.address().port}`;
    const bUrl = `http://127.0.0.1:${srvBackup.address().port}`;
    const dbEp = createDatabase(":memory:");
    const transport = new AccountTransport({ resolveProxy: () => null });
    try {
        saveEndpointConfig(dbEp, "raccoon", { primary: pUrl, candidates: [bUrl] });
        const acc = { id: "rac-t106", channelId: "raccoon", proxyMode: "direct", proxyId: null };
        const r1 = await transport.requestJson(acc, { method: "GET", url: `${pUrl}/api/checkin?day=1` });
        assert.equal(r1.data.from, "primary");
        switchEndpoint(dbEp, "raccoon", bUrl, "test-switch");
        assert.equal(rewriteChannelEndpointUrl("raccoon", `${pUrl}/api/checkin?day=1`), `${bUrl}/api/checkin?day=1`);
        const r2 = await transport.requestJson(acc, { method: "GET", url: `${pUrl}/api/checkin?day=1` });
        assert.equal(r2.data.from, "backup", "switched endpoint must actually redirect AccountTransport traffic");
        rollbackEndpoint(dbEp, "raccoon");
        const r3 = await transport.requestJson(acc, { method: "GET", url: `${pUrl}/api/checkin?day=1` });
        assert.equal(r3.data.from, "primary", "rolled-back endpoint must restore primary traffic");
    } finally {
        clearActivityEndpointCache();
        transport.agentFactory?.destroyAll?.();
        dbEp.close();
        srvPrimary.closeAllConnections?.();
        srvBackup.closeAllConnections?.();
        await Promise.all([new Promise((r) => srvPrimary.close(r)), new Promise((r) => srvBackup.close(r))]);
        if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM;
        else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
    }

    // 2. Multi-channel sibling overrides (qoder -> qoder-cn + qoder-intl, openaiJs -> modelscope-cn + modelscope-intl)
    //    AND full ProtocolWatch rollback restores BOTH version AND clears bad AI header overrides
    const dbSync = createDatabase(":memory:");
    try {
        const ps = new ProtocolSyncManager({ db: dbSync });
        const pw = new ProtocolWatchManager({
            db: dbSync,
            getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
            onRollbackVersion: (k, v) => ps.upsertClientProtocol({ key: k, version: v, allowDowngrade: true }, { source: "protocol-watch-rollback" }),
            onRollbackOverrides: (snap) => ps.restoreClientOverridesSnapshot(snap),
        });
        pw.recordDeploySnapshot("pre-bad-deploy");
        ps.upsertClientProtocol({ key: "qoder", version: "1.9.9", userAgent: "QoderBad/{{version}}", headers: { "X-Bad-Hdr": "oops" } }, { source: "disguise-ai-upgrade" });
        pw.recordDeploySnapshot("post-bad-deploy");

        const cnProbe = { headers: {} };
        const intlProbe = { headers: {} };
        applyRuntimeProtocolOverrides("qoder-cn", cnProbe);
        applyRuntimeProtocolOverrides("qoder-intl", intlProbe);
        assert.equal(cnProbe.headers["User-Agent"], "QoderBad/1.9.9");
        assert.equal(intlProbe.headers["User-Agent"], "QoderBad/1.9.9", "sibling qoder-intl must receive shared qoder override");
        assert.equal(intlProbe.headers["X-Bad-Hdr"], "oops");

        pw.performAction({ action: "rollback" });
        const afterProbe = { headers: { "User-Agent": "Orig/1.0" } };
        applyRuntimeProtocolOverrides("qoder-intl", afterProbe);
        assert.equal(afterProbe.headers["User-Agent"], "Orig/1.0", "rollback must remove bad AI User-Agent override");
        assert.equal(afterProbe.headers["X-Bad-Hdr"], undefined, "rollback must remove bad AI header override");
    } finally {
        resetDynamicClientVersions();
        dbSync.close();
    }

    // 3. No-artifact skips blind LLM call (aiUsed=false, skippedReason=no_artifact) +
    //    DisguiseWatch blocks autoDeploy on high risk / Endpoint change AND honors alertOnly
    let llmCalled = 0;
    const noArtRes = await analyzeAndPlanDisguiseUpgrade({
        key: "doubao",
        from: "3.51.0",
        to: "3.51.1",
        artifactFile: null,
        invokeAi: async () => { llmCalled++; return { ok: true, content: "{}" }; },
    });
    assert.equal(llmCalled, 0, "must not call LLM when no installer artifact is available");
    assert.equal(noArtRes.aiUsed, false);
    assert.equal(noArtRes.skippedReason, "no_artifact");

    const dbGate = createDatabase(":memory:");
    try {
        const pw = new ProtocolWatchManager({ db: dbGate });
        let deployCalls = 0;
        const dw = new DisguiseWatchManager({
            db: dbGate,
            isAlertOnly: () => pw.isAlertOnly(),
            onDeployUpdate: async () => { deployCalls++; },
            onBreakingChangeDetected: (info) => pw.reportExternalIncident({
                id: `disguise-breaking:${info.key}@${info.to}`,
                channelId: info.channelId,
                category: "endpoint_gone",
                label: `${info.key} breaking`,
                suggestion: info.reason,
                evidence: info,
            }),
            aiAnalyzer: async () => ({
                status: "analyzed",
                aiUsed: true,
                existing: { channelId: "qoder-cn" },
                diff: {
                    summary: "API 路径变更",
                    breakingRisk: "high",
                    hasEndpointChanges: true,
                    changes: [{ field: "Endpoint", before: "/v1/old", after: "/v2/new", reason: "上游改路径" }],
                    recommendedOverride: { version: "9.9.9", userAgent: "", headers: {} },
                },
            }),
        });
        dw.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: true });
        await dw.runCheck({
            trigger: "manual",
            syncAutoDeploy: true,
            skipAudit: true,
            skipDownload: true,
            downloadWithMock: true,
            fetcher: async (url) => ({
                ok: true,
                status: 200,
                json: async () => ({ version: url.includes("qodercli") ? "9.9.9" : "0.0.1" }),
                text: async () => "version: 0.0.1",
                headers: { get: () => "" },
            }),
        });
        assert.equal(deployCalls, 0, "autoDeploy must be blocked when AI detects Endpoint change / breakingRisk=high");
        const pwStatus = pw.getStatus();
        assert.ok(pwStatus.layers.needsHuman.some((i) => i.id === "disguise-breaking:qoder@9.9.9" && i.needsManual), "blocked breaking upgrade must open needsManual ProtocolWatch incident");

        // Alert-only mode suppresses DisguiseWatch autoDeploy even for low-risk updates
        pw.saveConfig({ alertOnly: true });
        const dw2 = new DisguiseWatchManager({
            db: dbGate,
            isAlertOnly: () => pw.isAlertOnly(),
            onDeployUpdate: async () => { deployCalls++; },
        });
        dw2.saveConfig({ enabled: true, autoDeploy: true, downloadEnabled: false, aiAnalyzeEnabled: false });
        await dw2.runCheck({
            trigger: "manual",
            syncAutoDeploy: true,
            skipAudit: true,
            skipDownload: true,
            downloadWithMock: true,
            fetcher: async (url) => ({
                ok: true,
                status: 200,
                json: async () => ({ version: url.includes("codex") ? "9.8.8" : "0.0.1" }),
                text: async () => "version: 0.0.1",
                headers: { get: () => "" },
            }),
        });
        assert.equal(deployCalls, 0, "ProtocolWatch alertOnly=true must prevent DisguiseWatch autoDeploy");
    } finally {
        resetDynamicClientVersions();
        dbGate.close();
    }

    // 4. ProtocolWatch ignores disabled-account activity failures (no ghost incidents)
    const dbGhost = createDatabase(":memory:");
    try {
        const now = Date.now();
        dbGhost.prepare("INSERT INTO channel_accounts (id, channel_id, name, enabled, proxy_mode, credentials_json, created_at, updated_at) VALUES (?, ?, ?, 0, 'direct', '{}', ?, ?)").run("oa-dis-1", "officeace", "disabled-oa", now, now);
        for (let i = 0; i < 5; i++) {
            dbGhost.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)").run("officeace", "oa-dis-1", "disabled-oa", "daily_checkin", "签到", "HTTP 401 APIG.0301 Unauthorized", now - i * 3600_000);
        }
        const pwGhost = new ProtocolWatchManager({ db: dbGhost });
        await pwGhost.runCheck({ trigger: "test" });
        await pwGhost.runCheck({ trigger: "test" });
        assert.equal(pwGhost.getStatus().layers.activity.incidents.length, 0, "disabled accounts must not create ghost activity incidents");
    } finally {
        dbGhost.close();
    }

    // 5. OSS SQLite restore reads real `gateway_api_keys` table (never silently drops API keys)
    const appOss = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const keyRes = await appOss.inject({ method: "POST", url: "/api/keys", payload: { name: "t106-restore-key", rpmLimit: 123 } });
        assert.equal(keyRes.statusCode, 200);
        const snapRes = await appOss.inject({ method: "GET", url: "/api/backup/sqlite" });
        assert.equal(snapRes.statusCode, 200);
        const mgr = new OssBackupManager({ db: null, dbPath: ":memory:" });
        const extracted = mgr._extractExportFromSqliteBuffer(snapRes.rawPayload);
        assert.ok(extracted.apiKeys.some((k) => k.name === "t106-restore-key" && k.rpmLimit === 123), "OSS SQLite restore must extract keys from gateway_api_keys");
    } finally {
        await appOss.close();
    }

    // 6. PhanthyWork web login UA tracks dynamic chrome version (no stale Chrome/136) +
    //    ProtocolWatch recentlyRecovered auto-resolves stale 7d pre-fix failures & non-fatal 409 queue msg
    assert.ok(!getPhanthyWebLoginUa().includes("Chrome/136."), "Phanthy web login UA must not be stuck on Chrome/136");
    setDynamicClientVersion("chrome", "162.0.9999.1");
    assert.ok(getPhanthyWebLoginUa().includes("Chrome/162.0.9999.1"));
    resetDynamicClientVersions();

    const dbRec = createDatabase(":memory:");
    try {
        const now = Date.now();
        // 5 old 404 failures followed by 2 recent successes -> must be treated as recovered, NOT re-opening endpoint_gone
        for (let i = 0; i < 5; i++) {
            dbRec.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)").run("autoclaw-cn", `ac-${i}`, `ac-${i}`, "checkin", "签到", "HTTP 404", now - (2 + i) * 86400_000);
        }
        dbRec.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)").run("autoclaw-cn", "ac-0", "ac-0", "checkin", "签到", "AutoClaw 2.9+ fallback ok", now - 3600_000);
        dbRec.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)").run("autoclaw-cn", "ac-1", "ac-1", "checkin", "签到", "AutoClaw 2.9+ fallback ok", now - 1800_000);
        // Non-fatal 409 Link the web queue record must not create incident
        for (let i = 0; i < 4; i++) {
            dbRec.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)").run("phanthy-work", "pw-1", "pw-1", "token_factory_activate", "激活", "Token Factory 激活失败 (HTTP 409): Link the web queue record before app activation.", now - (i + 1) * 3600_000);
        }
        const pwRec = new ProtocolWatchManager({ db: dbRec });
        await pwRec.runCheck({ trigger: "test" });
        await pwRec.runCheck({ trigger: "test" });
        assert.equal(pwRec.getStatus().layers.activity.incidents.length, 0, "recovered AutoClaw & non-fatal 409 Phanthy must not open activity incidents");
    } finally {
        dbRec.close();
    }
});

test("107. Full OpenAI/GPT multimodal & ecosystem compatibility: Responses image_generation/web_search, Chat/Gemini images+audio, multipart edits, streaming images, audio/embeddings/moderations/rerank/videos/files, custom-api auto protocol & Codex vision", async () => {
    const { parseOpenAiSseStream, parseOpenAiResponsesSseStream, parseGeminiSseStream } = await import("../dist/core/protocol/stream-translator.js");
    const { openAiChatToGeminiBody } = await import("../dist/core/protocol/canonical.js");
    const { CODEX_DEFAULT_MODELS } = await import("../dist/channels/codex/index.js");
    const { openAiChatToResponsesBody } = await import("../dist/channels/codex/body.js");

    // 1. Codex vision capability & web_search_options mapping
    assert.equal(CODEX_DEFAULT_MODELS[0].capabilities.vision, true, "Codex models must advertise vision=true");
    const codexSearchBody = openAiChatToResponsesBody({
        messages: [{ role: "user", content: "latest news" }],
        web_search_options: { search_context_size: "medium" },
    }, "gpt-5.5", true);
    assert.ok(codexSearchBody.tools?.some((t) => t.type === "web_search"), "web_search_options must map to Responses web_search tool");

    // 2. Gemini body builder forwards modalities, image_config & googleSearch
    const gemBody = openAiChatToGeminiBody({
        model: "gemini-2.5-flash-image",
        messages: [{ role: "user", content: "draw a fox" }],
        image_config: { aspect_ratio: "16:9" },
        tools: [{ type: "web_search" }],
    }, "gemini-2.5-flash-image");
    assert.deepEqual(gemBody.generationConfig?.responseModalities, ["TEXT", "IMAGE"]);
    assert.equal(gemBody.generationConfig?.imageConfig?.aspectRatio, "16:9");
    assert.ok(gemBody.tools?.some((t) => t.googleSearch));

    // 3. Unit stream parsers: Gemini inlineData image, Chat delta.images/audio/annotations, Responses image_generation_call & web_search_call
    const gemImgEvents = [];
    for await (const ev of parseGeminiSseStream([
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Here:" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }, finishReason: "STOP" }] })}\n\n`,
    ])) gemImgEvents.push(ev);
    assert.equal(gemImgEvents.find((e) => e.type === "image")?.b64Json, "iVBORw0KGgo=");

    const chatMultiEvents = [];
    for await (const ev of parseOpenAiSseStream([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { images: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }], audio: { id: "aud_1", data: "UklGRg==", transcript: "hi" }, annotations: [{ type: "url_citation", url: "https://example.com" }] }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    ])) chatMultiEvents.push(ev);
    assert.equal(chatMultiEvents.find((e) => e.type === "image")?.url, "data:image/png;base64,QUJD");
    assert.equal(chatMultiEvents.find((e) => e.type === "audio")?.transcript, "hi");
    assert.equal(chatMultiEvents.find((e) => e.type === "annotation")?.annotation?.url, "https://example.com");

    const respBuiltinEvents = [];
    for await (const ev of parseOpenAiResponsesSseStream([
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", item: { id: "ws_1", type: "web_search_call", status: "in_progress" } })}\n\n`,
        `event: response.web_search_call.searching\ndata: ${JSON.stringify({ type: "response.web_search_call.searching", item_id: "ws_1" })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { id: "ws_1", type: "web_search_call", status: "completed" } })}\n\n`,
        `event: response.image_generation_call.partial_image\ndata: ${JSON.stringify({ type: "response.image_generation_call.partial_image", item_id: "ig_1", partial_image_index: 0, partial_image_b64: "UEFSVA==" })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { id: "ig_1", type: "image_generation_call", status: "completed", result: "RklOQUw=", revised_prompt: "A glowing cat" } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_u1", status: "completed", output: [], usage: { input_tokens: 15, output_tokens: 25 } } })}\n\n`,
    ])) respBuiltinEvents.push(ev);
    assert.ok(respBuiltinEvents.some((e) => e.type === "responses_item" && e.item?.type === "web_search_call" && e.eventType === "response.output_item.done"));
    assert.ok(respBuiltinEvents.some((e) => e.type === "image" && e.partial === true && e.b64Json === "UEFSVA=="));
    assert.ok(respBuiltinEvents.some((e) => e.type === "image" && !e.partial && e.b64Json === "RklOQUw="));

    // 4. Full E2E gateway verification with mock OpenAI + Gemini servers
    const seenReqs = [];
    const srv = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        const buf = Buffer.concat(chunks);
        const raw = buf.toString("utf8");
        const ct = String(req.headers["content-type"] || "");
        let json = null;
        if (ct.includes("json")) {
            try { json = JSON.parse(raw); } catch {}
        }
        seenReqs.push({ method: req.method, url: req.url, ct, raw, json, auth: req.headers.authorization || req.headers["x-api-key"] || req.headers["x-goog-api-key"] || "" });

        // Gemini Imagen :predict
        if (req.url === "/v1beta/models/imagen-3.0-generate-002:predict") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ predictions: [{ bytesBase64Encoded: "SU1BR0VOX0I2NA==", mimeType: "image/png" }] }));
            return;
        }
        // Gemini native image :generateContent
        if (req.url === "/v1beta/models/gemini-2.5-flash-image:generateContent") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                candidates: [{ content: { parts: [{ text: "Painted sunset" }, { inlineData: { mimeType: "image/png", data: "R0VNSU5JX0lNRw==" } }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 30 },
            }));
            return;
        }
        // OpenAI Responses with image_generation_call + web_search_call + annotation
        if (req.url === "/v1/responses") {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", item: { id: "ws_live", type: "web_search_call", status: "in_progress" } })}\n\n`);
            res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { id: "ws_live", type: "web_search_call", status: "completed" } })}\n\n`);
            res.write(`event: response.image_generation_call.partial_image\ndata: ${JSON.stringify({ type: "response.image_generation_call.partial_image", item_id: "ig_live", partial_image_index: 0, partial_image_b64: "UEFSVElBTA==" })}\n\n`);
            res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { id: "ig_live", type: "image_generation_call", status: "completed", result: "RklOQUxfSU1H", revised_prompt: "Neon Tokyo cat" } })}\n\n`);
            res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_live", delta: "Done!" })}\n\n`);
            res.write(`event: response.output_text.annotation.added\ndata: ${JSON.stringify({ type: "response.output_text.annotation.added", item_id: "msg_live", annotation_index: 0, annotation: { type: "url_citation", url: "https://openai.com", title: "OpenAI" } })}\n\n`);
            res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_live", status: "completed", output: [], usage: { input_tokens: 20, output_tokens: 40 } } })}\n\n`);
            res.end();
            return;
        }
        // OpenAI Chat returning multimodal image + audio
        if (req.url === "/v1/chat/completions") {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "Here is your image", images: [{ type: "image_url", image_url: { url: "data:image/png;base64,Q0hBVF9JTUc=" } }] }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
            res.end("data: [DONE]\n\n");
            return;
        }
        // Anthropic native passthrough under auto mode
        if (req.url === "/v1/messages") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "msg_auto", type: "message", role: "assistant", content: [{ type: "text", text: "AUTO_ANTH_OK" }], usage: { input_tokens: 5, output_tokens: 3 } }));
            return;
        }
        // Streaming /v1/images/generations (gpt-image-1 stream: true)
        if (req.url === "/v1/images/generations" && json?.stream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`event: image_generation.partial_image\ndata: ${JSON.stringify({ type: "image_generation.partial_image", b64_json: "UEFSVA==", partial_image_index: 0 })}\n\n`);
            res.write(`event: image_generation.completed\ndata: ${JSON.stringify({ type: "image_generation.completed", b64_json: "Q09NUExFVEU=" })}\n\n`);
            res.end();
            return;
        }
        if (req.url === "/v1/images/generations") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: "U1lOQ19JTUc=" }], usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 } }));
            return;
        }
        if (req.url === "/v1/images/variations") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: "VkFSX0lNRw==" }] }));
            return;
        }
        if (req.url === "/v1/audio/speech") {
            res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Disposition": 'attachment; filename="speech.mp3"' });
            res.end(Buffer.from("ID3_MP3_BINARY_DATA"));
            return;
        }
        if (req.url === "/v1/audio/transcriptions" || req.url === "/v1/audio/translations") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ text: req.url.endsWith("translations") ? "translated text" : "transcribed text" }));
            return;
        }
        if (req.url === "/v1/embeddings") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }], model: json?.model, usage: { prompt_tokens: 9, total_tokens: 9 } }));
            return;
        }
        if (req.url === "/v1/moderations") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "modr-1", model: json?.model, results: [{ flagged: false }] }));
            return;
        }
        if (req.url === "/v1/rerank") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.99 }] }));
            return;
        }
        if (req.url === "/v1/videos" && req.method === "POST") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "video_sora_99", object: "video", status: "queued", model: json?.model || "sora-2" }));
            return;
        }
        if (req.url === "/v1/videos/video_sora_99" && req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "video_sora_99", object: "video", status: "completed" }));
            return;
        }
        if (req.url === "/v1/videos/video_sora_99/content" && req.method === "GET") {
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.end(Buffer.from("MP4_VIDEO_BYTES"));
            return;
        }
        if (req.url === "/v1/files" && req.method === "POST") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "file-abc123", object: "file", filename: "doc.txt", bytes: 5 }));
            return;
        }
        if (req.url === "/v1/files/file-abc123/content" && req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/octet-stream" });
            res.end(Buffer.from("HELLO"));
            return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${req.url}` } }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        // Endpoint 1: custom-api with upstreamProtocol: 'auto' (full OpenAI/GPT proxy!)
        const autoAcc = (await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: {
                name: "gpt-full-auto",
                enabled: true,
                credentials: {
                    baseUrl: `http://127.0.0.1:${port}/v1`,
                    apiKey: "sk-auto-1",
                    upstreamProtocol: "auto",
                    supportedModels: "gpt-*,tts-*,whisper-*,text-embedding-*,omni-moderation-*,bge-reranker-*,sora-*,claude-*",
                },
            },
        })).json().account;
        // Endpoint 2: custom-api with upstreamProtocol: 'google-gemini' for Imagen & Gemini native image gen
        const gemAcc = (await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: {
                name: "gemini-native-img",
                enabled: true,
                credentials: {
                    baseUrl: `http://127.0.0.1:${port}/v1beta`,
                    apiKey: "AIzaTestImg",
                    upstreamProtocol: "google-gemini",
                    supportedModels: "imagen-*,gemini-2.5-flash-image",
                },
            },
        })).json().account;
        assert.ok(autoAcc?.id && gemAcc?.id);

        // 4a. Responses SSE with built-in image_generation_call + web_search_call + annotation
        const rRespSse = await app.inject({
            method: "POST",
            url: "/v1/responses",
            payload: {
                model: "gpt-5.4",
                stream: true,
                input: "search & draw a neon cat",
                tools: [{ type: "web_search" }, { type: "image_generation" }],
            },
        });
        assert.equal(rRespSse.statusCode, 200, rRespSse.body);
        assert.ok(rRespSse.body.includes("response.image_generation_call.partial_image"), "Responses SSE must forward partial_image");
        assert.ok(rRespSse.body.includes("RklOQUxfSU1H"), "Responses SSE must preserve image_generation_call.result");
        assert.ok(rRespSse.body.includes("web_search_call"), "Responses SSE must preserve web_search_call");
        assert.ok(rRespSse.body.includes("url_citation"), "Responses SSE must preserve annotations");

        // 4b. Responses non-streaming JSON preserves image_generation_call & web_search_call & annotations
        const rRespJson = await app.inject({
            method: "POST",
            url: "/v1/responses",
            payload: { model: "gpt-5.4", stream: false, input: "draw", tools: [{ type: "image_generation" }] },
        });
        assert.equal(rRespJson.statusCode, 200, rRespJson.body);
        const rj = rRespJson.json();
        assert.equal(rj.output.find((it) => it.type === "image_generation_call")?.result, "RklOQUxfSU1H");
        assert.ok(rj.output.some((it) => it.type === "web_search_call"));
        assert.equal(rj.output.find((it) => it.type === "message")?.content?.[0]?.annotations?.[0]?.url, "https://openai.com");

        // 4c. Auto protocol routes /v1/chat/completions -> /v1/chat/completions (preserving delta.images!) and /v1/messages -> /v1/messages
        const rChatImg = await app.inject({
            method: "POST",
            url: "/v1/chat/completions",
            payload: { model: "gpt-4o-image", stream: true, messages: [{ role: "user", content: "draw" }] },
        });
        assert.equal(rChatImg.statusCode, 200, rChatImg.body);
        assert.ok(rChatImg.body.includes("Q0hBVF9JTUc="), "Chat SSE must preserve delta.images");

        const rAutoAnth = await app.inject({
            method: "POST",
            url: "/v1/messages",
            payload: { model: "claude-sonnet-4", stream: false, max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(rAutoAnth.statusCode, 200, rAutoAnth.body);
        assert.equal(rAutoAnth.json().content?.[0]?.text, "AUTO_ANTH_OK");

        // 4d. Streaming /v1/images/generations (gpt-image-1 stream:true) & non-stream JSON
        const rImgStream = await app.inject({
            method: "POST",
            url: "/v1/images/generations",
            payload: { model: "gpt-image-1", prompt: "cyber cat", stream: true },
        });
        assert.equal(rImgStream.statusCode, 200, rImgStream.body);
        assert.match(String(rImgStream.headers["content-type"] || ""), /text\/event-stream/);
        assert.ok(rImgStream.body.includes("image_generation.partial_image") && rImgStream.body.includes("Q09NUExFVEU="));

        const rImgJson = await app.inject({
            method: "POST",
            url: "/v1/images/generations",
            payload: { model: "gpt-image-1", prompt: "cyber cat" },
        });
        assert.equal(rImgJson.statusCode, 200, rImgJson.body);
        assert.equal(rImgJson.json().data?.[0]?.b64_json, "U1lOQ19JTUc=");

        // 4e. Gemini native Imagen & gemini-2.5-flash-image via OpenAI /v1/images/generations & /v1/images/edits
        const rImagen = await app.inject({
            method: "POST",
            url: "/v1/images/generations",
            payload: { model: "imagen-3.0-generate-002", prompt: "mountain", size: "1792x1024" },
        });
        assert.equal(rImagen.statusCode, 200, rImagen.body);
        assert.equal(rImagen.json().data?.[0]?.b64_json, "SU1BR0VOX0I2NA==");

        const rGemImg = await app.inject({
            method: "POST",
            url: "/v1/images/generations",
            payload: { model: "gemini-2.5-flash-image", prompt: "sunset" },
        });
        assert.equal(rGemImg.statusCode, 200, rGemImg.body);
        assert.equal(rGemImg.json().data?.[0]?.b64_json, "R0VNSU5JX0lNRw==");
        assert.equal(rGemImg.json().data?.[0]?.revised_prompt, "Painted sunset");

        // 4f. /v1/images/variations (multipart)
        const varForm = new FormData();
        varForm.append("model", "gpt-image-1");
        varForm.append("image", new Blob([Buffer.from("VAR_SRC")], { type: "image/png" }), "src.png");
        const varReq = new Request("http://localhost/v1/images/variations", { method: "POST", body: varForm });
        const rVar = await app.inject({
            method: "POST",
            url: "/v1/images/variations",
            headers: { "content-type": varReq.headers.get("content-type") },
            payload: Buffer.from(await varReq.arrayBuffer()),
        });
        assert.equal(rVar.statusCode, 200, rVar.body);
        assert.equal(rVar.json().data?.[0]?.b64_json, "VkFSX0lNRw==");

        // 4g. /v1/audio/speech (binary MP3 passthrough), /v1/audio/transcriptions & /v1/audio/translations (multipart)
        const rTts = await app.inject({
            method: "POST",
            url: "/v1/audio/speech",
            payload: { model: "tts-1", voice: "alloy", input: "hello" },
        });
        assert.equal(rTts.statusCode, 200);
        assert.match(String(rTts.headers["content-type"] || ""), /audio\/mpeg/);
        assert.equal(rTts.rawPayload.toString("utf8"), "ID3_MP3_BINARY_DATA");

        const sttForm = new FormData();
        sttForm.append("model", "whisper-1");
        sttForm.append("file", new Blob([Buffer.from("WAV_BYTES")], { type: "audio/wav" }), "voice.wav");
        const sttReq = new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: sttForm });
        const rStt = await app.inject({
            method: "POST",
            url: "/v1/audio/transcriptions",
            headers: { "content-type": sttReq.headers.get("content-type") },
            payload: Buffer.from(await sttReq.arrayBuffer()),
        });
        assert.equal(rStt.statusCode, 200, rStt.body);
        assert.equal(rStt.json().text, "transcribed text");
        assert.ok(seenReqs.find((x) => x.url === "/v1/audio/transcriptions")?.raw.includes("WAV_BYTES"));

        const trForm = new FormData();
        trForm.append("model", "whisper-1");
        trForm.append("file", new Blob([Buffer.from("WAV_BYTES")], { type: "audio/wav" }), "voice.wav");
        const trReq = new Request("http://localhost/v1/audio/translations", { method: "POST", body: trForm });
        const rTr = await app.inject({
            method: "POST",
            url: "/v1/audio/translations",
            headers: { "content-type": trReq.headers.get("content-type") },
            payload: Buffer.from(await trReq.arrayBuffer()),
        });
        assert.equal(rTr.statusCode, 200, rTr.body);
        assert.equal(rTr.json().text, "translated text");

        // 4h. /v1/embeddings, /v1/moderations (default model), /v1/rerank
        const rEmb = await app.inject({ method: "POST", url: "/v1/embeddings", payload: { model: "text-embedding-3-small", input: "hello" } });
        assert.equal(rEmb.statusCode, 200, rEmb.body);
        assert.deepEqual(rEmb.json().data?.[0]?.embedding, [0.1, 0.2]);

        const rMod = await app.inject({ method: "POST", url: "/v1/moderations", payload: { input: "hello" } });
        assert.equal(rMod.statusCode, 200, rMod.body);
        assert.equal(rMod.json().results?.[0]?.flagged, false);

        const rRerank = await app.inject({ method: "POST", url: "/v1/rerank", payload: { model: "bge-reranker-v2", query: "q", documents: ["a"] } });
        assert.equal(rRerank.statusCode, 200, rRerank.body);
        assert.equal(rRerank.json().results?.[0]?.relevance_score, 0.99);

        // 4i. /v1/videos create -> resource-affinity GET status & binary /content download
        const rVidCreate = await app.inject({ method: "POST", url: "/v1/videos", payload: { model: "sora-2", prompt: "ocean wave" } });
        assert.equal(rVidCreate.statusCode, 200, rVidCreate.body);
        assert.equal(rVidCreate.json().id, "video_sora_99");
        const rVidGet = await app.inject({ method: "GET", url: "/v1/videos/video_sora_99" });
        assert.equal(rVidGet.statusCode, 200, rVidGet.body);
        assert.equal(rVidGet.json().status, "completed");
        const rVidBin = await app.inject({ method: "GET", url: "/v1/videos/video_sora_99/content" });
        assert.equal(rVidBin.statusCode, 200);
        assert.match(String(rVidBin.headers["content-type"] || ""), /video\/mp4/);
        assert.equal(rVidBin.rawPayload.toString("utf8"), "MP4_VIDEO_BYTES");

        // 4j. /v1/files multipart upload -> resource-affinity binary /content download
        const fileForm = new FormData();
        fileForm.append("purpose", "assistants");
        fileForm.append("file", new Blob([Buffer.from("HELLO")], { type: "text/plain" }), "doc.txt");
        const fileReq = new Request("http://localhost/v1/files", { method: "POST", body: fileForm });
        const rFileUp = await app.inject({
            method: "POST",
            url: "/v1/files",
            headers: { "content-type": fileReq.headers.get("content-type") },
            payload: Buffer.from(await fileReq.arrayBuffer()),
        });
        assert.equal(rFileUp.statusCode, 200, rFileUp.body);
        assert.equal(rFileUp.json().id, "file-abc123");
        const rFileBin = await app.inject({ method: "GET", url: "/v1/files/file-abc123/content" });
        assert.equal(rFileBin.statusCode, 200);
        assert.equal(rFileBin.rawPayload.toString("utf8"), "HELLO");
    } finally {
        await app.close();
        await new Promise((r) => srv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_UPSTREAM;
    }
});

test("109. Default-On Auto-Update & Disguise-Watch Policy, PhanthyWork 0.0.0 URL Fallback & Synced Official Baselines (v1.24.1)", async () => {
    const { DisguiseWatchManager } = await import("../dist/core/disguise/disguise-watch-manager.js");
    const { SystemUpdateManager } = await import("../dist/core/system/update-manager.js");
    const { ProtocolWatchManager } = await import("../dist/core/disguise/protocol-watch-manager.js");
    const { CLIENT_VERSION_DEFAULTS, refreshAllClientVersions, resetDynamicClientVersions } = await import("../dist/core/disguise/version-sync.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. Fresh DB enables all automatic update, disguise watch, auto-deploy, auto-push and protocol-watch rollback controls by default
    const db = createDatabase(":memory:");
    try {
        const dw = new DisguiseWatchManager({ db, rootDir: process.cwd() });
        const dwCfg = dw.getConfig();
        assert.equal(dwCfg.enabled, true);
        assert.equal(dwCfg.downloadEnabled, false);
        assert.equal(dwCfg.allowAiCodePatch, true);
        assert.deepEqual(dwCfg.watchedClients, []);
        assert.equal(dwCfg.auditEnabled, true);
        assert.equal(dwCfg.aiAnalyzeEnabled, true);
        assert.equal(dwCfg.autoDeploy, true);
        assert.equal(dwCfg.autoPush, true);
        assert.equal(dwCfg.notifyWebhook, true);
        // Explicit opt-out still persists cleanly
        dw.saveConfig({ enabled: false, autoDeploy: false, autoPush: false });
        const dwOff = dw.getConfig();
        assert.equal(dwOff.enabled, false);
        assert.equal(dwOff.autoDeploy, false);
        assert.equal(dwOff.autoPush, false);
        dw.stopSchedule();

        const su = new SystemUpdateManager({ db, rootDir: process.cwd() });
        const suCfg = su.getConfig();
        assert.equal(suCfg.autoCheckIntervalMin, 360);
        assert.equal(suCfg.autoInstall, true);
        assert.equal(suCfg.runSmokeTest, true);
        assert.equal(suCfg.notifyWebhook, true);
        // Setting interval to 0 gracefully disables autoInstall without throwing; explicit autoInstall:true with interval 0 still throws
        const paused = su.updateConfig({ autoCheckIntervalMin: 0 });
        assert.equal(paused.autoInstall, false);
        assert.throws(() => su.updateConfig({ autoCheckIntervalMin: 0, autoInstall: true }), /自动安装仅限默认仓库/);
        su.stopAutoCheck();

        const pw = new ProtocolWatchManager({ db });
        const pwCfg = pw._readConfig();
        assert.equal(pwCfg.enabled, true);
        assert.equal(pwCfg.autoRollback, true);
        assert.equal(pwCfg.alertOnly, false);
        pw.stopSchedule();
    } finally {
        db.close();
    }

    // 2. Synced official client baselines & PhanthyWork paused-manifest 0.0.0 URL fallback
    assert.equal(CLIENT_VERSION_DEFAULTS.codex.version, "0.180.0");
    assert.equal(CLIENT_VERSION_DEFAULTS.openaiJs.version, "7.82.1");
    assert.equal(CLIENT_VERSION_DEFAULTS.qoder.version, "1.2.9");
    assert.equal(CLIENT_VERSION_DEFAULTS.workbuddyIntl.version, "5.13.4");
    assert.equal(CLIENT_VERSION_DEFAULTS.doubao.version, "3.52.2");
    assert.equal(CLIENT_VERSION_DEFAULTS.phanthyWork.version, "2.56.4");
    assert.equal(CLIENT_VERSION_DEFAULTS.raccoon.version, "1.3.9");
    assert.equal(CLIENT_VERSION_DEFAULTS.zcode.version, "4.2.4");

    resetDynamicClientVersions();
    try {
        const res = await refreshAllClientVersions({
            force: true,
            keys: ["phanthyWork"],
            apply: false,
            fetcher: async () => ({
                ok: true,
                json: async () => ({
                    version: "0.0.0",
                    url: "https://agi-phanthy-dev-1252788780.cos.ap-beijing.myqcloud.com/releases/work/windows-x64/PhanthyWork-2.56.5-windows-x64-resigned.exe",
                }),
            }),
        });
        assert.equal(res.results.phanthyWork.ok, true);
        assert.equal(res.results.phanthyWork.discovered, "2.56.5");
    } finally {
        resetDynamicClientVersions();
    }
});

test("110. Autonomous Self-Iterating Upgrade Engine — Experience Store, Canary Verification, False-Positive Endpoint Filter, Retry/Recover API & UI Parity (v1.26.0)", async () => {
    const fsMod = await import("node:fs");
    const { createDatabase } = await import("../dist/db/index.js");
    const { UpgradeExperienceStore } = await import("../dist/core/disguise/upgrade-experience.js");
    const { isMaterialEndpointChange } = await import("../dist/core/disguise/disguise-ai-analyzer.js");

    // 1. Experience Store persists across DB reload and generates adaptive hints after rollback
    const db = createDatabase(":memory:");
    try {
        const store = new UpgradeExperienceStore({ db });
        store.recordRollback({
            key: "zcode",
            from: "4.2.1",
            to: "4.2.4",
            reason: "HTTP 400 header rejected",
            overrideSummary: { userAgent: "", headerKeys: ["X-Bad"] },
        });
        const reloaded = new UpgradeExperienceStore({ db });
        const ctx = reloaded.getClientContext("zcode");
        assert.equal(ctx.recommendedInitialStrategy, "version-only-safe");
        assert.ok(ctx.hints.some((h) => h.includes("历史回滚提示")));
        reloaded.recordSuccess({ key: "zcode", from: "4.2.1", to: "4.2.4", strategy: "version-only-safe", appliedOverrides: false, canaryStatus: "passed", attempt: 2 });
        assert.equal(reloaded.getSummary().metrics.totalConverged, 1);
        assert.equal(reloaded.getSummary().metrics.totalAutoHealed, 1);
    } finally {
        db.close();
    }

    // 2. Material endpoint change classifier separates unchanged audit notes from real breaking paths
    assert.equal(isMaterialEndpointChange({ field: "Endpoint", before: "/v1/a", after: "cdn.releases", reason: "属发布分发域名，不影响推理接口路径" }), false);
    assert.equal(isMaterialEndpointChange({ field: "Endpoint", before: "/v1/chat", after: "/v2/chat", reason: "推理路径升级" }), true);

    // 3. Live app exposes experience, recover endpoint, and retry/clear-quarantine actions
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const stRes = await app.inject({ method: "GET", url: "/api/system/disguise-watch/status" });
        assert.equal(stRes.statusCode, 200);
        const st = stRes.json();
        assert.ok(st.experience && typeof st.experience.metrics?.totalConverged === "number");
        assert.ok(st.rollout && typeof st.rollout.stalledCount === "number");

        const recRes = await app.inject({ method: "POST", url: "/api/system/disguise-watch/recover", payload: { force: false } });
        assert.equal(recRes.statusCode, 200);
        assert.equal(recRes.json().ok, true);

        const cqRes = await app.inject({ method: "POST", url: "/api/system/disguise-watch/action", payload: { action: "clear-quarantine", key: "zcode", to: "4.2.4" } });
        assert.equal(cqRes.statusCode, 200);
        assert.equal(cqRes.json().ok, true);
    } finally {
        await app.close();
    }

    // 4. UI overlay parity
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const pwJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-protocol-watch.js", import.meta.url), "utf8");
    for (const marker of ["/api/system/disguise-watch/recover", "自主迭代经验库", "立即重试迭代", "立即触发自主迭代"]) {
        assert.ok(proJs.includes(marker), "cph-pro-views.js missing autonomous iteration marker: " + marker);
    }
    assert.ok(pwJs.includes("canary-verified"), "cph-protocol-watch.js missing canary-verified label");
});

test("111. Check-in & Activity Full-Day Fault Tolerance — Chinese Timeout/5xx Retry, 7-Round Backoff, Catch-Up Sweep Routes & UI Parity (v1.26.1)", async () => {
    const fsMod = await import("node:fs");
    const { RETRY_DELAYS_MS, DAILY_CATCHUP_CRON, isRetryableScheduledFailure, isDefiniteRetryableFailure } = await import("../dist/core/scheduler/channel-scheduler.js");

    assert.ok(RETRY_DELAYS_MS.length >= 7, "progressive retry ladder must span across the day");
    assert.equal(DAILY_CATCHUP_CRON, "30 12,16,20,22 * * *");
    assert.equal(isRetryableScheduledFailure("请求超时 (20000ms)"), true);
    assert.equal(isDefiniteRetryableFailure("请求超时 (12000ms)"), true);
    assert.equal(isDefiniteRetryableFailure("HTTP 503: Activity service is temporarily unavailable."), true);
    assert.equal(isDefiniteRetryableFailure("read ECONNRESET"), false);

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const chRes = await app.inject({ method: "POST", url: "/api/channels/workbuddy-cn/activities/catchup", payload: { force: true } });
        assert.equal(chRes.statusCode, 200);
        assert.equal(chRes.json().ok, true);
        assert.equal(chRes.json().scheduleStatus.catchupCron, DAILY_CATCHUP_CRON);

        const glRes = await app.inject({ method: "POST", url: "/api/global/activities/catchup", payload: { force: false } });
        assert.equal(glRes.statusCode, 200);
        assert.equal(glRes.json().ok, true);
    } finally {
        await app.close();
    }

    const actJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-activities-v2.js", import.meta.url), "utf8");
    assert.ok(actJs.includes("全天容错策略"), "cph-activities-v2.js missing full-day fault-tolerance banner");
});

test("112. Protocol Hot-Patch Engine, 14-Client Probes, Extractor Grammar Filtering, Multi-Account Canary & Incident Self-Healing (v1.27.0)", async () => {
    const fsMod = await import("node:fs");
    const { createDatabase } = await import("../dist/db/index.js");
    const { ProtocolSyncManager, applyRuntimeProtocolOverrides, getDynamicRuntimeVersion } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { ProtocolWatchManager, classifyFailure, classifyActivityFailure } = await import("../dist/core/disguise/protocol-watch-manager.js");
    const { CLIENT_VERSION_DEFAULTS, resetDynamicClientVersions } = await import("../dist/core/disguise/version-sync.js");
    const { getWorkBuddyChatUa } = await import("../dist/channels/workbuddy-shared/disguise.js");
    const { getRaccoonDesktopUa } = await import("../dist/channels/raccoon/index.js");
    const { buildMuseHeaders, createMuseChannel } = await import("../dist/channels/muse/index.js");

    assert.equal(Object.keys(CLIENT_VERSION_DEFAULTS).length, 14);
    assert.ok(CLIENT_VERSION_DEFAULTS.workbuddyCn && CLIENT_VERSION_DEFAULTS.workbuddyIntl && CLIENT_VERSION_DEFAULTS.raccoon && CLIENT_VERSION_DEFAULTS.zcode && CLIENT_VERSION_DEFAULTS.muse);

    // 1. Full runtime protocol hot-patch: runtimeVersions + removeHeaders + pathRewrites + queryParams + bodyDefaults + atomic rollback
    const db = createDatabase(":memory:");
    try {
        resetDynamicClientVersions();
        const ps = new ProtocolSyncManager({ db });
        const pw = new ProtocolWatchManager({
            db,
            withReleaseTransaction: (k, fn) => ps.withReleaseTransaction(k, fn),
            getOverridesSnapshot: () => ps.getClientOverridesSnapshot(),
            onRollbackOverrides: (snap, k) => ps.restoreClientOverridesSnapshot(snap, k),
        });
        pw.recordDeploySnapshot("pre-deploy:raccoon");
        ps.upsertClientProtocol({
            key: "raccoon",
            version: "1.4.0",
            headers: { "X-Client-Ver": "{{version}}", "X-Electron": "{{runtime.electron}}" },
            removeHeaders: ["X-Deprecated-Flag", "Authorization"],
            runtimeVersions: { chrome: "155.0.8000.10", electron: "46.1.0" },
            pathRewrites: [{ from: "/api/web/llm/v2", to: "/api/web/llm/v3" }, { from: "https://evil.com/x", to: "/y" }],
            queryParams: { api_ver: "{{version}}", token: "blocked" },
            bodyDefaults: { client_ver: "{{version}}", messages: "blocked" },
        }, { source: "disguise-ai-upgrade" });
        pw.recordDeploySnapshot("post-deploy:raccoon@1.4.0");

        assert.equal(getDynamicRuntimeVersion("raccoon", "electron", ""), "46.1.0");
        assert.ok(Buffer.from(getRaccoonDesktopUa(), "latin1").toString("utf8").includes("商汤小浣熊/1.4.0 Chrome/155.0.8000.10 Electron/46.1.0"));

        const req = {
            url: "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions",
            headers: { Authorization: "Bearer secret", "X-Deprecated-Flag": "1" },
            body: { model: "sn-glm-5-3", messages: [{ role: "user", content: "hi" }] },
        };
        applyRuntimeProtocolOverrides("raccoon", req);
        assert.equal(req.url, "https://xiaohuanxiong.com/api/web/llm/v3/chat/completions?api_ver=1.4.0");
        assert.equal(req.headers["X-Client-Ver"], "1.4.0");
        assert.equal(req.headers["X-Electron"], "46.1.0");
        assert.equal(req.headers["X-Deprecated-Flag"], undefined);
        assert.equal(req.headers.Authorization, "Bearer secret", "forbidden auth header must never be removed");
        assert.equal(req.body.client_ver, "1.4.0");
        assert.ok(Array.isArray(req.body.messages), "forbidden messages field must never be overwritten");

        // Atomic rollback reverts runtimeVersions, pathRewrites, headers and version cleanly
        assert.equal(pw.rollbackCanary("raccoon", "1.4.0").rolledBack, true);
        assert.equal(getDynamicRuntimeVersion("raccoon", "electron", "41.0.1"), "41.0.1");
        assert.ok(Buffer.from(getRaccoonDesktopUa(), "latin1").toString("utf8").includes("Electron/41.0.1"));

        // WorkBuddy dynamic runtimes & versions
        ps.upsertClientProtocol({ key: "workbuddyCn", version: "5.14.0", runtimeVersions: { cli: "2.200.0" } }, { source: "disguise-ai-upgrade" });
        assert.ok(getWorkBuddyChatUa("cn").includes("WorkBuddy/5.14.0 WorkBuddy/5.14.0 CLI/2.200.0"));

        // Meta Muse Code dynamic version + api_version hot-patch + standard executeActivity(activityId, account) contract
        ps.upsertClientProtocol({ key: "muse", version: "1.6.0", runtimeVersions: { api_version: "1.1.0" } }, { source: "disguise-ai-upgrade" });
        const museHdrs = buildMuseHeaders("LLM|1|k", "muse-spark-1.3-contributor");
        assert.equal(museHdrs["User-Agent"], "muse-build/1.6.0");
        assert.equal(museHdrs["x-api-version"], "1.1.0");
        assert.equal(museHdrs["x-tbh-contributor-mode"], "1");
        const musePod = createMuseChannel({ requestJson: async () => ({ status: 200, data: { data: [] } }) });
        const museStd = await musePod.executeActivity("get_balance", { id: "m1", credentials: { apiKey: "LLM|1|k" } });
        assert.equal(museStd.success, true);
        assert.equal(museStd.ok, true);

        // 2. Incident classifier fixes & zero-noise alert lifecycle (v1.27.1)
        assert.equal(classifyFailure(404, '{"type":"error","error":{"type":"not_found_error","message":"model is not found"}}'), "unknown");
        assert.equal(classifyActivityFailure("旧版签到接口已下线(404)，活动流水查询失败: 登录态已过期 (401)"), "auth_expired");
        assert.equal(pw.getStatus().webhookWarning, null, "webhookWarning must be null when alertWebhookEnabled is false");
        const routerJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-router-pro.js", import.meta.url), "utf8");
        assert.ok(routerJs.includes("usableT.length === 0"), "cph-router-pro.js must check usableT.length === 0 for multi-target routes");
    } finally {
        resetDynamicClientVersions();
        db.close();
    }

    const pwJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-protocol-watch.js", import.meta.url), "utf8");
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(pwJs.includes("路径重写"), "cph-protocol-watch.js must surface pathRewrites");
    assert.ok(proJs.includes("路径重写"), "cph-pro-views.js must surface pathRewrites");
});

test("113. Complete Image & Video Generation Pipeline — Google Veo LRO, /v1/videos/generations, ModelScope Edit/b64, Persistent Affinity & Media Studio UI (v1.28.0)", async () => {
    const fsMod = await import("node:fs");
    const httpMod = await import("node:http");
    const {
        encodeVeoVideoId,
        decodeVeoVideoId,
        buildGeminiVeoRequest,
        adaptGeminiVeoOperationToOpenAi,
        extractMediaResourceId,
    } = await import("../dist/core/protocol/multipart.js");
    const { executeModelScopeAsyncImage } = await import("../dist/core/protocol/modelscope-images.js");
    const { createModelScopeChannel } = await import("../dist/channels/modelscope-shared/core.js");
    const { createCustomApiChannel, buildCustomApiUrl } = await import("../dist/channels/custom-api/index.js");

    // 1. Core Veo & media helpers
    const op = "models/veo-3.0-generate-001/operations/smoke-op-1";
    const veoId = encodeVeoVideoId(op);
    assert.ok(veoId.startsWith("veo_") && !veoId.includes("/"));
    assert.equal(decodeVeoVideoId(veoId), op);
    assert.equal(decodeVeoVideoId("veo_" + Buffer.from("../evil").toString("base64url")), null);
    assert.equal(extractMediaResourceId({ task_id: "t_100" }), "t_100");
    assert.equal(buildCustomApiUrl("https://relay.example.com/v1", "videos-generations"), "https://relay.example.com/v1/videos/generations");

    const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
    const veoBody = buildGeminiVeoRequest({ prompt: "mountain clouds", size: "1920x1080", seconds: "6" }, [{ name: "input_reference", isFile: true, contentType: "image/png", buffer: tinyPng }]);
    assert.equal(veoBody.parameters.aspectRatio, "16:9");
    assert.equal(veoBody.parameters.resolution, "1080p");
    assert.equal(veoBody.parameters.durationSeconds, 6);
    assert.ok(veoBody.instances[0].image.bytesBase64Encoded.length > 20);
    assert.equal(adaptGeminiVeoOperationToOpenAi({ name: op, done: false }, { isCreate: true }).status, "queued");

    // 2. ModelScope edits image->image_url + b64_json hydration + Custom API video/edit inference
    const msPod = createModelScopeChannel({}, "cn");
    const msEdit = msPod.prepareChatRequest({ id: "ms1", credentials: { accessToken: "ms-k" } }, { protocol: "images-edits", upstreamModel: "Qwen/Qwen-Image-Edit-2511", body: { prompt: "night", image: "data:image/png;base64," + tinyPng.toString("base64") } });
    assert.ok(msEdit.body.image_url && msEdit.body.image === undefined);
    const msB64 = await executeModelScopeAsyncImage({
        transport: {
            requestJson: async () => ({ status: 200, headers: {}, data: { data: [{ url: "https://cdn.example.com/a.png" }] }, rawText: "{}" }),
            requestRaw: async () => ({ status: 200, headers: { "content-type": "image/png" }, stream: (async function* () { yield tinyPng; })() }),
        },
        account: { id: "ms1" },
        baseUrl: "https://api-inference.modelscope.cn/v1",
        endpointPath: "/images/generations",
        headers: {},
        body: { model: "Qwen/Qwen-Image", prompt: "cat", response_format: "b64_json" },
    });
    assert.equal(msB64.data.data[0].b64_json, tinyPng.toString("base64"));

    const capiPod = createCustomApiChannel({ requestJson: async () => ({ status: 200, headers: {}, data: { data: [{ id: "seedance-1.0" }, { id: "qwen-image-edit" }] }, rawText: "{}" }) });
    const synced = await capiPod.syncModels({ id: "c1", credentials: { baseUrl: "https://api.example.com/v1", apiKey: "sk-1" } });
    assert.equal(synced.find((m) => m.modelId === "seedance-1.0").capabilities.videoGeneration, true);
    assert.equal(synced.find((m) => m.modelId === "qwen-image-edit").capabilities.imageEditing, true);

    // 3. Live Fastify E2E: Veo LRO create -> poll -> content + /v1/videos/generations + /v1/models flags + /api/test-video/*
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    process.env.ALLOW_LOCAL_UPSTREAM = "1";
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    let mockBaseUrl = "";
    const mockSrv = httpMod.createServer((req, res) => {
        if (req.method === "POST" && req.url.includes(":predictLongRunning")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: op, done: false }));
            return;
        }
        if (req.method === "GET" && req.url.includes("/operations/smoke-op-1")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: op, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: `${mockBaseUrl}/dl.mp4`, mimeType: "video/mp4" } }] } } }));
            return;
        }
        if (req.method === "GET" && req.url === "/dl.mp4") {
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.end(fakeMp4);
            return;
        }
        if (req.method === "POST" && req.url === "/v1/videos/generations") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ task_id: "smoke_vid_99", status: "queued" }));
            return;
        }
        if (req.method === "GET" && req.url === "/v1/videos/generations/smoke_vid_99") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ task_id: "smoke_vid_99", status: "completed", progress: 100 }));
            return;
        }
        res.writeHead(404).end("{}");
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    mockBaseUrl = `http://127.0.0.1:${mockSrv.address().port}`;
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        await app.inject({ method: "POST", url: "/api/channels/custom-api/accounts", payload: { name: "Veo Mock", credentials: { baseUrl: mockBaseUrl, apiKey: "AIza-1", upstreamProtocol: "google-gemini", supportedModels: "veo-3.0-generate-001" } } });
        await app.inject({ method: "POST", url: "/api/channels/custom-api/accounts", payload: { name: "Gen Mock", credentials: { baseUrl: `${mockBaseUrl}/v1`, apiKey: "sk-1", upstreamProtocol: "openai-chat", supportedModels: "kling-v2" } } });
        await app.inject({ method: "POST", url: "/api/channels/custom-api/models", payload: { modelId: "veo-3.0-generate-001", upstreamId: "veo-3.0-generate-001", displayName: "Veo 3.0", capabilities: { chat: false, video: true, videoGeneration: true } } });

        const modelsRes = await app.inject({ method: "GET", url: "/custom-api/v1/models" });
        assert.equal(modelsRes.statusCode, 200);
        assert.equal(modelsRes.json().data.find((m) => m.id === "veo-3.0-generate-001").supports_video_generation, true);

        const cRes = await app.inject({ method: "POST", url: "/v1/videos", payload: { model: "veo-3.0-generate-001", prompt: "sunset", seconds: "5" } });
        assert.equal(cRes.statusCode, 200);
        const createdId = cRes.json().id;
        assert.equal(createdId, veoId);

        const pRes = await app.inject({ method: "GET", url: `/api/test-video/${createdId}` });
        assert.equal(pRes.statusCode, 200);
        assert.equal(pRes.json().status, "completed");

        const bRes = await app.inject({ method: "GET", url: `/api/test-video/${createdId}/content` });
        assert.equal(bRes.statusCode, 200);
        assert.equal(bRes.rawPayload.equals(fakeMp4), true);

        const vgRes = await app.inject({ method: "POST", url: "/v1/videos/generations", payload: { model: "kling-v2", prompt: "rain" } });
        assert.equal(vgRes.statusCode, 200);
        assert.equal(vgRes.json().task_id, "smoke_vid_99");

        const vgPoll = await app.inject({ method: "GET", url: "/v1/videos/generations/smoke_vid_99" });
        assert.equal(vgPoll.statusCode, 200);
        assert.equal(vgPoll.json().status, "completed");
    } finally {
        await app.close();
        mockSrv.closeAllConnections?.();
        mockSrv.close();
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_UPSTREAM;
    }

    // 4. Media Studio & Console UI parity
    const mediaJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-media-studio.js", import.meta.url), "utf8");
    const routerJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-router-pro.js", import.meta.url), "utf8");
    const proJs2 = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(mediaJs.includes("create_MediaStudioView") && mediaJs.includes("/api/test-video/"), "cph-media-studio.js missing MediaStudioView markers");
    assert.ok(routerJs.includes("MediaStudioView") && routerJs.includes("生图 / 生视频工坊"), "cph-router-pro.js missing Media Studio tab");
    assert.ok(proJs2.includes("OpenAI 生视频") && proJs2.includes("刷新视频状态"), "cph-pro-views.js missing custom-api media test support");
});

test("114. Built-in Image & Video Models Catalog — Doubao Seedream/Seedance block_type=2074, Muse Image, ModelScope AIGC Preservation & Media Studio Channel Strip (v1.29.0)", async () => {
    const fsMod = await import("node:fs");
    const { DOUBAO_DEFAULT_MODELS } = await import("../dist/channels/doubao/index.js");
    const { DOUBAO_WORK_DEFAULT_MODELS } = await import("../dist/channels/doubao-work/index.js");
    const { MUSE_DEFAULT_MODELS } = await import("../dist/channels/muse/index.js");
    const { createModelScopeChannel } = await import("../dist/channels/modelscope-shared/core.js");

    assert.ok(DOUBAO_DEFAULT_MODELS.some((m) => m.modelId === "doubao-seedream" && m.capabilities.imageGeneration));
    assert.ok(DOUBAO_DEFAULT_MODELS.some((m) => m.modelId === "doubao-seedance" && m.capabilities.videoGeneration));
    assert.ok(DOUBAO_WORK_DEFAULT_MODELS.some((m) => m.modelId === "doubao-work-seedream" && m.capabilities.imageGeneration));
    assert.ok(DOUBAO_WORK_DEFAULT_MODELS.some((m) => m.modelId === "doubao-work-seedance" && m.capabilities.videoGeneration));
    assert.ok(MUSE_DEFAULT_MODELS.some((m) => m.modelId === "muse-image" && m.capabilities.imageGeneration && m.capabilities.imageEditing));

    // ModelScope syncModels retains curated AIGC catalog even when /v1/models omits them
    const msPod = createModelScopeChannel({ requestJson: async () => ({ status: 200, headers: {}, data: { data: [{ id: "Qwen/Qwen3.5-27B" }] }, rawText: "{}" }) }, "cn");
    const msList = await msPod.syncModels({ id: "ms1", credentials: { accessToken: "ms-k" } });
    assert.ok(msList.some((m) => m.modelId === "Qwen/Qwen-Image" && m.capabilities.imageGeneration));
    assert.ok(msList.some((m) => m.modelId === "Tongyi-MAI/Z-Image-Turbo" && m.capabilities.imageGeneration));

    // Media Studio & Custom API presets UI parity
    const mediaJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-media-studio.js", import.meta.url), "utf8");
    const proJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(mediaJs.includes("MEDIA_CHANNEL_DEFS") && mediaJs.includes("Muse.ai") && mediaJs.includes("支持生图/生视频的渠道"), "cph-media-studio.js missing media channel readiness strip");
    assert.ok(proJs.includes("OpenAI 生图/Sora") && proJs.includes("火山方舟 Seedream/Seedance"), "cph-pro-views.js missing media provider presets");
});

test("115. Meta Muse Web (muse.ai) 41st Channel Pod — Pure-Node Noise_XX Engine, Models, Login & Media Studio Parity (v1.30.0)", async () => {
    const fsMod = await import("node:fs");
    const { MUSE_AI_DEFAULT_MODELS, parseMuseAiAuthInput } = await import("../dist/channels/muse-ai/index.js");
    const { NoiseXXInitiator, isMuseAiVideoId } = await import("../dist/core/protocol/muse-ai-hatch.js");

    assert.ok(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === "muse-ai-chat" && m.capabilities.chat));
    assert.ok(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === "muse-ai-image" && m.capabilities.imageGeneration && m.capabilities.imageEditing));
    assert.ok(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === "muse-ai-video" && m.capabilities.videoGeneration));

    const parsed = parseMuseAiAuthInput("hatch_sess=test_sess_987; __Host-hatch_one_tap=ot_123");
    assert.equal(parsed.hasCredential, true);
    assert.equal(parsed.hatchSess, "test_sess_987");
    assert.equal(parsed.credentials.hasOneTap, true);
    assert.equal(isMuseAiVideoId("ma_0123456789abcdef1234"), true);

    const initiator = new NoiseXXInitiator();
    await initiator.initialize();
    const m1 = await initiator.writeMessage1(new Uint8Array([0x0a, 0x20, ...new Uint8Array(32)]));
    assert.equal(m1.length, 66);

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const metaRes = await app.inject({ method: "GET", url: "/api/channels/muse-ai" });
        assert.equal(metaRes.statusCode, 200);
        const meta = metaRes.json().meta;
        assert.equal(meta.id, "muse-ai");
        assert.ok(meta.loginModes.some((m) => m.id === "token") && meta.loginModes.some((m) => m.id === "browser"));
        assert.ok(meta.activities.some((a) => a.id === "keepalive"));

        const addRes = await app.inject({
            method: "POST",
            url: "/api/channels/muse-ai/accounts",
            payload: { name: "MuseWeb 烟测号", credentials: { cookieHeader: "hatch_sess=smoke_sess_1; __Host-hatch_one_tap=ot_1" } },
        });
        assert.equal(addRes.statusCode, 200);
        const modelsRes = await app.inject({ method: "GET", url: "/muse-ai/v1/models" });
        assert.equal(modelsRes.statusCode, 200);
        const list = modelsRes.json().data;
        assert.ok(list.some((m) => m.id === "muse-ai-image" && m.supports_image_generation && m.supports_image_editing));
        assert.ok(list.some((m) => m.id === "muse-ai-video" && m.supports_video_generation));
    } finally {
        await app.close();
    }

    const mediaJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-media-studio.js", import.meta.url), "utf8");
    const mainBundle = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mediaJs.includes("'muse-ai'") && mediaJs.includes("Muse.ai"), "cph-media-studio.js missing muse-ai channel strip entry");
    assert.ok(mainBundle.includes('"muse-ai"') && mainBundle.includes("hatch_sess="), "index-BFEKiyvp.js missing muse-ai token form");
});

test("116. Codex Native GPT Image 2 Bridge & /v1/models Auto-Exposure of Usable Media Models (v1.31.0)", async () => {
    const fsMod = await import("node:fs");
    const { CODEX_DEFAULT_MODELS, createCodexChannel } = await import("../dist/channels/codex/index.js");
    assert.ok(CODEX_DEFAULT_MODELS.some((m) => m.modelId === "gpt-image-2-codex" && m.capabilities.imageGeneration && m.capabilities.imageEditing));

    const codexPod = createCodexChannel({});
    const prep = codexPod.prepareChatRequest(
        { id: "c1", credentials: { accessToken: "tok" } },
        { protocol: "images", upstreamModel: "gpt-image-2-codex", body: { prompt: "Sunset lighthouse", size: "1792x1024", quality: "hd" } },
    );
    assert.equal(prep.upstreamProtocol, "openai-responses");
    assert.equal(prep.responseAdapter, "stream-to-openai-image");
    assert.equal(prep.body.tools?.[0]?.type, "image_generation");
    assert.equal(prep.body.tools?.[0]?.size, "1536x1024");
    assert.equal(prep.body.tools?.[0]?.quality, "high");

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        await app.inject({
            method: "POST",
            url: "/api/channels/codex/accounts",
            payload: { name: "Codex-Smoke-Img", credentials: { accessToken: "eyJhbGciOiJub25lIn0.eyJleHAiOjE5OTk5OTk5OTl9." } },
        });
        await app.inject({
            method: "POST",
            url: "/api/global-router/routes",
            payload: { unifiedModel: "smoke-chat", enabled: true, targets: [{ channelId: "codex", upstreamModel: "gpt-6.1-sol", priority: 1, enabled: true }] },
        });
        const modelsRes = await app.inject({ method: "GET", url: "/v1/models" });
        assert.equal(modelsRes.statusCode, 200);
        const ids = modelsRes.json().data.map((m) => m.id);
        assert.ok(ids.includes("smoke-chat"));
        assert.ok(ids.includes("gpt-image-2-codex"), "/v1/models must expose usable dedicated media models even when global chat routes exist");
        assert.ok(!ids.includes("jimeng-4.0"), "0-account channel media models must stay hidden");
    } finally {
        await app.close();
    }

    const mediaJs = fsMod.readFileSync(new URL("../dist/web/assets/cph-media-studio.js", import.meta.url), "utf8");
    assert.ok(mediaJs.includes("'codex'") && mediaJs.includes("GPT Image 2"), "cph-media-studio.js missing Codex GPT Image 2 readiness entry");
});

test("117. Account Risk-Control & 401 Circuit-Breaker Quarantine + Weekly Unban Probe (v1.32.0)", async () => {
    const fsMod = await import("node:fs");
    const { classifyQuarantineReason } = await import("../dist/core/scheduler/account-quarantine.js");

    assert.equal(classifyQuarantineReason({ statusCode: 200, errKind: "quota_limited", message: "710022004 verify_decision" }), "risk_blocked");
    assert.equal(classifyQuarantineReason({ statusCode: 403, errKind: "fatal", message: "account suspended" }), "risk_blocked");
    assert.equal(classifyQuarantineReason({ statusCode: 401, errKind: "token_expired", message: "401 Unauthorized" }), "auth_401");
    assert.equal(classifyQuarantineReason({ statusCode: 429, errKind: "quota_limited", message: "rate limit" }), null);
    assert.equal(classifyQuarantineReason({ statusCode: 401, errKind: "token_expired", message: "401", isProxyErr: true }), null);

    let unbanned = false;
    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(acc) {
            if (acc.name === "Smoke-Risk-Acc" && !unbanned) {
                return {
                    status: 403,
                    headers: {},
                    rawText: '{"error":{"message":"account has been suspended by risk control"}}',
                    data: { error: { message: "account has been suspended by risk control" } },
                };
            }
            return {
                status: 200,
                headers: {},
                rawText: '{"id":"smoke-ok","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}',
                data: { id: "smoke-ok", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
            };
        },
    };

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true, transportOverride: mockTransport });
    try {
        const a1 = (await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: { name: "Smoke-Risk-Acc", priority: 1, credentials: { baseUrl: "https://api.example.com/v1", apiKey: "sk-smoke-risk", supportedModels: "gpt-4o" } },
        })).json().account;
        await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: { name: "Smoke-Backup-Acc", priority: 10, credentials: { baseUrl: "https://api.example.com/v1", apiKey: "sk-smoke-ok", supportedModels: "gpt-4o" } },
        });
        await app.inject({ method: "PATCH", url: "/api/channels/custom-api/config", payload: { loadBalanceStrategy: "priority" } });

        // Deleted-proxy Fail-Closed account must NEVER be adopted into quarantine
        const pxRes = await app.inject({ method: "POST", url: "/api/proxies", payload: { url: "http://127.0.0.1:18999", label: "Smoke-Del-Px" } });
        assert.equal(pxRes.statusCode, 200);
        const pxId = pxRes.json().proxy.id;
        const aPxRes = await app.inject({
            method: "POST",
            url: "/api/channels/custom-api/accounts",
            payload: { name: "Smoke-FailClosed", proxyMode: "bound", proxyId: pxId, credentials: { baseUrl: "https://api.example.com/v1", apiKey: "sk-fc-1", supportedModels: "gpt-4o" } },
        });
        assert.equal(aPxRes.statusCode, 200);
        const aPx = aPxRes.json().account;
        await app.inject({ method: "DELETE", url: `/api/proxies/${pxId}` });

        const chatRes = await app.inject({
            method: "POST",
            url: "/custom-api/v1/chat/completions",
            payload: { model: "gpt-4o", stream: false, messages: [{ role: "user", content: "ping" }] },
        });
        assert.equal(chatRes.statusCode, 200);

        const qBefore = (await app.inject({ method: "GET", url: "/api/global/quarantine" })).json();
        assert.equal(qBefore.summary.total, 1);
        assert.equal(qBefore.items[0].accountId, a1.id);
        assert.equal(qBefore.items[0].category, "risk_blocked");
        assert.ok(!qBefore.items.some((x) => x.accountId === aPx.id), "Fail-Closed missing-proxy account must never enter quarantine");
        assert.equal(qBefore.config.probeIntervalDays, 7);

        const cfgUp = (await app.inject({
            method: "PUT",
            url: "/api/global/quarantine/config",
            payload: { probeIntervalDays: 7 },
        })).json();
        assert.equal(cfgUp.ok, true);

        unbanned = true;
        const probeRes = (await app.inject({
            method: "POST",
            url: `/api/channels/custom-api/accounts/${a1.id}/probe-recovery`,
            payload: {},
        })).json();
        assert.equal(probeRes.ok, true);
        assert.equal(probeRes.outcome, "recovered");

        const qAfter = (await app.inject({ method: "GET", url: "/api/global/quarantine" })).json();
        assert.equal(qAfter.summary.total, 0);
        assert.equal(qAfter.summary.recoveredCount, 1);
    } finally {
        await app.close();
    }

    const mainBundle = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const proViews = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(mainBundle.includes("probe-recovery") && mainBundle.includes("试探解封"), "index-BFEKiyvp.js missing quarantine probe button");
    assert.ok(proViews.includes("/api/global/quarantine") && proViews.includes("风控 / 401 隔断池"), "cph-pro-views.js missing global quarantine bar");
});

test("118. ZCode 4.2.4 Gift Claim Overhaul — Multi-Window Non-Lockout, sgp Traceless Captcha, Marketing Confirm, Rewards Center & Direct-Claim UI (v1.33.0)", async () => {
    const fsMod = await import("node:fs");
    const { zcodeCaptchaPool } = await import("../dist/channels/zcode-shared/captcha-pool.js");
    zcodeCaptchaPool.clearPendingClaims();

    let giftOpen = false;
    const confirmed = [];
    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(_acc, opts) {
            if (opts.url.includes("/event/report")) return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
            if (opts.url.includes("/billing/balance")) return { status: 200, data: { code: 0, data: { plans: [], balances: [] } }, rawText: '{"code":0}' };
            if (opts.url.includes("/billing/preview")) return { status: 200, data: { code: 0, msg: "" }, rawText: '{"code":0,"msg":""}' };
            if (opts.url.includes("/marketing/touch/action")) {
                confirmed.push(opts.body?.campaign_id);
                return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
            }
            if (opts.url.includes("/marketing/touch")) {
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            deliveries: giftOpen
                                ? [{ campaign_id: "smoke-camp-1", popup: { title: { format: "plaintext", content: "烟测礼包" }, buttons: [{ action: { type: "claim_zcode_plan", args: { plan_id: "smoke-gift-plan-1" } } }] } }]
                                : [],
                        },
                    },
                    rawText: "{}",
                };
            }
            if (opts.url.includes("/client/configs")) {
                return { status: 200, data: { code: 0, data: { configs: { captcha: { enabled: true, prefix: "no8xfe", region: "sgp", sceneId: "11xygtvd", skip_model_request: true } } } }, rawText: "{}" };
            }
            if (opts.url.includes("/billing/claim")) {
                if (!opts.headers?.["X-Aliyun-Captcha-Verify-Param"]) return { status: 400, data: { code: 3007 }, rawText: '{"code":3007}' };
                return { status: 200, data: { code: 0, data: { plan: { plan_id: opts.body?.plan_id, name: "烟测礼包", ends_at: Math.floor(Date.now() / 1000) + 86400 } } }, rawText: "{}" };
            }
            if (opts.url.includes("/incentive/referral/summary")) return { status: 200, data: { code: 0, data: { gameplay: { status: "online" }, inviter: { state: "active", invite_code: "smoke-ref" } } }, rawText: "{}" };
            if (opts.url.includes("/incentive/reward-records")) return { status: 200, data: { code: 0, data: { records: [], next_cursor: "" } }, rawText: "{}" };
            return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
        },
    };

    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true, transportOverride: mockTransport });
    try {
        // CSP allows Aliyun sgp (*.alibabacloud.com)
        const idxRes = await app.inject({ method: "GET", url: "/" });
        assert.ok(String(idxRes.headers["content-security-policy"] || "").includes("https://*.alibabacloud.com"), "CSP must allow Aliyun sgp (*.alibabacloud.com)");

        const acc = (await app.inject({
            method: "POST",
            url: "/api/channels/zcode-cn/accounts",
            payload: { name: "Smoke-ZCode-Gift", credentials: { jwt: "eyJhbGciOi.eyJ1c2VyX2lkIjoiMTIzIn0.sig", zcodePlan: "start-plan" } },
        })).json().account;

        // Morning closed window MUST NOT lock out evening window
        const r1 = (await app.inject({ method: "POST", url: "/api/channels/zcode-cn/activities/daily_claim/run", payload: { onlyPending: true } })).json();
        assert.equal(r1.results[0].data?.windowNotOpen, true);

        giftOpen = true;
        const r2 = (await app.inject({ method: "POST", url: "/api/channels/zcode-cn/activities/daily_claim/run", payload: { onlyPending: true } })).json();
        assert.equal(r2.results[0].data?.code, 3007);
        assert.equal(r2.results[0].data?.campaignId, "smoke-camp-1");

        const cap = (await app.inject({
            method: "POST",
            url: "/api/zcode/captcha",
            payload: { bucket: "cn", region: "sgp", param: "smoke-cap-1", autoClaim: true },
        })).json();
        assert.equal(cap.autoClaim?.triggered, true);
        assert.equal(cap.autoClaim?.results?.[0]?.success, true);
        assert.ok(confirmed.includes("smoke-camp-1"));

        const rw = (await app.inject({ method: "POST", url: "/api/channels/zcode-cn/activities/rewards_summary/run", payload: { accountId: acc.id } })).json();
        assert.equal(rw.result?.success, true);
        assert.equal(rw.result?.data?.inviteCode, "smoke-ref");

        const clr = await app.inject({ method: "DELETE", url: "/api/zcode/captcha/pending?region=cn" });
        assert.equal(clr.statusCode, 200);
    } finally {
        await app.close();
        zcodeCaptchaPool.clearPendingClaims();
    }

    const mainBundle = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const av2Js = fsMod.readFileSync(new URL("../dist/web/assets/cph-activities-v2.js", import.meta.url), "utf8");
    assert.ok(mainBundle.includes("startTracelessVerification") && mainBundle.includes("T006"), "index-BFEKiyvp.js missing Aliyun traceless & T006 terminal pass");
    assert.ok(av2Js.includes("resolveCheckinCaptchas") && av2Js.includes("claimZCodeDirect") && !av2Js.includes("ZCode 礼包直领与验证池"), "cph-activities-v2.js must unify ZCode gift claim & slider into check-in");
});

test("119. v1.34.0: 17-Channel Core Slim-Down, Muse/Muse.ai Usability Fixes, WorkBuddy/Raccoon Rolling Renewal & ZCode Activity Drift Guard", async () => {
    const fsMod = await import("node:fs");
    const { CHANNEL_IDS } = await import("../dist/types/channel.js");
    const { CLIENT_VERSION_DEFAULTS } = await import("../dist/core/disguise/version-sync.js");
    const { createMuseChannel } = await import("../dist/channels/muse/index.js");
    const { createMuseAiChannel } = await import("../dist/channels/muse-ai/index.js");
    const { createWorkBuddyIntlChannel } = await import("../dist/channels/workbuddy-intl/index.js");
    const { createRaccoonChannel } = await import("../dist/channels/raccoon/index.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { verifyDeployedClient } = await import("../dist/core/disguise/canary-verifier.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. Exactly 17 active core channels & 14 live-probeable client disguises
    assert.equal(CHANNEL_IDS.length, 17);
    assert.equal(Object.keys(CLIENT_VERSION_DEFAULTS).length, 14);
    for (const dead of ["autoclaw-cn", "codearts", "opencode", "loomy", "kiro", "bohrium", "jimeng", "github-copilot", "meoo", "gemini"]) {
        assert.ok(!CHANNEL_IDS.includes(dead), `retired channel ${dead} must not be registered`);
    }

    // 2. Muse refreshCredentials wraps { credentials } and get_balance returns updatedCredentials
    const musePod = createMuseChannel({
        requestJson: async () => ({ status: 200, data: { api_key: "LLM|99|ok", subs_tier_name: "Pro", is_subs_active: true, subs_usage: { window: { used_percent: 10, window_duration_mins: 300 } } } }),
    });
    const mRef = await musePod.refreshCredentials({ id: "m1", credentials: { accessToken: "dca:tok" } });
    assert.equal(mRef?.credentials?.apiKey, "LLM|99|ok");
    const mBal = await musePod.executeActivity("get_balance", { id: "m1", credentials: { accessToken: "dca:tok" } });
    assert.equal(mBal.success, true);
    assert.equal(mBal.updatedCredentials?.apiKey, "LLM|99|ok");

    // 3. Muse.ai refreshCredentials rotates hatch_sess Cookie and browser login uses https://muse.ai/ (not 401 /login)
    const museAiPod = createMuseAiChannel({
        requestJson: async () => ({
            status: 200,
            headers: { "set-cookie": ["hatch_sess=rotated_smoke; Path=/"] },
            data: { status: "assigned", vm_id: "vm_smoke", vm_state: "RUNNING", endpoint_url: "wss://vm_smoke.metaaivm.com/" },
        }),
    });
    const maRef = await museAiPod.refreshCredentials({ id: "ma1", credentials: { cookieHeader: "hatch_sess=old_smoke" } });
    assert.ok(maRef?.credentials?.cookieHeader.includes("hatch_sess=rotated_smoke"));
    const loginSrc = fsMod.readFileSync(new URL("../dist/core/auth/remote-login-manager.js", import.meta.url), "utf8");
    assert.ok(!loginSrc.includes("${MUSE_AI_ORIGIN}/login"), "Muse.ai browser login must open https://muse.ai/ instead of 401 /login");

    // 4. WorkBuddy & Raccoon rolling renewal + transient 502 retryable throw + honest expiringSoon badge
    const now = Date.now();
    assert.equal(shouldProactivelyRefreshAccount("workbuddy-intl", { credentials: { accessToken: "a", refreshToken: "r", expiresAt: now + 4 * 86400_000, refreshedAt: now - 3600_000 } }, now), true);
    assert.equal(shouldProactivelyRefreshAccount("raccoon", { credentials: { accessToken: "a", refreshToken: "r", expiresAt: now + 6 * 86400_000, refreshedAt: now - 3600_000 } }, now), true);
    const wbIntl = createWorkBuddyIntlChannel({ requestJson: async () => ({ status: 502, data: {}, rawText: "502" }) });
    await assert.rejects(() => wbIntl.refreshCredentials({ id: "w1", credentials: { accessToken: "a", refreshToken: "r", uid: "u" } }), /502/);
    const rcPod = createRaccoonChannel({ requestJson: async () => ({ status: 503, data: {}, rawText: "503" }) });
    await assert.rejects(() => rcPod.refreshCredentials({ id: "r1", credentials: { accessToken: "a", refreshToken: "r" } }), /503/);
    const ev = evaluateAccountRenewal({ channelId: "raccoon", credentials: { accessToken: "a", refreshToken: "r", expiresAt: now + 2 * 86400_000 } });
    assert.equal(ev.expiringSoon, true);
    assert.equal(ev.renewable, true);

    // 5. Canary verifier catches previewActivities activity/gift endpoint regressions (404/400)
    const canaryBad = await verifyDeployedClient({
        key: "zcode",
        version: CLIENT_VERSION_DEFAULTS.zcode.version,
        registry: {
            "zcode-cn": {
                meta: { activities: [{ id: "get_balance", category: "quota" }] },
                executeActivity: async () => ({ success: true, message: "balance ok" }),
                previewActivities: async () => ({ ok: false, error: "HTTP 404 /api/v1/marketing/touch not found" }),
            },
            "zcode-intl": { meta: { activities: [] } },
        },
        accountRepo: { listByChannel: (cid) => (cid === "zcode-cn" ? [{ id: "z1", name: "Z1", enabled: true }] : []) },
    });
    assert.equal(canaryBad.status, "failed", "canary must fail when read-only previewActivities detects 404/400 endpoint drift");

    // 6. Boot sanitizer prunes retired-channel targets from global_model_routes cleanly & ProtocolWatch ignores retired logs
    const { ProtocolWatchManager } = await import("../dist/core/disguise/protocol-watch-manager.js");
    const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "cph-boot-prune-"));
    const dbFile = path.join(tmpDir, "prune.db");
    try {
        const db = createDatabase(dbFile);
        const nowMs = Date.now();
        db.prepare(`INSERT INTO global_model_routes (id, unified_model, display_name, aliases_json, strategy, sticky_ttl_sec, queue_timeout_ms, enabled, targets_json, created_at, updated_at) VALUES (?, ?, ?, '[]', 'channel-then-expiry', 1800, 3000, 1, ?, ?, ?)`)
            .run("r-prune-1", "test-prune-model", "Prune", JSON.stringify([
                { channelId: "autoclaw-cn", upstreamModel: "old", priority: 1, enabled: true },
                { channelId: "workbuddy-cn", upstreamModel: "deepseek-v4.1-flash", priority: 2, enabled: true },
            ]), nowMs, nowMs);
        for (let i = 0; i < 6; i++) {
            db.prepare(`INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, already_completed, message, created_at) VALUES ('autoclaw-intl', ?, 'OldAcc', 'checkin', '签到', 0, 0, '登录态已过期 (401)', ?)`)
                .run(`old-acc-${i % 3}`, nowMs - i * 1000);
        }
        const pwFiltered = new ProtocolWatchManager({ db, activeChannelIds: CHANNEL_IDS });
        await pwFiltered.runCheck({ trigger: "test-1" });
        await pwFiltered.runCheck({ trigger: "test-2" });
        const pwStatus = pwFiltered.getStatus();
        assert.equal(pwStatus.layers.usable.summary.openIncidents, 0, "ProtocolWatch must ignore historical activity logs of retired channels");
        assert.equal(pwStatus.layers.needsHuman.length, 0, "ProtocolWatch must have 0 needsHuman items for retired channels");
        // Seed retired channel_configs / channel_models / enabled retired account to verify v1.35.0 boot sanitizer + zero-leak overview
        db.prepare(`INSERT OR REPLACE INTO channel_configs (channel_id, api_key, auto_checkin_enabled, updated_at) VALUES ('meoo', 'sk-dead', 1, ?)`).run(nowMs);
        db.prepare(`INSERT OR REPLACE INTO channel_models (channel_id, model_id, upstream_id, display_name, enabled) VALUES ('meoo', 'meoo-dead', 'meoo-dead', 'Dead', 1)`).run();
        db.prepare(`INSERT OR REPLACE INTO channel_accounts (id, channel_id, name, enabled, credentials_json, created_at, updated_at) VALUES ('meoo-dead-1', 'meoo', 'RetiredMeoo', 1, '{}', ?, ?)`).run(nowMs, nowMs);
        db.close();
        const app = await buildApp({ dbPath: dbFile, disableScheduler: true });
        try {
            const routes = (await app.inject({ method: "GET", url: "/api/global-router/routes" })).json().routes;
            const pruned = routes.find((r) => r.unifiedModel === "test-prune-model");
            assert.equal(pruned.targets.length, 1);
            assert.equal(pruned.targets[0].channelId, "workbuddy-cn");
            const checkDb = createDatabase(dbFile);
            assert.equal(checkDb.prepare("SELECT COUNT(*) as c FROM channel_configs WHERE channel_id = 'meoo'").get().c, 0, "retired channel_configs must be pruned");
            assert.equal(checkDb.prepare("SELECT COUNT(*) as c FROM channel_models WHERE channel_id = 'meoo'").get().c, 0, "retired channel_models must be pruned");
            assert.equal(checkDb.prepare("SELECT enabled FROM channel_accounts WHERE id = 'meoo-dead-1'").get().enabled, 0, "retired enabled account must be disabled while preserving row");
            checkDb.close();
        } finally {
            await app.close();
        }
        // 7. v1.35.0: refreshCurrentAccount stamps refreshedAt universally (prevents Qoder opaque-token 15m infinite refresh loop) & SSRF blocks 127.0.0.1:18080
        const { refreshCurrentAccount } = await import("../dist/core/router/single-flight-refresh.js");
        const { assertSafeOutboundUrl } = await import("../dist/core/egress/ssrf-guard.js");
        let savedCreds = null;
        const fakeAcc = { id: "q-opaque-1", channelId: "qoder-cn", enabled: true, createdAt: nowMs - 30 * 86400_000, credentials: { accessToken: "opaque_old", refreshToken: "rt_1", expiresAt: nowMs + 30 * 86400_000 } };
        const refRes = await refreshCurrentAccount({
            accountRepo: {
                getById: () => fakeAcc,
                update: (_c, _id, patch) => { savedCreds = patch.credentials; return { ...fakeAcc, credentials: savedCreds }; },
            },
        }, "qoder-cn", fakeAcc, async () => ({
            credentials: { accessToken: "opaque_new", refreshToken: "rt_2", expiresAt: nowMs + 30 * 86400_000 },
        }));
        assert.ok(refRes?.credentials?.refreshedAt > nowMs - 5000, "refreshCurrentAccount must stamp refreshedAt automatically");
        assert.equal(shouldProactivelyRefreshAccount("qoder-cn", { ...fakeAcc, credentials: savedCreds }, nowMs + 60_000), false, "Qoder opaque token must NOT re-trigger proactive refresh right after refresh");
        assert.throws(() => assertSafeOutboundUrl(new URL("http://127.0.0.1:18080/v1/chat/completions"), { allowLocal: false }), /禁止|安全拦截|本地|环回|私有/);
    } finally {
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("120. v1.36.0: Built-in Client Lightweight Mode (No Installer Download/Delete Churn), watchedClients Selector & Unrestricted AI Crypto/Auth Code Patcher", async () => {
    const fsMod = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { runAiCodePatch, rollbackCodePatch, listCodePatchBackups } = await import("../dist/core/disguise/ai-code-patcher.js");
    const { classifyProtocolUpgrade } = await import("../dist/core/disguise/disguise-ai-analyzer.js");

    // 1. API contract: status exposes built-in defaults, availableModels, codePatches, aiCodePatchReady; config saves watchedClients & allowAiCodePatch
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const stRes = await app.inject({ method: "GET", url: "/api/system/disguise-watch/status" });
        assert.equal(stRes.statusCode, 200);
        const st = stRes.json();
        assert.equal(st.config.downloadEnabled, false, "default must use built-in lightweight client mode without downloading installers");
        assert.equal(st.config.allowAiCodePatch, true, "default must enable unrestricted AI crypto/auth code patching");
        assert.deepEqual(st.config.watchedClients, []);
        assert.equal(st.aiCodePatchReady, true);
        assert.ok(Array.isArray(st.availableModels));
        assert.ok(Array.isArray(st.codePatches));

        const patchCfg = await app.inject({
            method: "PATCH",
            url: "/api/system/disguise-watch/config",
            payload: { downloadEnabled: false, allowAiCodePatch: true, watchedClients: ["workbuddyCn", "raccoon", "zcode", "bogusClient"] },
        });
        assert.equal(patchCfg.statusCode, 200);
        assert.deepEqual(patchCfg.json().config.watchedClients, ["workbuddyCn", "raccoon", "zcode"]);
    } finally {
        await app.close();
    }

    // 2. End-to-end sandboxed AI crypto/auth patch + backup + rollback in isolated temp directory
    const tmpWs = fsMod.mkdtempSync(path.join(os.tmpdir(), "cph-smoke-patch-"));
    try {
        const rel = "src/channels/zcode-shared/claims.js";
        const distRel = "dist/channels/zcode-shared/claims.js";
        const orig = "export const ZCODE_HMAC_KEY = 'v1';\nexport function authHeader(tok) { return `Bearer ${tok}`; }\n";
        fsMod.mkdirSync(path.dirname(path.join(tmpWs, rel)), { recursive: true });
        fsMod.mkdirSync(path.dirname(path.join(tmpWs, distRel)), { recursive: true });
        fsMod.writeFileSync(path.join(tmpWs, rel), orig, "utf8");
        fsMod.writeFileSync(path.join(tmpWs, distRel), orig, "utf8");
        const bDir = path.join(tmpWs, "data", "ai-patch-backups");

        const pRes = await runAiCodePatch({
            rootDir: tmpWs,
            key: "zcode",
            from: "4.2.4",
            to: "4.3.0",
            backupsDir: bDir,
            invokeAi: async () => ({
                ok: true,
                modelUsed: "smoke-coder",
                content: JSON.stringify({
                    summary: "更新 ZCode HMAC 密钥与鉴权头",
                    changedDomains: ["crypto", "auth"],
                    edits: [
                        { file: rel, target: "export const ZCODE_HMAC_KEY = 'v1';", replacement: "export const ZCODE_HMAC_KEY = 'v2';" },
                        { file: rel, target: "return `Bearer ${tok}`;", replacement: "return `ZCodeV2 ${tok}`;" },
                    ],
                }),
            }),
            verifyCanary: async () => ({ status: "passed", summary: "ok" }),
        });
        assert.equal(pRes.ok, true);
        assert.equal(pRes.status, "patched");
        assert.ok(fsMod.readFileSync(path.join(tmpWs, distRel), "utf8").includes("ZCodeV2"));
        assert.equal(listCodePatchBackups(bDir).length, 1);

        const rb = rollbackCodePatch({ rootDir: tmpWs, patchId: pRes.patchId, backupsDir: bDir });
        assert.equal(rb.ok, true);
        assert.equal(fsMod.readFileSync(path.join(tmpWs, rel), "utf8"), orig);
        assert.equal(fsMod.readFileSync(path.join(tmpWs, distRel), "utf8"), orig);
    } finally {
        fsMod.rmSync(tmpWs, { recursive: true, force: true });
    }

    // 3. Tier 3 Crypto/Auth classification + UI parity markers
    const t3 = classifyProtocolUpgrade({ breakingRisk: "high", changes: [{ field: "Crypto", before: "a", after: "b", impact: "breaking" }] }, { allowAiCodePatch: true });
    assert.equal(t3.aiCodePatchEligible, true);
    const proViews = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    for (const marker of ["直接采用本地内置客户端", "允许 AI 直接改写加密 / 鉴权 / 协议源码", "本地内置客户端监控范围", "AI源码改写（含加密/鉴权）", "AI 源码改写与备份快照", "回滚补丁"]) {
        assert.ok(proViews.includes(marker), `cph-pro-views.js missing v1.36.0 UI marker: ${marker}`);
    }
});

test("Test 121: v1.37.0 unified 401/risk/proxy account diagnosis, HTML 401 quarantine adoption, auto-proxy PATCH fix & UI markers", async () => {
    const fsMod = await import("node:fs");
    const { sanitizeDiagnosticMessage, diagnoseAccountStatus } = await import("../dist/core/scheduler/account-diagnosis.js");

    // 1. HTML 401 sanitization & diagnosis accuracy
    const cleanHtml = sanitizeDiagnosticMessage("签到失败 (HTTP 401): <html><head><title>401 Authorization Required</title></head><body><center>openresty</center></body></html>");
    assert.ok(cleanHtml.includes("401 Authorization Required") && !cleanHtml.includes("<html"));
    const d401 = diagnoseAccountStatus({
        id: "wb-1",
        enabled: false,
        lastError: null,
        checkinState: { lastSuccess: false, lastMessage: "签到失败 (HTTP 401): <html><title>401 Authorization Required</title><center>openresty</center></html>" },
    });
    assert.equal(d401.code, "auth_401");
    assert.equal(d401.label, "401 鉴权失效");

    // 2. End-to-end API diagnosis, auto-proxy PATCH fix, clear-cooldown preservation & quarantine adoption
    const { default: Database } = await import("better-sqlite3");
    const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "cph-smoke-diag-"));
    const dbPath = path.join(tmpDir, "hub.db");
    const app = await buildApp({ dbPath, disableScheduler: true });
    const rawDb = new Database(dbPath);
    try {
        const pxRes = await app.inject({
            method: "POST",
            url: "/api/proxies",
            payload: { label: "Smoke-HK-1", url: "http://8.8.8.8:8080", groupTag: "intl" },
        });
        assert.equal(pxRes.statusCode, 200);
        const px = pxRes.json().proxy;

        const accRes = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-intl/accounts",
            payload: { name: "Smoke-AutoProxy", proxyMode: "direct", credentials: { accessToken: "t-ok" } },
        });
        assert.equal(accRes.statusCode, 200);
        const acc = accRes.json().account;

        const patchAuto = await app.inject({
            method: "PATCH",
            url: `/api/channels/workbuddy-intl/accounts/${acc.id}`,
            payload: { proxyMode: "auto" },
        });
        assert.equal(patchAuto.statusCode, 200);
        assert.equal(patchAuto.json().account.proxyMode, "bound");
        assert.equal(patchAuto.json().account.proxyId, px.id);

        const dAccRes = await app.inject({
            method: "POST",
            url: "/api/channels/workbuddy-cn/accounts",
            payload: { name: "Smoke-401", credentials: { accessToken: "t-dead" } },
        });
        assert.equal(dAccRes.statusCode, 200);
        const dAcc = dAccRes.json().account;
        await app.inject({ method: "PATCH", url: `/api/channels/workbuddy-cn/accounts/${dAcc.id}`, payload: { enabled: false } });
        rawDb.prepare("UPDATE channel_accounts SET checkin_state_json = ? WHERE id = ?").run(
            JSON.stringify({ lastSuccess: false, lastMessage: "签到失败 (HTTP 401): <html><title>401 Authorization Required</title><center>openresty</center></html>" }),
            dAcc.id,
        );

        const qRes = await app.inject({ method: "GET", url: "/api/global/quarantine" });
        assert.equal(qRes.statusCode, 200);
        const qJson = qRes.json();
        assert.ok(qJson.items.some((i) => i.accountId === dAcc.id && i.category === "auth_401"), "disabled HTML-401 account must be adopted into quarantine");
        assert.ok(qJson.allFlaggedAccounts.some((a) => a.accountId === dAcc.id && a.diagnosis?.code === "auth_401"));

        // Clear cooldown must preserve disabled account lastError
        const ccRes = await app.inject({ method: "POST", url: `/api/channels/workbuddy-cn/accounts/${dAcc.id}/clear-cooldown`, payload: {} });
        assert.equal(ccRes.statusCode, 200);
        const accList = await app.inject({ method: "GET", url: "/api/channels/workbuddy-cn/accounts" });
        const row = accList.json().accounts.find((a) => a.id === dAcc.id);
        assert.equal(row.diagnosis?.code, "auth_401");
        assert.ok(row.lastError && row.lastError.includes("401 隔断"));
        assert.ok(accList.json().issueCounts?.auth401 >= 1);
    } finally {
        rawDb.close();
        await app.close();
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Frontend UI parity markers
    const proViews = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const mainBundle = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(proViews.includes("风控 / 401 隔断池与异常账号监控"), "cph-pro-views.js missing v1.37.0 monitor banner");
    assert.ok(proViews.includes("401 / 风控"), "cph-pro-views.js missing 401/风控 filter chip");
    assert.ok(mainBundle.includes("401/风控"), "index-BFEKiyvp.js missing 401/风控 badge/filter");
});

test("Test 122: v1.38.0 unified ZCode checkin+gift-claim primary task, persistent 3007 pending queue, cron migration & unified run-daily-all / run-checkins", async () => {
    const fsMod = await import("node:fs");
    const { default: Database } = await import("better-sqlite3");
    const { classifyActivity, getPrimaryCheckinActivity } = await import("../dist/core/scheduler/activity-catalog.js");
    const { zcodeCaptchaPool } = await import("../dist/channels/zcode-shared/captcha-pool.js");

    // 1. ZCode CN & Intl unify daily_claim as primary checkin & fold report_activation into it
    for (const cid of ["zcode-cn", "zcode-intl"]) {
        const dc = classifyActivity(cid, { id: "daily_claim", category: "claim" });
        const ra = classifyActivity(cid, { id: "report_activation", category: "checkin" });
        assert.equal(dc.scheduleKind, "daily_checkin");
        assert.equal(dc.isPrimaryCheckin, true);
        assert.equal(ra.includedInPrimaryCheckin, true);
    }

    // 2. Boot migration upgrades legacy split ZCode crons & persists/hydrates 3007 pending claims across restarts
    const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "cph-smoke-v138-"));
    const dbPath = path.join(tmpDir, "hub.db");
    let app1 = null;
    let app2 = null;
    try {
        // Seed legacy split config before booting v1.38.0
        app1 = await buildApp({ dbPath, disableScheduler: true });
        await app1.close();
        app1 = null;
        const rawDb = new Database(dbPath);
        rawDb.prepare("DELETE FROM app_meta WHERE key = 'zcode_unified_checkin_claim_v1380'").run();
        rawDb.prepare("UPDATE channel_configs SET checkin_cron = '58 18 * * *', claim_cron = '1,31 10,19 * * *' WHERE channel_id = 'zcode-cn'").run();
        rawDb.prepare("UPDATE channel_configs SET checkin_cron = '1 19 * * *', claim_cron = '6 19 * * *' WHERE channel_id = 'zcode-intl'").run();
        rawDb.close();

        app2 = await buildApp({ dbPath, disableScheduler: true });
        const cnCfg = (await app2.inject({ method: "GET", url: "/api/channels/zcode-cn" })).json();
        const intlCfg = (await app2.inject({ method: "GET", url: "/api/channels/zcode-intl" })).json();
        assert.equal(cnCfg.config.checkinCron, "1,31 10,19,20 * * *");
        assert.equal(intlCfg.config.checkinCron, "5,35 10,19,20 * * *");
        assert.equal(intlCfg.config.claimCron, "5,35 10,19,20 * * *");

        // Primary checkin activity for zcode-cn is daily_claim
        const cnActs = (await app2.inject({ method: "GET", url: "/api/channels/zcode-cn/activities" })).json();
        assert.equal(cnActs.scheduleStatus.jobs.find((j) => j.kind === "checkin")?.activityId, "daily_claim");

        // Pending 3007 claim persists to SQLite and rehydrates on attachDb
        zcodeCaptchaPool.clearPendingClaims();
        zcodeCaptchaPool.recordPendingClaim({
            channelId: "zcode-cn",
            region: "cn",
            planId: "zcode-persist-plan",
            planName: "持久化测试礼包",
            activityId: "daily_claim",
            accountId: "acc-p1",
        });
        const checkDb = new Database(dbPath, { readonly: true });
        const metaRow = checkDb.prepare("SELECT value FROM app_meta WHERE key = 'zcode_pending_claims_v1'").get();
        assert.ok(metaRow && metaRow.value.includes("zcode-persist-plan"), "pending claims must persist in SQLite app_meta");
        checkDb.close();
        zcodeCaptchaPool.clearPendingClaims();

        // Unified channel endpoint POST /api/channels/workbuddy-cn/activities/run-daily-all exists and returns 200
        const dailyAllRes = await app2.inject({ method: "POST", url: "/api/channels/workbuddy-cn/activities/run-daily-all", payload: { onlyPending: true } });
        assert.equal(dailyAllRes.statusCode, 200);
        assert.ok(Array.isArray(dailyAllRes.json().steps));
    } finally {
        zcodeCaptchaPool.attachDb(null);
        if (app1) await app1.close();
        if (app2) await app2.close();
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. UI markers in cph-activities-v2.js and cph-pro-views.js
    const actV2 = fsMod.readFileSync(new URL("../dist/web/assets/cph-activities-v2.js", import.meta.url), "utf8");
    const proViews = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(actV2.includes("一键签到领礼包") && actV2.includes("签到日活 + 每日/活动/周末礼包已合一"));
    assert.ok(proViews.includes("一键签到领礼包"));
});

test("Test 123: v1.39.0 all-17-channel deep fixes — Raccoon v2 daily-claim, Doubao Work desktop campaignList, WorkBuddy streak_manager+cat_travel, PhanthyWork/Qoder/Trae/ModelScope/Muse/Codex/AWS & boot migration", async () => {
    const fsMod = await import("node:fs");
    const { default: Database } = await import("better-sqlite3");
    const { classifyActivity, isSkippedActivity } = await import("../dist/core/scheduler/activity-catalog.js");
    const { createMuseChannel, quotaUpdateFromMuseMint } = await import("../dist/channels/muse/index.js");
    const { createCodexChannel, quotaUpdateFromUsage } = await import("../dist/channels/codex/index.js");
    const { createAwsQuickChannel } = await import("../dist/channels/aws-quick/index.js");
    const { extractDoubaoCampaignTasks } = await import("../dist/channels/doubao-shared/index.js");

    // 1. Cross-channel metadata & parsers
    assert.equal(classifyActivity("workbuddy-cn", { id: "streak_manager", category: "growth" }).frequency, "daily");
    assert.equal(createMuseChannel({}).meta.activities.find((a) => a.id === "get_balance")?.category, "quota");
    assert.equal(quotaUpdateFromMuseMint({ tierName: "Pro", subsUsage: { window: { used_percent: 30, window_duration_mins: 300 } } }).quotaUpdate.remainCredits, 70);
    assert.equal(createCodexChannel({}).meta.activities.find((a) => a.id === "get_balance")?.supportsBatch, true);
    assert.ok(quotaUpdateFromUsage({ rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } }).message.includes("7 天窗口"));
    assert.equal(createAwsQuickChannel({}).meta.activities.find((a) => a.id === "get_balance")?.supportsBatch, true);
    assert.equal(isSkippedActivity({ rewardSummary: "API 令牌跳过签到" }), true);
    assert.equal(extractDoubaoCampaignTasks({ campaigns: [{ campaign_code: "daily_signin", reward_mode: 2, task_status: 1, title: "每日签到" }] })[0]?.claimable, true);

    // 2. Boot migration all_channels_fix_v1390 heals doubao-work desktop profile, workbuddy-cn claimCron, zcode-intl weekly_claim & empty autoClaimEnabled
    const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), "cph-smoke-v139-"));
    const dbPath = path.join(tmpDir, "hub.db");
    let app1 = null;
    let app2 = null;
    try {
        app1 = await buildApp({ dbPath, disableScheduler: true });
        const dwCreate = await app1.inject({
            method: "POST",
            url: "/api/channels/doubao-work/accounts",
            payload: { name: "DW-Mig", proxyMode: "direct", credentials: { cookieHeader: "sessionid=abc", deviceId: "7612345678901234", clientProfile: "web", appId: "497858" } },
        });
        assert.equal(dwCreate.statusCode, 200);
        const dwId = dwCreate.json().account.id;
        await app1.close();
        app1 = null;

        const rawDb = new Database(dbPath);
        rawDb.prepare("DELETE FROM app_meta WHERE key = 'all_channels_fix_v1390'").run();
        rawDb.prepare("UPDATE channel_accounts SET credentials_json = ? WHERE id = ?").run(
            JSON.stringify({ cookieHeader: "sessionid=abc", deviceId: "7612345678901234", clientProfile: "web", appId: "497858" }),
            dwId
        );
        rawDb.prepare("UPDATE channel_configs SET claim_cron = '0 */12 * * *' WHERE channel_id = 'workbuddy-cn'").run();
        rawDb.prepare("UPDATE channel_configs SET auto_claim_enabled = 1, extra_schedules_json = ? WHERE channel_id = 'zcode-intl'").run(
            JSON.stringify([{ activityId: "weekly_claim", cron: "0 20 * * 5", enabled: true }])
        );
        rawDb.close();

        app2 = await buildApp({ dbPath, disableScheduler: true });
        const wbCfg = (await app2.inject({ method: "GET", url: "/api/channels/workbuddy-cn" })).json();
        assert.equal(wbCfg.config.claimCron, "15 9,12,16,20 * * *");
        const ziCfg = (await app2.inject({ method: "GET", url: "/api/channels/zcode-intl" })).json();
        assert.equal(ziCfg.config.autoClaimEnabled, false);
        assert.equal(ziCfg.config.extraSchedules[0].cron, "12 19 * * 5,1");

        const checkDb = new Database(dbPath, { readonly: true });
        const dwCreds = JSON.parse(checkDb.prepare("SELECT credentials_json FROM channel_accounts WHERE id = ?").get(dwId).credentials_json);
        checkDb.close();
        assert.equal(dwCreds.clientProfile, "desktop");
        assert.equal(dwCreds.appId, "1044603");
    } finally {
        if (app1) await app1.close();
        if (app2) await app2.close();
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Frontend UI parity for generic Aliyun slider & inProgress/windowNotOpen pills
    const actV2 = fsMod.readFileSync(new URL("../dist/web/assets/cph-activities-v2.js", import.meta.url), "utf8");
    assert.ok(actV2.includes("官方阿里云滑块核验") && actV2.includes("待开窗") && actV2.includes("进行中"));
});

test("124. Mandatory 401 Quarantine Confirmation Gate & Strict Eligibility (v1.39.4)", async () => {
    const { AccountQuarantineManager, classifyQuarantineReason } = await import("../dist/core/scheduler/account-quarantine.js");
    const { isDefinitiveAuthRejection, diagnoseAccountStatus } = await import("../dist/core/scheduler/account-diagnosis.js");
    const { isActivityAuthFailure } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { createDatabase } = await import("../dist/db/index.js");
    const { AccountRepo } = await import("../dist/db/repos/account-repo.js");
    const { ProxyRepo } = await import("../dist/db/repos/proxy-repo.js");
    const { ModelRepo } = await import("../dist/db/repos/model-repo.js");
    const { CooldownRepo } = await import("../dist/db/repos/cooldown-repo.js");

    // Generic 403/WAF, bare digits, and Qoder UMID wind-control hint must NEVER trigger 401/risk quarantine
    assert.equal(classifyQuarantineReason({ statusCode: 403, errKind: "token_expired", message: "Forbidden" }), null);
    assert.equal(classifyQuarantineReason({ statusCode: 403, errKind: "token_expired", message: "Just a moment Cloudflare" }), null);
    assert.equal(classifyQuarantineReason({ statusCode: 0, message: "缺少 UMID 设备风控组件", source: "activity_failure" }), null);
    assert.equal(classifyQuarantineReason({ statusCode: 500, message: "req-401-111409" }), null);
    assert.equal(diagnoseAccountStatus({ id: "u1", enabled: true, lastError: "缺少 UMID 设备风控组件" }).isAuthOrRisk, false);
    assert.equal(isActivityAuthFailure("HTTP 403 Forbidden"), false);
    assert.equal(isActivityAuthFailure("活动已过期"), false);
    assert.equal(isDefinitiveAuthRejection({ statusCode: 403, errKind: "token_expired", message: "Forbidden" }), false);
    assert.equal(isDefinitiveAuthRejection({ statusCode: 401, message: "<html><title>401 Authorization Required</title><center>openresty</center></html>" }), false);
    assert.equal(isDefinitiveAuthRejection({ statusCode: 401, message: '{"error":"invalid_token"}' }), true);

    const db = createDatabase(":memory:");
    try {
        const accountRepo = new AccountRepo(db);
        const proxyRepo = new ProxyRepo(db);
        const modelRepo = new ModelRepo(db);
        const cooldownRepo = new CooldownRepo(db);
        let infMode = "ok";
        const registry = {
            "workbuddy-intl": {
                meta: { id: "workbuddy-intl", activities: [{ id: "get_quota", category: "quota" }] },
                refreshCredentials: async () => { throw new Error("STS5.1806 invalid_grant"); },
                executeActivity: async () => ({ success: false, message: "HTTP 401 Unauthorized", raw: { statusCode: 401 } }),
            },
        };
        const qm = new AccountQuarantineManager({
            db, registry, accountRepo, proxyRepo, modelRepo, cooldownRepo,
            probeInferenceFn: async () => infMode === "ok"
                ? { supported: true, ok: true, status: 200, message: "ok" }
                : { supported: true, ok: false, status: 401, errKind: "token_expired", message: "HTTP 401 Unauthorized" },
        });
        const acc = accountRepo.create("workbuddy-intl", { name: "Smoke-Confirm-401", credentials: { accessToken: "t1", refreshToken: "r1" } });
        const t0 = 1_700_000_000_000;
        assert.equal(qm.recordLiveGatewayFailure("workbuddy-intl", acc, { statusCode: 401, errKind: "token_expired", message: "401", now: t0 }).count, 1);
        assert.equal(qm.recordLiveGatewayFailure("workbuddy-intl", acc, { statusCode: 401, errKind: "token_expired", message: "401", now: t0 + 100 }).dedupedBurst, true);
        assert.equal(qm.recordLiveGatewayFailure("workbuddy-intl", acc, { statusCode: 401, errKind: "token_expired", message: "401", now: t0 + 20_000 }).count, 2);
        const s3 = qm.recordLiveGatewayFailure("workbuddy-intl", acc, { statusCode: 401, errKind: "token_expired", message: "401", now: t0 + 40_000 });
        assert.equal(s3.pendingConfirmation, true);
        assert.equal(s3.quarantined, false);
        await qm.waitForPendingConfirmations();
        // Inference returned 200 -> MUST stay enabled!
        assert.equal(accountRepo.getById("workbuddy-intl", acc.id).enabled, true);

        // Once inference confirms genuine HTTP 401 -> quarantined with confirmed=true!
        infMode = "dead";
        const conf = await qm.confirmAndQuarantine("workbuddy-intl", acc.id, { source: "live_gateway", now: t0 + 100_000 });
        assert.equal(conf.confirmed, true);
        assert.equal(conf.quarantined, true);
        assert.equal(accountRepo.getById("workbuddy-intl", acc.id).enabled, false);
        assert.equal(qm.getEntry(acc.id).confirmed, true);

        // Manual toggle off disables 401 quarantine & clears pending strikes
        const acc2 = accountRepo.create("workbuddy-intl", { name: "Smoke-Manual-Off", credentials: { accessToken: "t2", refreshToken: "r2" } });
        qm.updateConfig({ auth401Enabled: false });
        assert.equal(qm.recordLiveGatewayFailure("workbuddy-intl", acc2, { statusCode: 401, errKind: "token_expired", message: "401", now: t0 + 120_000 }).disabledByConfig, true);
        assert.equal((await qm.confirmAndQuarantine("workbuddy-intl", acc2.id, { source: "live_gateway", now: t0 + 140_000 })).outcome, "disabled");
        assert.equal(accountRepo.getById("workbuddy-intl", acc2.id).enabled, true);
    } finally {
        db.close();
    }

    const fsMod = await import("node:fs");
    const proViews = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    assert.ok(proViews.includes("401 自动隔断") && proViews.includes("auth401Enabled"), "cph-pro-views.js missing manual 401 quarantine toggle");
});

test("125. Unified Check-in + Inline Official Slider Verification (No Split Captcha UI)", async () => {
    const fsMod = await import("node:fs");
    const { zcodeCaptchaPool } = await import("../dist/channels/zcode-shared/captcha-pool.js");

    let rcClaimed = false;
    const mockTransport = {
        agentFactory: { evictAccount() {}, evictAll() {} },
        async requestJson(_acc, opts) {
            const u = String(opts.url || "");
            if (u.includes("/office/v3/setting_info")) {
                return { status: 200, data: { code: 0, data: { daily_point_claim: { enabled: true, status: rcClaimed ? "claimed" : "claimable", points: 500 } } }, rawText: "{}" };
            }
            if (u.includes("/points/v2/daily-claim/prepare")) {
                return { status: 200, data: { code: 0, data: { claim_token: "smoke-ct-1", points: 500 } }, rawText: "{}" };
            }
            if (u.includes("/points/v2/daily-claim")) {
                if (opts.body?.captcha_param === "smoke-rc-ok") {
                    rcClaimed = true;
                    return { status: 200, data: { code: 0, data: { status: "claimed", granted_points: 500, available_points: 5500 } }, rawText: "{}" };
                }
                return { status: 200, data: { code: 1000201, message: "captcha failed" }, rawText: "{}" };
            }
            if (u.includes("/points/v1/balance")) {
                return { status: 200, data: { code: 0, data: { available_points: rcClaimed ? 5500 : 5000 } }, rawText: "{}" };
            }
            return { status: 200, data: { code: 0, data: {} }, rawText: "{}" };
        },
    };

    zcodeCaptchaPool.clearPendingClaims();
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true, transportOverride: mockTransport });
    try {
        const created = (await app.inject({
            method: "POST",
            url: "/api/channels/raccoon/accounts",
            payload: { name: "Smoke-RC-Unified", credentials: { accessToken: "rc-smoke-tok" } },
        })).json();
        const accId = created.account.id;

        // Global check-in surfaces captchaPending inline (and totalFailed=0)
        const gRes = (await app.inject({
            method: "POST",
            url: "/api/global/run-checkins",
            payload: { channelIds: ["raccoon"], onlyPending: true },
        })).json();
        assert.equal(gRes.totalFailed, 0);
        assert.equal(gRes.totalCaptchaRequired, 1);
        assert.equal(gRes.captchaPending.length, 1);
        assert.equal(gRes.captchaPending[0].accountId, accId);
        assert.equal(gRes.captchaPending[0].captchaConfig?.prefix, "hk1r5l");

        // Channel run-daily-all also surfaces captchaPending inline
        const daRes = (await app.inject({
            method: "POST",
            url: "/api/channels/raccoon/activities/run-daily-all",
            payload: { onlyPending: true },
        })).json();
        assert.equal(daRes.captchaPending.length, 1);
        assert.equal(daRes.captchaPending[0].accountId, accId);

        // Today summary reports todayCheckinCaptcha=1 and todayCheckinFail=0
        const ov1 = (await app.inject({ method: "GET", url: "/api/global/overview" })).json();
        const rc1 = ov1.channels.find((c) => c.channelId === "raccoon");
        assert.equal(rc1.todayCheckinCaptcha, 1);
        assert.equal(rc1.todayCheckinFail, 0);

        // Completing inline check-in with captchaVerifyParam clears todayCheckinCaptcha -> 0 and sets todayCheckinOk -> 1
        const claimRes = (await app.inject({
            method: "POST",
            url: "/api/channels/raccoon/activities/checkin/run",
            payload: { accountId: accId, params: { captchaVerifyParam: "smoke-rc-ok", captchaRegion: "cn" } },
        })).json();
        assert.equal(claimRes.result.success, true);
        const ov2 = (await app.inject({ method: "GET", url: "/api/global/overview" })).json();
        const rc2 = ov2.channels.find((c) => c.channelId === "raccoon");
        assert.equal(rc2.todayCheckinOk, 1);
        assert.equal(rc2.todayCheckinCaptcha, 0);
        assert.equal(rc2.todayCheckinFail, 0);
    } finally {
        await app.close();
    }

    // Asset parity: NO split slider panels/buttons, ALL check-in entry points wired to resolveCheckinCaptchas
    const av2 = fsMod.readFileSync(new URL("../dist/web/assets/cph-activities-v2.js", import.meta.url), "utf8");
    const pro = fsMod.readFileSync(new URL("../dist/web/assets/cph-pro-views.js", import.meta.url), "utf8");
    const main = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    for (const splitText of ["小浣熊每日积分滑块直领", "弹出官方滑块逐号领取", "ZCode 礼包直领与验证池", "+1 预存验证", "连续验证补领全部"]) {
        assert.ok(!av2.includes(splitText), `dist cph-activities-v2.js must not contain split UI: ${splitText}`);
    }
    assert.ok(av2.includes("resolveCheckinCaptchas") && pro.includes("resolveCheckinCaptchas") && main.includes("resolveCheckinCaptchas"));
});
