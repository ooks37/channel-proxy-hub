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
        assert.equal(hJson.channels, 28);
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
        assert.match(m.body, /cph_channel_accounts_total\{channel="autoclaw-cn"\}/);

        // Overview slimmed logs & supportsAutoRefresh badge
        const ov = await app.inject({ method: 'GET', url: '/api/global/overview' });
        assert.equal(ov.statusCode, 200);
        const ovJson = ov.json();
        assert.ok(Array.isArray(ovJson.channels));
        assert.equal(ovJson.channels.length, 28);
        assert.ok(ovJson.channels.some((c) => c.channelId === 'codearts'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'kiro'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'aws-quick'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'phanthy-work'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'bohrium'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'codex'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'gemini'));
        assert.ok(ovJson.channels.some((c) => c.channelId === 'antigravity'));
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
        assert.equal(cnReq.headers['Cosy-Version'], '1.2.3');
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
    const { classifyAutoClawError } = await import('../dist/channels/autoclaw-shared/core.js');
    const { classifyWorkBuddyError } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const { createRaccoonChannel } = await import('../dist/channels/raccoon/index.js');
    const { createZCodeCnChannel } = await import('../dist/channels/zcode-cn/index.js');
    const { createModelScopeCnChannel } = await import('../dist/channels/modelscope-cn/index.js');
    const { createTraeChannel } = await import('../dist/channels/trae/index.js');

    assert.equal(classifyAutoClawError(500, { message: 'parse response failed' }), 'transient');
    assert.equal(classifyAutoClawError(408, {}), 'transient');
    assert.equal(classifyWorkBuddyError(502, {}), 'transient');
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
    const { normalizeAutoClawBody } = await import('../dist/channels/autoclaw-shared/core.js');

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

    // AutoClaw reasoning_effort normalization prevents upstream 500 on max/xhigh
    const normBody = normalizeAutoClawBody({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max' }, 'glm-5.3');
    assert.equal(normBody.reasoning_effort, 'high');

    // 2. E2E failover: AutoClaw 403 (810000) -> cools ONLY glm-5.3 on acc1, fails over to acc2, logs ONLY 1 request row,
    //    preserves glm-5.3 cooldown across token refresh, keeps glm-5.3-flash on acc1 usable, and enforces AccountLimiter per-model rule!
    let upstreamCalls = [];
    const mockTransport = {
        agentFactory: { evictAll() {}, evictAccount() {} },
        async requestStream(account, opts) {
            upstreamCalls.push({ accName: account.name, url: opts.url, model: opts.body?.model, xModel: opts.headers?.['X-Request-Model'] });
            if (account.name === 'ac-quota-empty' && opts.headers?.['X-Request-Model'] === 'zaicoding_glm-5.3') {
                return {
                    status: 403,
                    headers: {},
                    rawErrorText: JSON.stringify({ code: 810000, message: 'GLM-5.3 免费额度已用完,开通连续包月会员继续使用' }),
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
                if (account.name === 'ac-quota-empty' && opts.headers?.['X-Request-Model'] === 'zaicoding_glm-5.3') {
                    const raw = JSON.stringify({ code: 810000, message: 'GLM-5.3 免费额度已用完,开通连续包月会员继续使用' });
                    return { status: 403, headers: {}, data: JSON.parse(raw), rawText: raw };
                }
                const okPayload = {
                    id: 'c1',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: `ok-from-${account.name}` }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
                };
                return { status: 200, headers: {}, data: okPayload, rawText: JSON.stringify(okPayload) };
            }
            if (opts.url.includes('/userapi/v1/refresh')) {
                return { status: 200, headers: {}, data: { code: 0, data: { access_token: 'new-jwt-tok', refresh_token: 'new-ref-tok' } }, rawText: '{}' };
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

        const a1 = (await app.inject({
            method: 'POST',
            url: '/api/channels/autoclaw-cn/accounts',
            payload: { name: 'ac-quota-empty', enabled: true, priority: 1, credentials: { accessToken: 'tok1', refreshToken: 'ref1', userId: 'u-same-1' } },
        })).json().account;
        const a2 = (await app.inject({
            method: 'POST',
            url: '/api/channels/autoclaw-cn/accounts',
            payload: { name: 'ac-healthy', enabled: true, priority: 2, credentials: { accessToken: 'tok2', refreshToken: 'ref2', userId: 'u-2' } },
        })).json().account;

        await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3',
                enabled: true,
                strategy: 'channel-then-expiry',
                targets: [{ channelId: 'autoclaw-cn', upstreamModel: 'zaicoding_glm-5.3', priority: 1, enabled: true }],
            },
        });
        await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.3-flash',
                enabled: true,
                strategy: 'channel-then-expiry',
                targets: [{ channelId: 'autoclaw-cn', upstreamModel: 'zai_glm-5.3-flash', priority: 1, enabled: true }],
            },
        });

        // Request 1 to glm-5.3: hits ac-quota-empty (403 810000) -> fails over to ac-healthy (200)
        const chat1 = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
            payload: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'ping' }] },
        });
        assert.equal(chat1.statusCode, 200);
        assert.equal(chat1.json().choices[0].message.content, 'ok-from-ac-healthy');
        assert.equal(chat1.headers['x-cph-attempts'], '2');

        // Verify ONLY 1 log row was recorded (no double-counting intermediate 403 retry!) and prompt-caching header was NOT corrupted by pt- redactor
        const ov1 = (await app.inject({ method: 'GET', url: '/api/global/overview?period=today' })).json();
        assert.equal(ov1.recentLogsTotal, 1, 'failover request must produce exactly 1 log row');
        assert.equal(ov1.recentLogs[0].attempts_count, 2);
        assert.equal(ov1.scopedOverview.requests, 1);
        assert.equal(ov1.scopedOverview.errorRequests, 0);
        const logDetail = (await app.inject({ method: 'GET', url: `/api/logs/${ov1.recentLogs[0].id}` })).json().log;
        assert.match(String(logDetail.debug_req_json || ''), /prompt-caching-2024-07-31/, 'pt- redactor must not corrupt prompt-caching');

        // Refreshing JWT on a1 must NOT wipe its per-model daily quota cooldown on zaicoding_glm-5.3!
        const refRes = await app.inject({ method: 'POST', url: `/api/channels/autoclaw-cn/accounts/${a1.id}/refresh-token`, payload: {} });
        assert.equal(refRes.statusCode, 200);
        const ovAfterRef = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
        const activeCd = ovAfterRef.activeCooldowns.find((c) => c.accountId === a1.id && c.model === 'zaicoding_glm-5.3');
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
                    channelId: 'autoclaw-cn',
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

        // ZCode CLI login preserves official callback URL & Account re-login deduplicates by userId
        const zcLogin = await app.inject({
            method: 'POST',
            url: '/api/channels/zcode-cn/login/start',
            payload: { mode: 'poll', proxyMode: 'direct' },
        });
        assert.equal(zcLogin.statusCode, 200);
        assert.match(zcLogin.json().authUrl, /%2Foauth%2Fcli%2Fcallback%2Fbigmodel/, 'ZCode login must preserve upstream cli callback URL');

        const reloginRes = await app.inject({
            method: 'POST',
            url: '/api/channels/autoclaw-cn/login/start',
            payload: { mode: 'token', proxyMode: 'direct', accessToken: `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ user_id: 'u-same-1' })).toString('base64url')}.sig` },
        });
        assert.equal(reloginRes.statusCode, 200);
        assert.equal(reloginRes.json().account.id, a1.id, 're-logging in existing userId must update existing account instead of creating duplicate');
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
        capturedBodies.push({ url: req.url, body: parsed });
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
        const acMeta = (await app.inject({ method: 'GET', url: '/api/channels/autoclaw-cn' })).json();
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
        assert.match(c2.json().choices[0].message.content, /-xhigh$/);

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

        // Multipart /v1/images/edits upload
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
        const imgSent = capturedBodies.find((b) => b.url === '/v1/images/edits').body;
        assert.match(String(imgSent.image || ''), /^data:image\/png;base64,/);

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

        // AutoClaw CN refresh falls back to /userapi/v1/agent-refresh when /userapi/v1/refresh returns 401
        const { createAutoClawChannel } = await import('../dist/channels/autoclaw-shared/core.js');
        const seenRefreshPaths = [];
        const acPod = createAutoClawChannel({
            async requestJson(_acc, opts) {
                seenRefreshPaths.push(new URL(opts.url).pathname);
                if (opts.url.endsWith('/userapi/v1/refresh')) {
                    return { status: 401, data: { code: 410000, message: 'unauthorized' } };
                }
                return { status: 200, data: { code: 0, data: { access_token: 'new-ac-tok', refresh_token: 'new-ac-rt' } } };
            },
        }, 'cn');
        const acRefreshed = await acPod.refreshCredentials({
            id: 'ac-1',
            credentials: { accessToken: 'old-tok', refreshToken: 'old-rt' },
        });
        assert.deepEqual(seenRefreshPaths, ['/userapi/v1/refresh', '/userapi/v1/agent-refresh']);
        assert.equal(acRefreshed?.credentials?.accessToken, 'new-ac-tok');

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

test('Huawei MaDao (codearts) pod: golden SDK-HMAC-SHA256 vectors, DPoP ES256/PKCE, STS refresh, credits, checkin & E2E gateway', async () => {
    const {
        signHuaweiRequest,
        generateCodeArtsPkcePair,
        generateCodeArtsDpopKeyPair,
        signCodeArtsDpopProof,
        computeJwkThumbprint,
    } = await import('../dist/channels/codearts/signer.js');
    const {
        createCodeArtsChannel,
        parseCodeArtsSessionInput,
        classifyCodeArtsUpstreamError,
        getCodeArtsCooldownMs,
    } = await import('../dist/channels/codearts/index.js');
    const { shouldProactivelyRefreshAccount } = await import('../dist/core/scheduler/channel-scheduler.js');
    const { classifyLegacyAccountChannel } = await import('../dist/core/importer/legacy-importer.js');

    // 1. Golden SDK-HMAC-SHA256 vectors matching @huaweicloud/huaweicloud-sdk-core JS signer
    const vec1 = signHuaweiRequest({
        ak: 'HSTAAAAAAAAAAAAAAAAAAA',
        sk: 'sk-secret-0123456789abcdef',
        securityToken: 'sts-token-abc123',
        method: 'POST',
        url: 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions',
        body: '{"model":"glm-5.3-flash","stream":false}',
        headers: {
            'Content-Type': 'application/json',
            'X-Sdk-Date': '20260101T000000Z',
            maas_type: 'benefit',
            'model-id': 'glm-5.3-flash',
            'X-Ot-Function': '  agent-general  ',
        },
    });
    assert.equal(
        vec1.authorization,
        'SDK-HMAC-SHA256 Access=HSTAAAAAAAAAAAAAAAAAAA, SignedHeaders=content-type;host;maas_type;model-id;x-ot-function;x-sdk-date;x-security-token, Signature=d74d70f38c5d7e69b73c728740a2c7397a4191737d93f207d1a6f5fce49e99c4'
    );

    const vec2 = signHuaweiRequest({
        ak: 'AKID',
        sk: 'SECRET',
        method: 'GET',
        url: 'https://opengw.developer.huaweicloud.com/api/v1/user/tokens/balance?b=2&a=1&a=0',
        body: '{"ignored":true}',
        headers: { 'X-Sdk-Date': '20260203T040506Z' },
    });
    assert.equal(
        vec2.authorization,
        'SDK-HMAC-SHA256 Access=AKID, SignedHeaders=host;x-sdk-date, Signature=0acd5e903f49fd4e91d71aee6188d446d6f76863c5d8f13a4d428c0af017af45'
    );
    assert.equal('x-security-token' in vec2.headers, false);

    const vec3 = signHuaweiRequest({
        ak: 'AKID',
        sk: 'SECRET',
        securityToken: 'TOK',
        method: 'POST',
        url: 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/models/模型 名称/a$b+c?q=a b&z=~-._',
        body: '{}',
        headers: {
            'X-Sdk-Date': '20260304T050607Z',
            'x-ot-session-id': 'ses_deadbeefdeadbeef',
        },
    });
    assert.equal(
        vec3.authorization,
        'SDK-HMAC-SHA256 Access=AKID, SignedHeaders=host;x-ot-session-id;x-sdk-date;x-security-token, Signature=177aeae3dc48dc4b2dec46b1754ee2e1ea3af8d3f76044c33fe74f74df5f7224'
    );

    const vec4 = signHuaweiRequest({
        ak: 'AKID',
        sk: 'SECRET',
        method: 'PUT',
        url: 'https://snap-access.cn-north-4.myhuaweicloud.com/v1/ops/claim',
        body: '',
        headers: { 'X-Sdk-Date': '20260405T060708Z' },
    });
    assert.equal(
        vec4.authorization,
        'SDK-HMAC-SHA256 Access=AKID, SignedHeaders=host;x-sdk-date, Signature=1ee2960c0fad87a352395c32d2e4cb4f1fc2755cd92d09822dea0994700f3f79'
    );

    // 2. PKCE S256 + DPoP ES256 proof cryptographic verification
    const pkce = generateCodeArtsPkcePair();
    assert.equal(pkce.codeVerifier.length, 64);
    assert.equal(pkce.codeChallengeMethod, 'SHA-256');
    const dpop = generateCodeArtsDpopKeyPair();
    const proof = signCodeArtsDpopProof(dpop.privateKeyJwk, null, 'POST', 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens');
    const parts = proof.split('.');
    assert.equal(parts.length, 3);
    const hdr = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const pay = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(hdr.alg, 'ES256');
    assert.equal(hdr.typ, 'dpop+jwt');
    assert.equal(hdr.jwk.d, undefined, 'DPoP public JWK must never expose private d');
    assert.equal(pay.htm, 'POST');
    const nodeCrypto = (await import('node:crypto')).default;
    const pubKey = nodeCrypto.createPublicKey({ key: hdr.jwk, format: 'jwk' });
    const sigOk = nodeCrypto.verify(
        'sha256',
        Buffer.from(`${parts[0]}.${parts[1]}`),
        { key: pubKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(parts[2], 'base64url')
    );
    assert.equal(sigOk, true);
    assert.equal(computeJwkThumbprint(hdr.jwk), computeJwkThumbprint(dpop.publicKeyJwk));

    // 3. Session JSON parsing + proactive refresh + error classifier + legacy importer
    const sampleSessionJson = JSON.stringify({
        account: { id: 'hw-u-1', label: 'hw-dev@example.com' },
        domainId: 'dom-abc-123',
        accessKey: 'HSTA_OLD_AK',
        secretKey: 'OLD_SK_SECRET_VALUE',
        securitytoken: 'OLD_STS_TOKEN_VALUE',
        refresh_token: 'rt_huawei_001',
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        loginContext: {
            pkcePair: { codeVerifier: pkce.codeVerifier },
            dpopKeyPair: { privateKeyJwk: dpop.privateKeyJwk },
        },
    });
    const parsedSess = parseCodeArtsSessionInput({ sessionJson: sampleSessionJson });
    assert.equal(parsedSess.credentials.credentialKind, 'sts');
    assert.equal(parsedSess.credentials.accessKey, 'HSTA_OLD_AK');
    assert.equal(parsedSess.credentials.secretKey, 'OLD_SK_SECRET_VALUE');
    assert.equal(parsedSess.credentials.securityToken, 'OLD_STS_TOKEN_VALUE');
    assert.equal(parsedSess.credentials.refreshToken, 'rt_huawei_001');
    assert.equal(parsedSess.credentials.codeVerifier, pkce.codeVerifier);
    assert.ok(parsedSess.credentials.dpopPrivateKeyJwk);

    assert.equal(shouldProactivelyRefreshAccount('codearts', { credentials: parsedSess.credentials }), true);
    assert.equal(shouldProactivelyRefreshAccount('codearts', { credentials: { ...parsedSess.credentials, expiresAt: Date.now() + 90 * 60_000 } }), false);
    assert.equal(shouldProactivelyRefreshAccount('codearts', { credentials: { credentialKind: 'aksk', accessKey: 'PERM_AK', secretKey: 'PERM_SK' } }), false);

    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: 'APIG.0301', error_msg: 'Incorrect IAM authentication information' }), 'token_expired');
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: 'STS5.1806', error_msg: 'refresh_token has been used' }), 'token_expired');
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: 'TM.00001041', error_msg: 'concurrent session limit' }), 'quota_limited');
    assert.equal(getCodeArtsCooldownMs(400, { error_code: 'TM.00001041' }, {}), 15_000);
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: 'InferHub.001001005.400', error_msg: 'temperature out of range' }), 'fatal');
    assert.equal(classifyCodeArtsUpstreamError(200, { error_code: '4005', error_msg: 'unsupported model' }), 'fatal');
    assert.equal(classifyLegacyAccountChannel({ provider: 'madao', accessKey: 'AK1', secretKey: 'SK1' }), 'codearts');
    assert.equal(classifyLegacyAccountChannel({ endpoint: 'https://snap-access.cn-north-4.myhuaweicloud.com' }), 'codearts');

    // 4. Unit tests on pod: prepareChatRequest, refreshCredentials, syncModels, get_balance, daily_checkin
    const capturedReqs = [];
    const mockTransport = {
        async requestJson(_acc, req) {
            capturedReqs.push(req);
            if (req.url.includes('/v1/oauth2/tokens')) {
                assert.ok(req.headers.DPoP, 'refresh must send DPoP proof');
                assert.match(String(req.body), /grant_type=refresh_token/);
                return {
                    status: 200,
                    headers: {},
                    data: {
                        credentials: {
                            access_key_id: 'HSTA_NEW_AK',
                            secret_access_key: 'NEW_SK_SECRET',
                            security_token: 'NEW_STS_TOKEN',
                            expiration: new Date(Date.now() + 2 * 3600_000).toISOString(),
                        },
                        refresh_token: 'rt_huawei_002',
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/v1/model/builtin')) {
                assert.equal(req.headers['agent-type'], 'PromptCenter');
                assert.match(req.headers.Authorization || '', /^SDK-HMAC-SHA256 Access=/);
                return {
                    status: 200,
                    headers: {},
                    data: {
                        count: 2,
                        builtinModels: [
                            { model_id: 'glm-5.3', model_name: 'GLM-5.3', enable: true, credit: [{ ratio_display: '0.79x' }] },
                            { model_id: 'deepseek-v4.1-flash', model_name: 'DeepSeek-V4.1-Flash', enable: true, credit: [{ ratio_display: '0.18x' }] },
                            { model_id: 'disabled-model', model_name: 'Disabled', enable: false },
                        ],
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/snap-manager/v1/statistics/plugin')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        package: { status: 'normal', package_name_cn: '华为码道免费版', is_credit_package: true },
                        end_date: '2026-12-31T23:59:59Z',
                        metrics: [
                            { name: 'usageTotalPackageCredit', package_credit_amount: 5000, package_credit_used: 1200, package_credit_remain: 3800, package_credit_expiring_amount: 500 },
                            { name: 'usageBasicPackageCredit', package_credit_amount: 4000, package_credit_used: 1200, package_credit_remain: 2800 },
                            { name: 'usageBonusPackageCredit', package_credit_amount: 1000, package_credit_used: 0, package_credit_remain: 1000 },
                        ],
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/v1/ops/delivery')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        code: 0,
                        data: {
                            items: [
                                { campaignId: 1, title: '每日签到领1000积分', type: 'USER_LOGIN', benefitAmount: 1000, benefitUnit: '积分', status: 'ELIGIBLE', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } },
                                { campaignId: 2, title: '学生认证领4000积分', type: 'STUDENT_CERTIFIED', benefitAmount: 4000, status: 'ENTRY', claimable: true },
                                { campaignId: 3, title: '推荐码上有礼', type: 'INVITE_USER', benefitAmount: 2000, status: 'ENTRY', claimable: true },
                            ],
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/v1/ops/claim')) {
                const payload = JSON.parse(String(req.body));
                assert.equal(payload.campaignId, 1, 'must only auto-claim USER_LOGIN, never STUDENT_CERTIFIED or INVITE_USER');
                assert.ok(payload.idempotentKey);
                assert.equal(payload.channel, 'IDE');
                return { status: 200, headers: {}, data: { code: 0, message: 'success' }, rawText: '{}' };
            }
            throw new Error(`unexpected mock url: ${req.url}`);
        },
        async requestStream() { throw new Error('unused'); },
    };
    const pod = createCodeArtsChannel(mockTransport);
    const fakeAcc = { id: 'ca-unit-1', name: 'hw-dev', credentials: parsedSess.credentials };
    const prepA = pod.prepareChatRequest(fakeAcc, { model: 'codearts/glm-5.3', upstreamModel: 'glm-5.3', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: false });
    const prepB = pod.prepareChatRequest(fakeAcc, { model: 'glm-5.3', upstreamModel: 'glm-5.3', body: { messages: [{ role: 'user', content: 'hi2' }] }, stream: true });
    assert.equal(prepA.forceUpstreamStream, true);
    assert.equal(prepA.body.stream, true);
    assert.equal(prepA.headers['model-id'], 'glm-5.3');
    assert.equal(prepA.headers['model-name'], 'glm-5.3');
    assert.equal(prepA.headers.maas_type, undefined, 'deprecated maas_type header must not be sent');
    assert.equal(prepA.headers['x-ot-session-id'], prepB.headers['x-ot-session-id'], 'must reuse stable session ID per credential');
    assert.match(prepA.headers.Authorization || '', /^SDK-HMAC-SHA256 Access=HSTA_OLD_AK,/);

    const synced = await pod.syncModels(fakeAcc);
    assert.equal(synced.length, 2);
    assert.equal(synced[0].modelId, 'glm-5.3');
    assert.equal(synced[0].capabilities.creditRatio, '0.79x');

    const bal = await pod.executeActivity('get_balance', fakeAcc);
    assert.equal(bal.success, true);
    assert.equal(bal.quotaUpdate.remainCredits, 3800);
    assert.equal(bal.quotaUpdate.total, 5000);
    assert.equal(bal.quotaUpdate.planName, '华为码道免费版');
    assert.equal(bal.quotaUpdate.packages.length, 2);

    const chk = await pod.executeActivity('daily_checkin', fakeAcc);
    assert.equal(chk.success, true);
    assert.match(chk.rewardSummary, /\+1000/);

    const ref = await pod.refreshCredentials(fakeAcc);
    assert.equal(ref.credentials.accessKey, 'HSTA_NEW_AK');
    assert.equal(ref.credentials.refreshToken, 'rt_huawei_002');

    // 5. Full E2E gateway test: wire SDK-HMAC-SHA256 verification + stream-only aggregation + HTTP 200 error_code handling + OAuth start/cancel + secret redaction
    const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    const prevVitest = process.env.VITEST;
    process.env.ALLOW_LOCAL_UPSTREAM = '1';
    process.env.VITEST = '1';
    let lastWireCheck = null;
    let returnBizError = false;
    const mockSnap = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const parsedBody = JSON.parse(rawBody || '{}');
            const urlFull = `http://${req.headers.host}${req.url}`;
            // Recompute expected signature from wire headers listed in SignedHeaders
            const authHeader = String(req.headers.authorization || '');
            const shMatch = authHeader.match(/SignedHeaders=([^,]+)/);
            const hdrsForCheck = {};
            for (const hName of (shMatch ? shMatch[1].split(';') : [])) {
                if (hName === 'host') continue;
                if (req.headers[hName] !== undefined) hdrsForCheck[hName] = String(req.headers[hName]);
            }
            const recomputed = signHuaweiRequest({
                ak: 'HSTA_E2E_AK',
                sk: 'E2E_SK_SECRET_999',
                securityToken: 'E2E_STS_TOKEN_888',
                method: req.method,
                url: urlFull,
                body: rawBody,
                headers: hdrsForCheck,
                dateStamp: String(req.headers['x-sdk-date'] || ''),
            });
            lastWireCheck = {
                authMatch: authHeader === recomputed.authorization,
                modelMatch: req.headers['model-id'] === parsedBody.model,
                streamFlag: parsedBody.stream,
            };
            if (returnBizError) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error_code: 'InferHub.001001005.400', error_msg: 'temperature should be between 0 and 2' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-ca1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello from MaDao!' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-ca1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise((r) => mockSnap.listen(0, '127.0.0.1', r));
    const snapPort = mockSnap.address().port;
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        // Add account via sessionJson & verify strict redaction in toPublicAccount
        const e2eSessionJson = JSON.stringify({
            account: { id: 'hw-e2e-1', label: 'madao-e2e' },
            domainId: 'dom-e2e',
            accessKey: 'HSTA_E2E_AK',
            secretKey: 'E2E_SK_SECRET_999',
            securitytoken: 'E2E_STS_TOKEN_888',
            refresh_token: 'rt_e2e_secret',
            endpoint: `http://127.0.0.1:${snapPort}`,
            loginContext: {
                pkcePair: { codeVerifier: pkce.codeVerifier },
                dpopKeyPair: { privateKeyJwk: dpop.privateKeyJwk },
            },
        });
        const addRes = await app.inject({
            method: 'POST',
            url: '/api/channels/codearts/accounts',
            payload: { name: 'madao-e2e', proxyMode: 'direct', credentials: { sessionJson: e2eSessionJson } },
        });
        assert.equal(addRes.statusCode, 200);
        const pubAcc = addRes.json().account;
        assert.ok(pubAcc.credentialsSummary.secretKey && !pubAcc.credentialsSummary.secretKey.includes('E2E_SK_SECRET_999'));
        assert.ok(pubAcc.credentialsSummary.dpopPrivateKeyJwk && !pubAcc.credentialsSummary.dpopPrivateKeyJwk.includes(dpop.privateKeyJwk.d));
        assert.ok(pubAcc.credentialsSummary.codeVerifier && !pubAcc.credentialsSummary.codeVerifier.includes(pkce.codeVerifier));

        const keyVal = (await app.inject({ method: 'POST', url: '/api/keys', payload: { name: 'ca-k', enabled: true } })).json().key.keyValue;
        // Non-streaming client request -> forced upstream SSE + wire HMAC check + clean JSON aggregation
        const chatRes = await app.inject({
            method: 'POST',
            url: '/codearts/v1/chat/completions',
            headers: { authorization: `Bearer ${keyVal}` },
            payload: { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(chatRes.statusCode, 200);
        assert.equal(chatRes.json().choices[0].message.content, 'Hello from MaDao!');
        assert.equal(lastWireCheck.authMatch, true, 'wire SDK-HMAC-SHA256 signature must match exact serialized body');
        assert.equal(lastWireCheck.modelMatch, true, 'model-id header must equal body.model');
        assert.equal(lastWireCheck.streamFlag, true, 'must force stream:true upstream for glm-5.3');

        // HTTP 200 Huawei business error_code -> First-Chunk Gate translates to 400 (never 200!)
        returnBizError = true;
        const errRes = await app.inject({
            method: 'POST',
            url: '/codearts/v1/chat/completions',
            headers: { authorization: `Bearer ${keyVal}` },
            payload: { model: 'glm-5.3', stream: false, temperature: 99, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(errRes.statusCode, 400);

        // OAuth login start + cancel lifecycle (closes loopback server cleanly)
        const loginStart = await app.inject({
            method: 'POST',
            url: '/api/channels/codearts/login/start',
            payload: { mode: 'paste_callback', proxyMode: 'direct', useCloudBrowser: false },
        });
        assert.equal(loginStart.statusCode, 200);
        const lJson = loginStart.json();
        assert.equal(lJson.status, 'pending');
        assert.match(lJson.authUrl, /^https:\/\/codearts\.huaweicloud\.com\/portal\/authorize\?/);
        assert.match(lJson.authUrl, /client_id=codearts-agent/);
        assert.match(lJson.authUrl, /code_challenge_method=SHA-256/);
        const cancelRes = await app.inject({
            method: 'POST',
            url: `/api/channels/codearts/login/cancel/${lJson.loginId}`,
            payload: {},
        });
        assert.equal(cancelRes.statusCode, 200);

        // 6. Per-account & per-channel renewal annotations across all 14 channels
        const { evaluateAccountRenewal } = await import('../dist/db/repos/account-repo.js');
        assert.equal(evaluateAccountRenewal({ channelId: 'workbuddy-cn', credentials: { accessToken: 'a', refreshToken: 'r' } }).renewable, true);
        assert.equal(evaluateAccountRenewal({ channelId: 'workbuddy-cn', credentials: { accessToken: 'a' } }).status, 'missing_material');
        assert.equal(evaluateAccountRenewal({ channelId: 'qoder-cn', credentials: { accessToken: 'pt-123' } }).renewable, true);
        assert.equal(evaluateAccountRenewal({ channelId: 'qoder-intl', credentials: { accessToken: 'plain-tok' } }).status, 'missing_material');
        assert.equal(evaluateAccountRenewal({ channelId: 'codearts', credentials: parsedSess.credentials }).renewable, true);
        assert.equal(evaluateAccountRenewal({ channelId: 'codearts', credentials: { credentialKind: 'aksk', accessKey: 'AK', secretKey: 'SK' } }).status, 'permanent');
        assert.equal(evaluateAccountRenewal({ channelId: 'codearts', credentials: { credentialKind: 'sts', accessKey: 'AK', secretKey: 'SK', securityToken: 'ST' } }).status, 'missing_material');
        assert.equal(evaluateAccountRenewal({ channelId: 'zcode-cn', credentials: { apiKey: 'k.s' } }).status, 'permanent');
        assert.equal(evaluateAccountRenewal({ channelId: 'zcode-cn', credentials: { jwt: 'a.b.c' } }).status, 'manual');
        assert.equal(evaluateAccountRenewal({ channelId: 'modelscope-cn', credentials: { accessToken: 'ms-123' } }).status, 'permanent');
        assert.equal(evaluateAccountRenewal({ channelId: 'modelscope-cn', credentials: { accessToken: 'cookie-val' } }).status, 'manual');
        assert.equal(evaluateAccountRenewal({ channelId: 'custom-api', credentials: { apiKey: 'sk-1' } }).status, 'permanent');

        // Verify live API payloads carry `renewal` on accounts and `renewableAccountCount` on channels
        assert.equal(pubAcc.renewal?.renewable, true);
        assert.equal(pubAcc.renewal?.badge, '可续期·DPoP');
        const chsRes = await app.inject({ method: 'GET', url: '/api/channels' });
        const caCh = chsRes.json().channels.find((c) => c.meta.id === 'codearts');
        assert.equal(caCh.stats.supportsAutoRefresh, true);
        assert.equal(caCh.stats.renewableAccountCount, 1);
        const ovRes = await app.inject({ method: 'GET', url: '/api/global/overview' });
        const ovData = ovRes.json();
        const ovCaCh = ovData.channels.find((c) => c.channelId === 'codearts');
        assert.equal(ovCaCh.renewableAccountCount, 1);
        const ovCaAcc = ovData.byAccount.find((a) => a.accountId === pubAcc.id);
        assert.equal(ovCaAcc?.renewal?.renewable, true);
    } finally {
        await app.close();
        mockSnap.close();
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

test('AutoClaw Intl: telemetry blocklist, loopback auto-callback, +/space state normalization & input parsing', async () => {
    const net = await import('node:net');
    const { isBlockedBrowserTelemetryHost, startBrowserProxyBridge } = await import('../dist/core/auth/browser-proxy-bridge.js');
    const {
        isAutoClawCallbackUrl,
        extractAutoClawOauthState,
        parseAutoClawCallbackInput,
        RemoteLoginManager,
    } = await import('../dist/core/auth/remote-login-manager.js');
    const { AUTOCLAW_CALLBACK_PORTS, describeAutoClawUpstreamCode } = await import('../dist/channels/autoclaw-shared/core.js');

    // 1. Telemetry blocklist blocks Chromium phone-home but NEVER blocks OAuth/login hosts
    for (const blocked of [
        'clients2.google.com',
        'CLIENTS4.GOOGLE.COM.',
        'update.googleapis.com',
        'safebrowsing.googleapis.com',
        'edgedl.me.gvt1.com',
        'mtalk.google.com',
        'dns.google',
    ]) {
        assert.equal(isBlockedBrowserTelemetryHost(blocked), true, `expected ${blocked} to be blocked`);
    }
    for (const tracker of [
        'www.googletagmanager.com',
        'www.google-analytics.com',
        'stats.g.doubleclick.net',
        'beacons.gcp.gvt2.com',
    ]) {
        assert.equal(isBlockedBrowserTelemetryHost(tracker, { allowGoogleOAuth: true }), true, `expected tracker ${tracker} to always be blocked`);
    }
    for (const gaiaHost of ['accounts.google.com', 'oauth2.googleapis.com', 'apis.google.com']) {
        assert.equal(isBlockedBrowserTelemetryHost(gaiaHost), true, `expected ${gaiaHost} to be blocked for non-Google OAuth`);
        assert.equal(isBlockedBrowserTelemetryHost(gaiaHost, { allowGoogleOAuth: true }), false, `expected ${gaiaHost} to be allowed when allowGoogleOAuth=true`);
    }
    for (const allowed of [
        'www.gstatic.com',
        'chat.z.ai',
        'z-cdn.chatglm.cn',
        'autoglm-api.autoglm.ai',
    ]) {
        assert.equal(isBlockedBrowserTelemetryHost(allowed), false, `expected ${allowed} to stay allowed`);
    }

    // 2. Proxy bridge drops Chromium telemetry locally without touching upstream proxy
    const bridge = await startBrowserProxyBridge({
        id: 'px-test',
        url: 'socks5://8.8.8.8:3333',
        protocol: 'socks5',
        host: '8.8.8.8',
        port: 3333,
    });
    try {
        const httpResp = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: bridge.port,
                method: 'GET',
                path: 'http://clients2.google.com/time/1/current',
                headers: { Host: 'clients2.google.com' },
            }, (res) => {
                res.resume();
                resolve(res.statusCode);
            });
            req.on('error', reject);
            req.end();
        });
        assert.equal(httpResp, 204, 'HTTP telemetry must be short-circuited with 204');

        const connectLine = await new Promise((resolve, reject) => {
            const sock = net.connect(bridge.port, '127.0.0.1', () => {
                sock.write('CONNECT update.googleapis.com:443 HTTP/1.1\r\nHost: update.googleapis.com:443\r\n\r\n');
            });
            let data = '';
            sock.on('data', (c) => { data += c.toString('latin1'); });
            sock.on('end', () => resolve(data.split('\r\n')[0] || ''));
            sock.on('error', reject);
        });
        assert.match(connectLine, /^HTTP\/1\.1 403 /, 'CONNECT telemetry must be short-circuited with 403');

        const gaiaLine = await new Promise((resolve, reject) => {
            const sock = net.connect(bridge.port, '127.0.0.1', () => {
                sock.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
            });
            let data = '';
            sock.on('data', (c) => { data += c.toString('latin1'); });
            sock.on('end', () => resolve(data.split('\r\n')[0] || ''));
            sock.on('error', reject);
        });
        assert.match(gaiaLine, /^HTTP\/1\.1 403 /, 'CONNECT accounts.google.com must be short-circuited on plain socks5 non-Google sessions');
    } finally {
        await bridge.close();
    }

    // 3. Callback URL matcher, nested state extraction, input sanitizer, error code 633009
    assert.equal(isAutoClawCallbackUrl('http://localhost:18432/auth/callback-zai?code=c1&state=s1'), true);
    assert.equal(isAutoClawCallbackUrl('http://[::1]:18432/auth/callback-google?error=access_denied'), true);
    assert.equal(isAutoClawCallbackUrl('http://localhost:18432/auth/callback-zai'), false);
    assert.equal(
        extractAutoClawOauthState('https://chat.z.ai/auth?redirect=%2Fauth%2Foauth%2Fauthorize%3Fclient_id%3D1%26state%3Dnested%252Bxyz'),
        'nested+xyz',
    );
    const cleaned = parseAutoClawCallbackInput('回调地址："http://localhost:18432/auth/callback-zai?code=abc&amp;state=st+1"', 18432, 'zai');
    assert.equal(cleaned.code, 'abc');
    assert.equal(cleaned.state, 'st 1');
    assert.equal(cleaned.callbackVendor, 'zai');
    assert.throws(
        () => parseAutoClawCallbackInput('https://chat.z.ai/auth/oauth/authorize?client_id=1&state=abc', 18432, 'zai'),
        /登录中间页/,
    );
    assert.throws(
        () => parseAutoClawCallbackInput('not a url at all', 18432, 'zai'),
        /回调地址无效/,
    );
    assert.match(describeAutoClawUpstreamCode(633009, ''), /Z\.AI/);

    // 4. End-to-end AutoClaw Intl loopback server + chat.z.ai +/space state roundtrip + port release
    let createdAcc = null;
    const mockAccountRepo = {
        listByChannel: () => [],
        create: (_ch, x) => (createdAcc = { id: 'acc-ac-intl-test', ...x }),
        update: (_id, x) => ({ id: 'acc-ac-intl-test', ...x }),
        getById: () => null,
    };
    const mockProxyRepo = { getById: () => null };
    let oauthUrlBody = null;
    let oauthLoginBody = null;
    const rawStateWithPlus = 'st_alpha+beta+gamma1234567890';
    const mockTransport = {
        requestWithExplicitProxy: async (_mode, _proxy, req) => {
            if (req.url.includes('/userapi/overseasv1/zai-oauth-url')) {
                oauthUrlBody = req.body;
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            oauth_url: `https://chat.z.ai/auth/oauth/authorize?client_id=ac&state=${encodeURIComponent(rawStateWithPlus)}&redirect_uri=${encodeURIComponent(req.body.navigate_uri)}`,
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('/userapi/overseasv1/zai-oauth-login')) {
                oauthLoginBody = req.body;
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1X2F1dG9jbGF3IiwiZXhwIjoxOTk5OTk5OTk5fQ.sig',
                            refresh_token: 'rt_ac_123',
                            user_id: 'u_autoclaw',
                            user_name: 'ZaiTester',
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.includes('user/info') || req.url.includes('user-info') || req.url.includes('profile')) {
                return { status: 200, data: { code: 0, data: { user_id: 'u_autoclaw', user_name: 'ZaiTester' } }, rawText: '{}' };
            }
            return { status: 404, data: {}, rawText: '' };
        },
    };
    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);
    const started = await mgr.start({
        channelId: 'autoclaw-intl',
        mode: 'paste_callback',
        oauthVendor: 'zai',
        captchaVerifyParam: 'mock-captcha-token',
        proxyMode: 'direct',
        useCloudBrowser: false,
    });
    let boundPort = 0;
    try {
        assert.ok(oauthUrlBody?.navigate_uri, 'zai-oauth-url must receive navigate_uri');
        const navUrl = new URL(oauthUrlBody.navigate_uri);
        boundPort = Number(navUrl.port);
        assert.ok(AUTOCLAW_CALLBACK_PORTS.includes(boundPort), `bound port ${boundPort} must be in whitelist`);

        // Verify vendor mismatch error before completing
        await assert.rejects(
            () => mgr.submitCallback('autoclaw-intl', started.loginId, `http://localhost:${boundPort}/auth/callback-google?code=c1&state=${encodeURIComponent(rawStateWithPlus)}`),
            /回调渠道不匹配/,
        );

        // Verify OPTIONS CORS preflight on loopback callback server
        const preRes = await fetch(`http://127.0.0.1:${boundPort}/auth/callback-zai`, { method: 'OPTIONS' });
        assert.equal(preRes.status, 204);
        assert.equal(preRes.headers.get('access-control-allow-origin'), '*');

        // Simulate chat.z.ai unencoded state bug: + turned into space (%20) in redirect query
        const mangledState = rawStateWithPlus.replace(/\+/g, '%20');
        const cbRes = await fetch(`http://127.0.0.1:${boundPort}/auth/callback-zai?code=code_999&state=${mangledState}`);
        assert.equal(cbRes.status, 200);
        assert.equal(cbRes.headers.get('access-control-allow-origin'), '*');

        for (let i = 0; i < 30; i++) {
            const st = mgr.getStatus(started.loginId);
            if (st && st.status !== 'pending') break;
            await new Promise((r) => setTimeout(r, 50));
        }
        const finalSt = mgr.getStatus(started.loginId);
        assert.equal(finalSt.status, 'completed', `expected completed, got ${finalSt.status} (${finalSt.error || ''})`);
        assert.equal(oauthLoginBody?.code, 'code_999');
        assert.equal(oauthLoginBody?.state, rawStateWithPlus, 'canonical + state must be restored for upstream exchange');
        assert.equal(oauthLoginBody?.navigate_uri, oauthUrlBody.navigate_uri);
        assert.equal(oauthLoginBody?.device_id, oauthUrlBody.device_id);
        assert.equal(createdAcc?.name, 'ZaiTester');

        // Confirm loopback port was released after completion
        const probeSrv = net.createServer();
        await new Promise((resolve, reject) => {
            probeSrv.once('error', reject);
            probeSrv.listen(boundPort, '127.0.0.1', () => resolve());
        });
        await new Promise((resolve) => probeSrv.close(() => resolve()));
    } finally {
        mgr.cancel(started.loginId);
    }
});

test('AutoClaw tool_stream: injects tool_stream=true on streaming tool requests (CN & Intl) and omits on non-stream/no-tools', async () => {
    const { createAutoClawChannel } = await import('../dist/channels/autoclaw-shared/core.js');
    const dummyTransport = {};
    const acc = { credentials: { accessToken: 'tok_test' } };
    const sampleTools = [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }];
    for (const region of ['cn', 'intl']) {
        const pod = createAutoClawChannel(dummyTransport, region);
        const withToolsStream = pod.prepareChatRequest(acc, {
            model: 'glm-5.4',
            upstreamModel: 'zai_glm-x-preview',
            stream: true,
            body: { messages: [{ role: 'user', content: 'hi' }], tools: sampleTools },
        });
        assert.equal(withToolsStream.body.tool_stream, true, `${region}: streaming + tools must set tool_stream=true`);

        const noToolsStream = pod.prepareChatRequest(acc, {
            model: 'glm-5.4',
            upstreamModel: 'zai_glm-x-preview',
            stream: true,
            body: { messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(noToolsStream.body.tool_stream, undefined, `${region}: streaming without tools must not set tool_stream`);

        const nonStream = pod.prepareChatRequest(acc, {
            model: 'glm-5.4',
            upstreamModel: 'zai_glm-x-preview',
            stream: false,
            body: { messages: [{ role: 'user', content: 'hi' }], tools: sampleTools, tool_stream: true },
        });
        assert.equal(nonStream.body.tool_stream, undefined, `${region}: non-streaming must strip tool_stream`);

        const explicitFalse = pod.prepareChatRequest(acc, {
            model: 'glm-5.4',
            upstreamModel: 'zai_glm-x-preview',
            stream: true,
            body: { messages: [{ role: 'user', content: 'hi' }], tools: sampleTools, tool_stream: false },
        });
        assert.equal(explicitFalse.body.tool_stream, false, `${region}: explicit tool_stream=false must be respected`);
    }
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


test('OpenCode Zen official API pod: enforces official API key, transparent gateway UA, 4-protocol routing (incl. Gemini SSE), non-chat filter & E2E sync/chat', async () => {
    const httpMod = await import('node:http');
    const os = await import('node:os');
    const {
        assertValidOpenCodeApiKey,
        resolveOpenCodeProtocol,
        createOpenCodeChannel,
    } = await import('../dist/channels/opencode/index.js');
    const { buildApp } = await import('../dist/app.js');

    // 1. Reject blank / placeholder keys (no anonymous bypass)
    assert.throws(() => assertValidOpenCodeApiKey(''), /官方 API Key/);
    assert.throws(() => assertValidOpenCodeApiKey('public'), /占位 Key/);
    assert.throws(() => assertValidOpenCodeApiKey('free'), /占位 Key/);
    assert.equal(assertValidOpenCodeApiKey('Bearer oc_live_1234567890'), 'oc_live_1234567890');

    // 2. 4-protocol auto-routing & transparent UA (no client spoofing)
    assert.equal(resolveOpenCodeProtocol('claude-sonnet-4-6', 'auto'), 'anthropic-messages');
    assert.equal(resolveOpenCodeProtocol('qwen3.5-plus', 'auto'), 'anthropic-messages');
    assert.equal(resolveOpenCodeProtocol('gpt-5.2', 'auto'), 'openai-responses');
    assert.equal(resolveOpenCodeProtocol('gpt-6-sol', 'auto'), 'openai-responses');
    assert.equal(resolveOpenCodeProtocol('grok-4.7', 'auto'), 'openai-responses');
    assert.equal(resolveOpenCodeProtocol('muse-spark-1.3', 'auto'), 'openai-responses');
    assert.equal(resolveOpenCodeProtocol('gemini-4-neon', 'auto'), 'google-gemini');
    assert.equal(resolveOpenCodeProtocol('big-pickle', 'auto'), 'openai-chat');
    assert.equal(resolveOpenCodeProtocol('qwen3.8-max', 'auto'), 'openai-chat');

    const pod = createOpenCodeChannel({});
    const acc = { credentials: { apiKey: 'oc_live_1234567890', baseUrl: 'https://opencode.ai/zen/v1', orgId: 'org_abc123' } };
    const chatPrep = pod.prepareChatRequest(acc, {
        model: 'opencode/big-pickle',
        upstreamModel: 'opencode/big-pickle',
        stream: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(chatPrep.url, 'https://opencode.ai/zen/v1/chat/completions');
    // Direct mode disguises as the official OpenCode 1.x CLI: AI-SDK User-Agent
    // + canonical session/request/project headers (captured 1.19.3 constants).
    assert.match(chatPrep.headers['User-Agent'], /^opencode\/2\.6\.7 ai-sdk\/provider-utils\/5\.0\.98 runtime\/bun\/1\.4\.4$/);
    assert.equal(chatPrep.headers['x-opencode-client'], 'cli');
    assert.match(chatPrep.headers['x-opencode-session'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.match(chatPrep.headers['x-opencode-session-id'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.match(chatPrep.headers['x-opencode-request'], /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.match(chatPrep.headers['x-opencode-project'], /^[0-9a-f]{40}$/);
    assert.equal(chatPrep.headers.Accept, '*/*');
    assert.equal(chatPrep.headers.Authorization, 'Bearer oc_live_1234567890');
    assert.equal(chatPrep.headers['x-opencode-org-id'], 'org_abc123');
    assert.equal(chatPrep.body.model, 'big-pickle');

    // Session stability: same conversation seed -> same canonical session id;
    // official client sessions pass through verbatim.
    const s1 = pod.prepareChatRequest(acc, { model: 'opencode/big-pickle', upstreamModel: 'opencode/big-pickle', stream: false, body: { messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(s1.headers['x-opencode-session'], chatPrep.headers['x-opencode-session']);
    const OFFICIAL_SES = 'ses_000000000ffeabcdefghijklmn';
    const officialAcc = { id: 'acc-1', credentials: { apiKey: 'oc_live_1234567890', baseUrl: 'https://opencode.ai/zen/v1' } };
    const passPrep = pod.prepareChatRequest(officialAcc, {
        model: 'opencode/big-pickle', upstreamModel: 'opencode/big-pickle', stream: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
        clientHeaders: { 'x-opencode-session': OFFICIAL_SES },
    });
    assert.equal(passPrep.headers['x-opencode-session'], OFFICIAL_SES);
    assert.equal(passPrep.headers['x-opencode-session-id'], OFFICIAL_SES);

    const anthPrep = pod.prepareChatRequest(acc, {
        model: 'claude-sonnet-4-6',
        upstreamModel: 'claude-sonnet-4-6',
        stream: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(anthPrep.url, 'https://opencode.ai/zen/v1/messages');
    assert.equal(anthPrep.headers['x-api-key'], 'oc_live_1234567890');
    assert.equal(anthPrep.upstreamProtocol, 'anthropic-messages');

    const gemPrep = pod.prepareChatRequest(acc, {
        model: 'gemini-4-neon',
        upstreamModel: 'gemini-4-neon',
        stream: false,
        body: { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] },
    });
    assert.equal(gemPrep.url, 'https://opencode.ai/zen/v1/models/gemini-4-neon:streamGenerateContent?alt=sse');
    assert.equal(gemPrep.headers['x-goog-api-key'], 'oc_live_1234567890');
    assert.equal(gemPrep.upstreamProtocol, 'google-gemini');
    assert.equal(gemPrep.forceUpstreamStream, true);

    // 3. E2E mock official Zen server: create/patch/dedup account, sync /models (filter non-chat), chat + responses + gemini SSE
    const mockSrv = httpMod.createServer((req, res) => {
        if (req.url === '/zen/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                data: [
                    { id: 'big-pickle', type: 'chat', recommended_api: 'chat-completions', limit: { context: 200000, output: 32000 }, capabilities: { tools: { supported: true }, reasoning: { supported: true } }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
                    { id: 'claude-sonnet-4-6', type: 'chat', recommended_api: 'messages', limit: { context: 1000000, output: 128000 } },
                    { id: 'gpt-6-sol', type: 'chat', recommended_api: 'responses', limit: { context: 1050000, output: 128000 } },
                    { id: 'gemini-4-neon', type: 'chat', recommended_api: 'interactions', limit: { context: 1048576, output: 65536 }, modalities: { input: ['text', 'image/png'] } },
                    { id: 'bge-m3', type: 'embedding', recommended_api: 'embeddings' },
                    { id: 'jev-1.13', type: 'decision', recommended_api: 'systemone' },
                ],
            }));
            return;
        }
        if (req.url === '/zen/v1/chat/completions') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl-oc',
                object: 'chat.completion',
                model: 'big-pickle',
                choices: [{ index: 0, message: { role: 'assistant', content: 'hello from official zen' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
            }));
            return;
        }
        if (req.url === '/zen/v1/responses') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('event: response.output_text.delta\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'hello from gpt6 responses' }) + '\n\n');
            res.write('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 6, output_tokens: 5 } } }) + '\n\n');
            res.end();
            return;
        }
        if (req.url && req.url.startsWith('/zen/v1/models/gemini-4-neon:streamGenerateContent')) {
            assert.equal(req.headers['x-goog-api-key'], 'oc_live_valid_key_9999');
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                const parsed = JSON.parse(raw || '{}');
                assert.equal('stream' in parsed, false, 'Gemini body must not contain unknown stream field');
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'thinking...', thought: true }, { text: 'hello from gemini zen' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, thoughtsTokenCount: 3 } }) + '\n\n');
                res.end();
            });
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const mockPort = mockSrv.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-oc-test-'));
    const prevLocal = process.env.ALLOW_LOCAL_UPSTREAM;
    const prevPwd = process.env.ADMIN_PASSWORD;
    process.env.ALLOW_LOCAL_UPSTREAM = 'true';
    delete process.env.ADMIN_PASSWORD;
    const app = await buildApp({ dbPath: path.join(tmpDir, 'test.db'), disableScheduler: true });
    try {
        // Reject placeholder key on account create
        const badRes = await app.inject({
            method: 'POST',
            url: '/api/channels/opencode/accounts',
            payload: { name: 'bad', credentials: { apiKey: 'public' } },
        });
        assert.equal(badRes.statusCode, 400);

        // Create valid official API key account via login/start and verify deduplication
        const login1 = await app.inject({
            method: 'POST',
            url: '/api/channels/opencode/login/start',
            payload: {
                mode: 'token',
                accountName: 'zen-official',
                proxyMode: 'direct',
                apiKey: 'Bearer oc_live_valid_key_9999',
                baseUrl: `http://127.0.0.1:${mockPort}/zen/v1`,
                orgId: 'org_test',
            },
        });
        assert.equal(login1.statusCode, 200);
        const accId = login1.json().account.id;
        assert.equal(login1.json().account.renewal?.badge, '官方Key');

        // Re-submitting same API key updates instead of creating duplicate
        const login2 = await app.inject({
            method: 'POST',
            url: '/api/channels/opencode/login/start',
            payload: {
                mode: 'token',
                accountName: 'zen-official-dup',
                proxyMode: 'direct',
                apiKey: 'oc_live_valid_key_9999',
                baseUrl: `http://127.0.0.1:${mockPort}/zen/v1`,
            },
        });
        assert.equal(login2.statusCode, 200);
        assert.equal(login2.json().account.id, accId);

        // PATCH rejects placeholder key
        const badPatch = await app.inject({
            method: 'PATCH',
            url: `/api/channels/opencode/accounts/${accId}`,
            payload: { credentials: { apiKey: 'public' } },
        });
        assert.equal(badPatch.statusCode, 400);

        // Sync models filters out embedding & decision models (keeps only 4 chat models)
        const syncRes = await app.inject({
            method: 'POST',
            url: '/api/channels/opencode/models/sync',
            payload: { accountId: accId },
        });
        assert.equal(syncRes.statusCode, 200);
        const synced = syncRes.json().models || [];
        assert.equal(synced.length, 4);
        assert.ok(synced.every((m) => m.modelId !== 'bge-m3' && m.modelId !== 'jev-1.13'));
        const gemModel = synced.find((m) => m.modelId === 'gemini-4-neon');
        assert.equal(gemModel?.capabilities?.upstreamProtocol, 'google-gemini');
        assert.equal(gemModel?.capabilities?.maxInputTokens, 1048576);
        assert.equal(gemModel?.capabilities?.vision, true);

        const chCfg = (await app.inject({ method: 'GET', url: '/api/channels/opencode' })).json().config;

        // 1) OpenAI Chat -> OpenCode Chat Completions
        const chatRes = await app.inject({
            method: 'POST',
            url: '/opencode/v1/chat/completions',
            headers: { authorization: `Bearer ${chCfg.apiKey}` },
            payload: { model: 'big-pickle', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(chatRes.statusCode, 200);
        assert.equal(chatRes.json().choices[0].message.content, 'hello from official zen');

        // 2) OpenAI Chat -> OpenCode Responses (gpt-6-sol)
        const respRes = await app.inject({
            method: 'POST',
            url: '/opencode/v1/chat/completions',
            headers: { authorization: `Bearer ${chCfg.apiKey}` },
            payload: { model: 'gpt-6-sol', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(respRes.statusCode, 200);
        assert.equal(respRes.json().choices[0].message.content, 'hello from gpt6 responses');

        // 3) OpenAI Chat -> OpenCode Google Gemini native SSE (gemini-4-neon)
        const gemRes = await app.inject({
            method: 'POST',
            url: '/opencode/v1/chat/completions',
            headers: { authorization: `Bearer ${chCfg.apiKey}` },
            payload: { model: 'gemini-4-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(gemRes.statusCode, 200);
        assert.equal(gemRes.json().choices[0].message.content, 'hello from gemini zen');
        assert.equal(gemRes.json().choices[0].message.reasoning_content, 'thinking...');
    } finally {
        await app.close();
        mockSrv.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (prevLocal === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM; else process.env.ALLOW_LOCAL_UPSTREAM = prevLocal;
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
        for (const cid of ['opencode', 'modelscope-cn', 'modelscope-intl', 'codearts']) {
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

    // Backend runtime + generic publish-to-router E2E
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        const r1 = await app.inject({ method: 'GET', url: '/api/channels/opencode/runtime' });
        assert.equal(r1.statusCode, 200);
        assert.ok(r1.json().engine && r1.json().summary && Array.isArray(r1.json().accounts));
        const r2 = await app.inject({ method: 'GET', url: '/api/channels/codearts/runtime-summary' });
        assert.equal(r2.statusCode, 200);
        assert.ok(r2.json().summary && Array.isArray(r2.json().linkedGlobalRoutes));
        const r3 = await app.inject({
            method: 'POST',
            url: '/api/channels/opencode/publish-to-router',
            payload: { models: ['big-pickle'], mode: 'create-or-append' },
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
        const res = await app.inject({ method: 'GET', url: '/api/channels/codearts/activities' });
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

        // 2. ZCode CN: daily report_activation + daily_claim + independent weekly_claim cron
        const zcRec = await app.inject({ method: 'POST', url: '/api/channels/zcode-cn/activities/apply-recommended', payload: {} });
        assert.equal(zcRec.statusCode, 200);
        const zcBody = zcRec.json();
        assert.equal(zcBody.config.autoCheckinEnabled, true);
        assert.equal(zcBody.config.autoClaimEnabled, true);
        assert.ok((zcBody.config.extraSchedules || []).some((x) => x.activityId === 'weekly_claim' && x.enabled === true));
        assert.ok(zcBody.scheduleStatus.taskPlan.recurring.some((x) => x.activityId === 'weekly_claim' && x.boundJob));

        // 3. WorkBuddy CN: splits daily / recurring (weekly + event paused until windowed) / one-time (no cron!) / query
        const wbRec = await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/activities/apply-recommended', payload: {} });
        assert.equal(wbRec.statusCode, 200);
        const wbBody = wbRec.json();
        const tp = wbBody.scheduleStatus.taskPlan;
        assert.ok(tp.daily.length >= 3);
        assert.ok(tp.recurring.some((x) => x.activityId === 'streak_manager'));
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


test('OpenCode Proxy-Pool Rotation Studio: secret-safe config mutations, SSRF guard, sync-global, reorder, policy & UI render', async () => {
    const { parseOpenCodeProxyEntry, normalizeToOpenCodeProxyUrl, readOpenCodeProxyPoolState, mutateOpenCodeProxyPool } = await import('../dist/channels/opencode/proxy-pool.js');

    // 1. Secret masking & SSRF guard
    const parsed = parseOpenCodeProxyEntry('socks5://alice:supersecret@101.200.54.208:3333');
    assert.equal(parsed.valid, true);
    assert.equal(parsed.display, 'socks5://***@101.200.54.208:3333');
    assert.equal(parsed.display.includes('supersecret'), false);
    assert.equal(normalizeToOpenCodeProxyUrl('socks5h://u:p@1.92.77.1:3333'), 'socks5://u:p@1.92.77.1:3333');
    assert.equal(normalizeToOpenCodeProxyUrl('direct'), 'direct');
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    try {
        assert.throws(() => normalizeToOpenCodeProxyUrl('socks5://127.0.0.1:1080'), /安全拦截/);
        assert.throws(() => normalizeToOpenCodeProxyUrl('http://10.0.0.5:8080'), /安全拦截/);
    } finally {
        if (prevVitest !== undefined) process.env.VITEST = prevVitest;
        process.env.NODE_ENV = prevNodeEnv;
    }

    // 2. Temp config.json end-to-end mutations (sync-global, add-custom, reorder, toggle-direct, save-policy, remove)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pool-test-'));
    const cfgPath = path.join(tmpDir, 'config.json');
    try {
        fs.writeFileSync(cfgPath, JSON.stringify({
            listen: '127.0.0.1:18080',
            server_keys: ['sk-top-secret-server-key-123456'],
            zen_keys: [],
            go_keys: [],
            anonymous: true,
            warp: { enabled: false, pool_size: 2, stack: 'ipv6' },
            proxies: ['direct'],
            retry: { max_attempts: 3, timeout_seconds: 300 },
            models: { refresh_seconds: 300, free_only: true },
            performance: { max_anonymous_exits: 10, failure_cooldown_seconds: 15, connect_timeout_seconds: 8, free_tier_block_seconds: 0 },
            rotation: { first_output_seconds: 30, sota: { alias: 'sota', order: ['deepseek-v4.1-flash', 'glm-5.3'] } },
            webui: { enabled: true, password_hash: 'argon2id-secret-hash' },
        }, null, 2), { mode: 0o600 });

        const globalProxies = [
            { id: 'px-1', label: '阿里云', protocol: 'socks5h', host: '101.200.54.208', port: 3333, url: 'socks5h://u1:pw1@101.200.54.208:3333', exitRegion: 'CN · 北京', groupTag: '国内', latencyMs: 250, probeOk: true },
            { id: 'px-2', label: '弘速', protocol: 'socks5h', host: '199.102.218.10', port: 3333, url: 'socks5h://u2:pw2@199.102.218.10:3333', exitRegion: 'US · Denver', groupTag: '海外', latencyMs: 700, probeOk: true },
        ];

        const syncRes = await mutateOpenCodeProxyPool('sync-global', { includeDirect: true }, globalProxies, { configPath: cfgPath, skipRestart: true, skipJournal: true });
        assert.equal(syncRes.proxyPool.totalExits, 3);
        assert.equal(syncRes.proxyPool.exits[1].label, '阿里云');
        assert.equal(JSON.stringify(syncRes).includes('pw1'), false, 'must never leak proxy password');
        assert.equal(JSON.stringify(syncRes).includes('sk-top-secret'), false, 'must never leak server_keys');
        assert.equal(JSON.stringify(syncRes).includes('argon2id-secret-hash'), false, 'must never leak webui hash');

        const reordRes = await mutateOpenCodeProxyPool('reorder', { fromIndex: 2, toIndex: 1 }, globalProxies, { configPath: cfgPath, skipRestart: true, skipJournal: true });
        assert.equal(reordRes.proxyPool.exits[1].label, '弘速');

        const polRes = await mutateOpenCodeProxyPool('save-policy', {
            maxAnonymousExits: 12,
            failureCooldownSeconds: 20,
            reasoningEffort: 'medium',
            warp: { enabled: true, poolSize: 4, stack: 'dual' },
            sotaOrder: ['deepseek-v4.1-flash', 'kimi-k3'],
        }, globalProxies, { configPath: cfgPath, skipRestart: true, skipJournal: true });
        assert.equal(polRes.engineConfig.maxAnonymousExits, 12);
        assert.equal(polRes.engineConfig.failureCooldownSeconds, 20);
        assert.equal(polRes.engineConfig.reasoningEffort, 'medium');
        assert.equal(polRes.proxyPool.warp.enabled, true);
        assert.equal(polRes.proxyPool.warp.poolSize, 4);

        const rawAfter = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.deepEqual(rawAfter.server_keys, ['sk-top-secret-server-key-123456'], 'server_keys must remain untouched');
        assert.equal(rawAfter.webui.password_hash, 'argon2id-secret-hash', 'webui hash must remain untouched');

        // 3. HTTP route integration with OPENCODE2API_CONFIG_PATH
        const prevCfgEnv = process.env.OPENCODE2API_CONFIG_PATH;
        const prevSkipRestart = process.env.OPENCODE2API_SKIP_RESTART;
        process.env.OPENCODE2API_CONFIG_PATH = cfgPath;
        process.env.OPENCODE2API_SKIP_RESTART = '1';
        const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
        try {
            const rt = await app.inject({ method: 'GET', url: '/api/channels/opencode/runtime' });
            assert.equal(rt.statusCode, 200);
            const rtJson = rt.json();
            assert.equal(rtJson.proxyPool.totalExits, 3);
            assert.equal(rtJson.engineConfig.maxAnonymousExits, 12);

            const td = await app.inject({ method: 'POST', url: '/api/channels/opencode/proxy-pool/sync', payload: { action: 'toggle-direct', enabled: false } });
            assert.equal(td.statusCode, 200);
            assert.equal(td.json().proxyPool.directEnabled, false);
            assert.equal(td.json().proxyPool.totalExits, 2);
        } finally {
            await app.close();
            if (prevCfgEnv !== undefined) process.env.OPENCODE2API_CONFIG_PATH = prevCfgEnv; else delete process.env.OPENCODE2API_CONFIG_PATH;
            if (prevSkipRestart !== undefined) process.env.OPENCODE2API_SKIP_RESTART = prevSkipRestart; else delete process.env.OPENCODE2API_SKIP_RESTART;
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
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
        const acAcc = accRepo.create('autoclaw-cn', { name: 'ac-test', credentials: { token: 'y' }, remainCredits: 5200 });
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('workbuddy-cn', wbAcc.id, 1000, 10, t0);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('workbuddy-cn', wbAcc.id, 980, 130, t1);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('autoclaw-cn', acAcc.id, 10000, null, t0);
        db.prepare('INSERT INTO account_credit_snapshots (channel_id, account_id, remain_credits, used_credits, created_at) VALUES (?, ?, ?, ?, ?)').run('autoclaw-cn', acAcc.id, 5200, null, t1);
        db.prepare("INSERT INTO channel_activity_logs (channel_id, account_id, account_name, activity_id, activity_name, success, reward_summary, message, created_at) VALUES (?, ?, ?, 'checkin', '每日签到', 1, '+200 积分', 'ok', ?)").run('autoclaw-cn', acAcc.id, 'ac-test', t1);
        statsRepo.recordRequest({ channelId: 'workbuddy-cn', accountId: wbAcc.id, proxyId: null, model: 'deepseek-v4.1-flash', statusCode: 200, inputTokens: 60000000, outputTokens: 120000, cachedTokens: 59000000, latencyMs: 500, createdAt: t0 + 600_000 });
        statsRepo.recordRequest({ channelId: 'autoclaw-cn', accountId: acAcc.id, proxyId: null, model: 'glm-5.3', statusCode: 200, inputTokens: 21500000, outputTokens: 200000, cachedTokens: 21000000, latencyMs: 500, createdAt: t0 + 600_000 });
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
            const ac = body.channels.find((c) => c.channelId === 'autoclaw-cn');
            const zc = body.channels.find((c) => c.channelId === 'zcode-cn');
            const oc = body.channels.find((c) => c.channelId === 'opencode');
            assert.equal(wb.matchedActualCredits, 120);
            assert.equal(wb.tokensPerCredit, 501000);
            assert.equal(ac.matchedActualCredits, 5000);
            assert.equal(ac.tokensPerCredit, 4340);
            assert.equal(zc.tokensPerCredit, 1);
            assert.equal(oc.isFree, true);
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

        for (const cid of ['workbuddy-cn', 'raccoon', 'autoclaw-cn']) {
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
        const acAcc = accountRepo.create('autoclaw-cn', {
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
                { channelId: 'autoclaw-cn', upstreamModel: 'expiring-test-model', priority: 3, weight: 1, enabled: true },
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

        // Phase 1b: Phase-aware sticky refuses #2 raccoon (daily=0) and moves to #3 autoclaw-cn (expiringRemain=200)
        const l2 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l2.channelId, 'autoclaw-cn');
        assert.equal(l2.account.id, acAcc.id);
        router.releaseLease(l2, {});

        // Sticky stays on #3 autoclaw-cn while it still has short-term expiring credits
        const l3 = await router.acquireRouteLease('expiring-test-model', { sessionKey: 'sess-exp-1' });
        assert.equal(l3.channelId, 'autoclaw-cn');
        assert.equal(l3.account.id, acAcc.id);
        assert.equal(l3.stickyHit, true);
        router.releaseLease(l3, {});

        // Exhaust #3 autoclaw-cn expiring credits too (all channels now at 0 short-term expiring)
        accountRepo.update('autoclaw-cn', acAcc.id, {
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
            if (account.channelId === 'autoclaw-cn') {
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
            if (account.channelId === 'autoclaw-cn') {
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

        await app.inject({ method: 'POST', url: '/api/channels/autoclaw-cn/models', payload: { modelId: 'glm-x-preview', upstreamId: 'zai_glm-x-preview', displayName: 'GLM-Preview', enabled: true } });
        await app.inject({ method: 'POST', url: '/api/channels/autoclaw-cn/accounts', payload: { name: 'ac-1', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-ac1' } } });
        await app.inject({ method: 'POST', url: '/api/channels/autoclaw-cn/accounts', payload: { name: 'ac-2', enabled: true, remainCredits: 500, credentials: { accessToken: 'tok-ac2' } } });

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

        // 2. autoclaw-cn Chinese 400 ("非法模型") skips remaining autoclaw-cn accounts in 1 hop and falls through to raccoon
        seenCalls.length = 0;
        const glmCreate = await app.inject({
            method: 'POST', url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'glm-5.4-test',
                enabled: true,
                targets: [
                    { channelId: 'autoclaw-cn', upstreamModel: 'zai_glm-x-preview', priority: 1, enabled: true },
                    { channelId: 'raccoon', upstreamModel: 'sn-glm-5-4-p', priority: 2, enabled: true },
                ],
            },
        });
        assert.equal(glmCreate.statusCode, 200, glmCreate.body);

        const glmRes = await app.inject({
            method: 'POST', url: '/v1/messages?beta=true',
            payload: { model: 'glm-5.4-test', max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(glmRes.statusCode, 200, `autoclaw-cn 400 非法模型 must failover to raccoon: ${glmRes.body}`);
        assert.equal(glmRes.headers['x-cph-channel'], 'raccoon');
        assert.equal(seenCalls.filter((c) => c.startsWith('autoclaw-cn:')).length, 1, 'channel-scoped 400 must exclude all accounts of failed channel in 1 hop');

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

test('Deep Audit 2026-12-06 Regressions: Loomy PKCE OAuth & sessionJson, canonModel router propagation, creditRatio, third-party Anthropic sanitize, Qoder sentinel & Raccoon headers', async () => {
    const { createLoomyChannel, buildLoomyHeaders, parseLoomyTokenExchangePayload } = await import('../dist/channels/loomy/index.js');
    const { createCustomApiChannel } = await import('../dist/channels/custom-api/index.js');
    const { parseQoderTimestampMs } = await import('../dist/channels/qoder-shared/core.js');
    const { buildRaccoonHeaders } = await import('../dist/channels/raccoon/index.js');
    const { sanitizeThirdPartyAnthropicBeta, sanitizeThirdPartyAnthropicBody } = await import('../dist/core/protocol/canonical.js');
    const http = await import('node:http');

    // 1. Qoder sentinel 946656000000 (2000-01-01) rejected, valid timestamp kept
    assert.equal(parseQoderTimestampMs(946656000000), undefined);
    assert.equal(parseQoderTimestampMs('946656000000'), undefined);
    assert.equal(parseQoderTimestampMs('2000-01-01T00:00:00Z'), undefined);
    assert.equal(parseQoderTimestampMs(1797120000000), 1797120000000);

    // 2. Raccoon chat headers use the official renderer web fingerprint
    const rcHdrs = buildRaccoonHeaders({ id: 'rc-1', credentials: { accessToken: 'tok-rc' }, fingerprint: { deviceId: 'dev-rc-1' } });
    assert.equal(rcHdrs['X-Client-Page'], 'chat');
    assert.equal(rcHdrs['X-Client-Device-ID'], 'dev-rc-1');

    // 3. Loomy headers: official UA, X-Device-Id, non-static ChatId when no sessionKey, distinct TurnId vs MsgId, sanitized anthropic-beta
    const lmAcc = { id: 'lm-1', credentials: { accessToken: 'lm-tok', deviceId: 'lm-dev-1' }, fingerprint: {} };
    const h1 = buildLoomyHeaders(lmAcc, { isChat: true, upstreamProtocol: 'anthropic-messages', anthropicBeta: 'claude-code-20250219,prompt-caching-2024-07-31,prompt-caching-scope-2026-01-05,context-management-2025-06-27' });
    const h2 = buildLoomyHeaders(lmAcc, { isChat: true, upstreamProtocol: 'openai-chat' });
    assert.match(h1['User-Agent'], /Loomy\/2\.0\.2/);
    assert.equal(h1['X-Device-Id'], 'lm-dev-1');
    assert.notEqual(h1.ChatId, h2.ChatId, 'unrelated Loomy requests without sessionKey must not collide on static account ChatId');
    assert.notEqual(h1.MsgId, h1.TurnId);
    assert.equal(h1['anthropic-beta'], 'prompt-caching-2024-07-31');

    // 4. Loomy get_balance combines personal=0 + team=500 -> 500, and fails on auth error
    const fakeLoomyTransport = {
        async requestJson(_acc, req) {
            if (req.url.includes('/points/balance')) return { status: 200, data: { code: '000000', data: { currentBalance: 0 } }, rawText: '' };
            if (req.url.includes('/team-points/balance')) return { status: 200, data: { code: '000000', data: { currentBalance: 500 } }, rawText: '' };
            return { status: 200, data: { code: '000000', data: {} }, rawText: '' };
        },
    };
    const lmPod = createLoomyChannel(fakeLoomyTransport);
    assert.equal(lmPod.meta.loginModes[0].id, 'sms');
    assert.ok(lmPod.meta.loginModes.some((m) => m.id === 'paste_callback'));
    const balRes = await lmPod.executeActivity('get_balance', lmAcc);
    assert.equal(balRes.success, true);
    assert.equal(balRes.quotaUpdate.remainCredits, 500);

    // Loomy modelCapabilities.upstreamProtocol routing + Anthropic body sanitization
    const lmPrep = lmPod.prepareChatRequest(lmAcc, {
        model: 'custom-model',
        upstreamModel: 'custom-model',
        rawProtocol: 'anthropic',
        modelCapabilities: { upstreamProtocol: 'anthropic-messages' },
        stream: true,
        body: { messages: [{ role: 'user', content: 'hi' }] },
        rawBody: {
            model: 'custom-model',
            max_tokens: 1024,
            context_management: { edits: [] },
            output_config: { effort: 'high' },
            thinking: { type: 'enabled', budget_tokens: 512, display: 'omitted' },
            system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', scope: 'global' } }],
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        },
    });
    assert.match(lmPrep.url, /\/messages$/);
    assert.equal(lmPrep.body.context_management, undefined);
    assert.equal(lmPrep.body.output_config, undefined);
    assert.equal(lmPrep.body.thinking.display, undefined);
    assert.equal(lmPrep.body.system[0].cache_control.scope, undefined);

    // 5. Custom-API third-party Anthropic sanitization vs official api.anthropic.com passthrough
    const capiPod = createCustomApiChannel({});
    const rawAnthReq = {
        model: 'deepseek-flash',
        upstreamModel: 'deepseek-flash',
        rawProtocol: 'anthropic',
        stream: true,
        clientHeaders: { 'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,prompt-caching-scope-2026-01-05,effort-2025-11-24' },
        body: { messages: [{ role: 'user', content: 'hi' }] },
        rawBody: {
            model: 'deepseek-flash',
            max_tokens: 2048,
            context_management: { edits: [] },
            output_config: { effort: 'medium' },
            tools: [{ name: 't1', input_schema: { type: 'object' }, defer_loading: true, cache_control: { type: 'ephemeral', scope: 'global' } }],
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        },
    };
    const snPrep = capiPod.prepareChatRequest(
        { id: 'sn-1', credentials: { apiKey: 'sk-sn', baseUrl: 'https://token.sensenova.cn/v1', upstreamProtocol: 'anthropic-messages' } },
        rawAnthReq
    );
    assert.equal(snPrep.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
    assert.equal(snPrep.body.context_management, undefined);
    assert.equal(snPrep.body.output_config, undefined);
    assert.equal(snPrep.body.tools[0].defer_loading, undefined);
    assert.equal(snPrep.body.tools[0].cache_control.scope, undefined);

    const officialPrep = capiPod.prepareChatRequest(
        { id: 'anth-1', credentials: { apiKey: 'sk-ant', baseUrl: 'https://api.anthropic.com/v1', upstreamProtocol: 'anthropic-messages' } },
        rawAnthReq
    );
    assert.equal(officialPrep.headers['anthropic-beta'], rawAnthReq.clientHeaders['anthropic-beta']);
    assert.ok(officialPrep.body.context_management, 'official api.anthropic.com keeps full native passthrough');

    // 6. E2E app test: Loomy sessionJson + Loomy Desktop PKCE OAuth + Router canonModel propagation + creditRatio
    const crypto = await import('node:crypto');
    const capturedModels = [];
    let savedChallenge = '';
    let savedState = '';
    const mockReqId = crypto.randomBytes(32).toString('base64url');
    const mockTransport = {
        agentFactory: { evictAccount() {} },
        async requestWithExplicitProxy(_mode, _proxy, req) {
            if (req.url.endsWith('/api/auth/desktop/requests')) {
                assert.equal(req.body.clientId, 'loomy-desktop');
                assert.equal(req.body.redirectUri, 'loomy-desktop://auth/callback');
                assert.equal(req.body.codeChallengeMethod, 'S256');
                assert.equal(req.body.state.length, 43);
                assert.equal(req.body.codeChallenge.length, 43);
                savedChallenge = req.body.codeChallenge;
                savedState = req.body.state;
                const d = { success: true, data: { requestId: mockReqId, authorizeUrl: `https://loomy.xunfei.cn/auth/desktop/authorize?request_id=${mockReqId}`, expiresIn: 600 } };
                return { status: 200, headers: {}, data: d, rawText: JSON.stringify(d) };
            }
            if (req.url.endsWith('/api/auth/desktop/token')) {
                assert.equal(req.body.clientId, 'loomy-desktop');
                assert.equal(req.body.requestId, mockReqId);
                assert.equal(req.body.code, 'mock-auth-code-43chars-xxxxxxxxxxxxxxxxxxxx');
                const computed = crypto.createHash('sha256').update(req.body.codeVerifier).digest('base64url');
                assert.equal(computed, savedChallenge, 'PKCE codeVerifier must match initial codeChallenge');
                const d = { success: true, data: { session: 'loomy-oauth-sess-777', userid: 'uid-oauth-777', phone: '13600007777', expiresIn: 86400 } };
                return { status: 200, headers: {}, data: d, rawText: JSON.stringify(d) };
            }
            return { status: 404, headers: {}, data: {}, rawText: '{}' };
        },
        async requestStream(_account, req) {
            capturedModels.push(req.body?.model);
            return {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
                stream: (async function* () {
                    yield `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: req.body?.model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`;
                    yield `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: req.body?.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`;
                    yield 'data: [DONE]\n\n';
                })(),
            };
        },
        async requestJson(_account, req) {
            capturedModels.push(req.body?.model);
            const ok = { id: 'chatcmpl-1', object: 'chat.completion', model: req.body?.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
            return { status: 200, headers: { 'content-type': 'application/json' }, data: ok, rawText: JSON.stringify(ok) };
        },
    };
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
        // 6a. Loomy sessionJson direct token login (previously failed with empty rawToken!)
        const lmLoginRes = await app.inject({
            method: 'POST',
            url: '/api/channels/loomy/login/start',
            payload: {
                mode: 'token',
                proxyMode: 'direct',
                sessionJson: JSON.stringify({ session: 'sess-tok-abc', userid: 'uid-loomy-42', phone: '13900001234' }),
            },
        });
        assert.equal(lmLoginRes.statusCode, 200, `Loomy sessionJson login must succeed: ${lmLoginRes.body}`);
        const lmJson = lmLoginRes.json();
        assert.equal(lmJson.status, 'completed');
        assert.equal(lmJson.account.name, 'Loomy-139****1234');

        // 6b. Loomy Official Desktop PKCE OAuth start + callback exchange
        const pkceStart = await app.inject({
            method: 'POST',
            url: '/api/channels/loomy/login/start',
            payload: { mode: 'paste_callback', proxyMode: 'direct', useCloudBrowser: false },
        });
        assert.equal(pkceStart.statusCode, 200, pkceStart.body);
        const pkceSession = pkceStart.json();
        assert.equal(pkceSession.status, 'pending');
        assert.ok(pkceSession.authUrl.includes(mockReqId));

        const pkceCb = await app.inject({
            method: 'POST',
            url: '/api/channels/loomy/login/submit-callback',
            payload: {
                loginId: pkceSession.loginId,
                callbackUrl: `loomy-desktop://auth/callback?code=mock-auth-code-43chars-xxxxxxxxxxxxxxxxxxxx&state=${encodeURIComponent(savedState)}&request_id=${encodeURIComponent(mockReqId)}`,
            },
        });
        assert.equal(pkceCb.statusCode, 200, pkceCb.body);
        const pkceDone = pkceCb.json();
        assert.equal(pkceDone.session.status, 'completed');
        assert.equal(pkceDone.account.name, 'Loomy-136****7777');

        // 6c. Router canonModel propagation (codearts catalog has deepseek-v4.1-flash-1017, route target has stale deepseek-v4.1-flash)
        await app.inject({ method: 'DELETE', url: '/api/channels/codearts/models/deepseek-v4.1-flash' });
        const modelUp = await app.inject({
            method: 'POST',
            url: '/api/channels/codearts/models',
            payload: {
                modelId: 'deepseek-v4.1-flash-1017',
                upstreamId: 'deepseek-v4.1-flash-1017',
                displayName: 'DeepSeek V4.1 Flash',
                enabled: true,
                capabilities: { chat: true, creditRatio: 1.5 },
            },
        });
        assert.equal(modelUp.statusCode, 200, modelUp.body);
        const caAcc = await app.inject({
            method: 'POST',
            url: '/api/channels/codearts/accounts',
            payload: {
                name: 'ca-test',
                proxyMode: 'direct',
                credentials: { accessKey: 'AKTEST123', secretKey: 'SKTEST123' },
            },
        });
        assert.equal(caAcc.statusCode, 200, caAcc.body);
        const routeRes = await app.inject({
            method: 'POST',
            url: '/api/global-router/routes',
            payload: {
                unifiedModel: 'ds-canon-test',
                enabled: true,
                targets: [{ channelId: 'codearts', upstreamModel: 'deepseek-v4.1-flash', priority: 1, enabled: true }],
            },
        });
        assert.equal(routeRes.statusCode, 200, routeRes.body);

        const chatRes = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'ds-canon-test', stream: false, messages: [{ role: 'user', content: 'ping' }] },
        });
        assert.equal(chatRes.statusCode, 200, chatRes.body);
        assert.equal(capturedModels[0], 'deepseek-v4.1-flash-1017', 'router must pass canonical upstreamId deepseek-v4.1-flash-1017 to upstream');

        // Verify /v1/models exposes creditRatio fallback as credits
        const v1m = await app.inject({ method: 'GET', url: '/v1/models' });
        const entry = v1m.json().data.find((m) => m.id === 'ds-canon-test');
        assert.ok(entry, 'ds-canon-test should appear in /v1/models');
        assert.equal(entry.credits, 1.5);

        // Verify parseLoomyTokenExchangePayload handles nested/flat desktop token exchange responses
        const pEx = parseLoomyTokenExchangePayload({ session: 'ex-tok-9', user: { id: 'u-9', phone: '13812345678' }, expiresIn: 3600 }, { deviceId: 'd-9' });
        assert.equal(pEx.credentials.accessToken, 'ex-tok-9');
        assert.equal(pEx.credentials.userId, 'u-9');
        assert.equal(pEx.credentials.phone, '13812345678');
        assert.equal(pEx.credentials.deviceId, 'd-9');
    } finally {
        await app.close();
    }
});

test('Disguise Hardening 2026-12-06: no ZYAPI/2.0 UA leaks, Qoder/CodeArts UA & session isolation, AutoClaw version/lang parity, WorkBuddy multi-turn conversation stickiness', async () => {
    const { buildOpenCodeHeaders } = await import('../dist/channels/opencode/index.js');
    const { createCustomApiChannel } = await import('../dist/channels/custom-api/index.js');
    const { createQoderChannel, buildQoderGatewayHeaders, buildQoderIdentityHeaders } = await import('../dist/channels/qoder-shared/core.js');
    const { buildCodeArtsBaseHeaders } = await import('../dist/channels/codearts/index.js');
    const { AUTOCLAW_CHAT_VERSION, AUTOCLAW_USERAPI_VERSION, buildAutoClawChatHeaders, buildAutoClawSignedHeaders } = await import('../dist/channels/autoclaw-shared/core.js');
    const { buildWorkBuddyChatHeaders } = await import('../dist/channels/workbuddy-shared/disguise.js');

    // 1. OpenCode buildOpenCodeHeaders no longer leaks ZYAPI/2.0
    const ocHdrs = buildOpenCodeHeaders('sk-zen-valid-key-123456', 'openai-chat');
    assert.ok(!/ZYAPI/i.test(ocHdrs['User-Agent']), `OpenCode /models UA must not leak ZYAPI: ${ocHdrs['User-Agent']}`);
    assert.match(ocHdrs['User-Agent'], /^opencode\//);

    // 2. Custom-API uses neutral SDK UA (no ZYAPI/2.0)
    const capiPod = createCustomApiChannel({});
    const capiAnth = capiPod.prepareChatRequest(
        { id: 'ca-1', credentials: { apiKey: 'sk-1', baseUrl: 'https://example.com/v1', upstreamProtocol: 'anthropic-messages' } },
        { model: 'm1', upstreamModel: 'm1', stream: false, body: { messages: [{ role: 'user', content: 'hi' }] } }
    );
    const capiOai = capiPod.prepareChatRequest(
        { id: 'ca-2', credentials: { apiKey: 'sk-2', baseUrl: 'https://example.com/v1', upstreamProtocol: 'openai-chat' } },
        { model: 'm1', upstreamModel: 'm1', stream: false, body: { messages: [{ role: 'user', content: 'hi' }] } }
    );
    assert.ok(!/ZYAPI/i.test(capiAnth.headers['User-Agent']));
    assert.ok(!/ZYAPI/i.test(capiOai.headers['User-Agent']));
    assert.match(capiAnth.headers['User-Agent'], /^Anthropic\/JS 1\./);
    assert.match(capiOai.headers['User-Agent'], /OpenAI\/JS/);

    // 3. Qoder UA present & X-Session-Id does not statically collide on deviceId
    const qIdHdr = buildQoderIdentityHeaders('cn', 'https://openapi.qoder.com.cn/api/v1/userinfo', 'tok');
    const qGwHdr = buildQoderGatewayHeaders('intl', 'https://api.qoder.sh/api/v1/responses', 'tok');
    assert.equal(qIdHdr['User-Agent'], 'node');
    assert.equal(qGwHdr['User-Agent'], 'node');
    const qPod = createQoderChannel({}, 'cn');
    const qAcc = { id: 'q-1', credentials: { accessToken: 'tok' }, fingerprint: { deviceId: 'static-dev-id' } };
    const qReqA1 = qPod.prepareChatRequest(qAcc, { model: 'auto', upstreamModel: 'auto', stream: true, body: { messages: [{ role: 'user', content: 'topic alpha' }] } });
    const qReqA2 = qPod.prepareChatRequest(qAcc, { model: 'auto', upstreamModel: 'auto', stream: true, body: { messages: [{ role: 'user', content: 'topic alpha' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'turn 2' }] } });
    const qReqB = qPod.prepareChatRequest(qAcc, { model: 'auto', upstreamModel: 'auto', stream: true, body: { messages: [{ role: 'user', content: 'topic beta' }] } });
    assert.notEqual(qReqA1.headers['X-Session-Id'], 'static-dev-id');
    assert.equal(qReqA1.headers['X-Session-Id'], qReqA2.headers['X-Session-Id'], 'Qoder multi-turn conversation keeps same X-Session-Id');
    assert.notEqual(qReqA1.headers['X-Session-Id'], qReqB.headers['X-Session-Id'], 'unrelated Qoder conversations get distinct X-Session-Id');

    // 4. CodeArts includes user-agent
    const caHdr = buildCodeArtsBaseHeaders({ id: 'ca-1' }, { accessKey: 'AK1' }, 'glm-5.3');
    assert.match(caHdr['user-agent'], /^CodeArtsAgent\//);

    // 5. AutoClaw chat version matches userapi version & intl uses en-US
    assert.equal(AUTOCLAW_CHAT_VERSION, AUTOCLAW_USERAPI_VERSION);
    const acCn = buildAutoClawChatHeaders('tok', 'zai_glm-5.4', undefined, 'cn');
    const acIntl = buildAutoClawChatHeaders('tok', 'zai_glm-5.4', undefined, 'intl');
    const acIntlSigned = buildAutoClawSignedHeaders('tok', 'intl');
    assert.equal(acCn['X-Version'], AUTOCLAW_USERAPI_VERSION);
    assert.equal(acCn['X-Lang'], 'zh-CN');
    assert.equal(acIntl['X-Lang'], 'en-US');
    assert.equal(acIntlSigned['X-Lang'], 'en-US');

    // 6. WorkBuddy multi-turn X-Conversation-ID stickiness
    const wbAcc = { id: 'wb-1', credentials: { accessToken: 'tok' } };
    const wb1 = buildWorkBuddyChatHeaders(wbAcc, 'cn', { body: { messages: [{ role: 'user', content: 'conv one' }] } });
    const wb2 = buildWorkBuddyChatHeaders(wbAcc, 'cn', { body: { messages: [{ role: 'user', content: 'conv one' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'follow up' }] } });
    const wbOther = buildWorkBuddyChatHeaders(wbAcc, 'cn', { body: { messages: [{ role: 'user', content: 'conv two' }] } });
    assert.equal(wb1['X-Conversation-ID'], wb2['X-Conversation-ID']);
    assert.notEqual(wb1['X-Conversation-ID'], wbOther['X-Conversation-ID']);
    assert.notEqual(wb1['X-Request-ID'], wb2['X-Request-ID']);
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


test('Loomy & Cloud Browser Stealth + Batched Drag + Smart Proxy Regressions (2026-12-06b)', async () => {
    const fsMod = await import('node:fs');
    const { buildBrowserEmulationProfile, buildStealthInitScript, RemoteBrowserSession } = await import('../dist/core/auth/remote-browser-session.js');
    const { buildLoomyHeaders, createLoomyChannel, buildLoomyDesktopUserAgent } = await import('../dist/channels/loomy/index.js');
    const { ZCODE_APP_VERSION } = await import('../dist/channels/zcode-shared/disguise.js');

    // 1. Cloud browser emulation profile uses mainstream Windows Chrome 136 & clean acceptLanguage (no ;q= weights)
    const cnProf = buildBrowserEmulationProfile('zh-CN');
    const enProf = buildBrowserEmulationProfile('en-US');
    assert.match(cnProf.userAgent, /Windows NT 10\.0; Win64; x64.*Chrome\/159\.0\.0\.0/);
    assert.equal(cnProf.acceptLanguage, 'zh-CN,zh,en-US,en');
    assert.equal(enProf.acceptLanguage, 'en-US,en');
    assert.equal(cnProf.platform, 'Win32');
    assert.equal(cnProf.userAgentMetadata.platform, 'Windows');
    assert.ok(cnProf.userAgentMetadata.brands.some((b) => b.brand === 'Google Chrome' && b.version === '159'));

    // 2. Stealth script avoids own-property webdriver anomaly & patches WebGL SwiftShader fallback
    const stealthCn = buildStealthInitScript('loomy', 'zh-CN');
    assert.ok(!stealthCn.includes("Object.defineProperty(navigator, 'webdriver'"), 'must not attach own webdriver property on navigator');
    assert.ok(stealthCn.includes('Google Inc. (Intel)'));
    assert.ok(stealthCn.includes('loomy-desktop'));

    // 3. RemoteBrowserSession source invariants: OOPIF auto-attach, native 1920x1080 screen, mousemoves batch, NO Runtime.enable
    const rbsSrc = fsMod.readFileSync('dist/core/auth/remote-browser-session.js', 'utf8');
    assert.equal(rbsSrc.includes('Runtime.enable'), false);
    assert.ok(rbsSrc.includes('Target.setAutoAttach'));
    assert.ok(rbsSrc.includes("cmd.type === 'mousemoves'"));
    assert.ok(rbsSrc.includes('screenWidth: 1920'));

    // 4. RemoteBrowserSession mousemoves dispatches all trajectory points smoothly
    const sent = [];
    const mockSess = new RemoteBrowserSession({ loginId: 'test-mv', channelId: 'loomy', url: 'about:blank', proxy: null });
    mockSess.cdp = { isOpen: true, send: async (m, p) => { sent.push({ m, p }); return {}; } };
    await mockSess.dispatchInput({ type: 'mousedown', x: 100, y: 200, button: 'left' });
    assert.equal(mockSess.isDragging, true);
    await mockSess.dispatchInput({ type: 'mousemoves', button: 'left', points: [{ x: 120, y: 200, dt: 5 }, { x: 145, y: 201, dt: 5 }, { x: 180, y: 200, dt: 5 }] });
    await mockSess.dispatchInput({ type: 'mouseup', x: 180, y: 200, button: 'left' });
    assert.equal(mockSess.isDragging, false);
    const moveEvents = sent.filter((e) => e.m === 'Input.dispatchMouseEvent' && e.p.type === 'mouseMoved' && e.p.buttons === 1);
    assert.equal(moveEvents.length, 3);
    assert.deepEqual(moveEvents.map((e) => e.p.x), [120, 145, 180]);

    // 5. Loomy disguise: auto-fingerprint X-Device-Id, GET omits Content-Type, Accept-Language, UUID ChatId, foreign identity stripped
    const tokenAcc = { id: 'lm-tok-only', channelId: 'loomy', credentials: { accessToken: 'tok-1' }, fingerprint: {} };
    const getHdrs = buildLoomyHeaders(tokenAcc, { isChat: false, method: 'GET' });
    assert.equal(getHdrs['Content-Type'], undefined, 'GET requests must not send Content-Type: application/json');
    assert.equal(getHdrs['Accept-Language'], 'zh-CN');
    assert.ok(getHdrs['X-Device-Id'] && getHdrs['X-Device-Id'].length >= 16, 'must synthesize stable X-Device-Id');
    assert.equal(buildLoomyHeaders(tokenAcc, { isChat: false, method: 'GET' })['X-Device-Id'], getHdrs['X-Device-Id'], 'X-Device-Id must remain stable across requests');
    const chatHdrs = buildLoomyHeaders(tokenAcc, { isChat: true, sessionKey: 'sess-alpha' });
    assert.match(chatHdrs.ChatId, /^chat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(buildLoomyDesktopUserAgent('2.0.0', 'windows'), /Windows NT 10\.0.*Loomy\/2\.0\.0/);

    const lmPod = createLoomyChannel({});
    const prep = lmPod.prepareChatRequest(tokenAcc, {
        model: 'spark-x',
        upstreamModel: 'spark-x',
        stream: true,
        body: { messages: [{ role: 'system', content: 'You are Claude Code and You are ZCode.' }, { role: 'user', content: 'hello' }] },
    });
    assert.ok(!prep.body.messages[0].content.includes('Claude Code'), 'foreign Claude Code identity must be stripped');
    assert.ok(!prep.body.messages[0].content.includes('ZCode'), 'foreign ZCode identity must be stripped');

    // 6. ZCode default app version upgraded to 4.2.1
    assert.equal(ZCODE_APP_VERSION, '4.2.1');

    // 7. Frontend bundle invariants: smart proxy selector, batched drag mousemoves, zoom toggle, synced cache-buster
    const webJs = fsMod.readFileSync('dist/web/assets/index-BFEKiyvp.js', 'utf8');
    const webHtml = fsMod.readFileSync('dist/web/index.html', 'utf8');
    assert.ok(webJs.includes('_cphPickProxy('), 'frontend must use healthy region-aware default proxy picker');
    assert.ok(webJs.includes('type:"mousemoves"'), 'frontend must batch pointermove trajectory');
    assert.ok(webJs.includes('放大画面'), 'frontend must expose cloud browser zoom toggle');
    assert.ok(webHtml.includes(`?v=${APP_PKG_VERSION}`) && webJs.includes(`?v=${APP_PKG_VERSION}`));
});


test('Loomy Native SMS + Geetest v4 PKCE E2E (2026-12-06c)', async () => {
    const fsMod = await import('node:fs');
    const { RemoteLoginManager } = await import('../dist/core/auth/remote-login-manager.js');
    const { normalizeLoomyPhone, maskLoomyPhone, LOOMY_CAPTCHA_DEFAULT } = await import('../dist/channels/loomy/index.js');

    // 1. Phone normalization & masking
    assert.equal(normalizeLoomyPhone('+86 138-0013-8000'), '13800138000');
    assert.equal(normalizeLoomyPhone('8613900001234'), '13900001234');
    assert.equal(maskLoomyPhone('13800138000'), '138****8000');
    assert.throws(() => normalizeLoomyPhone('12345'), /11 位中国大陆手机号/);

    // 2. Full 6-step desktop PKCE SMS flow (captcha-config -> sendLoomySms -> verifyLoomySms) + captchaFailed retry path
    const createdAccounts = [];
    const mockAccountRepo = {
        listByChannel: () => createdAccounts,
        create: (_ch, x) => { const a = { id: 'acc-loomy-sms-1', ...x }; createdAccounts.push(a); return a; },
        update: (id, x) => ({ id, ...x }),
        getById: (id) => createdAccounts.find((a) => a.id === id) || null,
    };
    const mockProxyRepo = { getById: () => null };
    let savedState = '';
    const mockReqId = 'A'.repeat(43);
    const mockChId = 'B'.repeat(43);
    const mockClaim = 'C'.repeat(43);
    const mockPageTok = 'D'.repeat(43);
    const seenUrls = [];
    let rejectCaptcha = false;

    const mockTransport = {
        requestWithExplicitProxy: async (_mode, _proxy, req) => {
            seenUrls.push(req.url);
            if (req.url.endsWith('/api/auth/desktop/sms-verification')) {
                return { status: 200, headers: {}, data: null, rawText: 'initGeetest4({ captchaId: "6087cc8cc54476ea2a92967c4510dcbe" })' };
            }
            if (req.url.endsWith('/api/auth/desktop/requests')) {
                savedState = req.body.state;
                return { status: 200, headers: {}, data: { success: true, data: { requestId: mockReqId, authorizeUrl: `https://loomy.xunfei.cn/auth/desktop/authorize?request_id=${mockReqId}`, expiresIn: 600 } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/preview')) {
                assert.equal(req.headers.Origin, 'https://loomy.xunfei.cn');
                return { status: 200, headers: { 'set-cookie': ['loomy_desktop_browser=mock-cookie-xyz; Path=/; HttpOnly'] }, data: { success: true, data: { requestId: mockReqId, phase: 'login' } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/sms-challenges')) {
                assert.match(req.headers.Cookie || '', /loomy_desktop_browser=mock-cookie-xyz/);
                assert.equal(req.body.purpose, 'sms_login');
                assert.equal(req.body.agreed, true);
                return { status: 200, headers: {}, data: { success: true, data: { challengeId: mockChId, claimToken: mockClaim, verificationUrl: `/api/auth/desktop/sms-verification#challengeId=${mockChId}&pageToken=${mockPageTok}` } }, rawText: '{}' };
            }
            if (req.url.includes(`/sms-challenges/${mockChId}/verify`)) {
                assert.equal(req.body.pageToken, mockPageTok);
                if (rejectCaptcha) {
                    return { status: 400, headers: {}, data: { success: false, code: 'CAPTCHA_REJECTED', error: '安全验证未通过' }, rawText: '{}' };
                }
                return { status: 200, headers: {}, data: { success: true, data: { status: 'verified' } }, rawText: '{}' };
            }
            if (req.url.includes(`/sms-challenges/${mockChId}/cancel`)) {
                return { status: 200, headers: {}, data: { success: true }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/sms-code')) {
                assert.match(req.headers.Cookie || '', /loomy_desktop_browser=mock-cookie-xyz/);
                assert.equal(req.body.challengeId, mockChId);
                assert.equal(req.body.claimToken, mockClaim);
                return { status: 200, headers: {}, data: { success: true, data: { messageId: 'msg-loomy-999', expiresIn: 60 } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/login')) {
                assert.match(req.headers.Cookie || '', /loomy_desktop_browser=mock-cookie-xyz/);
                assert.equal(req.body.messageId, 'msg-loomy-999');
                assert.equal(req.body.code, '654321');
                return {
                    status: 200,
                    headers: {},
                    data: {
                        success: true,
                        data: {
                            status: 'authenticated',
                            requestId: mockReqId,
                            callbackUrl: `loomy-desktop://auth/callback?code=authcode43charsxxxxxxxxxxxxxxxxxxxxxxxxxxxx&state=${encodeURIComponent(savedState)}&request_id=${mockReqId}`,
                            maskedPhone: '138****8000',
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/auth/desktop/token')) {
                assert.deepEqual(Object.keys(req.body).sort(), ['clientId', 'code', 'codeVerifier', 'redirectUri', 'requestId']);
                return { status: 200, headers: {}, data: { success: true, data: { session: 'loomy-sms-sess-token-xyz', userid: 'uid-sms-888', phone: '13800138000', expiresIn: 86400 } }, rawText: '{}' };
            }
            return { status: 404, headers: {}, data: null, rawText: '' };
        },
    };

    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);
    const capCfg = await mgr.getLoomyCaptchaConfig('direct', null);
    assert.equal(capCfg.captchaId, LOOMY_CAPTCHA_DEFAULT.captchaId);
    assert.equal(capCfg.supplier, 'geetest4');

    // Negative test: rejected Geetest token marks captchaFailed=true, includes actionable hint & cancels challenge
    rejectCaptcha = true;
    await assert.rejects(
        () => mgr.sendLoomySms({
            proxyMode: 'direct',
            proxyId: null,
            phone: '13800138000',
            captcha: { lot_number: 'l1', captcha_output: 'o1', pass_token: 'p1', gen_time: '1796568000' },
        }),
        (err) => err && err.captchaFailed === true && /国内代理/.test(err.message) && /HTTPS/.test(err.message)
    );
    assert.ok(seenUrls.some((u) => u.includes('/cancel')), 'rejected challenge must be cancelled cleanly');

    // Happy path: send SMS -> verify SMS -> PKCE exchange -> account stored
    rejectCaptcha = false;
    const sent = await mgr.sendLoomySms({
        proxyMode: 'direct',
        proxyId: null,
        phone: '13800138000',
        captcha: { lot_number: 'l2', captcha_output: 'o2', pass_token: 'p2', gen_time: '1796568001' },
    });
    assert.equal(sent.phoneMasked, '138****8000');
    assert.match(sent.loginId, /^login-loomy-/);

    const verified = await mgr.verifyLoomySms({ loginId: sent.loginId, code: '654321' });
    assert.equal(verified.session.status, 'completed');
    assert.equal(verified.account.credentials.accessToken, 'loomy-sms-sess-token-xyz');
    assert.equal(verified.account.credentials.userId, 'uid-sms-888');

    // 3. CSP & frontend bundle invariants for native Geetest v4
    const appSrc = fsMod.readFileSync('dist/app.js', 'utf8');
    const webJs = fsMod.readFileSync('dist/web/assets/index-BFEKiyvp.js', 'utf8');
    assert.ok(appSrc.includes('https://*.geetest.com') && appSrc.includes('https://*.geevisit.com'), 'CSP must allow Geetest v4');
    assert.ok(webJs.includes('/api/channels/loomy/login/captcha-config') && webJs.includes('/api/channels/loomy/login/sms/send'), 'frontend must wire Loomy native Geetest SMS flow');
});


test('Loomy 2.0.0 Website Cookie + model-session + Auto-Refresh + Official Headers (2026-12-06d)', async () => {
    const { RemoteLoginManager } = await import('../dist/core/auth/remote-login-manager.js');
    const {
        createLoomyChannel,
        buildLoomyHeaders,
        LOOMY_KERNEL_HEADER,
        mergeLoomySetCookies,
    } = await import('../dist/channels/loomy/index.js');
    const { evaluateAccountRenewal } = await import('../dist/db/repos/account-repo.js');
    const { shouldProactivelyRefreshAccount } = await import('../dist/core/scheduler/channel-scheduler.js');

    // 1. mergeLoomySetCookies handles multiple Set-Cookie headers & Max-Age=0 deletion
    const ck1 = mergeLoomySetCookies({ 'set-cookie': ['loomy_web_session=abc123; Path=/; HttpOnly', 'foo=bar; Path=/'] });
    assert.equal(ck1.hasWebSession, true);
    assert.match(ck1.cookieHeader, /loomy_web_session=abc123/);
    const ck2 = mergeLoomySetCookies({ 'set-cookie': ['foo=; Max-Age=0; Path=/', 'loomy_web_session=rotated999; Path=/'] }, ck1.cookieHeader);
    assert.equal(ck2.cookieHeader, 'loomy_web_session=rotated999');

    // 2. Full Loomy 2.0.0 SMS PKCE flow returning website_cookie (Set-Cookie) -> /workspace/auth/me -> /workspace/auth/model-session -> /desktop/complete
    const createdAccounts = [];
    const fakeRepo = {
        listByChannel: () => createdAccounts,
        create: (_ch, x) => { const a = { id: 'acc-loomy-v2-1', channelId: 'loomy', ...x }; createdAccounts.push(a); return a; },
        update: (_ch, id, patch) => {
            const idx = createdAccounts.findIndex((a) => a.id === id);
            if (idx >= 0) createdAccounts[idx] = { ...createdAccounts[idx], ...patch };
            return createdAccounts[idx];
        },
    };
    let savedState = '';
    const mockReqId = 'req-v2-abcdef123456';
    const completionTok = 'A'.repeat(43);
    const seenUrls = [];
    const coreExpMs = Date.now() + 3600_000;
    const mockTransport = {
        async requestWithExplicitProxy(_mode, _proxy, req) {
            seenUrls.push(req.url);
            if (req.url.endsWith('/api/auth/desktop/requests')) {
                assert.equal(req.headers['X-Loomy-Client'], 'loomy-desktop/2.0.2');
                savedState = req.body.state;
                return { status: 200, headers: {}, data: { success: true, data: { requestId: mockReqId, authorizeUrl: `https://loomy.xunfei.cn/auth/desktop/authorize?request_id=${mockReqId}`, expiresIn: 600 } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/preview')) {
                return { status: 200, headers: { 'set-cookie': ['loomy_desktop_browser=prev-ck; Path=/; HttpOnly'] }, data: { success: true, data: { requestId: mockReqId } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/sms-challenges')) {
                return { status: 200, headers: {}, data: { success: true, data: { challengeId: 'ch-v2', claimToken: 'cl-v2', verificationUrl: '/api/auth/desktop/sms-verification#challengeId=ch-v2&pageToken=pt-v2' } }, rawText: '{}' };
            }
            if (req.url.includes('/sms-challenges/ch-v2/verify')) {
                return { status: 200, headers: {}, data: { success: true, data: { status: 'verified' } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/sms-code')) {
                return { status: 200, headers: {}, data: { success: true, data: { messageId: 'msg-v2-1', expiresIn: 60 } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/login')) {
                return { status: 200, headers: {}, data: { success: true, data: { callbackUrl: `loomy-desktop://auth/callback?code=codev2xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx&state=${encodeURIComponent(savedState)}&request_id=${mockReqId}` } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/auth/desktop/token')) {
                assert.equal(req.headers['X-Loomy-Client'], 'loomy-desktop/2.0.2');
                return {
                    status: 200,
                    headers: { 'set-cookie': ['loomy_web_session=web-sess-v2-secret; Path=/; HttpOnly; Secure'] },
                    data: { success: true, data: { credentialType: 'website_cookie', userId: 'uid-v2-200', phone: '13800138000', completionToken: completionTok } },
                    rawText: '{"success":true,"data":{"credentialType":"website_cookie","userId":"uid-v2-200","phone":"13800138000"}}',
                };
            }
            if (req.url.endsWith('/api/workspace/auth/me')) {
                assert.equal(req.headers['X-Loomy-Client'], 'loomy-desktop/2.0.2');
                assert.match(req.headers.Cookie || '', /loomy_web_session=web-sess-v2-secret/);
                return { status: 200, headers: {}, data: { success: true, data: { userId: 'uid-v2-200', phone: '13800138000' } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/workspace/auth/model-session')) {
                assert.equal(req.headers['X-Loomy-Client'], 'loomy-desktop/2.0.2');
                assert.equal(req.headers.Origin, 'https://loomy.xunfei.cn');
                assert.match(req.headers.Cookie || '', /loomy_web_session=web-sess-v2-secret/);
                return {
                    status: 200,
                    headers: {},
                    data: { success: true, data: { userId: 'uid-v2-200', session: 'core-bearer-v2-initial', baseUrl: 'https://loomyad.xunfei.cn/api/v1', expiresAt: coreExpMs, deviceId: 'dev-official-v2' } },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/auth/desktop/complete')) {
                assert.equal(req.body.completionToken, completionTok);
                return { status: 200, headers: {}, data: { success: true, data: { completed: true } }, rawText: '{}' };
            }
            throw new Error(`Unexpected URL: ${req.url}`);
        },
        async requestJson(_acc, req) {
            if (req.url.endsWith('/api/workspace/auth/model-session')) {
                return {
                    status: 200,
                    headers: { 'set-cookie': ['loomy_web_session=web-sess-v2-rotated; Path=/; HttpOnly'] },
                    data: { success: true, data: { userId: 'uid-v2-200', session: 'core-bearer-v2-refreshed', baseUrl: 'https://loomyad.xunfei.cn/api/v1', expiresAt: Date.now() + 7200_000, deviceId: 'dev-official-v2' } },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/desktop/models')) {
                assert.equal(req.headers['X-Loomy-Client'], 'loomy-desktop/2.0.2');
                assert.equal(req.headers['X-Loomy-Device-ID'], 'dev-official-v2');
                return {
                    status: 200,
                    headers: {},
                    data: {
                        data: [
                            { id: 'spark-x', name: 'Spark X', protocol: 'openai', contextWindow: 131072, outputTokenLimit: 16384, inputTypes: ['text', 'image'], outputTypes: ['text'] },
                            { id: 'loomy-image-gen', name: 'Image Only', outputTypes: ['image'] },
                        ],
                    },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/workspace/auth/points-summary')) {
                return { status: 200, headers: {}, data: { success: true, data: { permanent: 120, daily: 30, dailyCheckIn: { status: 'claimed', amount: 30, businessDate: '2026-12-06', resetsAt: '2026-12-07T00:00:00+08:00' } } }, rawText: '{}' };
            }
            if (req.url.endsWith('/api/workspace/auth/team-identity')) {
                return { status: 200, headers: {}, data: { success: true, data: { currentTeamId: '', teams: [] } }, rawText: '{}' };
            }
            throw new Error(`Unexpected requestJson URL: ${req.url}`);
        },
    };
    const mgr = new RemoteLoginManager(mockTransport, fakeRepo, { getById: () => null });
    const sent = await mgr.sendLoomySms({
        proxyMode: 'direct',
        proxyId: null,
        phone: '13800138000',
        captcha: { lot_number: 'lot-v2', captcha_output: 'out-v2', pass_token: 'pass-v2', gen_time: '1700000000' },
    });
    const verified = await mgr.verifyLoomySms({ loginId: sent.loginId, code: '123456' });
    assert.equal(verified.session.status, 'completed');
    assert.equal(verified.account.credentials.accessToken, 'core-bearer-v2-initial');
    assert.equal(verified.account.credentials.webSessionCookie, 'loomy_web_session=web-sess-v2-secret');
    assert.equal(verified.account.credentials.deviceId, 'dev-official-v2');
    assert.equal(verified.account.name, 'Loomy-138****8000');
    assert.ok(seenUrls.some((u) => u.endsWith('/api/workspace/auth/model-session')));
    assert.ok(seenUrls.some((u) => u.endsWith('/api/auth/desktop/complete')));

    // 3. Renewal evaluation & proactive refresh
    const renewal = evaluateAccountRenewal(verified.account);
    assert.equal(renewal.renewable, true);
    assert.equal(renewal.status, 'renewable');
    assert.equal(renewal.badge, '可续期·Cookie');
    assert.equal(shouldProactivelyRefreshAccount('loomy', verified.account, Date.now()), false);
    assert.equal(shouldProactivelyRefreshAccount('loomy', { ...verified.account, credentials: { ...verified.account.credentials, expiresAt: Date.now() + 60_000 } }, Date.now()), true);

    // 4. Official 1:1 Loomy 2.0.0 Core headers + refreshCredentials + /desktop/models + workspace points-summary
    const chatHdrs = buildLoomyHeaders(verified.account, { isChat: true, stream: true });
    assert.equal(chatHdrs['X-Loomy-Client'], 'loomy-desktop/2.0.2');
    assert.equal(chatHdrs['X-Loomy-Kernel'], LOOMY_KERNEL_HEADER);
    assert.equal(chatHdrs['X-Loomy-Device-ID'], 'dev-official-v2');

    const lmPod = createLoomyChannel(mockTransport);
    const refreshed = await lmPod.refreshCredentials(verified.account);
    assert.equal(refreshed.credentials.accessToken, 'core-bearer-v2-refreshed');
    assert.equal(refreshed.credentials.webSessionCookie, 'loomy_web_session=web-sess-v2-rotated');

    const models = await lmPod.syncModels(verified.account);
    assert.equal(models.length, 1, 'non-text image-only models should be excluded from chat catalog');
    assert.equal(models[0].modelId, 'spark-x');
    assert.equal(models[0].capabilities.vision, true);
    assert.equal(models[0].capabilities.maxInputTokens, 131072);

    const bal = await lmPod.executeActivity('get_balance', verified.account);
    assert.equal(bal.success, true);
    assert.equal(bal.quotaUpdate.remainCredits, 150);
    assert.equal(bal.quotaUpdate.expiringRemain, 30);
    assert.ok(bal.quotaUpdate.nearestExpiryAt > 0, 'daily points must populate nearestExpiryAt for expiry-first routing');
    assert.match(bal.message, /永久积分 120.*每日积分 30/);

    // 5. Loomy daily_checkin + onboarding_tasks + real /desktop/models capabilities.output_modalities filtering
    let checkedIn = false;
    const completedKeys = [];
    const activityPod = createLoomyChannel({
        async requestJson(_acc, req) {
            if (req.url.endsWith('/desktop/models')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        data: [
                            { id: 'spark-x2.6', name: 'Spark X2.6', type: 'chat', protocol: 'openai_chat', context_length: 1048576, max_output_tokens: 131072, capabilities: { reasoning: true, vision: false, function_calling: true, input_modalities: ['text'], output_modalities: ['text'] } },
                            { id: 'doubao-seedream-5.5', name: 'Seedream', type: 'image', capabilities: { input_modalities: ['text', 'image'], output_modalities: ['image'] } },
                            { id: 'seedance-2-5', name: 'Seedance', type: 'video', capabilities: { input_modalities: ['text'], output_modalities: ['video'] } },
                        ],
                    },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/workspace/auth/points-summary')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        success: true,
                        data: {
                            permanent: 1000,
                            daily: checkedIn ? 5000 : 0,
                            dailyCheckIn: { status: checkedIn ? 'claimed' : 'available', amount: 5000, businessDate: '2026-12-07', resetsAt: '2026-12-07T16:00:00.000Z' },
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/workspace/points/daily-check-in')) {
                assert.equal(req.body.businessDate, '2026-12-07');
                checkedIn = true;
                return {
                    status: 200,
                    headers: {},
                    data: { success: true, data: { dailyCheckIn: { status: 'claimed', amount: 5000, businessDate: '2026-12-07', resetsAt: '2026-12-07T16:00:00.000Z' } } },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/workspace/onboarding/tasks')) {
                return {
                    status: 200,
                    headers: {},
                    data: {
                        success: true,
                        data: {
                            tasks: {
                                first_message: true,
                                pick_skill: false,
                                generate_ppt: false,
                                set_schedule: completedKeys.includes('set_schedule'),
                                install_skill: completedKeys.includes('install_skill'),
                                configure_remote: true,
                            },
                            earned: 1500 + completedKeys.length * 1000,
                            total: 6500,
                        },
                    },
                    rawText: '{}',
                };
            }
            if (req.url.endsWith('/api/workspace/onboarding/tasks/complete')) {
                completedKeys.push(req.body.key);
                return { status: 200, headers: {}, data: { success: true, data: { alreadyCompleted: false, balance: 1000 } }, rawText: '{}' };
            }
            throw new Error(`Unexpected activity URL: ${req.url}`);
        },
    });
    const syncedChatModels = await activityPod.syncModels(verified.account);
    assert.deepEqual(syncedChatModels.map((m) => m.modelId), ['spark-x2.6']);
    assert.equal(syncedChatModels[0].capabilities.reasoning, true);
    assert.equal(syncedChatModels[0].capabilities.maxInputTokens, 1048576);

    const chk1 = await activityPod.executeActivity('daily_checkin', verified.account);
    assert.equal(chk1.success, true);
    assert.equal(chk1.alreadyCompleted, false);
    assert.equal(chk1.rewardSummary, '+5000 每日积分');
    assert.equal(chk1.quotaUpdate.remainCredits, 6000);
    assert.equal(chk1.quotaUpdate.expiringRemain, 5000);
    const chk2 = await activityPod.executeActivity('daily_checkin', verified.account);
    assert.equal(chk2.success, true);
    assert.equal(chk2.alreadyCompleted, true);

    const ob1 = await activityPod.executeActivity('onboarding_tasks', verified.account);
    assert.equal(ob1.success, true);
    assert.equal(ob1.alreadyCompleted, false);
    assert.deepEqual(completedKeys, ['set_schedule', 'install_skill']);
    const ob2 = await activityPod.executeActivity('onboarding_tasks', verified.account);
    assert.equal(ob2.success, true);
    assert.equal(ob2.alreadyCompleted, true);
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

test('Disguise Refresh & Universal Model Multiplier Parity (2026-12-07e): zero ZYAPI UA leaks, updated client versions & Loomy/Raccoon/Trae/CodeArts/Qoder/OpenCode credits', async () => {
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const { buildOpenCodeEngineHeaders, OPENCODE_V1_CLIENT_VERSION, OPENCODE_V1_BUN_VERSION, createOpenCodeChannel } = await import('../dist/channels/opencode/index.js');
    const { QODER_COSY_VERSION_CN, QODER_COSY_VERSION_INTL, buildQoderUserAgent, createQoderChannel } = await import('../dist/channels/qoder-shared/core.js');
    const { WB_CN_CHAT_UA, WB_INTL_CHAT_UA, WB_CN_IDE_VERSION } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const { buildCustomApiHeaders } = await import('../dist/channels/custom-api/index.js');
    const { createLoomyChannel } = await import('../dist/channels/loomy/index.js');
    const { createRaccoonChannel } = await import('../dist/channels/raccoon/index.js');
    const { createTraeChannel } = await import('../dist/channels/trae/index.js');
    const { createCodeArtsChannel } = await import('../dist/channels/codearts/index.js');
    const { parseCreditMultiplier } = await import('../dist/db/repos/stats-repo.js');

    // 1. Disguise audit: ZERO ZYAPI/2.0 UA leaks in any channel directory + verified latest client versions
    const chRoot = 'dist/channels';
    for (const d of fsMod.readdirSync(chRoot)) {
        const full = pathMod.join(chRoot, d);
        if (!fsMod.statSync(full).isDirectory()) continue;
        for (const f of fsMod.readdirSync(full).filter((x) => x.endsWith('.js'))) {
            const src = fsMod.readFileSync(pathMod.join(full, f), 'utf8');
            assert.equal(src.includes('ZYAPI/2.0'), false, `ZYAPI/2.0 leak found in ${d}/${f}`);
        }
    }
    const ocEngH = buildOpenCodeEngineHeaders('sk-oc-engine-test', 'openai-chat');
    assert.ok(ocEngH['User-Agent'].startsWith(`opencode/${OPENCODE_V1_CLIENT_VERSION}`) && ocEngH['User-Agent'].includes(`runtime/bun/${OPENCODE_V1_BUN_VERSION}`));
    assert.equal(OPENCODE_V1_CLIENT_VERSION, '2.6.7');
    assert.equal(QODER_COSY_VERSION_CN, '1.2.3');
    assert.equal(QODER_COSY_VERSION_INTL, '1.2.3');
    assert.equal(buildQoderUserAgent('cn'), 'node');
    assert.equal(WB_CN_IDE_VERSION, '5.13.2');
    assert.ok(WB_CN_CHAT_UA.includes('WorkBuddy/5.13.2') && WB_CN_CHAT_UA.includes('CLI/2.185.0'));
    assert.ok(WB_INTL_CHAT_UA.includes('workbuddy-ai/5.12.5') && WB_INTL_CHAT_UA.includes('CLI/2.181.0'));

    const capiOai = buildCustomApiHeaders({ credentials: { apiKey: 'sk-1' } }, 'openai-chat');
    const capiAnt = buildCustomApiHeaders({ credentials: { apiKey: 'sk-1' } }, 'anthropic-messages');
    const capiGem = buildCustomApiHeaders({ credentials: { apiKey: 'AIza1' } }, 'google-gemini');
    assert.ok(capiOai['User-Agent'].startsWith('OpenAI/JS 7.'));
    assert.ok(capiAnt['User-Agent'].startsWith('Anthropic/JS 1.'));
    assert.ok(capiGem['User-Agent'].startsWith('google-genai-sdk/3.'));

    // 2. Loomy syncModels extracts display_multiplier + token_pricing + reasoning_efforts
    const loomyPod = createLoomyChannel({
        async requestJson() {
            return {
                status: 200,
                data: [
                    { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', type: 'chat', protocol: 'openai_chat', context_length: 1048576, max_output_tokens: 384000, display_multiplier: 2, reasoning_efforts: ['none', 'low', 'high'], default_reasoning_effort: 'low', token_pricing: { input_points_per_million_tokens: 500, output_points_per_million_tokens: 2000 }, capabilities: { reasoning: true, vision: true, function_calling: true } },
                    { id: 'Hy4-Flash', name: 'Hy4 Flash', type: 'chat', protocol: 'openai_chat', context_length: 1000000, max_output_tokens: 64000, display_multiplier: 0.5, capabilities: { reasoning: true, vision: true, function_calling: true } },
                ],
                rawText: '',
            };
        },
    });
    const loomyModels = await loomyPod.syncModels({ id: 'lm1', credentials: { sessionToken: 'tok-1' } });
    assert.equal(loomyModels.find((m) => m.modelId === 'DeepSeek-V4.1-Flash')?.capabilities?.credits, 'x2');
    assert.equal(loomyModels.find((m) => m.modelId === 'Hy4-Flash')?.capabilities?.credits, 'x0.5');
    assert.deepEqual(loomyModels.find((m) => m.modelId === 'DeepSeek-V4.1-Flash')?.capabilities?.reasoningEfforts, ['none', 'low', 'high']);

    // 3. Raccoon syncModels extracts billing_effective_multiplier & limited_free
    const racPod = createRaccoonChannel({
        async requestJson() {
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        categories: [{
                            models: [
                                { name: 'sn-sensenova-6-8-flash', visible: true, billing_multiplier: 0.5, billing_effective_multiplier: 0, billing_status: 'limited_free', billing_status_note: '限免至12.30', params: { context_window: 1000000 } },
                                { name: 'sn-deepseek-v4-1-flash-1017', visible: true, billing_multiplier: 0.25, billing_effective_multiplier: 0.25, billing_status: 'normal', params: { context_window: 1000000 } },
                            ],
                        }],
                    },
                },
                rawText: '',
            };
        },
    });
    const racModels = await racPod.syncModels({ id: 'rc1', credentials: { accessToken: 'tok-rc' } });
    assert.equal(racModels.find((m) => m.modelId === 'sn-sensenova-6-8-flash')?.capabilities?.credits, '免费 (限免至12.30)');
    assert.equal(racModels.find((m) => m.modelId === 'sn-deepseek-v4-1-flash-1017')?.capabilities?.credits, 'x0.25');

    // 4. Trae syncModels parses display_contact_config (discount / consumption_rate / activity_free)
    const traePod = createTraeChannel({
        async requestJson() {
            return {
                status: 200,
                data: {
                    config_info_list: [
                        { config_name: 'Doubao-Seed-2.1-Turbo', config_switch: true, display_config: { display_name: 'Seed-2.1-Turbo' }, display_contact_config: JSON.stringify({ activity_discount: { enable: true, data: { current: { consumption_rate: 0.2 } } }, consumption_rate: { enable: true, data: { rate: 0.4 } } }), context_window_tokens: { dev: 256000 } },
                        { config_name: 'deepseek-v4.1-flash', config_switch: true, display_config: { display_name: 'DeepSeek V4.1 Flash' }, display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.12 } } }), context_window_tokens: { dev: 1000000 } },
                    ],
                },
                rawText: '',
            };
        },
    });
    const traeModels = await traePod.syncModels({ id: 'tr1', credentials: { accessToken: 'tok-tr' } });
    assert.equal(traeModels.find((m) => m.modelId === 'Doubao-Seed-2.1-Turbo-solo')?.capabilities?.credits, 'x0.2');
    assert.equal(traeModels.find((m) => m.modelId === 'deepseek-v4.1-flash-solo')?.capabilities?.credits, 'x0.12');

    // 5. Qoder syncModels extracts price_factor & active promotion discount
    const qPod = createQoderChannel({
        async requestJson() {
            return {
                status: 200,
                data: {
                    qcode: [
                        { key: 'qmodel_latest', display_name: 'Qwen4-Max', enable: true, price_factor: 0.4, max_input_tokens: 1000000 },
                        { key: 'qmodel_38max', display_name: 'Qwen3.8-Max', enable: true, price_factor: 0.5, promotion: { active: true, discount_factor: 0.4 }, max_input_tokens: 1000000 },
                    ],
                },
                rawText: '',
            };
        },
    }, 'cn');
    const qModels = await qPod.syncModels({ id: 'qd1', credentials: { accessToken: 'tok-qd' } });
    assert.equal(qModels.find((m) => m.modelId === 'qmodel_latest')?.capabilities?.credits, 'x0.4');
    assert.equal(qModels.find((m) => m.modelId === 'qmodel_38max')?.capabilities?.credits, 'x0.2');

    // 6. CodeArts defaultModels carries BOTH credits and creditRatio, OpenCode Free models carry credits='Free'
    const caPod = createCodeArtsChannel({ async requestJson() { return { status: 200, data: {} }; } });
    assert.ok(caPod.meta.defaultModels.every((m) => !m.capabilities.creditRatio || m.capabilities.credits === m.capabilities.creditRatio));
    const ocPod = createOpenCodeChannel({
        async requestJson() {
            return {
                status: 200,
                data: { data: [{ id: 'deepseek-v4.1-flash-free', type: 'chat', limit: { context: 200000 }, cost: { text: { input: { price: 0 }, output: { price: 0 } } } }] },
                rawText: '',
            };
        },
    });
    const ocModels = await ocPod.syncModels({ id: 'oc1', credentials: { apiKey: 'sk-oc-real-valid-key-123456' } });
    assert.equal(ocModels[0]?.capabilities?.credits, 'Free');

    // 7. parseCreditMultiplier handles 0x / 限免 / 0.7x / x2 cleanly
    assert.equal(parseCreditMultiplier('免费 (限免至12.30)'), 0);
    assert.equal(parseCreditMultiplier('0x'), 0);
    assert.equal(parseCreditMultiplier('0.7x'), 0.7);
    assert.equal(parseCreditMultiplier('x2'), 2);
});

test('Bug Hunt 2026-12-07f: AutoClaw Intl zh-CN task-complete & status=completed, CodeArts live 1M context_window, third-party cache_control.ttl strip', async () => {
    const { createAutoClawChannel } = await import('../dist/channels/autoclaw-shared/core.js');
    const { createCodeArtsChannel } = await import('../dist/channels/codearts/index.js');
    const { sanitizeThirdPartyAnthropicBody } = await import('../dist/core/protocol/canonical.js');

    // 1. AutoClaw Intl checkin sends X-Lang: zh-CN on autoclaw-task-complete (avoids 404 任务不存在),
    //    recognizes status==="completed" in task-list, and claims bonus daily_inspiration_center!
    const seenCalls = [];
    const acIntl = createAutoClawChannel({
        async requestJson(_acc, opts) {
            seenCalls.push({ url: opts.url, lang: opts.headers?.['X-Lang'], body: opts.body });
            if (opts.url.includes('autoclaw-task-complete') && opts.body?.task_id === 'daily_signin') {
                assert.equal(opts.headers['X-Lang'], 'zh-CN', 'autoclaw-task-complete MUST send X-Lang: zh-CN even on intl');
                return { status: 200, data: { code: 0, data: { already_completed: false, success: false, reward_points: 0 } } };
            }
            if (opts.url.includes('autoclaw-task-list')) {
                return { status: 200, data: { data: [{ task_id: 'daily_signin', status: 'completed' }] } };
            }
            if (opts.url.includes('autoclaw-task-complete') && opts.body?.task_id === 'daily_inspiration_center') {
                return { status: 200, data: { code: 0, data: { already_completed: false, success: true, reward_points: 200 } } };
            }
            return { status: 200, data: { code: 0, data: [] } };
        },
    }, 'intl');
    const acRes = await acIntl.executeActivity('checkin', { id: 'ac-i1', credentials: { accessToken: 'tok-ac' } });
    assert.equal(acRes.success, true, acRes.message);
    assert.ok(acRes.message.includes('今日已签到'), `status==="completed" must be recognized as already signed in, got: ${acRes.message}`);
    assert.ok(acRes.message.includes('灵感中心 +200'), `bonus daily_inspiration_center should be reported, got: ${acRes.message}`);

    // 2. CodeArts syncModels reads live item.context_window (1M) & item.max_tokens (65536) instead of falling back to 202K
    const caPod = createCodeArtsChannel({
        async requestJson() {
            return {
                status: 200,
                data: {
                    builtinModels: [
                        { model_id: 'glm-5.3-flash', model_name: 'GLM-5.3-Flash', enable: true, supports_images: true, context_window: 1048576, max_tokens: 65536, credit: [{ ratio_display: '0.08x' }] },
                        { model_id: 'openpangu-2.1-pro', model_name: 'OpenPangu-2.1-Pro', enable: true, supports_images: false, context_window: 524288, max_tokens: 65535, credit: [{ ratio_display: '0.07x' }] },
                    ],
                },
            };
        },
    });
    const caMods = await caPod.syncModels({ id: 'ca-1', credentials: { accessKey: 'AKTEST', secretKey: 'SKTEST' } });
    const g53f = caMods.find((m) => m.modelId === 'glm-5.3-flash');
    assert.equal(g53f?.capabilities?.maxInputTokens, 1048576, 'CodeArts glm-5.3-flash must preserve live 1M context_window');
    assert.equal(g53f?.capabilities?.maxOutputTokens, 65536);
    assert.equal(g53f?.capabilities?.credits, '0.08x');

    // 3. sanitizeThirdPartyAnthropicBody strips BOTH scope AND ttl from cache_control
    const cleaned = sanitizeThirdPartyAnthropicBody({
        model: 'deepseek-flash',
        system: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'global' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '5m' } }] }],
    });
    assert.deepEqual(cleaned.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(cleaned.messages[0].content[0].cache_control, { type: 'ephemeral' });
});

test('Auto-Checkin & Activity Fixes (2026-12-07g): Trae flat JSON, WorkBuddy tier available, AutoClaw bonusPoints, Loomy date regex, proxy timeout retry & CreditsHub route', async () => {
    const fsMod = await import('node:fs');
    const { createTraeChannel } = await import('../dist/channels/trae/index.js');
    const { createWorkBuddyCnChannel } = await import('../dist/channels/workbuddy-cn/index.js');
    const { createAutoClawChannel } = await import('../dist/channels/autoclaw-shared/core.js');
    const { createLoomyChannel } = await import('../dist/channels/loomy/index.js');
    const { isTransientCheckinFailure, isRetryableScheduledFailure, isNonFatalActivityMessage } = await import('../dist/core/scheduler/channel-scheduler.js');
    const { buildApp } = await import('../dist/app.js');

    // 1. Trae flat JSON (no inner .data wrapper): checkin already-done, checkin claim flip, enable:false, usage total & previewActivities
    const traeAcc = { id: 'tr-1', channelId: 'trae', name: 'trae-test', credentials: { accessToken: 'jwt-tr' } };
    let claimCalls = 0;
    const traeAlreadyPod = createTraeChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('checkin_credits/claim')) { claimCalls++; throw new Error('must not call claim when already checked in'); }
            return { status: 200, data: { code: 0, checked_in: true, did_checked_in: true, enable: true, credits: 100 } };
        },
    });
    const stAlreadyPrev = await traeAlreadyPod.previewActivities(traeAcc);
    assert.equal(stAlreadyPrev.checkin?.status, 'completed');
    const resAlready = await traeAlreadyPod.executeActivity('checkin', traeAcc);
    assert.equal(resAlready.success, true);
    assert.equal(resAlready.alreadyCompleted, true);
    assert.equal(claimCalls, 0);

    let statusCall = 0;
    const traeClaimPod = createTraeChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('checkin_credits/status')) {
                statusCall++;
                return statusCall === 1
                    ? { status: 200, data: { code: 0, checked_in: false, did_checked_in: false, enable: true, credits: 100, extra_credits: 100 } }
                    : { status: 200, data: { code: 0, checked_in: true, did_checked_in: true, enable: true, credits: 100, extra_credits: 100 } };
            }
            if (opts.url.includes('checkin_credits/claim')) {
                return { status: 200, data: { code: 0, message: 'success' } };
            }
            if (opts.url.includes('ide_user_ent_usage')) {
                return {
                    status: 200,
                    data: {
                        total_balance: 1700,
                        usage_summary: { consumed_amount: 0, total_amount: 1700 },
                        user_entitlement_pack_list: [
                            { group_name: '每月登录积分', entitlement_base_info: { entitlement_id: 'e1', quota: { credits_limit: 500 }, expire_time: 1999999999 } },
                            { display_desc: '每日签到', entitlement_base_info: { entitlement_id: 'e2', product_extra: { package_extra: { package_name: '签到积分包', quota: { credits_limit: 1200 } } }, expire_time: 1999999999 }, usage: { credits_usage: 0 } },
                        ],
                    },
                };
            }
            return { status: 200, data: {} };
        },
    });
    const resClaim = await traeClaimPod.executeActivity('checkin', traeAcc);
    assert.equal(resClaim.success, true, resClaim.message);
    assert.equal(resClaim.rewardSummary, '+100 点');
    const resUsage = await traeClaimPod.executeActivity('usage', traeAcc);
    assert.equal(resUsage.success, true, resUsage.message);
    assert.equal(resUsage.quotaUpdate?.remainCredits, 1700);
    assert.equal(resUsage.quotaUpdate?.packages?.length, 2);
    assert.equal(resUsage.quotaUpdate?.packages?.[0]?.name, '每月登录积分');

    const traeDisabledPod = createTraeChannel({
        async requestJson() {
            return { status: 200, data: { code: 0, checked_in: false, did_checked_in: false, enable: false } };
        },
    });
    assert.equal((await traeDisabledPod.previewActivities(traeAcc)).checkin?.status, 'ineligible');
    assert.equal((await traeDisabledPod.executeActivity('checkin', traeAcc)).success, false);

    // 2. WorkBuddy CN streak_manager & previewActivities recognize available tiers and claim unlocked lottery draw
    let redeemedTier = null;
    const wbPod = createWorkBuddyCnChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('/activity/growth/heatmap')) {
                return { status: 200, data: { code: 0, data: { cells: [] } } };
            }
            if (opts.url.includes('/activity/growth/streak')) {
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            streak: { days: 7, next_tier: '14d', next_tier_remaining: 7 },
                            makeup_cards: { balance: 1 },
                            redemption_status: {
                                tier_7d_status: 'available',
                                tier_14d_status: 'locked',
                                tier_28d_status: 'locked',
                                tiers: [{ tier: '7d', days: 7, credit: 0, energy: 2, cards: 1, chances: 1 }, { tier: '14d', days: 14 }, { tier: '28d', days: 28 }],
                            },
                        },
                    },
                };
            }
            if (opts.url.includes('/activity/growth/redeem')) {
                redeemedTier = opts.body?.tier;
                return { status: 200, data: { code: 0, data: { redeemed: true } } };
            }
            if (opts.url.includes('/activity/growth/lottery/summary')) {
                return { status: 200, data: { code: 0, data: { chances: redeemedTier ? 1 : 0 } } };
            }
            if (opts.url.includes('/activity/growth/lottery/draw')) {
                return { status: 200, data: { code: 0, data: { credit: 18 } } };
            }
            return { status: 200, data: { code: 0, data: {} } };
        },
    });
    const wbAcc = { id: 'wb-s1', channelId: 'workbuddy-cn', name: 'wb-s1', credentials: { accessToken: 'tok-wb' } };
    const wbPrev = await wbPod.previewActivities(wbAcc);
    assert.equal(wbPrev.streak_manager?.status, 'claimable');
    assert.ok(wbPrev.streak_manager?.label.includes('7d'));
    const wbStreakRes = await wbPod.executeActivity('streak_manager', wbAcc);
    assert.equal(wbStreakRes.success, true, wbStreakRes.message);
    assert.equal(redeemedTier, '7d');
    assert.equal(wbStreakRes.data?.redeemed, 1);
    assert.equal(wbStreakRes.data?.drawn, 1);
    assert.equal(wbStreakRes.rewardSummary, '+18 积分');

    // 3. AutoClaw bonusPoints included in rewardSummary & alreadyCompleted:false when earned
    const acPod = createAutoClawChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('autoclaw-task-complete') && opts.body?.task_id === 'daily_signin') {
                return { status: 200, data: { code: 0, data: { already_completed: true, reward_points: 0 } } };
            }
            if (opts.url.includes('autoclaw-task-complete') && opts.body?.task_id === 'daily_inspiration_center') {
                return { status: 200, data: { code: 0, data: { already_completed: false, success: true, reward_points: 200 } } };
            }
            return { status: 200, data: { code: 0, data: [] } };
        },
    }, 'cn');
    const acBonus = await acPod.executeActivity('checkin', { id: 'ac-b1', credentials: { accessToken: 'tok' } });
    assert.equal(acBonus.success, true);
    assert.equal(acBonus.alreadyCompleted, false);
    assert.equal(acBonus.rewardSummary, '+200 积分');

    // 4. Loomy workspace daily_checkin preserves valid YYYY-MM-DD businessDate (fixed ^d regex)
    const lmPod = createLoomyChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('points-summary')) {
                return { status: 200, headers: {}, data: { success: true, data: { availablePoints: 5000, dailyCheckIn: { status: 'claimed', amount: 5000, businessDate: '2026-12-07' } } } };
            }
            return { status: 200, headers: {}, data: { success: true, data: {} } };
        },
    });
    const lmRes = await lmPod.executeActivity('daily_checkin', { id: 'lm-1', credentials: { webSessionCookie: 'loomy_web_session=abc' } });
    assert.equal(lmRes.success, true);
    assert.ok(lmRes.message.includes('2026-12-07'), lmRes.message);

    // 5. Scheduler transient/retryable matchers cover "Proxy connection timed out" + EHOSTUNREACH while excluding 9074 / FREE_REWARD_REJECTED / ineligible
    assert.equal(isTransientCheckinFailure('绑定代理 [玖云] 出站失败: Proxy connection timed out'), true);
    assert.equal(isTransientCheckinFailure('connect EHOSTUNREACH 1.2.3.4:443'), true);
    assert.equal(isTransientCheckinFailure('领取时触发上游 9074，按防封策略立即止损'), false);
    assert.equal(isTransientCheckinFailure('当前账号暂不满足每日签到领取条件 (FREE_REWARD_REJECTED)'), false);
    assert.equal(isRetryableScheduledFailure('Proxy connection timed out'), true);
    assert.equal(isRetryableScheduledFailure('connect ENETUNREACH'), true);
    assert.equal(isRetryableScheduledFailure('FREE_REWARD_REJECTED'), false);
    assert.equal(isNonFatalActivityMessage('当前账号暂无可领取的签到活动（Free 套餐通常不下发活动）'), true);

    // 6. E2E app check: non-checkin activity retries immediately on proxy timeout + CreditsHubView uses /api/global/run-checkins + 20261207h cache-buster
    let mainGrowthAttempts = 0;
    let mpGrowthAttempts = 0;
    const app = await buildApp({
        dbPath: ':memory:',
        disableScheduler: true,
        transportOverride: {
            async requestJson(_acc, opts) {
                if (opts.url.includes('/v2/activity/growth/tasks')) {
                    if (opts.headers?.['X-Client-Platform'] === 'miniprogram') {
                        mpGrowthAttempts++;
                        return { status: 200, data: { code: 0, data: { tasks: [] } } };
                    }
                    mainGrowthAttempts++;
                    if (mainGrowthAttempts === 1) throw new Error('绑定代理 出站失败: Proxy connection timed out');
                    return { status: 200, data: { code: 0, data: { tasks: [] } } };
                }
                if (opts.url.includes('/billing/meter')) return { status: 200, data: { code: 0, data: { packages: [] } } };
                return { status: 200, data: { code: 0, data: {} } };
            },
        },
    });
    try {
        await app.inject({
            method: 'POST',
            url: '/api/channels/workbuddy-cn/accounts',
            payload: { name: 'wb-retry', enabled: true, credentials: { accessToken: 'tok', uid: 'u1' } },
        });
        const runRes = await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/activities/growth_tasks/run', payload: {} });
        assert.equal(runRes.statusCode, 200);
        assert.equal(runRes.json().results?.[0]?.success, true, runRes.body);
        assert.equal(mainGrowthAttempts, 2, 'non-checkin activity growth_tasks must immediately retry main list once on Proxy connection timed out');
        assert.equal(mpGrowthAttempts, 1, 'growth_tasks proceeds to miniprogram tasks list after retry succeeds');
    } finally {
        await app.close();
    }

    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    const av2Js = fsMod.readFileSync('dist/web/assets/cph-activities-v2.js', 'utf8');
    assert.ok(!proJs.includes('/api/global/checkins/run'), 'broken 404 checkins/run route must be gone');
    assert.ok(proJs.includes('/api/global/run-checkins'), 'CreditsHubView must call /api/global/run-checkins');
    assert.ok(av2Js.includes('FREE_REWARD_REJECTED') && av2Js.includes('暂不可领'), 'ActivitiesTabProV2 must mark ineligible reasons distinctly');
});

test('Deep Error Sweep (2026-12-07h): CreditsHub refresh-quotas route, CodeArts STS v5 caller_identity & AutoClaw previewActivities occurred_at/status', async () => {
    const fsMod = await import('node:fs');
    const { createCodeArtsChannel } = await import('../dist/channels/codearts/index.js');
    const { createAutoClawChannel } = await import('../dist/channels/autoclaw-shared/core.js');

    // 1. Frontend CreditsHubView no longer calls dead /api/global/quotas/sync (404), uses /api/global/refresh-quotas
    const proJs = fsMod.readFileSync('dist/web/assets/cph-pro-views.js', 'utf8');
    const av2Js = fsMod.readFileSync('dist/web/assets/cph-activities-v2.js', 'utf8');
    assert.ok(!proJs.includes('/api/global/quotas/sync'), 'dead 404 /api/global/quotas/sync must be gone');
    assert.ok(proJs.includes('/api/global/refresh-quotas'), 'CreditsHubView syncAllQuotas must call /api/global/refresh-quotas');
    assert.ok(av2Js.includes('todayAlreadySucceeded'), 'cph-activities-v2 must preserve today success over ineligible probe');

    // 2. CodeArts STS v5 caller_identity returns account_id / principal_urn / principal_id -> ok:true
    const caPod = createCodeArtsChannel({
        async requestJson() {
            return {
                status: 200,
                data: {
                    account_id: 'acc_sts_123',
                    principal_urn: 'iam::acc_sts_123:user:hid_demo_user',
                    principal_id: 'pid_456',
                },
            };
        },
    });
    const caRes = await caPod.executeActivity('caller_identity', { id: 'ca-sts', credentials: { accessKey: 'AKTEST', secretKey: 'SKTEST' } });
    assert.equal(caRes.success, true, caRes.message);
    assert.ok(caRes.message.includes('hid_demo_user'), caRes.message);
    assert.equal(caRes.data?.domainId, 'acc_sts_123');

    // 3. AutoClaw previewActivities recognizes occurred_at + metadata.grant_id AND task-list status==="completed"
    const nowBj = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const acPod1 = createAutoClawChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('ledgers_std')) {
                return {
                    status: 200,
                    data: {
                        code: 0,
                        data: {
                            list: [{ amount: 200, description: '每日签到', metadata: { grant_id: `daily:daily_signin:1:${nowBj}` }, occurred_at: `${nowBj}T09:12:56+08:00` }],
                        },
                    },
                };
            }
            return { status: 200, data: { code: 0, data: [] } };
        },
    }, 'cn');
    const prev1 = await acPod1.previewActivities({ id: 'ac-p1', credentials: { accessToken: 'tok' } });
    assert.equal(prev1.checkin?.status, 'completed', JSON.stringify(prev1));

    const acPod2 = createAutoClawChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes('ledgers_std')) return { status: 200, data: { code: 0, data: { list: [] } } };
            if (opts.url.includes('autoclaw-task-list')) {
                assert.equal(opts.headers?.['X-Lang'], 'zh-CN');
                return { status: 200, data: { code: 0, data: [{ task_id: 'daily_signin', status: 'completed' }] } };
            }
            return { status: 200, data: { code: 0, data: [] } };
        },
    }, 'intl');
    const prev2 = await acPod2.previewActivities({ id: 'ac-p2', credentials: { accessToken: 'tok' } });
    assert.equal(prev2.checkin?.status, 'completed', JSON.stringify(prev2));
});

test('In-stream context overflow status, Gemini 400 API_KEY_INVALID key rotation & OpenCode invalid JSON config guard (2026-12-07i)', async () => {
    const fsMod = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const { inferJsonErrorStatus } = await import('../dist/core/protocol/stream-translator.js');
    const { isContextLengthError } = await import('../dist/core/router/context-window.js');
    const { createCustomApiChannel } = await import('../dist/channels/custom-api/index.js');
    const { mutateOpenCodeProxyPool, probeOpenCodeProxyExits } = await import('../dist/channels/opencode/proxy-pool.js');
    const { buildApp } = await import('../dist/app.js');

    // 1. In-stream JSON context overflow infers HTTP 400 -> isContextLengthError triggers failover/learning
    const st1 = inferJsonErrorStatus({ error: { type: 'context_length_exceeded', message: 'This model maximum context length is 300000 tokens' } }, 'This model maximum context length is 300000 tokens');
    assert.equal(st1, 400);
    assert.equal(isContextLengthError(st1, 'maximum context length is 300000 tokens'), true);

    // 2. Custom API HTTP 400 API_KEY_INVALID (e.g. Gemini) classified as token_expired & rotates to healthy key #2
    const capiPod = createCustomApiChannel(null);
    assert.equal(capiPod.classifyUpstreamError(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }), 'token_expired');

    let seenKeys = [];
    const app = await buildApp({
        dbPath: ':memory:',
        disableScheduler: true,
        transportOverride: {
            async requestJson(_acc, opts) {
                const auth = String(opts.headers?.Authorization || opts.headers?.['x-goog-api-key'] || '');
                seenKeys.push(auth);
                if (seenKeys.length === 1) {
                    const errBody = { error: { code: 400, message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } };
                    return { status: 400, headers: {}, data: errBody, rawText: JSON.stringify(errBody) };
                }
                const okBody = { choices: [{ message: { role: 'assistant', content: 'gemini-key2-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
                return { status: 200, headers: {}, data: okBody, rawText: JSON.stringify(okBody) };
            },
            async requestStream(_acc, opts) {
                const auth = String(opts.headers?.Authorization || opts.headers?.['x-goog-api-key'] || '');
                seenKeys.push(auth);
                if (seenKeys.length === 1) {
                    return { status: 400, headers: {}, rawErrorText: JSON.stringify({ error: { code: 400, message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }) };
                }
                const sse = 'data: {"choices":[{"delta":{"content":"gemini-key2-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
                async function* gen() { yield Buffer.from(sse); }
                return { status: 200, headers: {}, stream: gen() };
            },
        },
    });
    try {
        await app.inject({
            method: 'POST',
            url: '/api/channels/custom-api/accounts',
            payload: {
                name: 'capi-gem-pool',
                enabled: true,
                credentials: { apiKey: 'AIza-bad-1,AIza-good-2', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', upstreamProtocol: 'openai-chat', keyStrategy: 'priority' },
            },
        });
        const chatRes = await app.inject({
            method: 'POST',
            url: '/custom-api/v1/chat/completions',
            payload: { model: 'gemini-2.5-flash', stream: false, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(chatRes.statusCode, 200, chatRes.body);
        assert.equal(chatRes.json().choices?.[0]?.message?.content, 'gemini-key2-ok');
        assert.equal(seenKeys.length, 2);
    } finally {
        await app.close();
    }

    // 3. OpenCode proxy-pool malformed config.json yields contextual error instead of raw SyntaxError
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'oc-bad-cfg-'));
    const badCfg = pathMod.join(tmpDir, 'config.json');
    fsMod.writeFileSync(badCfg, '{ bad json');
    try {
        await assert.rejects(() => mutateOpenCodeProxyPool('sync-global', {}, [], { configPath: badCfg }), /读取 opencode2api 配置文件失败/);
        await assert.rejects(() => probeOpenCodeProxyExits(null, {}, [], { configPath: badCfg }), /读取 opencode2api 配置文件失败/);
    } finally {
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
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
                // Trigger 406 content_blocked on autoclaw to verify Path C degraded retry uses bound proxy.
                if (acc.id.includes('::key:') && opts.headers?.Authorization === 'Bearer sk-key-proxy-one') {
                    const errBody = { error: { code: 'invalid_api_key', message: 'Invalid API key' } };
                    return { status: 401, headers: {}, data: errBody, rawText: JSON.stringify(errBody) };
                }
                if (String(opts.url || '').includes('autoclaw') && pathCCalls.filter((c) => c.channelUrl.includes('autoclaw')).length === 1) {
                    return { status: 406, headers: {}, data: { message: 'content blocked' }, rawText: '{"message":"content blocked"}' };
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

        // 2b. Path C in-attempt content_blocked (406) on autoclaw preserves bound proxy via getEffTransportAccount
        const acAccRes = await app.inject({
            method: 'POST',
            url: '/api/channels/autoclaw-cn/accounts',
            payload: {
                name: 'ac-406-retry',
                enabled: true,
                proxyMode: 'bound',
                proxyId: pxId2,
                credentials: { token: 'dummy-ac-tok', openid: 'oid-1' },
            },
        });
        assert.equal(acAccRes.statusCode, 200, acAccRes.body);
        const acCallsBefore = pathCCalls.length;
        const acRes = await app.inject({
            method: 'POST',
            url: '/autoclaw-cn/v1/chat/completions',
            payload: { model: 'glm-5', stream: false, messages: [{ role: 'user', content: 'hi' }] },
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

test('All channel & browser disguises upgraded to latest verified client versions (2026-12-07k)', async () => {
    const { WB_CN_IDE_VERSION, WB_INTL_IDE_VERSION, WB_CN_CHAT_UA, WB_INTL_CHAT_UA, WB_GROWTH_CLI_UA, WB_WEB_UA } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const { AUTOCLAW_CN_VERSION, AUTOCLAW_INTL_VERSION, getAutoClawVersion, buildAutoClawChatHeaders, buildAutoClawSignedHeaders } = await import('../dist/channels/autoclaw-shared/core.js');
    const { RACCOON_CLIENT_VERSION, RACCOON_DESKTOP_UA } = await import('../dist/channels/raccoon/index.js');
    const { CODEARTS_PLUGIN_VERSION, CODEARTS_VSCODE_VERSION } = await import('../dist/channels/codearts/index.js');
    const { MODELSCOPE_SDK_UA, MODELSCOPE_WEB_UA } = await import('../dist/channels/modelscope-shared/core.js');
    const { TRAE_IDE_VERSION, TRAE_IDE_VERSION_CODE, TRAE_CLIENT_UA, buildTraeUgHeaders } = await import('../dist/channels/trae/index.js');
    const { OPENCODE_V1_CLIENT_VERSION, OPENCODE_V1_BUN_VERSION, openCodeV1ModelUserAgent } = await import('../dist/channels/opencode/index.js');
    const { ZCODE_APP_VERSION, ZCODE_AI_SDK_UA_SUFFIX } = await import('../dist/channels/zcode-shared/disguise.js');
    const { LOOMY_APP_VERSION, LOOMY_KERNEL_VERSION, buildLoomyDesktopUserAgent } = await import('../dist/channels/loomy/index.js');
    const { QODER_COSY_VERSION_CN, QODER_COSY_VERSION_INTL } = await import('../dist/channels/qoder-shared/core.js');
    const { buildCustomApiHeaders } = await import('../dist/channels/custom-api/index.js');
    const { buildBrowserEmulationProfile } = await import('../dist/core/auth/remote-browser-session.js');

    assert.equal(WB_CN_IDE_VERSION, '5.13.2');
    assert.equal(WB_INTL_IDE_VERSION, '5.12.5');
    assert.equal(WB_CN_CHAT_UA, 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0');
    assert.equal(WB_INTL_CHAT_UA, 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0');
    assert.equal(WB_GROWTH_CLI_UA, 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0');
    assert.ok(WB_WEB_UA.includes('Chrome/159.0.8154.112'));

    assert.equal(AUTOCLAW_CN_VERSION, '2.9.0');
    assert.equal(AUTOCLAW_INTL_VERSION, '2.9.1');
    assert.equal(getAutoClawVersion('cn'), '2.9.0');
    assert.equal(getAutoClawVersion('intl'), '2.9.1');
    const acCnH = buildAutoClawChatHeaders('tok', 'zai_auto', undefined, 'cn');
    const acIntlH = buildAutoClawSignedHeaders('tok', 'intl');
    assert.equal(acCnH['X-Version'], '2.9.0');
    assert.ok(acCnH['User-Agent'].includes('AutoClaw/2.9.0') && acCnH['User-Agent'].includes('Chrome/152.0.7977.130') && acCnH['User-Agent'].includes('Electron/44.7.0'));
    assert.equal(acIntlH['X-Version'], '2.9.1');
    assert.ok(acIntlH['User-Agent'].includes('AutoClaw/2.9.1') && acIntlH['User-Agent'].includes('Chrome/152.0.7977.130') && acIntlH['User-Agent'].includes('Electron/44.7.0'));

    assert.equal(RACCOON_CLIENT_VERSION, '1.3.6');
    assert.ok(RACCOON_DESKTOP_UA.includes('商汤小浣熊/1.3.6') && RACCOON_DESKTOP_UA.includes('Electron/41.0.1'));

    assert.equal(CODEARTS_PLUGIN_VERSION, '26.11.400');
    assert.equal(CODEARTS_VSCODE_VERSION, '1.109.5');

    assert.equal(MODELSCOPE_SDK_UA, 'OpenAI/JS 7.81.0');
    assert.ok(MODELSCOPE_WEB_UA.includes('Chrome/159.0.8154.112'));

    assert.equal(TRAE_IDE_VERSION, '3.6.38');
    assert.equal(TRAE_IDE_VERSION_CODE, '20261117');
    assert.equal(TRAE_CLIENT_UA, 'Trae/3.6.38');
    assert.ok(buildTraeUgHeaders('tok')['User-Agent'].includes('Trae/3.6.38') && buildTraeUgHeaders('tok')['User-Agent'].includes('Electron/45.6.1'));

    assert.equal(OPENCODE_V1_CLIENT_VERSION, '2.6.7');
    assert.equal(OPENCODE_V1_BUN_VERSION, '1.4.4');
    assert.equal(openCodeV1ModelUserAgent('anthropic-messages'), 'opencode/2.6.7 ai-sdk/provider-utils/5.0.98 runtime/bun/1.4.4');

    assert.equal(ZCODE_APP_VERSION, '4.2.1');
    assert.equal(ZCODE_AI_SDK_UA_SUFFIX, 'ai-sdk/anthropic/3.0.81 ai-sdk/provider-utils/4.0.39 runtime/node.js/24');

    assert.equal(LOOMY_APP_VERSION, '2.0.2');
    assert.equal(LOOMY_KERNEL_VERSION, '1.4.0');
    assert.ok(buildLoomyDesktopUserAgent().includes('Loomy/2.0.2') && buildLoomyDesktopUserAgent().includes('Electron/40.8.2'));

    assert.equal(QODER_COSY_VERSION_CN, '1.2.3');
    assert.equal(QODER_COSY_VERSION_INTL, '1.2.3');

    assert.equal(buildCustomApiHeaders({ credentials: { apiKey: 'AIza1' } }, 'google-gemini')['User-Agent'], 'google-genai-sdk/3.7.0 gl-node/24.22.1');

    const bp = buildBrowserEmulationProfile('zh-CN');
    assert.ok(bp.userAgent.includes('Chrome/159.0.0.0'));
    assert.equal(bp.userAgentMetadata.fullVersion, '159.0.8154.112');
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
    const { getAutoClawVersion } = await import('../dist/channels/autoclaw-shared/core.js');
    const { getRaccoonClientVersion } = await import('../dist/channels/raccoon/index.js');
    const { getCodeArtsVersion } = await import('../dist/channels/codearts/index.js');
    const { getModelScopeSdkUa } = await import('../dist/channels/modelscope-shared/core.js');
    const { getQoderCosyVersion } = await import('../dist/channels/qoder-shared/core.js');
    const { openCodeV1ModelUserAgent } = await import('../dist/channels/opencode/index.js');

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
            if (url.includes('autoglm.aminer.cn')) return { ok: true, text: async () => 'version: 2.9.5\n' };
            if (url.includes('xiaohuanxiong.com')) return { ok: false, status: 307, headers: { get: () => 'https://cdn.example/RaccoonWork-1.3.6-win.exe' } };
            if (url.includes('marketplace.visualstudio.com')) return { ok: true, json: async () => ({ results: [{ extensions: [{ versions: [{ version: '26.12.500' }] }] }] }) };
            if (url.includes('pypi.org')) return { ok: true, json: async () => ({ info: { version: '1.41.0' } }) };
            if (url.includes('qodercli')) return { ok: true, json: async () => ({ version: '1.3.0' }) };
            if (url.includes('anomalyco/opencode')) return { ok: false, status: 302, headers: { get: () => 'https://github.com/anomalyco/opencode/releases/tag/v2.7.0' } };
            throw new Error('unused');
        };
        const syncRes = await refreshAllClientVersions({
            force: true,
            keys: ['workbuddyCn', 'autoclawCn', 'raccoon', 'codearts', 'modelscopeSdk', 'qoder', 'opencode'],
            fetcher: mockFetcher,
        });
        assert.equal(syncRes.okCount, 7);
        assert.equal(getWorkBuddyIdeVersion('cn'), '5.14.0');
        assert.ok(getWorkBuddyChatUa('cn').startsWith('WorkBuddy/5.14.0 '));
        assert.equal(getAutoClawVersion('cn'), '2.9.5');
        assert.equal(getRaccoonClientVersion(), '1.3.6');
        assert.equal(getCodeArtsVersion(), '26.12.500');
        assert.equal(getClientVersionSnapshot().clients.modelscopeSdk.activeVersion, '1.41.0');
        assert.equal(getModelScopeSdkUa(), 'OpenAI/JS 7.81.0');
        assert.equal(getQoderCosyVersion('cn'), '1.3.0');
        assert.ok(openCodeV1ModelUserAgent('anthropic-messages').startsWith('opencode/2.7.0 '));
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
        assert.equal(rVers.json().clients.zcode.defaultVersion, '4.2.1');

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
    assert.ok(av2Js.includes('solveZCodeCaptchaAction') && av2Js.includes('pendingClaims') && av2Js.includes('autoClaim'));

    const ciPath = path.join(root, '.github/workflows/ci.yml');
    assert.equal(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
    const ciYml = fs.readFileSync(ciPath, 'utf8');
    assert.ok(ciYml.includes('node --test scripts/smoke-test.mjs'));
});


test("2026-12-08a: OfficeAce, StepCode & Kimi Work pods — disguise, signing, schema sanitize, quota, checkin & version-sync", async () => {
    const {
        createOfficeAceChannel,
        signOfficeAceV11Headers,
        buildOfficeAceAuthorizeUrl,
        parseOfficeAceSubscription,
        classifyOfficeAceUpstreamError,
        resolveOfficeAceMaasBase,
        OFFICEACE_UNAVAILABLE_MODEL_IDS,
    } = await import("../dist/channels/officeace/index.js");
    const {
        createStepCodeChannel,
        buildStepCodeClientHeaders,
        parseStepCodePlanUsage,
        parseStepCodeCampaignGrants,
        classifyStepCodeUpstreamError,
    } = await import("../dist/channels/stepcode/index.js");
    const {
        createKimiWorkChannel,
        parseKimiWorkSessionInput,
        sanitizeMoonshotToolsBody,
        classifyKimiWorkUpstreamError,
        parseKimiWorkConfigModels,
        KIMI_SPEED_HEADER,
    } = await import("../dist/channels/kimi-work/index.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { refreshAllClientVersions, resetDynamicClientVersions, getDynamicClientVersion } = await import("../dist/core/disguise/version-sync.js");

    // 1. OfficeAce signing, authorize URL, Basic auth disguise & subscription parsing
    const v11 = signOfficeAceV11Headers({
        method: "POST",
        url: "https://officeace.cn-southwest-2.huaweicloud-agentarts.com/v1/subscription/bonus/claim",
        accessKey: "AKTEST123",
        secretKey: "SKTEST456",
        securityToken: "STSTOKEN789",
        projectId: "proj-sw2",
        body: "",
        dateStamp: "20261208T020000Z",
    });
    assert.ok(v11.Authorization.startsWith("V11-HMAC-SHA256 Credential=AKTEST123/20261208/cn-southwest-2/apic, SignedHeaders="));
    assert.equal(v11["x-subscription-type"], "v2");
    assert.equal(v11["X-Security-Token"], "STSTOKEN789");
    assert.equal(v11["X-Project-ID"], "proj-sw2");
    assert.match(v11["User-Agent"], /Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
    assert.ok(!/node|undici|zyapi|magpie/i.test(v11["User-Agent"]));

    const authUrl = buildOfficeAceAuthorizeUrl({ state: "a".repeat(32), codeChallenge: "chal123" });
    assert.ok(authUrl.startsWith("https://auth.huaweicloud.com/authui/login.html?service="));
    assert.ok(decodeURIComponent(authUrl).includes("client_id=pdp5_for_agentarts"));
    assert.ok(decodeURIComponent(authUrl).includes("code_challenge_method=SHA-256"));

    assert.equal(resolveOfficeAceMaasBase({ maasBaseUrl: "officeace.cn-southwest-2.huaweicloud-agentarts.com/" }), "https://officeace.cn-southwest-2.huaweicloud-agentarts.com");
    assert.equal(resolveOfficeAceMaasBase({}), "https://api.modelarts-maas.com");

    const mockOaTransport = {
        async requestJson(_acc, opts) {
            if (opts.url.endsWith("/v2/models")) {
                return {
                    status: 200,
                    data: { data: [{ id: "deepseek-v4.1" }, { id: "glm-5.3" }, { id: "deepseek-v4.1-flash-1017" }, { id: "unlisted-draft" }] },
                    rawText: "",
                };
            }
            if (opts.url.endsWith("/v1/model-token-rates")) {
                return { status: 200, data: { models: [{ model_name: "deepseek-v4.1\n", cost_coefficient: 0.5 }, { model_name: "glm-5.3", cost_coefficient: 1 }] }, rawText: "" };
            }
            if (opts.url.endsWith("/v1/subscription/bonus/claim")) {
                return { status: 200, data: { bonus_skus: [{ activity_name: "每日签到", points: 50 }] }, rawText: "" };
            }
            return { status: 200, data: {}, rawText: "" };
        },
    };
    const oaPod = createOfficeAceChannel(mockOaTransport);
    const oaAcc = {
        id: "oa-1",
        channelId: "officeace",
        credentials: {
            accessKey: "AK1",
            secretKey: "SK1",
            securityToken: "STS1",
            refreshToken: "RT1",
            dpopPrivateKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
            modelAppKey: "appK",
            modelAppSecret: "appS",
            maasBaseUrl: "modelgw-1.officeace.cn-southwest-2.huaweicloud-agentarts.com",
        },
    };
    const oaPrep = oaPod.prepareChatRequest(oaAcc, { model: "officeace/deepseek-v4.1", stream: true, body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(oaPrep.url, "https://modelgw-1.officeace.cn-southwest-2.huaweicloud-agentarts.com/v2/chat/completions");
    assert.equal(oaPrep.headers.Authorization, "Basic " + Buffer.from("appK:appS").toString("base64"));
    assert.equal(oaPrep.body.model, "deepseek-v4.1");
    assert.equal(oaPrep.upstreamProtocol, "openai-chat");

    const oaModels = await oaPod.syncModels(oaAcc);
    assert.deepEqual(oaModels.map((m) => m.modelId), ["deepseek-v4.1", "glm-5.3"]);
    assert.ok(oaModels[0].displayName.includes("x0.5"));
    assert.ok(!oaModels.some((m) => OFFICEACE_UNAVAILABLE_MODEL_IDS.has(m.modelId)));

    const oaCheckin = await oaPod.executeActivity("daily_checkin", oaAcc);
    assert.equal(oaCheckin.success, true);
    assert.equal(oaCheckin.rewardSummary, "+50 积分");

    const nowMs = Date.parse("2026-12-08T04:00:00Z");
    const subParsed = parseOfficeAceSubscription({
        skus: [
            { sku_code: "officeace.personal.package.trial", sku_name: "个人体验版", quotas: [{ sku_attr_code: "officeace_points", sku_value: 500, current_value: 100, expired_time: "2027-01-01T00:00:00Z" }] },
            { sku_code: "old.pkg", sku_name: "已过期包", quotas: [{ sku_attr_code: "officeace_points", sku_value: 200, current_value: 0, expired_time: "2026-12-01T00:00:00Z" }] },
        ],
        bonus_skus: [
            { activity_name: "每日签到", points: 50, current_value: 10, expired_time: "2026-12-09T00:00:00Z" },
        ],
    }, nowMs);
    assert.equal(subParsed.remain, 440);
    assert.equal(subParsed.expiringRemain, 40);
    assert.equal(subParsed.nearestExpiryAt, Date.parse("2026-12-09T00:00:00Z"));
    assert.equal(subParsed.trialActive, true);
    assert.equal(classifyOfficeAceUpstreamError(400, "{\"error_code\":\"APIG.1009\"}"), "token_expired");
    assert.equal(classifyOfficeAceUpstreamError(404, "{\"code\":\"ModelArts.81009\"}"), "fatal");
    assert.equal(evaluateAccountRenewal(oaAcc).badge, "可续期·DPoP");

    // 2. StepCode disguise, usage & campaign grants
    const scHeaders = buildStepCodeClientHeaders();
    assert.equal(scHeaders["x-step-client"], "stepcode-desktop");
    assert.match(scHeaders["User-Agent"], /^StepCode\/\d+\.\d+\.\d+/);
    const scPod = createStepCodeChannel({
        async requestJson(_acc, opts) {
            if (opts.url.endsWith("/models")) {
                return { status: 200, data: { data: [{ id: "step-3.5-flash", model_type: "大语言模型" }, { id: "step-tts-mini", model_type: "语音模型" }] }, rawText: "" };
            }
            return { status: 200, data: {}, rawText: "" };
        },
    });
    const scAcc = { id: "sc-1", channelId: "stepcode", credentials: { apiKey: "sk-step-demo", profile: "step_plan_oversea" } };
    const scPrep = scPod.prepareChatRequest(scAcc, { model: "stepcode/step-5", stream: true, body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(scPrep.url, "https://api.stepfun.ai/step_plan/v1/chat/completions");
    assert.equal(scPrep.headers["x-step-client"], "stepcode-desktop");
    assert.equal(scPrep.body.model, "step-5");
    const scModels = await scPod.syncModels(scAcc);
    assert.ok(scModels.some((m) => m.modelId === "step-5") && !scModels.some((m) => m.modelId === "step-tts-mini"));
    const scUsage = parseStepCodePlanUsage({
        plan: { name: "Step Plan Pro" },
        quota: {
            allowed: true,
            windows: [{ name: "five_hour", used_percent: 25, resets_at_ms: 1796800000000 }],
            credit_buckets: [{ total: 1000, remaining: 650, expires_at_ms: 1797000000000 }],
        },
    });
    assert.equal(scUsage.remain, 650);
    assert.equal(scUsage.windows[0].usedPercent, 25);
    const scCamp = parseStepCodeCampaignGrants({ total: { credit_total: 300, credit_residual: 120 }, grants: [{ usable_now: true, credit_residual: 120, expire_at: 1797000000 }] });
    assert.equal(scCamp.remain, 120);
    assert.equal(classifyStepCodeUpstreamError(403, "{\"error\":{\"message\":\"no_active_subscription\"}}"), "quota_limited");

    // 3. Kimi Work disguise, config.json parser, Moonshot schema sanitizer, fast header & 403 quota remap
    const parsedKw = parseKimiWorkSessionInput(JSON.stringify({
        credentials: {
            kimiCode: { apiKey: "sk-kimi-work-123" },
            kimiWeb: { accessToken: "web-jwt", refreshToken: "web-rt", userId: "u-9988" },
        },
    }));
    assert.equal(parsedKw.credentials.workToken, "sk-kimi-work-123");
    assert.equal(parsedKw.credentials.webRefreshToken, "web-rt");
    assert.equal(parsedKw.userId, "u-9988");

    const sanitizedBody = sanitizeMoonshotToolsBody({
        model: "k3d1-agent",
        tools: [{
            type: "function",
            function: {
                name: "run_cmd",
                parameters: {
                    type: "object",
                    $defs: { s0: { type: "number" } },
                    properties: {
                        count: { type: "integer", $ref: "#/$defs/s0", minimum: 1 },
                        mode: { enum: ["fast", "safe", null] },
                        unionVal: { type: "string", anyOf: [{ type: "string" }, { type: "null" }] },
                    },
                },
            },
        }],
    });
    const props = sanitizedBody.tools[0].function.parameters.properties;
    assert.ok(!("$ref" in props.count) && props.count.type === "integer" && props.count.minimum === 1);
    assert.deepEqual(props.mode.type, ["string", "null"]);
    assert.ok(!("type" in props.unionVal));

    const kwPod = createKimiWorkChannel({ async requestJson() { return { status: 200, data: {}, rawText: "" }; } });
    const kwPrep = kwPod.prepareChatRequest({ id: "kw-1", channelId: "kimi-work", credentials: parsedKw.credentials }, {
        model: "kimi-work/k3d1-agent-fast",
        stream: true,
        body: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(kwPrep.url, "https://agent-gw.kimi.com/coding/v1/chat/completions");
    assert.equal(kwPrep.body.model, "k3d1-agent");
    assert.equal(kwPrep.headers[KIMI_SPEED_HEADER], "fast");
    assert.match(kwPrep.headers["User-Agent"], /^kimi-code-cli\//);
    assert.equal(kwPrep.headers["X-Msh-Platform"], "kimi-code-cli");
    assert.equal(classifyKimiWorkUpstreamError(403, "You have reached your usage limit for this billing cycle"), "quota_limited");
    const kwMenu = parseKimiWorkConfigModels({
        models: [{ requestParams: { modelId: "k3d1-agent" }, display: { displayName: "K3.1 Pro" }, speedOptions: [{ speedValue: "fast", available: true }] }],
    });
    assert.deepEqual(kwMenu.map((m) => m.modelId), ["k3d1-agent", "k3d1-agent-fast"]);

    // 4. version-sync Doubao live _ROUTER_DATA probe
    resetDynamicClientVersions();
    const syncRes = await refreshAllClientVersions({
        force: true,
        keys: ["doubao"],
        fetcher: async () => ({
            ok: true,
            status: 200,
            async text() { return "<html><script>window._ROUTER_DATA = {\"loaderData\":{\"chat_layout\":{\"chat_layout\":{\"aid\":497858,\"pc_version\":\"3.52.0\"}}}};</script></html>"; },
        }),
    });
    assert.equal(syncRes.okCount, 1);
    assert.equal(getDynamicClientVersion("doubao"), "3.52.0");
    resetDynamicClientVersions();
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
        for (const cid of ["officeace", "doubao", "doubao-work", "stepcode", "kimi-work"]) {
            assert.ok(chIds.includes(cid), "missing channel " + cid);
        }
        const createdOa = await app.inject({ method: "POST", url: "/api/channels/officeace/accounts", payload: { name: "oa-test", proxyMode: "direct", credentials: { modelAppKey: "k1", modelAppSecret: "s1" } } });
        assert.equal(createdOa.statusCode, 200);
        const createdDb = await app.inject({ method: "POST", url: "/api/channels/doubao/accounts", payload: { name: "db-test", proxyMode: "direct", credentials: { cookieHeader: "sessionid=test_sid_123" } } });
        assert.equal(createdDb.statusCode, 200);
        const createdDbw = await app.inject({ method: "POST", url: "/api/channels/doubao-work/accounts", payload: { name: "dbw-test", proxyMode: "direct", credentials: { cookieHeader: "sessionid=test_work_sid", deviceId: "7612345678901234" } } });
        assert.equal(createdDbw.statusCode, 200);
        const createdSc = await app.inject({ method: "POST", url: "/api/channels/stepcode/accounts", payload: { name: "sc-test", proxyMode: "direct", credentials: { apiKey: "sk-step-unit-1", profile: "step_plan" } } });
        assert.equal(createdSc.statusCode, 200);
        const createdKw = await app.inject({ method: "POST", url: "/api/channels/kimi-work/accounts", payload: { name: "kw-test", proxyMode: "direct", credentials: { workToken: "sk-kimi-unit-1" } } });
        assert.equal(createdKw.statusCode, 200);
    } finally {
        await app.close();
    }

    // Frontend parity check
    const html = fs.readFileSync(new URL("../dist/web/index.html", import.meta.url), "utf8");
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(html.includes(`?v=${APP_PKG_VERSION}`) && mainJs.includes(APP_PKG_VERSION));
    for (const marker of ["officeace:{icon:\"果\"", "doubao:{icon:\"豆\"", "\"doubao-work\":{icon:\"豆工\"", "stepcode:{icon:\"SC\"", "\"kimi-work\":{icon:\"KM\"", "x.value.qrDataUrl", "Dt.mode===\"qr\""]) {
        assert.ok(mainJs.includes(marker), "UI missing " + marker);
    }
});


test("2026-12-08b: Deep Audit Fixes — requestJson/body contract, executeActivity(activityId, account), refreshCredentials, Host strip, PATCH norm, secret redaction & O6 QR UI", async () => {
    const { createOfficeAceChannel, signOfficeAceV11Headers, exchangeOfficeAceAuthCode } = await import("../dist/channels/officeace/index.js");
    const { createDoubaoChannel } = await import("../dist/channels/doubao/index.js");
    const { createDoubaoWorkChannel } = await import("../dist/channels/doubao-work/index.js");
    const { createStepCodeChannel } = await import("../dist/channels/stepcode/index.js");
    const { createKimiWorkChannel } = await import("../dist/channels/kimi-work/index.js");
    const { generateCodeArtsDpopKeyPair } = await import("../dist/channels/codearts/signer.js");
    const { AccountTransport } = await import("../dist/core/egress/account-transport.js");

    // 1. AccountTransport real API contract check (no pod may call nonexistent transport.request())
    const realTransport = new AccountTransport({ resolveProxy: () => null });
    assert.equal(typeof realTransport.requestJson, "function");
    assert.equal(typeof realTransport.requestStream, "function");
    assert.equal(typeof realTransport.request, "undefined");

    for (const rel of [
        "../dist/channels/officeace/index.js",
        "../dist/channels/doubao-shared/index.js",
        "../dist/channels/doubao/index.js",
        "../dist/channels/doubao-work/index.js",
        "../dist/channels/stepcode/index.js",
        "../dist/channels/kimi-work/index.js",
    ]) {
        const src = fs.readFileSync(new URL(rel, import.meta.url), "utf8");
        assert.ok(!src.includes("transport.request("), rel + " must use transport.requestJson(");
        assert.ok(!src.includes("rawBody:"), rel + " must use body: instead of rawBody:");
        assert.ok(!src.includes("executeActivity(account"), rel + " must use executeActivity(activityId, account)");
    }

    // 2. OfficeAce V11 outbound headers strip Host while keeping Host in SignedHeaders
    const v11 = signOfficeAceV11Headers({
        method: "GET",
        url: "https://officeace.cn-southwest-2.huaweicloud-agentarts.com/v1/subscription",
        accessKey: "AK",
        secretKey: "SK",
        securityToken: "STS",
        dateStamp: "20261208T030000Z",
    });
    assert.equal(v11.Host, undefined);
    assert.ok(v11.Authorization.includes("host;"));

    // 3. OfficeAce exchangeOfficeAceAuthCode sends body (not rawBody!) & refreshCredentials returns { credentials, expiresAt }
    const dpop = generateCodeArtsDpopKeyPair();
    let capturedExchangeBody = "";
    const exchanged = await exchangeOfficeAceAuthCode(async (opts) => {
        capturedExchangeBody = String(opts.body || "");
        return {
            status: 200,
            data: {
                credentials: { access_key_id: "AK2", secret_access_key: "SK2", security_token: "STS2", project_id: "p2", expiration: "2026-12-08T06:00:00Z" },
                refresh_token: "RT2",
            },
            rawText: "",
        };
    }, { code: "code1", codeVerifier: "ver1", dpopPrivateKeyJwk: dpop.privateKeyJwk, dpopPublicKeyJwk: dpop.publicKeyJwk });
    assert.ok(capturedExchangeBody.includes("grant_type=authorization_code") && capturedExchangeBody.includes("code=code1"));
    assert.equal(exchanged.accessKey, "AK2");

    const oaPod = createOfficeAceChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes("/v1/oauth2/tokens")) {
                assert.ok(String(opts.body || "").includes("grant_type=refresh_token"));
                return {
                    status: 200,
                    data: {
                        credentials: { access_key_id: "AK_NEW", secret_access_key: "SK_NEW", security_token: "STS_NEW", expiration: "2026-12-08T08:00:00Z" },
                        refresh_token: "RT_NEW",
                    },
                    rawText: "",
                };
            }
            if (opts.url.includes("/v1/claw/client-permission-validate")) {
                assert.equal(opts.headers.host, undefined);
                assert.equal(opts.headers.Host, undefined);
                return {
                    status: 200,
                    data: { account_id: "acc99", subscription: { model_info: { model_auth_info: { model_app_key: "mk2", model_app_secret: "ms2" }, model_api_url_base: "modelgw.officeace.test" } } },
                    rawText: "",
                };
            }
            return { status: 200, data: {}, rawText: "" };
        },
    });
    const oaRefreshed = await oaPod.refreshCredentials({ id: "oa-r", channelId: "officeace", credentials: exchanged });
    assert.ok(oaRefreshed && oaRefreshed.credentials);
    assert.equal(oaRefreshed.credentials.accessKey, "AK_NEW");
    assert.equal(oaRefreshed.credentials.modelAppKey, "mk2");
    assert.ok(oaRefreshed.expiresAt > 0);
    // Non-refreshable account returns null (not { ok: false })
    assert.equal(await oaPod.refreshCredentials({ id: "oa-b", channelId: "officeace", credentials: { modelAppKey: "k", modelAppSecret: "s" } }), null);

    // 4. Kimi Work refreshCredentials returns { credentials, expiresAt } or null
    const kwPod = createKimiWorkChannel({
        async requestJson() {
            return { status: 200, data: { access_token: "new_web_jwt", refresh_token: "new_web_rt" }, rawText: "" };
        },
    });
    const kwRef = await kwPod.refreshCredentials({ id: "kw-r", channelId: "kimi-work", credentials: { workToken: "wk1", webRefreshToken: "old_rt" } });
    assert.equal(kwRef.credentials.webAccessToken, "new_web_jwt");
    assert.equal(kwRef.credentials.webRefreshToken, "new_web_rt");
    assert.equal(await kwPod.refreshCredentials({ id: "kw-n", channelId: "kimi-work", credentials: { workToken: "wk1" } }), null);

    // 5. All 5 pods include non-empty disguiseReport
    const dbPod = createDoubaoChannel(realTransport);
    const dbwPod = createDoubaoWorkChannel(realTransport);
    const scPod = createStepCodeChannel(realTransport);
    assert.ok(oaPod.prepareChatRequest({ id: "a", credentials: { modelAppKey: "k", modelAppSecret: "s" } }, { model: "glm-5.3", body: {} }).disguiseReport.includes("OfficeAce"));
    assert.ok(dbPod.prepareChatRequest({ id: "a", credentials: { cookieHeader: "sessionid=s1" } }, { model: "doubao-auto", body: { messages: [{ role: "user", content: "hi" }] } }).disguiseReport.includes("Doubao Web"));
    assert.ok(dbwPod.prepareChatRequest({ id: "a", credentials: { cookieHeader: "sessionid=s1", deviceId: "7612345678901234" } }, { model: "doubao-work-pro", body: { messages: [{ role: "user", content: "hi" }] } }).disguiseReport.includes("Doubao Work"));
    assert.ok(scPod.prepareChatRequest({ id: "a", credentials: { apiKey: "sk-1" } }, { model: "step-5", body: {} }).disguiseReport.includes("StepCode"));
    assert.ok(kwPod.prepareChatRequest({ id: "a", credentials: { workToken: "wk-1" } }, { model: "k3d1-agent", body: {} }).disguiseReport.includes("KimiWork"));

    // 6. Real Fastify PATCH credential normalization & toPublicAccount secret redaction (StepCode login + Doubao modelCatalog)
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const scCreate = await app.inject({
            method: "POST",
            url: "/api/channels/stepcode/accounts",
            payload: {
                name: "sc-redact",
                proxyMode: "direct",
                credentials: { apiKey: "sk-step-secret-9999", profile: "step_plan", login: { accessToken: "OASIS_SECRET_AT", refreshToken: "OASIS_SECRET_RT", deviceId: "d1", appId: "a1" } },
            },
        });
        assert.equal(scCreate.statusCode, 200);
        const scPub = scCreate.json().account;
        assert.equal(scPub.credentialsSummary.login, "[已保存会话]");
        assert.ok(!JSON.stringify(scPub).includes("OASIS_SECRET_AT"));
        assert.ok(!JSON.stringify(scPub).includes("sk-step-secret-9999"));

        const dbCreate = await app.inject({
            method: "POST",
            url: "/api/channels/doubao-work/accounts",
            payload: { name: "dbw-patch", proxyMode: "direct", credentials: { cookieHeader: "sessionid=init_secret_cookie_1234", modelCatalog: { "5": { id: "5", name: "豆包 2.1 Pro" } } } },
        });
        assert.equal(dbCreate.statusCode, 200);
        const dbPub = dbCreate.json().account;
        assert.equal(dbPub.credentialsSummary.modelCatalog, "1 个目录模型");
        assert.ok(!JSON.stringify(dbPub).includes("init_secret_cookie_1234"));

        // PATCH with raw sessionJson normalizes properly
        const patchRes = await app.inject({
            method: "PATCH",
            url: `/api/channels/doubao-work/accounts/${dbPub.id}`,
            payload: { credentials: { sessionJson: JSON.stringify({ cookieHeader: "sessionid=patched_cookie_8888; ttwid=t2", deviceId: "7699887766554433" }) } },
        });
        assert.equal(patchRes.statusCode, 200);
        assert.equal(patchRes.json().account.credentialsSummary.deviceId, "7699887766554433");
        assert.ok(!JSON.stringify(patchRes.json()).includes("patched_cookie_8888"));
    } finally {
        await app.close();
    }

    // 7. Frontend O6 non-cloud-browser QR display & openLogin field reset & textarea authFields support
    const mainJs = fs.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    const iO6 = mainJs.indexOf("R(\"div\",O6,");
    const iQr = mainJs.indexOf("key:\"cph-qr\"");
    assert.ok(iO6 > 0 && iQr > iO6 && iQr - iO6 < 1200, "QR code card must be inside non-cloud-browser O6 branch");
    assert.ok(mainJs.includes("securityToken:\"\",cookieHeader:\"\",language:\"\",modelAppKey:\"\",modelAppSecret:\"\",maasBaseUrl:\"\",profile:\"step_plan\",webRefreshToken:\"\",engineBaseUrl:\"http://127.0.0.1:18080/v1\"},o.value=!0"));
    assert.ok(mainJs.includes("X.type===\"textarea\"?gt((E(),R(\"textarea\""));
});

test("54. Check-in failure hygiene: non-fatal UMID/Loomy filter, ZCode marketing/touch clean URL + 429 retry, and Loomy FREE_REWARD_REJECTED quota preservation", async () => {
    const { isNonFatalActivityMessage, isTransientCheckinFailure, isRetryableScheduledFailure } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { ZCodeActivityRunner } = await import("../dist/channels/zcode-shared/claims.js");
    const { resolveZCodeJwtToken } = await import("../dist/channels/zcode-shared/disguise.js");
    const { createLoomyChannel } = await import("../dist/channels/loomy/index.js");

    // 1. Non-fatal filter covers Qoder Intl UMID, Loomy FREE_REWARD_REJECTED, ZCode empty window, never hides real auth/5xx failures
    const qoderIntlMsg = "国际版未检测到可领取的签到活动（国际版活动下发依赖 UMID 设备风控组件，网关侧未部署该组件时上游不下发可领活动）";
    assert.equal(isNonFatalActivityMessage(qoderIntlMsg), true);
    assert.equal(isTransientCheckinFailure(qoderIntlMsg), false);
    assert.equal(isRetryableScheduledFailure(qoderIntlMsg), false);
    assert.equal(isNonFatalActivityMessage("当前账号暂不满足每日签到领取条件 (FREE_REWARD_REJECTED：上游账号风控/资格拒发免费奖励，非代理或代码故障；当前永久积分 15000)"), true);
    assert.equal(isNonFatalActivityMessage("JWT 登录态已失效 (HTTP 401)，请重新登录"), false);
    assert.equal(isTransientCheckinFailure("绑定代理 [阿里云] 出站失败: read ECONNRESET"), true);
    assert.equal(isRetryableScheduledFailure("绑定代理 [阿里云] 出站失败: read ECONNRESET"), true);

    // 2. ZCode safe JWT fallback (accepts 3-segment JWT, never treats coding-plan apiKey as JWT)
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoiMTIzNDUifQ.sig123";
    assert.equal(resolveZCodeJwtToken({ credentials: { jwt: fakeJwt } }), fakeJwt);
    assert.equal(resolveZCodeJwtToken({ credentials: { accessToken: fakeJwt } }), fakeJwt);
    assert.equal(resolveZCodeJwtToken({ credentials: { accessToken: "plainKey.secret" } }), "");

    // 3. ZCode marketing/touch uses clean ?seq=1 URL, retries once on HTTP 429, and extracts zcode_plan metadata
    const seenTouchCalls = [];
    let touchAttempt = 0;
    const mockZCodeTransport = {
        async requestJson(_account, opts) {
            if (opts.url.includes("/marketing/touch")) {
                seenTouchCalls.push({ url: opts.url, headers: opts.headers });
                touchAttempt++;
                if (touchAttempt === 1) {
                    return { status: 429, headers: {}, data: null, rawText: "" };
                }
                return {
                    status: 200,
                    headers: {},
                    rawText: "",
                    data: {
                        code: 0,
                        data: {
                            deliveries: [
                                {
                                    type: "claim_zcode_plan",
                                    args: { plan_id: "zcode-weekend-drop-1208" },
                                    zcode_plan: { name: "周末构建体验包", description: "限时免费 1 亿 tokens", priority: 200 },
                                },
                            ],
                        },
                    },
                };
            }
            return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: "" };
        },
    };
    const runner = new ZCodeActivityRunner(mockZCodeTransport, "cn");
    const fakeAcc = { id: "zc-test-1", channelId: "zcode-cn", credentials: { jwt: fakeJwt }, fingerprint: { deviceMid: "11111111-2222-4333-8444-555555555555" } };
    const detailed = await runner.fetchMarketingClaimPlansDetailed(fakeAcc, "4.1.2");
    assert.equal(detailed.ok, true);
    assert.equal(seenTouchCalls.length, 2, "must retry once on HTTP 429");
    assert.equal(seenTouchCalls[0].url, "https://zcode.z.ai/api/v1/marketing/touch?seq=1");
    assert.equal(seenTouchCalls[0].headers["X-ZCode-App-Version"], "4.1.2");
    assert.equal(seenTouchCalls[0].headers["X-Platform"], "win32-x64");
    assert.equal(detailed.plans.length, 1);
    assert.equal(detailed.plans[0].planId, "zcode-weekend-drop-1208");
    assert.equal(detailed.plans[0].name, "周末构建体验包");

    // 4. ZCode claimPlan truthfully surfaces marketing/touch errors instead of falsely claiming empty
    const errZCodeTransport = {
        async requestJson(_account, opts) {
            if (opts.url.includes("/marketing/touch")) {
                return { status: 429, headers: {}, data: null, rawText: "" };
            }
            if (opts.url.includes("/billing/balance")) {
                return { status: 200, headers: {}, data: { code: 0, data: { plans: [], balances: [] } }, rawText: "" };
            }
            return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: "" };
        },
    };
    const errRunner = new ZCodeActivityRunner(errZCodeTransport, "cn");
    const errClaim = await errRunner.claimPlan(fakeAcc, { periodFilter: "daily", appVersion: "4.1.2" });
    assert.equal(errClaim.success, false);
    assert.ok(errClaim.message.includes("HTTP 429"), "must surface marketing/touch 429 instead of falsely saying empty");
    assert.equal(isNonFatalActivityMessage(errClaim.message), true);

    // 5. Loomy daily_checkin on FREE_REWARD_REJECTED preserves beforeSummary quotaUpdate and actionable non-fatal message
    const mockLoomyTransport = {
        async requestJson(_account, opts) {
            if (opts.url.includes("auth/points-summary")) {
                return {
                    status: 200,
                    headers: {},
                    rawText: "",
                    data: {
                        success: true,
                        data: {
                            permanent: 15000,
                            daily: 0,
                            dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-08" },
                        },
                    },
                };
            }
            if (opts.url.includes("points/daily-check-in")) {
                return {
                    status: 403,
                    headers: {},
                    rawText: "",
                    data: { success: false, code: "FREE_REWARD_REJECTED", error: "当前账号暂不满足领取条件" },
                };
            }
            return { status: 200, headers: {}, data: { success: true, data: {} }, rawText: "" };
        },
    };
    const loomyChannel = createLoomyChannel(mockLoomyTransport);
    const loomyAcc = {
        id: "loomy-test-b7",
        channelId: "loomy",
        proxyMode: "direct",
        credentials: { webSessionCookie: "loomy_web_session=test_cookie_val", appVersion: "2.0.0" },
        fingerprint: { deviceId: "dev-1" },
    };
    const loomyRes = await loomyChannel.executeActivity("daily_checkin", loomyAcc, {});
    assert.equal(loomyRes.success, false);
    assert.equal(loomyRes.quotaUpdate?.remainCredits, 15000);
    assert.ok(loomyRes.message.includes("FREE_REWARD_REJECTED"));
    assert.ok(loomyRes.message.includes("15000"));
    assert.ok(loomyRes.message.includes("独立国内代理"));
    assert.equal(isNonFatalActivityMessage(loomyRes.message), true);
    assert.equal(loomyRes.data?.code, "FREE_REWARD_REJECTED");
});

test("55. Deep data audit of 5 new channels: model capabilities, normalizeModelKey, billing profiles, Kimi hostname fix, OfficeAce trial expiry & Doubao SSE resilience", async () => {
    const os = await import("node:os");
    const { normalizeModelKey } = await import("../dist/db/repos/model-repo.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { OFFICEACE_DEFAULT_MODELS, parseOfficeAceSubscription, createOfficeAceChannel } = await import("../dist/channels/officeace/index.js");
    const { DOUBAO_DEFAULT_MODELS } = await import("../dist/channels/doubao/index.js");
    const { DOUBAO_WORK_DEFAULT_MODELS } = await import("../dist/channels/doubao-work/index.js");
    const { STEPCODE_DEFAULT_MODELS, initStepCodeCliLogin, createStepCodeChannel } = await import("../dist/channels/stepcode/index.js");
    const { KIMI_WORK_DEFAULT_MODELS, buildKimiWorkGatewayHeaders, parseKimiWorkConfigModels, createKimiWorkChannel } = await import("../dist/channels/kimi-work/index.js");
    const { parseUpstreamStreamToCanonical } = await import("../dist/core/protocol/stream-translator.js");

    // 1. normalizeModelKey strips all 5 new channel prefixes
    assert.equal(normalizeModelKey("officeace/deepseek-v4.1"), "deepseek-v4.1");
    assert.equal(normalizeModelKey("doubao/doubao-think"), "doubao-think");
    assert.equal(normalizeModelKey("doubao-work/doubao-work-pro"), "doubao-work-pro");
    assert.equal(normalizeModelKey("stepcode/step-5"), "step-5");
    assert.equal(normalizeModelKey("kimi-work/k3d1-agent"), "k3d1-agent");

    // 2. All 27 default models have non-trivial capabilities & 1M models declare maxInputTokens: 1000000
    for (const list of [OFFICEACE_DEFAULT_MODELS, DOUBAO_DEFAULT_MODELS, DOUBAO_WORK_DEFAULT_MODELS, STEPCODE_DEFAULT_MODELS, KIMI_WORK_DEFAULT_MODELS]) {
        for (const m of list) {
            assert.ok(m.capabilities && m.capabilities.chat === true, `${m.modelId} missing chat capability`);
            assert.ok(Number(m.capabilities.maxInputTokens) >= 128000, `${m.modelId} missing maxInputTokens`);
            assert.ok(Number(m.capabilities.maxOutputTokens) >= 16384, `${m.modelId} missing maxOutputTokens`);
            assert.equal(typeof m.capabilities.tools, "boolean", `${m.modelId} missing tools flag`);
        }
    }
    assert.equal(STEPCODE_DEFAULT_MODELS.find((m) => m.modelId === "step-5").capabilities.maxInputTokens, 1000000);
    assert.equal(KIMI_WORK_DEFAULT_MODELS.find((m) => m.modelId === "k3d1-agent").capabilities.maxInputTokens, 1000000);
    assert.equal(OFFICEACE_DEFAULT_MODELS.find((m) => m.modelId === "deepseek-v4.1").capabilities.maxInputTokens, 1000000);

    // 3. Billing profiles exist for all 5 new channels
    for (const id of ["officeace", "doubao", "doubao-work", "stepcode", "kimi-work"]) {
        assert.ok(CHANNEL_BILLING_PROFILES[id], `CHANNEL_BILLING_PROFILES missing ${id}`);
    }
    assert.equal(CHANNEL_BILLING_PROFILES.doubao.billingKind, "free_quota");
    assert.equal(CHANNEL_BILLING_PROFILES.doubao.isFree, true);

    // 4. Kimi Work never leaks server os.hostname(), extracts rich DescribeKimiWorkConfig metadata, normalizes developer/max_completion_tokens
    const kimiHdrs = buildKimiWorkGatewayHeaders("dev123", "");
    assert.equal(kimiHdrs["X-Msh-Device-Name"], "DESKTOP-KIMI");
    if (os.hostname() !== "DESKTOP-KIMI") {
        assert.notEqual(kimiHdrs["X-Msh-Device-Name"], os.hostname());
    }
    assert.equal(buildKimiWorkGatewayHeaders("dev123", "DESKTOP-WIN11")["X-Msh-Device-Name"], "DESKTOP-WIN11");
    const parsedKimi = parseKimiWorkConfigModels({
        models: [{
            requestParams: { modelId: "k3d1-agent", contextLength: 1000000, maxTokens: 32768 },
            display: { displayName: "K3.1 Pro", description: "Flagship" },
            daimonModelConfig: { maxContextSize: 1000000, capabilities: ["thinking", "image_in"], supportEfforts: ["low", "high", "max"], defaultEffort: "max" },
            legacyIds: ["k3-agent"],
            speedOptions: [{ speedValue: "fast", minMembershipLevel: "LEVEL_INTERMEDIATE" }],
        }],
    });
    assert.equal(parsedKimi.length, 2);
    assert.equal(parsedKimi[0].capabilities.maxInputTokens, 1000000);
    assert.equal(parsedKimi[0].capabilities.vision, true);
    assert.deepEqual(parsedKimi[0].capabilities.reasoningEfforts, ["low", "high", "max"]);
    assert.ok(parsedKimi[0].aliases.includes("k3-agent"));
    assert.equal(parsedKimi[1].modelId, "k3d1-agent-fast");
    assert.equal(parsedKimi[1].capabilities.credits, "x2");

    const kimiCh = createKimiWorkChannel({});
    const kimiReq = kimiCh.prepareChatRequest(
        { id: "km-1", credentials: { workToken: "sk-kimi-test" }, fingerprint: { deviceName: "WORKSTATION-9" } },
        { upstreamModel: "k3d1-agent", stream: true, body: { max_completion_tokens: 4096, messages: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }] } },
    );
    assert.equal(kimiReq.headers["X-Msh-Device-Name"], "WORKSTATION-9");
    assert.equal(kimiReq.body.max_tokens, 4096);
    assert.equal(kimiReq.body.max_completion_tokens, undefined);
    assert.equal(kimiReq.body.messages[0].role, "system");

    // 5. OfficeAce expired trial is NOT counted as active remain, same-expiry buckets sum expiringRemain, and syncModels populates credits
    const nowMs = Date.now();
    const pastIso = new Date(nowMs - 86400_000).toISOString();
    const futureIso = new Date(nowMs + 5 * 86400_000).toISOString();
    const sub = parseOfficeAceSubscription({
        skus: [
            { sku_code: "hws.sku.agentarts.personal.trial", sku_name: "体验版", expired_time: pastIso, quotas: [{ sku_attr_code: "officeace_points", sku_value: 500, current_value: 0, expired_time: pastIso }] },
            { sku_code: "pkg1", sku_name: "月包A", expired_time: futureIso, quotas: [{ sku_attr_code: "officeace_points", sku_value: 100, current_value: 20, expired_time: futureIso }] },
            { sku_code: "pkg2", sku_name: "月包B", expired_time: futureIso, quotas: [{ sku_attr_code: "officeace_points", sku_value: 50, current_value: 10, expired_time: futureIso }] },
        ],
    }, nowMs);
    assert.equal(sub.trialActive, false);
    assert.equal(sub.remain, 120);
    assert.equal(sub.expiringRemain, 120);

    const oaCh = createOfficeAceChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes("/models")) return { status: 200, data: { data: [{ id: "deepseek-v4.1", name: "DeepSeek-V4.1" }] }, rawText: "" };
            return { status: 200, data: { models: [{ model_name: "deepseek-v4.1", cost_coefficient: 0.5 }] }, rawText: "" };
        },
    });
    const oaModels = await oaCh.syncModels({ id: "oa-1", credentials: { modelAppKey: "k", modelAppSecret: "s", accessKey: "ak", secretKey: "sk", securityToken: "st" } });
    assert.equal(oaModels[0].capabilities.credits, "x0.5");
    assert.equal(oaModels[0].capabilities.maxInputTokens, 1000000);
    const oaReq = oaCh.prepareChatRequest(
        { id: "oa-1", credentials: { modelAppKey: "k", modelAppSecret: "s" } },
        { upstreamModel: "glm-5.3", stream: false, body: { max_completion_tokens: 2048, messages: [{ role: "developer", content: "rules" }] } },
    );
    assert.equal(oaReq.body.max_tokens, 2048);
    assert.equal(oaReq.body.max_completion_tokens, undefined);
    assert.equal(oaReq.body.messages[0].role, "system");

    // 6. StepCode CLI login disguises as win32-x64 desktop (not VPS linux-x64) and normalizes request body
    let capturedStepPlatform = "";
    await initStepCodeCliLogin(async (opts) => {
        capturedStepPlatform = opts.body?.client?.platform || "";
        return { status: 200, data: { flow_id: "flow-abc-123", poll_interval_sec: 2 }, rawText: "" };
    }, "step_plan");
    assert.equal(capturedStepPlatform, "win32-x64");
    const scCh = createStepCodeChannel({});
    const scReq = scCh.prepareChatRequest(
        { id: "sc-1", credentials: { apiKey: "sk-step-test" } },
        { upstreamModel: "step-5", stream: false, body: { max_completion_tokens: 1024, messages: [{ role: "developer", content: "hi" }] } },
    );
    assert.equal(scReq.body.max_tokens, 1024);
    assert.equal(scReq.body.messages[0].role, "system");

    // 7. Doubao SSE ignores status_code:200 on valid frames & tolerates markdown-fenced tool calls
    const marker = "cph_tool_calls_deadbeef";
    async function* fakeDoubaoChunks() {
        const fenced = "```json\n" + JSON.stringify({ [marker]: [{ name: "get_weather", arguments: { city: "Ningbo" } }] }) + "\n```";
        yield "event: CHUNK_DELTA\ndata: " + JSON.stringify({ status_code: 200, text: fenced }) + "\n\n";
        yield 'event: SSE_REPLY_END\ndata: {"status_code":200,"end_type":3}\n\n';
    }
    const events = [];
    for await (const ev of parseUpstreamStreamToCanonical("doubao-native", fakeDoubaoChunks(), { toolTurn: { active: true, marker, names: ["get_weather"] } })) {
        events.push(ev);
    }
    assert.ok(!events.some((e) => e.type === "error"), "status_code:200 must never trigger error event");
    const tc = events.find((e) => e.type === "tool_call");
    assert.ok(tc, "must parse markdown-fenced Doubao tool call JSON");
    assert.equal(tc.name, "get_weather");
    assert.equal(JSON.parse(tc.argumentsDelta).city, "Ningbo");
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

test("57. All 5 New Pods Login & Token Import Audit (kimi-work/officeace/stepcode/doubao UI form parity, empty-string guard, expired-state fail-fast & quota refresh)", async () => {
    const { createKimiWorkChannel, parseKimiWorkSessionInput } = await import("../dist/channels/kimi-work/index.js");
    const {
        createOfficeAceChannel,
        generateOfficeAceDpopKeyPair,
        pollOfficeAceAuthCode,
        parseOfficeAceSessionInput,
    } = await import("../dist/channels/officeace/index.js");
    const { pollStepCodeCliLogin, parseStepCodeSessionInput } = await import("../dist/channels/stepcode/index.js");
    const { parseDoubaoSessionInput, DOUBAO_WEB_AID, DOUBAO_WORK_AID } = await import("../dist/channels/doubao-shared/index.js");
    const { RemoteLoginManager } = await import("../dist/core/auth/remote-login-manager.js");

    const created = [];
    const mgr = new RemoteLoginManager(
        { requestWithExplicitProxy: async () => ({ status: 200, headers: {}, data: {}, rawText: "" }) },
        {
            listByChannel: () => [],
            create: (ch, payload) => { const rec = { id: `acc-${ch}-${created.length + 1}`, ...payload }; created.push({ ch, payload }); return rec; },
            update: (ch, id, payload) => ({ id, ...payload }),
        },
        { getById: () => null, list: () => [] },
    );

    // 1. Kimi Work: exact Vue UI payload (sessionJson filled with daimon/config.json, workToken/webRefreshToken/deviceId are "")
    const kimiCfgJson = JSON.stringify({
        credentials: {
            kimiCode: { apiKey: "sk-kimi-real-123" },
            kimiWeb: { accessToken: "eyJ.web.tok", refreshToken: "rt-kimi-999", userId: "usr-kimi-777" },
        },
    });
    const kw1 = await mgr.start({
        channelId: "kimi-work",
        mode: "token",
        proxyMode: "direct",
        proxyId: null,
        sessionJson: kimiCfgJson,
        workToken: "",
        webRefreshToken: "",
        deviceId: "",
    });
    assert.equal(kw1.status, "completed");
    assert.equal(kw1.account.credentials.workToken, "sk-kimi-real-123");
    assert.equal(kw1.account.credentials.webAccessToken, "eyJ.web.tok");
    assert.equal(kw1.account.credentials.webRefreshToken, "rt-kimi-999");
    assert.equal(kw1.account.credentials.userId, "usr-kimi-777");

    // Plain Work Token pasted in Vue sessionJson box + manual webRefreshToken
    const kw2 = await mgr.start({
        channelId: "kimi-work",
        mode: "token",
        proxyMode: "direct",
        proxyId: null,
        sessionJson: "sk-kimi-plain-456",
        workToken: "",
        webRefreshToken: "rt-only-1",
        deviceId: "dev-kimi-1",
    });
    assert.equal(kw2.account.credentials.workToken, "sk-kimi-plain-456");
    assert.equal(kw2.account.credentials.webRefreshToken, "rt-only-1");
    assert.equal(kw2.account.credentials.deviceId, "dev-kimi-1");

    // Kimi Work executeActivity('get_balance') auto-refreshes webAccessToken when only webRefreshToken is stored
    const kwChannel = createKimiWorkChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes("RefreshToken")) {
                return { status: 200, data: { access_token: "fresh-web-jwt", refresh_token: "rt-only-1" }, rawText: "" };
            }
            if (opts.url.includes("GetSubscriptionStats")) {
                assert.equal(opts.headers.Authorization, "Bearer fresh-web-jwt");
                return { status: 200, data: { subscriptionBalance: { amountUsedRatio: 0.28, kimiCodeUsedRatio: 0.1 } }, rawText: "" };
            }
            return { status: 200, data: { data: [{ id: "k3d1-agent" }] }, rawText: "" };
        },
    });
    const kwBal = await kwChannel.executeActivity("get_balance", { id: "kw-1", credentials: kw2.account.credentials });
    assert.equal(kwBal.success, true);
    assert.equal(kwBal.quotaUpdate.remainKnown, true);
    assert.equal(kwBal.quotaUpdate.remain, 72);

    // 2. OfficeAce: exact Vue UI JSON paste (sessionJson filled, modelAppKey/modelAppSecret/maasBaseUrl are "")
    const oa1 = await mgr.start({
        channelId: "officeace",
        mode: "token",
        proxyMode: "direct",
        proxyId: null,
        sessionJson: JSON.stringify({ modelAppKey: "ak-maas-1", modelAppSecret: "sk-maas-1", maasBaseUrl: "https://api.modelarts-maas.com" }),
        modelAppKey: "",
        modelAppSecret: "",
        maasBaseUrl: "",
    });
    assert.equal(oa1.status, "completed");
    assert.equal(oa1.account.credentials.modelAppKey, "ak-maas-1");
    assert.equal(oa1.account.credentials.modelAppSecret, "sk-maas-1");

    // OfficeAce pollOfficeAceAuthCode: 202/429 -> '', 404 -> throws OFFICEACE_STATE_EXPIRED, 200 -> code
    assert.equal(await pollOfficeAceAuthCode(async () => ({ status: 202, data: { error_code: "AgentArts.11000009" }, rawText: "" }), "st1"), "");
    assert.equal(await pollOfficeAceAuthCode(async () => ({ status: 429, data: { error_code: "AgentArts.11000011" }, rawText: "" }), "st1"), "");
    await assert.rejects(
        () => pollOfficeAceAuthCode(async () => ({ status: 404, data: { error_code: "AgentArts.11000009", error_msg: "Code not found or expired" }, rawText: "" }), "st1"),
        (err) => err?.code === "OFFICEACE_STATE_EXPIRED",
    );
    assert.equal(await pollOfficeAceAuthCode(async () => ({ status: 200, data: { code: "oa-code-99" }, rawText: "" }), "st1"), "oa-code-99");

    // OfficeAce refreshCredentials backfills missing modelAppKey/modelAppSecret after STS refresh
    const dpop = generateOfficeAceDpopKeyPair();
    const oaChannel = createOfficeAceChannel({
        async requestJson(_acc, opts) {
            if (opts.url.includes("/v1/oauth2/tokens")) {
                return {
                    status: 200,
                    data: {
                        refresh_token: "rt-new",
                        credentials: { access_key_id: "ak-new", secret_access_key: "sk-new", security_token: "st-new", project_id: "proj-1" },
                    },
                    rawText: "",
                };
            }
            if (opts.url.includes("/client-permission-validate")) {
                return {
                    status: 200,
                    data: {
                        account_id: "oa-acc-88",
                        subscription: { model_info: { model_api_url_base: "https://api.modelarts-maas.com", model_auth_info: { model_app_key: "maas-k-new", model_app_secret: "maas-s-new" } } },
                    },
                    rawText: "",
                };
            }
            return { status: 200, data: {}, rawText: "" };
        },
    });
    const oaRefreshed = await oaChannel.refreshCredentials({
        id: "oa-ref-1",
        credentials: { refreshToken: "rt-old", dpopPrivateKeyJwk: dpop.privateKeyJwk, dpopPublicKeyJwk: dpop.publicKeyJwk },
    });
    assert.equal(oaRefreshed.credentials.modelAppKey, "maas-k-new");
    assert.equal(oaRefreshed.credentials.modelAppSecret, "maas-s-new");
    assert.equal(oaRefreshed.credentials.accountId, "oa-acc-88");

    // 3. StepCode: exact Vue UI paste of ~/.stepcode/auth.json into b.value.apiKey (with default profile='step_plan')
    const scAuthJson = JSON.stringify({
        step: {
            access: "sk-step-real-999",
            profile: "step_plan_oversea",
            uid: "uid-sc-42",
            login: { accessToken: "oas-a", refreshToken: "oas-r", deviceId: "d1", appId: "a1" },
        },
    });
    const sc1 = await mgr.start({
        channelId: "stepcode",
        mode: "token",
        proxyMode: "direct",
        proxyId: null,
        apiKey: scAuthJson,
        profile: "step_plan",
    });
    assert.equal(sc1.status, "completed");
    assert.equal(sc1.account.credentials.apiKey, "sk-step-real-999");
    assert.equal(sc1.account.credentials.profile, "step_plan_oversea");
    assert.equal(sc1.account.credentials.uid, "uid-sc-42");
    assert.equal(sc1.account.credentials.login.refreshToken, "oas-r");

    // StepCode pollStepCodeCliLogin fails fast on HTTP 404 or state='expired'
    const sc404 = await pollStepCodeCliLogin(async () => ({ status: 404, data: { status: 404, desc: "登录请求不存在或已失效" }, rawText: "" }), { authBase: "https://platform.stepfun.com", flowId: "f1", pollToken: "t1", profileId: "step_plan" });
    assert.equal(sc404.state, "failed");
    assert.match(sc404.error, /不存在或已失效/);
    const scExp = await pollStepCodeCliLogin(async () => ({ status: 200, data: { state: "expired" }, rawText: "" }), { authBase: "https://platform.stepfun.com", flowId: "f1", pollToken: "t1", profileId: "step_plan" });
    assert.equal(scExp.state, "failed");

    // 4. Doubao & Doubao-Work: exact Vue UI paste of Cookie JSON array & backup JSON inside cookieHeader + safe web profile when no desktop deviceId
    const dbArr = await mgr.start({
        channelId: "doubao-work",
        mode: "token",
        proxyMode: "direct",
        proxyId: null,
        cookieHeader: JSON.stringify([{ name: "sessionid", value: "sid_arr_888", domain: ".doubao.com" }]),
        deviceId: "",
    });
    assert.equal(dbArr.status, "completed");
    assert.equal(dbArr.account.credentials.sessionid, "sid_arr_888");
    assert.equal(dbArr.account.credentials.clientProfile, "web", "doubao-work web cookie without desktop deviceId must stay safe web profile");
    assert.equal(dbArr.account.credentials.appId, DOUBAO_WEB_AID);

    const dbDesk = parseDoubaoSessionInput({ cookieHeader: "sessionid=sid_desk_1", deviceId: "7456123456789012345" }, { defaultProfile: "desktop" });
    assert.equal(dbDesk.credentials.clientProfile, "desktop");
    assert.equal(dbDesk.credentials.appId, DOUBAO_WORK_AID);

    // Silence unused parser check
    assert.ok(parseKimiWorkSessionInput && parseOfficeAceSessionInput && parseStepCodeSessionInput);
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

test("60. Global Audit Regression: canonical errKind across all 21 pods, 5-pod cooldown tiers, Raccoon -p mapping & 200109 backoff, ModelScope limiter prefix", async () => {
    const { createChannelRegistry } = await import("../dist/channels/registry.js");
    const { getOfficeAceCooldownMs } = await import("../dist/channels/officeace/index.js");
    const { getDoubaoCooldownMs } = await import("../dist/channels/doubao-shared/index.js");
    const { getStepCodeCooldownMs } = await import("../dist/channels/stepcode/index.js");
    const { getKimiWorkCooldownMs } = await import("../dist/channels/kimi-work/index.js");
    const { matchesLimiterModelScope } = await import("../dist/core/router/account-limiter.js");

    const reg = createChannelRegistry({});
    const validKinds = new Set([
        "quota_limited",
        "concurrency_limited",
        "token_expired",
        "content_blocked",
        "transient",
        "upstream_error",
        "fatal",
    ]);
    const cases = [
        [429, { error: { message: "rate limit" } }],
        [402, { error: { message: "quota exhausted" } }],
        [401, { error: { message: "unauthorized" } }],
        [403, { error: { message: "forbidden" } }],
        [404, { error: { message: "model not found" } }],
        [400, { error: { message: "invalid parameter" } }],
        [500, { error: { message: "internal error" } }],
        [503, { error: { message: "service unavailable" } }],
    ];
    for (const [chId, pod] of Object.entries(reg)) {
        for (const [st, body] of cases) {
            const k = pod.classifyUpstreamError(st, body);
            assert.ok(validKinds.has(k), `${chId} classifyUpstreamError(${st}) returned non-canonical "${k}"`);
        }
        assert.ok(
            ["quota_limited", "concurrency_limited"].includes(pod.classifyUpstreamError(429, { error: { message: "rate limit" } })),
            `${chId} 429 must map to quota_limited/concurrency_limited`,
        );
        assert.equal(pod.classifyUpstreamError(401, { error: { message: "unauthorized" } }), "token_expired", `${chId} 401 must map to token_expired`);
        assert.ok(
            ["transient", "upstream_error"].includes(pod.classifyUpstreamError(500, { error: { message: "internal error" } })),
            `${chId} 500 must map to transient/upstream_error`,
        );
    }

    // Verify 5 new pods preserve quota-exhausted (30m) vs rate-limit (90s/2m) vs Doubao 710022004 (10m) cooldown tiers
    assert.equal(getOfficeAceCooldownMs(403, "余额不足"), 30 * 60_000);
    assert.equal(getOfficeAceCooldownMs(429, "too many requests"), 90_000);
    assert.equal(getDoubaoCooldownMs(200, { code: 710022004, msg: "verify" }), 10 * 60_000);
    assert.equal(getDoubaoCooldownMs(402, "quota exhausted"), 30 * 60_000);
    assert.equal(getDoubaoCooldownMs(429, "rate limit"), 2 * 60_000);
    assert.equal(getStepCodeCooldownMs(402, "insufficient_quota"), 30 * 60_000);
    assert.equal(getStepCodeCooldownMs(429, "rate limit"), 90_000);
    assert.equal(getKimiWorkCooldownMs(403, "You have reached your usage limit for this billing cycle"), 30 * 60_000);
    assert.equal(getKimiWorkCooldownMs(429, "too many requests"), 90_000);

    // Verify Raccoon -p alias mapping & respectful 3h backoff on upstream 200109 restriction
    const racPod = reg.raccoon;
    const racAcc = { id: "r1", channelId: "raccoon", credentials: { accessToken: "tok" }, fingerprint: { deviceId: "dev-1" } };
    assert.equal(racPod.prepareChatRequest(racAcc, { upstreamModel: "deepseek-v4.1-flash", stream: true, body: { messages: [] } }).body.model, "sn-deepseek-v4-1-flash-1017-p");
    assert.equal(racPod.prepareChatRequest(racAcc, { upstreamModel: "glm-5.4", stream: true, body: { messages: [] } }).body.model, "sn-glm-5-4-p");
    assert.equal(racPod.prepareChatRequest(racAcc, { upstreamModel: "kimi-k3.1-pro", stream: true, body: { messages: [] } }).body.model, "sn-kimi-k3-1-pro-p");
    const err200109 = { error: { code: 200109, message: "检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复 [200109]", type: "rate_limit_error" } };
    assert.equal(racPod.classifyUpstreamError(429, err200109), "quota_limited");
    assert.equal(racPod.getUpstreamCooldownMs(429, err200109, {}), 3 * 3600_000);

    // Verify account-limiter strips modelscope-cn / modelscope-intl prefixes
    assert.equal(matchesLimiterModelScope("modelscope-cn/DeepSeek-V3.2", "DeepSeek-V3.2"), true);
    assert.equal(matchesLimiterModelScope("modelscope-intl/Qwen3-235B", "Qwen3-235B"), true);
});

test('61. Official Client Fingerprint Audit Regressions (2026-12-10)', async () => {
    const {
        createRaccoonChannel,
        buildRaccoonAgentHeaders,
        buildRaccoonAuthHeaders,
        buildRaccoonNodeFetchHeaders,
        RACCOON_MOBILE_UA,
    } = await import('../dist/channels/raccoon/index.js');
    const { getModelScopeSdkUa, createModelScopeChannel } = await import('../dist/channels/modelscope-shared/core.js');
    const {
        buildWorkBuddyChatHeaders,
        WB_CN_CHAT_UA,
        WB_INTL_CHAT_UA,
    } = await import('../dist/channels/workbuddy-shared/disguise.js');
    const {
        buildZCodeCodingHeaders,
        buildZCodeStartPlanRequest,
        ZCODE_APP_VERSION,
        ZCODE_OPENAI_COMPAT_UA_SUFFIX,
    } = await import('../dist/channels/zcode-shared/disguise.js');
    const { buildCodeArtsBaseHeaders, CODEARTS_PLUGIN_NAME, CODEARTS_IDE_NAME, CODEARTS_VSCODE_VERSION } = await import('../dist/channels/codearts/index.js');
    const { buildQoderGatewayHeaders, QODER_COSY_CLIENT_TYPE, QODER_COSY_VERSION_CN } = await import('../dist/channels/qoder-shared/core.js');
    const { buildAutoClawSignedHeaders } = await import('../dist/channels/autoclaw-shared/core.js');
    const { buildLoomyHeaders, buildLoomyDesktopUserAgent } = await import('../dist/channels/loomy/index.js');
    const { buildCustomApiHeaders, createCustomApiChannel } = await import('../dist/channels/custom-api/index.js');
    const { RemoteLoginManager } = await import('../dist/core/auth/remote-login-manager.js');

    // 1. Raccoon 1.3.1 official Box Agent (AsyncOpenAI/Python 2.8.0), renderer/undici headers, non-stream cleanup & /authorize URL
    const racAcc = { id: 'rac-fp-1', channelId: 'raccoon', credentials: { accessToken: 'tok-rac' }, fingerprint: { deviceId: 'dev-rac-1', installationId: 'inst-rac-1' } };
    const racAgentH = buildRaccoonAgentHeaders(racAcc, true);
    assert.equal(racAgentH['User-Agent'], 'AsyncOpenAI/Python 2.8.0');
    assert.equal(racAgentH['X-Stainless-Lang'], 'python');
    assert.equal(racAgentH['X-Stainless-Package-Version'], '2.8.0');
    assert.equal(racAgentH['x-client-name'], '@raccoon/office-desktop');
    assert.equal(racAgentH['x-client-version'], 'v1.3.6');
    const racAuthH = buildRaccoonAuthHeaders();
    assert.ok(Buffer.from(racAuthH['User-Agent'], 'latin1').toString('utf-8').includes('商汤小浣熊/1.3.6'));
    assert.equal(buildRaccoonNodeFetchHeaders()['User-Agent'], 'node');
    assert.ok(RACCOON_MOBILE_UA.includes('Android 14'));
    const racPod = createRaccoonChannel({ requestJson: async () => ({ status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' }) });
    const racNonStream = racPod.prepareChatRequest(racAcc, { upstreamModel: 'glm-5.4', stream: false, body: { messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true } } });
    assert.equal(racNonStream.body.stream_options, undefined);
    const loginMgr = new RemoteLoginManager(
        { requestWithExplicitProxy: async () => ({ status: 200, headers: {}, data: {}, rawText: '{}' }) },
        { create: () => ({ id: 'a1' }), listByChannel: () => [] },
        { getById: () => null, listByChannel: () => [] },
    );
    const racLogin = await loginMgr.start({ channelId: 'raccoon', proxyMode: 'direct', mode: 'oauth', useCloudBrowser: false });
    assert.match(racLogin.authUrl, /^https:\/\/xiaohuanxiong\.com\/authorize\?login_source=desktop&appname=/);
    assert.ok(!racLogin.authUrl.includes('state='), 'official Raccoon /authorize URL must omit state');
    loginMgr.cancel(racLogin.loginId);

    // 2. ModelScope inference UA uses pure OpenAI/JS 7.81.0 (dynamic via openaiJs)
    assert.equal(getModelScopeSdkUa(), 'OpenAI/JS 7.81.0');
    const msPod = createModelScopeChannel({}, 'cn');
    const msPrep = msPod.prepareChatRequest({ id: 'ms-1', credentials: { accessToken: 'ms-tok' } }, { upstreamModel: 'deepseek-ai/DeepSeek-V3.2', stream: false, body: { messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true } } });
    assert.equal(msPrep.headers['User-Agent'], 'OpenAI/JS 7.81.0');
    assert.equal(msPrep.body.stream_options, undefined);

    // 3. WorkBuddy 5.13.1/5.12.5 + CLI 2.185.0/2.181.0 + Stainless & B3 headers
    assert.equal(WB_CN_CHAT_UA, 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0');
    assert.equal(WB_INTL_CHAT_UA, 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0');
    const wbH = buildWorkBuddyChatHeaders({ id: 'wb-1', credentials: { accessToken: 'tok-wb' } }, 'intl');
    assert.equal(wbH['User-Agent'], 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0');
    assert.equal(wbH['Accept'], 'application/json');
    assert.equal(wbH['X-Agent-Runtime'], 'local-agent');
    assert.equal(wbH['X-Agent-Core'], 'agent-cli');
    assert.equal(wbH['X-Stainless-Package-Version'], '6.25.0');
    assert.ok(wbH['X-B3-ParentSpanId'] && wbH.b3.split('-').length === 4);

    // 4. ZCode 4.2.1 + openai-compatible UA suffix + x-session-id passthrough
    assert.equal(ZCODE_APP_VERSION, '4.2.1');
    assert.equal(ZCODE_OPENAI_COMPAT_UA_SUFFIX, 'ai-sdk/openai-compatible/2.0.60 ai-sdk/provider-utils/4.0.39 runtime/node.js/24');
    const zcCodingH = buildZCodeCodingHeaders({ id: 'zc-1', credentials: { apiKey: 'sk-zc' } });
    assert.ok(zcCodingH['User-Agent'].includes('ai-sdk/openai-compatible/2.0.60'));
    const zcStart = buildZCodeStartPlanRequest({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }, { id: 'zc-1', credentials: { jwt: 'jwt-1' }, fingerprint: { deviceId: 'dev-z1' } }, 'cn', undefined, 'sess-sticky-123');
    assert.equal(zcStart.headers['x-session-id'], 'sess-sticky-123');
    assert.ok(zcStart.headers['User-Agent'].includes('ai-sdk/anthropic/3.0.81'));

    // 5. CodeArts 26.11.400, Qoder CLI 1.1.113, AutoClaw 2.x, Loomy 2.0.0 & Custom API stream Accept
    assert.equal(CODEARTS_PLUGIN_NAME, 'snap_vscode');
    assert.equal(CODEARTS_IDE_NAME, 'codearts-agent');
    assert.equal(CODEARTS_VSCODE_VERSION, '1.109.5');
    const caH = buildCodeArtsBaseHeaders({ id: 'ca-1' }, { accessKey: 'ak', secretKey: 'sk' });
    assert.equal(caH['plugin-name'], 'snap_vscode');
    assert.equal(caH['ide-name'], 'codearts-agent');
    assert.equal(caH['ide-version'], '1.109.5');
    assert.equal(caH['Agent-Type'], 'ChatAgent');
    assert.equal(caH['client_version'], 'Vscode_26.11.400');

    assert.equal(QODER_COSY_CLIENT_TYPE, '13');
    assert.equal(QODER_COSY_VERSION_CN, '1.2.3');
    const qH = buildQoderGatewayHeaders('cn', 'https://gateway.qoder.com.cn/qsvr/api/v1/responses', 'tok-q');
    assert.equal(qH['Cosy-ClientType'], '13');
    assert.ok(qH['Cosy-MachineOS']);

    const acSigned = buildAutoClawSignedHeaders('tok-ac', 'cn');
    assert.equal(acSigned['X-Harness-Type'], undefined);

    const lmH = buildLoomyHeaders({ id: 'lm-1', credentials: { accessToken: 'tok-lm' }, fingerprint: { deviceId: 'dev-lm-1' } });
    assert.equal(lmH['loomy-version'], undefined);
    assert.ok(buildLoomyDesktopUserAgent().includes('Electron/40.8.2'));

    assert.equal(buildCustomApiHeaders({ credentials: { apiKey: 'sk-1' } }, 'openai-chat', undefined, undefined, true).Accept, 'text/event-stream');
    assert.equal(buildCustomApiHeaders({ credentials: { apiKey: 'sk-1' } }, 'openai-chat', undefined, undefined, false).Accept, 'application/json');
    const capiPod = createCustomApiChannel({});
    const capiNonStream = capiPod.prepareChatRequest({ id: 'c1', credentials: { apiKey: 'sk-1', baseUrl: 'https://api.openai.com/v1', upstreamProtocol: 'openai-chat' } }, { upstreamModel: 'gpt-5', stream: false, body: { messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true } } });
    assert.equal(capiNonStream.body.stream_options, undefined);
    assert.equal(capiNonStream.headers.Accept, 'application/json');
});

test('Kiro (AWS Q Developer) channel: payload conversion + native AWS event-stream parser', async () => {
    const { buildKiroPayload, normalizeKiroModel, createKiroChannel } = await import('../dist/channels/kiro/index.js');
    const { parseUpstreamStreamToCanonical } = await import('../dist/core/protocol/stream-translator.js');

    assert.equal(normalizeKiroModel('claude-sonnet-4-5-20250929'), 'claude-sonnet-4.5');
    assert.equal(normalizeKiroModel('claude-opus-4-6'), 'claude-opus-4.6');
    assert.equal(normalizeKiroModel('claude-3-7-sonnet'), 'claude-3.7-sonnet');

    const payload = buildKiroPayload({
        model: 'claude-sonnet-4-5',
        messages: [
            { role: 'system', content: 'You are terse.' },
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
            { role: 'tool', tool_call_id: 't1', content: 'result' },
            { role: 'user', content: 'continue' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false } } }],
    }, { modelId: 'claude-sonnet-4.5', profileArn: 'arn:aws:codewhisperer:us-east-1:1:profile/x' });
    assert.equal(payload.conversationState.currentMessage.userInputMessage.modelId, 'claude-sonnet-4.5');
    assert.equal(payload.conversationState.currentMessage.userInputMessage.content, 'continue');
    assert.equal(payload.profileArn, 'arn:aws:codewhisperer:us-east-1:1:profile/x');
    assert.equal(payload.conversationState.history[0].userInputMessage.content, 'You are terse.\n\nhi');
    assert.equal(payload.conversationState.history[1].assistantResponseMessage.toolUses[0].name, 'lookup');
    const toolSpec = payload.conversationState.currentMessage.userInputMessage.userInputMessageContext.tools[0].toolSpecification;
    assert.equal(toolSpec.inputSchema.json.required[0], 'q');
    assert.ok(!('additionalProperties' in toolSpec.inputSchema.json));
    assert.equal(payload.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].toolUseId, 't1');

    async function* chunks() {
        yield Buffer.from('\u0000\u0001{"content":"Hel"}', 'utf8');
        yield Buffer.from('{"content":"lo"}{"name":"lookup","toolUseId":"t2","input":"{\\"q\\":\\"Par"}', 'utf8');
        yield Buffer.from('{"input":"is\\"}"}{"stop":true}{"usage":3}', 'utf8');
    }
    const events = [];
    for await (const ev of parseUpstreamStreamToCanonical('kiro-native', chunks()))
        events.push(ev);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello');
    const toolCall = events.find((e) => e.type === 'tool_call');
    assert.equal(toolCall.name, 'lookup');
    assert.equal(toolCall.id, 't2');
    assert.equal(JSON.parse(toolCall.argumentsDelta).q, 'Paris');
    assert.equal(events[events.length - 1].reason, 'tool_calls');

    const pod = createKiroChannel({ requestJson: async () => ({ status: 200, headers: {}, data: { accessToken: 'new-token', expiresIn: 3600 }, rawText: '{}' }) });
    const refreshed = await pod.refreshCredentials({ id: 'kiro-1', credentials: { refreshToken: 'rt', region: 'us-east-1' } });
    assert.equal(refreshed.credentials.accessToken, 'new-token');
    assert.equal(refreshed.credentials.refreshToken, 'rt');
    assert.ok(refreshed.credentials.expiresAt > Date.now());

    const models = await pod.syncModels({});
    assert.ok(models.length >= 10 && models.some((m) => m.modelId === 'claude-sonnet-4.5'));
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

test('Kiro usage camelCase + new-pod cooldown never NaN (deep-test regressions)', async () => {
    const { parseUpstreamStreamToCanonical } = await import('../dist/core/protocol/stream-translator.js');
    const { createKiroChannel } = await import('../dist/channels/kiro/index.js');
    const { createAwsQuickChannel } = await import('../dist/channels/aws-quick/index.js');

    // 1. Kiro reports camelCase usage; it must not be dropped (billing would be 0).
    async function* kiroChunks() {
        yield Buffer.from('{"usage":{"inputTokens":12,"outputTokens":3,"cacheReadInputTokens":5}}{"stop":true}');
    }
    const evs = [];
    for await (const e of parseUpstreamStreamToCanonical('kiro-native', kiroChunks())) evs.push(e);
    const usage = evs.find((e) => e.type === 'usage');
    assert.ok(usage, 'kiro camelCase usage must yield a usage event');
    // input folds cache_read into input (Anthropic semantics): 12 fresh + 5 cached = 17
    assert.equal(usage.input, 17);
    assert.equal(usage.output, 3);
    assert.equal(usage.cached, 5);

    // 2. Cooldowns must be finite even when parseUpstreamQuotaCooldownMs returns undefined.
    const kiroPod = createKiroChannel({});
    const quickPod = createAwsQuickChannel({});
    for (const v of [kiroPod.getUpstreamCooldownMs(418, 'teapot'), quickPod.getUpstreamCooldownMs(418, 'teapot')]) {
        assert.ok(Number.isFinite(v) && v > 0, `cooldown must be finite positive, got ${v}`);
    }
});

test('65. 429 & Quota Optimization Regressions: ZCode 3009/529/model-bucket, AutoClaw 810001/402, AWS/Kiro ordering, budget clamp & AIMD', async () => {
    const { classifyZCodeUpstreamError, getZCodeUpstreamCooldownMs } = await import('../dist/channels/zcode-shared/disguise.js');
    const { classifyAutoClawError } = await import('../dist/channels/autoclaw-shared/core.js');
    const { createAwsQuickChannel } = await import('../dist/channels/aws-quick/index.js');
    const { createKiroChannel } = await import('../dist/channels/kiro/index.js');
    const { createCustomApiChannel, pickCustomApiKey, acquireCustomApiKeySlot, releaseCustomApiKeySlot, isCustomApiPoolSaturationError } = await import('../dist/channels/custom-api/index.js');
    const { parseUpstreamQuotaCooldownMs } = await import('../dist/core/router/quota-cooldown.js');
    const { sanitizeThirdPartyAnthropicBody } = await import('../dist/core/protocol/canonical.js');
    const { GlobalSmartRouter, hasDepletedModelBucket } = await import('../dist/core/router/global-smart-router.js');

    // 1. ZCode 3009 / 529 -> concurrency_limited; Start Plan balance -> quota_limited (30m)
    assert.equal(classifyZCodeUpstreamError('intl', 429, { code: 3009, msg: 'Model is busy.' }), 'concurrency_limited');
    assert.equal(classifyZCodeUpstreamError('intl', 529, { error: { type: 'overloaded_error', code: '1305', message: 'overloaded' } }), 'concurrency_limited');
    const startPlanMsg = 'Insufficient Start Plan balance. Switch models or subscribe to a Coding Plan.';
    assert.equal(classifyZCodeUpstreamError('intl', 429, startPlanMsg), 'quota_limited');
    assert.equal(getZCodeUpstreamCooldownMs(429, startPlanMsg), 30 * 60_000);

    // 2. Per-model bucket depletion awareness (ZCode GLM-5.4=0, GLM-5.3-Flash=5M)
    const futureExp = Date.now() + 86_400_000;
    const zAcc = {
        id: 'zc-bucket-1',
        channelId: 'zcode-intl',
        remainCredits: 5_000_000,
        quotaDetail: {
            packages: [
                { id: 'b1', name: 'GLM-5.4', remain: 0, total: 100_000_000, expiresAt: futureExp },
                { id: 'b2', name: 'GLM-5.3-Flash', remain: 5_000_000, total: 5_000_000, expiresAt: futureExp },
            ],
        },
    };
    assert.equal(hasDepletedModelBucket(zAcc, 'glm-5.4', 'glm-5.4'), true, 'depleted GLM-5.4 bucket must be skipped');
    assert.equal(hasDepletedModelBucket(zAcc, 'glm-5.3-flash', 'glm-5.3-flash'), false, 'non-empty GLM-5.3-Flash bucket remains eligible');
    const genericAcc = { id: 'ac-1', channelId: 'autoclaw-cn', remainCredits: 200, quotaDetail: { packages: [{ id: 'reward', name: '奖励积分', remain: 200 }] } };
    assert.equal(hasDepletedModelBucket(genericAcc, 'glm-5.4', 'glm-5.4'), false, 'generic non-model bucket must never be falsely blocked');

    // 3. AutoClaw 810001 pay-view & 402 Insufficient points + OpenCode Free usage limit
    assert.equal(classifyAutoClawError(403, { code: 810001, action: { kind: 'pay-view' } }), 'quota_limited');
    assert.equal(parseUpstreamQuotaCooldownMs(403, { code: 810001, action: { kind: 'pay-view' } }), 30 * 60_000);
    assert.equal(parseUpstreamQuotaCooldownMs(402, { message: 'Insufficient points' }), 30 * 60_000);
    assert.equal(parseUpstreamQuotaCooldownMs(429, { error: { message: 'Free usage limit reached.' } }), 30 * 60_000);

    // 4. AWS Quick & Kiro ordering fix + automated check content_blocked
    const quickPod = createAwsQuickChannel({});
    const kiroPod = createKiroChannel({});
    assert.equal(quickPod.classifyUpstreamError(429, 'LimitExceededException'), 'concurrency_limited');
    assert.equal(quickPod.classifyUpstreamError(429, 'ThrottlingException'), 'concurrency_limited');
    assert.equal(quickPod.classifyUpstreamError(502, 'That content did not pass our automated check. Try asking again.'), 'content_blocked');
    assert.equal(kiroPod.classifyUpstreamError(429, 'ThrottlingException'), 'concurrency_limited');
    assert.equal(kiroPod.classifyUpstreamError(502, 'That content did not pass our automated check.'), 'content_blocked');

    // 5. Third-party Anthropic thinking.budget_tokens clamped <= 32000
    const sanitizedAnth = sanitizeThirdPartyAnthropicBody({
        model: 'deepseek-flash',
        max_tokens: 32000,
        thinking: { type: 'enabled', budget_tokens: 64000 },
        messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(sanitizedAnth.thinking.budget_tokens, 32000);
    assert.ok(sanitizedAnth.max_tokens > 32000);

    // 6. Custom-API pool saturation detection + per-key in-flight spreading
    const capiPod = createCustomApiChannel({});
    assert.equal(capiPod.classifyUpstreamError(429, { error: { type: 'rate_limit_error', message: 'resource pool instance tpm exhausted' } }), 'concurrency_limited');
    assert.equal(isCustomApiPoolSaturationError(429, 'resource pool instance tpm exhausted'), true);
    const multiAcc = {
        id: 'capi-spread-1',
        credentials: { baseUrl: 'https://example.com/v1', apiKey: 'sk-k1,sk-k2,sk-k3', keyStrategy: 'priority' },
    };
    const kA = pickCustomApiKey(multiAcc, { model: 'deepseek-flash' });
    assert.equal(kA.key, 'sk-k1');
    const slotA = acquireCustomApiKeySlot(multiAcc.id, kA.key);
    try {
        const kB = pickCustomApiKey(multiAcc, { model: 'deepseek-flash' });
        assert.equal(kB.key, 'sk-k2', 'in-flight Key #1 must yield to idle Key #2');
    } finally {
        releaseCustomApiKeySlot(slotA);
    }

    // 7. AIMD adaptive concurrency cap drops on concurrency_limited and recovers on successes
    const aimdRouter = new GlobalSmartRouter({ listChannelAccounts: () => [], findRoute: () => null });
    const aimdAcc = { id: 'aimd-acc-1', maxConcurrency: 4 };
    assert.equal(aimdRouter.getEffectiveMaxConcurrency(aimdAcc), 4);
    aimdRouter.recordAdaptiveConcurrencyHit(aimdAcc, 4);
    assert.equal(aimdRouter.getEffectiveMaxConcurrency(aimdAcc), 3);
    for (let i = 0; i < 8; i++) aimdRouter.recordAdaptiveConcurrencySuccess(aimdAcc);
    assert.equal(aimdRouter.getEffectiveMaxConcurrency(aimdAcc), 4);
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
            if (acc.channelId === 'autoclaw-cn') {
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
        // Scenario A: 4 exhausted autoclaw-cn accounts (402) + 1 healthy autoclaw-intl account -> must cascade after 2 failures instead of burning all 4!
        for (let i = 1; i <= 4; i++) {
            await app.inject({
                method: 'POST',
                url: '/api/channels/autoclaw-cn/accounts',
                payload: { name: `ac-cn-${i}`, enabled: true, proxyMode: 'direct', credentials: { accessToken: `tok-cn-${i}` } },
            });
        }
        await app.inject({
            method: 'POST',
            url: '/api/channels/autoclaw-intl/accounts',
            payload: { name: 'ac-intl-1', enabled: true, proxyMode: 'direct', credentials: { accessToken: 'tok-intl-1' } },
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
                    { channelId: 'autoclaw-cn', upstreamModel: 'zaicoding_glm-5.3', priority: 1, weight: 1, enabled: true },
                    { channelId: 'autoclaw-intl', upstreamModel: 'zaicoding_glm-5.3', priority: 2, weight: 1, enabled: true },
                ],
            },
        });
        assert.equal(routeARes.statusCode, 200, `Route A create failed: ${routeARes.body}`);
        const resA = await app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            payload: { model: 'glm-5.4-cascade', messages: [{ role: 'user', content: 'hi' }], stream: false },
        });
        assert.equal(resA.statusCode, 200, `Expected cascade to autoclaw-intl 200, got ${resA.statusCode}: ${resA.body}`);
        assert.equal(resA.headers['x-cph-channel'], 'autoclaw-intl');
        const cnTries = calls.filter((c) => c.ch === 'autoclaw-cn').length;
        assert.equal(cnTries, 2, `Expected fast cascade after 2 autoclaw-cn 402s, got ${cnTries}`);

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

    // 1. Every single channel in CHANNEL_IDS has an explicit billing profile (including kiro & aws-quick)
    for (const cid of CHANNEL_IDS) {
        assert.ok(CHANNEL_BILLING_PROFILES[cid], `Missing CHANNEL_BILLING_PROFILES entry for ${cid}`);
    }
    assert.equal(CHANNEL_BILLING_PROFILES["kiro"].billingUnit, "Credits");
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

        const caAcc = accRepo.create("codearts", { name: "ca-fast", credentials: { token: "c" }, weight: 10, remainCredits: 4000 });
        const ocAcc = accRepo.create("opencode", { name: "oc-free", credentials: { apiKey: "k" }, weight: 10 });
        modelRepo.upsert("workbuddy-cn", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "1.0x", maxInputTokens: 300000 } });
        modelRepo.upsert("codearts", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "1.0x", maxInputTokens: 1000000 } });
        modelRepo.upsert("opencode", { modelId: "m-test", upstreamId: "m-test", displayName: "m-test", enabled: true, capabilities: { credits: "0x", maxInputTokens: 300000 } });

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
            resolveModelMultiplier: (cid, m) => (cid === "opencode" ? 0 : 1),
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
                { channelId: "codearts", upstreamModel: "m-test", priority: 2, weight: 1, enabled: true },
            ],
        });
        for (let i = 0; i < 4; i++) {
            gsr.recordAccountHealth(wbHeavy.id, { success: false, rateLimited: true });
            gsr.recordAccountHealth(wbLight.id, { success: false, rateLimited: true });
            gsr.recordAccountHealth(caAcc.id, { success: true, latencyMs: 500, ttftMs: 200 });
        }
        const hLease = await gsr.acquireRouteLease("m-health", {});
        assert.equal(hLease.channelId, "codearts", "smart-health must prefer healthy fast codearts over failing P1 workbuddy-cn");
        gsr.releaseLease(hLease, { success: true, latencyMs: 450, ttftMs: 180 });

        // 3. cost-first: picks free opencode over paid channels even at lower priority
        routerRepo.upsert({
            unifiedModel: "m-cost",
            displayName: "Cost Test",
            strategy: "cost-first",
            stickyTtlSec: 0,
            queueTimeoutMs: 5000,
            enabled: true,
            targets: [
                { channelId: "workbuddy-cn", upstreamModel: "m-test", priority: 1, weight: 1, maxContextTokens: 300000, enabled: true },
                { channelId: "codearts", upstreamModel: "m-test", priority: 2, weight: 1, maxContextTokens: 1000000, enabled: true },
                { channelId: "opencode", upstreamModel: "m-test", priority: 3, weight: 1, maxContextTokens: 300000, enabled: true },
            ],
        });
        const cLease = await gsr.acquireRouteLease("m-cost", {});
        assert.equal(cLease.channelId, "opencode", "cost-first must prefer free opencode channel");
        gsr.releaseLease(cLease, { success: true, latencyMs: 300, ttftMs: 120 });

        // Seed 24h logs for telemetry + optimizer test
        statsRepo.recordRequest({ channelId: "codearts", accountId: caAcc.id, proxyId: null, model: "m-cost", upstreamModel: "m-test", statusCode: 200, inputTokens: 1000, outputTokens: 100, cachedTokens: 0, latencyMs: 800, ttftMs: 300, outputTps: 180 });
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
            assert.ok(rBody.targetTelemetry && rBody.targetTelemetry["codearts::m-test"], "GET /routes must include 24h targetTelemetry");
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
            assert.equal(sim.selected.channelId, "codearts", "350K simulation must overflow past 300K targets to 1M codearts");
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
        assert.equal(listedAcc.renewal.badge, "可续期·桌面v2", "account renewal badge must reflect attested desktop-v2 session");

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

        // Adding to autoclaw-cn MUST start independently at p1 (NOT p2!)
        const acPeek = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=autoclaw-cn" })).json();
        assert.equal(acPeek.cursorKey, "channel:autoclaw-cn");
        assert.equal(acPeek.nextProxy.id, p1.id, "autoclaw-cn cursor must be independent of phanthy-work");

        const ac1 = (await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/accounts",
            payload: { name: "AC-1", proxyMode: "auto", credentials: { accessToken: "ac-1" } },
        })).json().account;
        assert.equal(ac1.proxyId, p1.id, "autoclaw-cn #1 must independently pick p1");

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
        assert.equal(listPx.proxies.find((p) => p.id === p1.id).channelCounts["autoclaw-cn"], 1);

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

        // Meanwhile autoclaw-cn still has free slot on p2 -> MUST SUCCEED and pick p2!
        const acPeek2 = (await app.inject({ method: "GET", url: "/api/proxies/next?channelId=autoclaw-cn" })).json();
        assert.equal(acPeek2.capReached, false);
        assert.equal(acPeek2.nextProxy.id, p2.id);
        assert.equal(acPeek2.proxyBoundInChannel, 0);
        assert.equal(acPeek2.maxAccountsPerProxy, 1);
        const ac2 = await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/accounts",
            payload: { name: "AC-2", proxyMode: "auto", credentials: { accessToken: "ac-2" } },
        });
        assert.equal(ac2.statusCode, 200, ac2.body);
        assert.equal(ac2.json().account.proxyId, p2.id);

        // And autoclaw-cn #3 now hits global cap 1 -> 409!
        const ac3 = await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/accounts",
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

        // Batch bind-proxy to explicit full IP returns 409 for autoclaw-cn (global cap 1)
        const ac2Acc = ac2.json().account;
        const acBatchFail = await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/accounts/batch",
            payload: { accountIds: [ac1.id, ac2Acc.id], action: "bind-proxy", proxyMode: "bound", proxyId: p1.id },
        });
        assert.equal(acBatchFail.statusCode, 409, acBatchFail.body);

        // Batch bind-proxy with proxyMode='auto' rebalancing ALREADY-BOUND accounts at full capacity MUST SUCCEED (no false 409!)
        const acBatchAutoRebalance = await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/accounts/batch",
            payload: { accountIds: [ac1.id, ac2Acc.id], action: "bind-proxy", proxyMode: "auto" },
        });
        assert.equal(acBatchAutoRebalance.statusCode, 200, acBatchAutoRebalance.body);
        assert.equal(acBatchAutoRebalance.json().affected, 2);
        const acAfterRebal = (await app.inject({ method: "GET", url: "/api/channels/autoclaw-cn/accounts" })).json().accounts;
        assert.equal(new Set(acAfterRebal.map((a) => a.proxyId)).size, 2, "Rebalanced accounts must span both proxies cleanly");

        // login/start returns 409 (not 400) when channel proxies hit per-IP cap
        const loginStartFull = await app.inject({
            method: "POST",
            url: "/api/channels/autoclaw-cn/login/start",
            payload: { mode: "paste_callback", proxyMode: "auto" },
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

test("79. v1.6.5: 24-Channel & Stream Translator Regressions — Gemini usage/query, CodeArts APIG.0602 & TM.00001050/10051, Raccoon Kimi temp=1 & 100041, history-sanitizer _thinking_blocks, PhanthyWork, Kiro/AWS-Quick & Doubao", async () => {
    const { parseGeminiSseStream, parseKiroNativeStream } = await import("../dist/core/protocol/stream-translator.js");
    const { sanitizeToolHistory } = await import("../dist/core/disguise/history-sanitizer.js");
    const { classifyCodeArtsUpstreamError, createCodeArtsChannel } = await import("../dist/channels/codearts/index.js");
    const { createRaccoonChannel } = await import("../dist/channels/raccoon/index.js");
    const { createPhanthyWorkChannel } = await import("../dist/channels/phanthy-work/index.js");
    const { buildKiroPayload, createKiroChannel } = await import("../dist/channels/kiro/index.js");
    const { createAwsQuickChannel } = await import("../dist/channels/aws-quick/index.js");
    const { classifyOfficeAceUpstreamError, createOfficeAceChannel } = await import("../dist/channels/officeace/index.js");
    const { classifyStepCodeUpstreamError, createStepCodeChannel } = await import("../dist/channels/stepcode/index.js");
    const { classifyKimiWorkUpstreamError, createKimiWorkChannel } = await import("../dist/channels/kimi-work/index.js");
    const { buildDoubaoToolTurn, mergeCookieHeaders, classifyDoubaoUpstreamError } = await import("../dist/channels/doubao-shared/index.js");

    // 1. Gemini SSE usage fields (input/output/cached) are now properly populated!
    async function* geminiChunks() {
        yield Buffer.from(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 40, cachedContentTokenCount: 100, thoughtsTokenCount: 15 } })}\n\n`);
    }
    const gemEvents = [];
    for await (const ev of parseGeminiSseStream(geminiChunks())) gemEvents.push(ev);
    const gemUsage = gemEvents.find((e) => e.type === "usage");
    assert.equal(gemUsage?.input, 250);
    assert.equal(gemUsage?.output, 55, "Gemini output includes candidatesTokenCount (40) + thoughtsTokenCount (15)");
    assert.equal(gemUsage?.cached, 100);
    assert.equal(gemUsage?.reasoningTokens, 15);

    // 2. history-sanitizer strips _thinking_blocks when preserveAnthropicThinkingMeta is false
    const sanHist = sanitizeToolHistory([
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo", thinking_signature: "s", _redacted_thinking: ["r"], _thinking_blocks: [{ type: "thinking", thinking: "t" }] },
    ]);
    assert.equal(sanHist.messages[1]._thinking_blocks, undefined);
    assert.equal(sanHist.messages[1].thinking_signature, undefined);

    // 3. CodeArts regressions: TM.00001050 / TM.000010051 quota, APIG.0602 auth, bare 'thinking.signature' NOT auth, kimi temp=1
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: "TM.00001050", error_msg: "您的积分已耗尽" }), "quota_limited");
    assert.equal(classifyCodeArtsUpstreamError(403, { error_code: "TM.000010051", error_msg: "使用权益已耗尽" }), "quota_limited");
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: "APIG.0602", error_msg: "security token has expired" }), "token_expired");
    assert.equal(classifyCodeArtsUpstreamError(400, { error_code: "4000", error_msg: "invalid thinking signature field" }), "fatal");
    const caPod = createCodeArtsChannel(null);
    const caKimiReq = caPod.prepareChatRequest({ id: "ca1", credentials: { accessKey: "AK", secretKey: "SK" } }, {
        upstreamModel: "kimi-k2.6-vl",
        stream: true,
        body: { temperature: 0.3, top_p: 0.9, max_completion_tokens: 2048, text: { format: { type: "text" } }, messages: [{ role: "developer", content: "rules" }, { role: "user", content: "hi" }] },
    });
    assert.equal(caKimiReq.body.temperature, 1);
    assert.equal(caKimiReq.body.top_p, undefined);
    assert.equal(caKimiReq.body.text, undefined);
    assert.equal(caKimiReq.body.max_tokens, 2048);
    assert.equal(caKimiReq.body.messages[0].role, "system");

    // 4. Raccoon regressions: kimi-k3.1-pro temp=1, 100041 content_blocked, "endpoints" not quota_limited
    const racPod = createRaccoonChannel(null);
    const racKimiReq = racPod.prepareChatRequest({ id: "r1", credentials: { accessToken: "tok" } }, {
        upstreamModel: "kimi-k3.1-pro",
        stream: true,
        body: { temperature: 0.5, top_p: 0.8, text: { format: { type: "text" } }, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(racKimiReq.body.model, "sn-kimi-k3-1-pro-p");
    assert.equal(racKimiReq.body.temperature, 1);
    assert.equal(racKimiReq.body.top_p, undefined);
    assert.equal(racKimiReq.body.text, undefined);
    assert.equal(racPod.classifyUpstreamError(400, { code: 100041, msg: "Inappropriate input/output rejected for security reasons" }), "content_blocked");
    assert.equal(racPod.classifyUpstreamError(400, { message: "invalid endpoints parameter" }), "fatal");

    // 5. PhanthyWork: getUpstreamCooldownMs exists, generic 400 -> fatal, Anthropic native sanitized
    const pwPod = createPhanthyWorkChannel(null);
    assert.equal(typeof pwPod.getUpstreamCooldownMs, "function");
    assert.equal(pwPod.classifyUpstreamError(400, { error: { message: "invalid tool_choice" } }), "fatal");
    const pwAnth = pwPod.prepareChatRequest({ id: "pw1", credentials: { accessToken: "tok-pw" } }, {
        upstreamModel: "Phana-5.5o",
        rawProtocol: "anthropic",
        stream: true,
        clientHeaders: { "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14" },
        rawBody: { model: "Phana-5.5o", max_tokens: 4096, temperature: 0.5, output_config: { effort: "high" }, thinking: { type: "adaptive", display: "updates" }, messages: [{ role: "user", content: "hi" }] },
        body: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(pwAnth.headers["anthropic-beta"], "interleaved-thinking-2025-05-14");
    assert.equal(pwAnth.body.thinking.type, "enabled");
    assert.equal(pwAnth.body.temperature, undefined);

    // 6. Kiro: >64-char tool name shortened & restored cleanly, input is too long -> fatal
    const kiroPod = createKiroChannel(null);
    assert.equal(kiroPod.classifyUpstreamError(400, { message: "Input is too long." }), "fatal");
    const longToolName = "mcp__super_long_enterprise_server__execute_complex_database_migration_tool_v2";
    assert.ok(longToolName.length > 64);
    const kiroReq = kiroPod.prepareChatRequest({ id: "k1", credentials: { accessToken: "at", region: "us-east-1" } }, {
        upstreamModel: "claude-sonnet-4.6",
        stream: true,
        body: {
            messages: [{ role: "developer", content: "sys" }, { role: "user", content: "run tool" }],
            tools: [{ type: "function", function: { name: longToolName, description: "desc", parameters: { type: "object", properties: {} } } }],
        },
    });
    const sentShortName = kiroReq.body.conversationState.currentMessage.userInputMessage.userInputMessageContext.tools[0].toolSpecification.name;
    assert.ok(sentShortName.length <= 64);
    assert.equal(kiroReq.streamOptions.toolNameMap[sentShortName], longToolName);
    async function* kiroToolChunks() {
        yield Buffer.from(JSON.stringify({ name: sentShortName, toolUseId: "tu_k1", input: { ok: true }, stop: true }));
    }
    const kiroEvs = [];
    for await (const e of parseKiroNativeStream(kiroToolChunks(), kiroReq.streamOptions)) kiroEvs.push(e);
    assert.equal(kiroEvs.find((e) => e.type === "tool_call")?.name, longToolName, "Kiro stream parser must restore >64-char original tool name");

    // 7. AWS Quick: 64KB / context-length -> fatal (not content_blocked), 403 -> token_expired
    const aqPod = createAwsQuickChannel(null);
    assert.equal(aqPod.classifyUpstreamError(400, "Frame exceeds 64 KB limit"), "fatal");
    assert.equal(aqPod.classifyUpstreamError(400, "context length exceeded"), "fatal");
    assert.equal(aqPod.classifyUpstreamError(403, "Forbidden"), "token_expired");

    // 8. OfficeAce / StepCode / Kimi-Work / Doubao: "too many tokens" -> fatal, history sanitized, Doubao Max-Age=0 cookie expiry regex fixed
    assert.equal(classifyOfficeAceUpstreamError(400, "too many tokens in prompt"), "fatal");
    assert.equal(classifyStepCodeUpstreamError(400, "too many tokens in prompt"), "fatal");
    assert.equal(classifyKimiWorkUpstreamError(400, "too many tokens in prompt"), "fatal");
    assert.equal(classifyDoubaoUpstreamError(400, "too many tokens in prompt"), "fatal");
    const oaReq = createOfficeAceChannel(null).prepareChatRequest({ id: "oa1", credentials: { modelAppKey: "k", modelAppSecret: "s" } }, {
        upstreamModel: "kimi-k2.6",
        stream: true,
        body: { temperature: 0.4, messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "orphan", content: "x" }] },
    });
    assert.equal(oaReq.body.temperature, 1);
    assert.ok(!oaReq.body.messages.some((m) => m.role === "tool" && m.tool_call_id === "orphan"), "OfficeAce must sanitize orphan tool messages");
    const scReq = createStepCodeChannel(null).prepareChatRequest({ id: "sc1", credentials: { apiKey: "sk-step" } }, {
        upstreamModel: "step-5",
        stream: true,
        body: { messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "orphan", content: "x" }] },
    });
    assert.ok(!scReq.body.messages.some((m) => m.role === "tool" && m.tool_call_id === "orphan"), "StepCode must sanitize orphan tool messages");
    const kwReq = createKimiWorkChannel(null).prepareChatRequest({ id: "kw1", credentials: { workToken: "wt" } }, {
        upstreamModel: "k3d1-agent",
        stream: true,
        body: { temperature: 0.2, reasoning_effort: "medium", messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "orphan", content: "x" }] },
    });
    assert.equal(kwReq.body.temperature, 1);
    assert.equal(kwReq.body.reasoning_effort, "high");
    assert.ok(!kwReq.body.messages.some((m) => m.role === "tool" && m.tool_call_id === "orphan"), "Kimi-Work must sanitize orphan tool messages");
    const mergedCookie = mergeCookieHeaders("foo=bar; keep=1", ["foo=deleted; Max-Age=0"]);
    assert.ok(!mergedCookie.includes("foo="), "Doubao mergeCookieHeaders must honor Max-Age=0");
    assert.ok(mergedCookie.includes("keep=1"));
    const dbTurn = buildDoubaoToolTurn({
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
        tool_choice: { type: "custom", name: "read_file" },
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(5000) } }, { type: "text", text: "hi" }] }],
    });
    assert.equal(dbTurn.forced, true);
    assert.ok(!dbTurn.prompt.includes("A".repeat(200)), "Doubao tool turn must omit huge inline base64 data URIs");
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
    assert.equal(audit.versionRows.length, 24);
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
        assert.equal(defCfg.enabled, false, "disguise watch must be opt-in (disabled by default)");
        assert.equal(defCfg.intervalMin, 60);
        assert.throws(() => mgr.saveConfig({ intervalMin: 7 }), /巡检周期仅支持/);
        const saved = mgr.saveConfig({ enabled: true, intervalMin: 30, downloadEnabled: false, notifyWebhook: true });
        assert.equal(saved.config.enabled, true);
        assert.equal(saved.config.intervalMin, 30);
        assert.equal(defCfg.autoDeploy, false, "autoDeploy must default off (selective)");
        assert.equal(defCfg.autoPush, false, "autoPush must default off (selective)");

        resetDynamicClientVersions();
        const mockFetcher = async (url) => {
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.7-win.exe" } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.12.5" }) };
            if (url.includes("autoglm.aminer.cn")) return { ok: true, text: async () => "version: 2.9.0\n" };
            if (url.includes("autoglm-public-oss.z.ai")) return { ok: true, text: async () => "version: 2.9.1\n" };
            if (url.includes("marketplace.visualstudio.com")) return { ok: true, json: async () => ({ results: [{ extensions: [{ versions: [{ version: "26.11.400" }] }] }] }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("pypi.org/pypi/kimi-cli")) return { ok: true, json: async () => ({ info: { version: "1.52.0" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.3" }) };
            if (url.includes("anomalyco/opencode")) return { ok: false, status: 302, headers: { get: () => "https://github.com/anomalyco/opencode/releases/tag/v2.6.7" } };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.1\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.51.0"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.1" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("@openai/codex")) return { ok: true, json: async () => ({ version: "0.179.0" }) };
            if (url.includes("@google/gemini-cli")) return { ok: true, json: async () => ({ version: "0.74.1" }) };
            if (url.includes("download.desktop.kiro.dev")) return { ok: true, json: async () => ({ currentRelease: "1.7.76" }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.38" }] } } } }) };
            if (url.includes("loomyad.xunfei.cn")) return { ok: true, json: async () => ({ data: { version: "2.0.2" } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.81.0" }) };
            if (url.includes("@ai-sdk/provider-utils/latest")) return { ok: true, json: async () => ({ version: "5.0.98" }) };
            throw new Error("unexpected url " + url);
        };

        const r1 = await mgr.runCheck({ trigger: "manual", fetcher: mockFetcher });
        assert.equal(r1.ok, true);
        assert.equal(r1.newlyDetected.length, 1, "only raccoon should be detected as updated");
        assert.equal(r1.newlyDetected[0].key, "raccoon");
        assert.equal(r1.newlyDetected[0].to, "1.3.7");
        assert.equal(r1.pendingUpdates.length, 1);
        assert.equal(alerts.length, 1, "fresh update must fire one webhook alert");
        assert.equal(alerts[0].a.event, "client_version_update");
        assert.ok(alerts[0].o.dedupeKey.includes("raccoon:1.3.7"));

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
        assert.equal(st.state.previousVersions.raccoon, "1.3.6");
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
        const actDeploy = await mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.7", pushAfterDeploy: false });
        assert.equal(actDeploy.ok, true);
        assert.equal(actDeploy.results[0].ok, true);
        assert.equal(actDeploy.results[0].result.status, "deployed");
        assert.equal(deployCalls.length, 1);
        assert.equal(deployCalls[0].key, "raccoon");
        assert.equal(pushCalls.length, 0, "deploy without pushAfterDeploy must not push");
        assert.equal(actDeploy.pendingUpdates[0].deploy.status, "deployed");

        const partial = await mgr.performUpdateAction({ action: "push", key: "raccoon", to: "1.3.7" });
        assert.equal(partial.ok, false, 'one of two targets is not full success');
        assert.equal(partial.results[0].result.pushedCount, 1);
        assert.equal(partial.pendingUpdates.length, 1, 'a partial push must remain retryable');
        const retry = await mgr.runCheck({ trigger: 'manual', fetcher: mockFetcher });
        assert.equal(retry.pendingUpdates.length, 1, 'a scheduled refresh must not erase a failed push');
        mgr.onPushUpdate = async (key, version) => { pushCalls.push({ key, version }); return { ok: true, pushedCount: 2, totalTargets: 2 }; };
        const actPush = await mgr.performUpdateAction({ action: "push", key: "raccoon", to: "1.3.7" });
        assert.equal(actPush.results[0].ok, true);
        assert.equal(actPush.results[0].result.status, "pushed");
        assert.equal(pushCalls.length, 2);
        assert.equal(actPush.results[0].result.pushedCount, 2);
        assert.equal(actPush.pendingUpdates.length, 0, "deployed + pushed update must resolve immediately, not at the next check");
        assert.ok(mgr.getStatus().state.history.some((h) => h.type === "update-resolved" && h.key === "raccoon" && h.to === "1.3.7"));

        // Re-detect the same version (runtime reset to baseline) to exercise the dismiss path
        resetDynamicClientVersions();
        const r3 = await mgr.runCheck({ trigger: "manual", fetcher: mockFetcher });
        assert.equal(r3.pendingUpdates.length, 1, "update must be detected again after runtime reset");

        const actDismiss = await mgr.performUpdateAction({ action: "dismiss", key: "raccoon", to: "1.3.7" });
        assert.equal(actDismiss.ok, true);
        assert.equal(actDismiss.pendingUpdates.length, 0, "dismiss must remove the pending entry");
        await assert.rejects(() => mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.7" }), /未找到对应的待同步更新项/);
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
        assert.equal(sJson.config.enabled, false);
        assert.ok(sJson.bakedDefaults && sJson.bakedDefaults.raccoon);
        assert.ok(sJson.snapshot && sJson.snapshot.clients && Object.keys(sJson.snapshot.clients).length === 24);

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
        assert.equal(auditRes.json().audit.versionRows.length, 24);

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

test("81. v1.8.0: Bohrium (bohrium · 玻尔科学空间) — 3-Protocol Gateway, Photon-Only Key Auto-Create, JWT Renewal, All 7 Gift/Task/Invite Activities, Billing Profile & UI Parity", async () => {
    const fsMod = await import("node:fs");
    const {
        BOHRIUM_GATEWAY_BASE,
        BOHRIUM_SIGMA_CHAT_URL,
        BOHRIUM_DEFAULT_MODELS,
        createBohriumChannel,
        parseBohriumSessionInput,
        ensureBohriumGatewayKey,
        refreshBohriumToken,
        resolveBohriumProtocol,
        sanitizeBohriumText,
    } = await import("../dist/channels/bohrium/index.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { classifyActivity } = await import("../dist/core/scheduler/activity-catalog.js");
    const { classifyLegacyAccountChannel } = await import("../dist/core/importer/legacy-importer.js");

    // Helper: create a realistic RS256-shaped JWT containing userId/orgId/exp
    const makeJwt = (payloadObj) => {
        const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
        const pay = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
        return `${hdr}.${pay}.sig_test_bohrium_123456`;
    };
    const futureExpSec = Math.floor(Date.now() / 1000) + 60 * 86400;
    const nearExpSec = Math.floor(Date.now() / 1000) + 2 * 86400;
    const sampleJwt = makeJwt({ userId: 880123, orgId: 660456, exp: futureExpSec });
    const renewedJwt = makeJwt({ userId: 880123, orgId: 660456, exp: futureExpSec + 90 * 86400 });
    const nearExpJwt = makeJwt({ userId: 880123, orgId: 660456, exp: nearExpSec });
    const sampleKey = "cpa_testkey_9876543210abcdef";

    // 1. Credential parser formats: raw JWT, Cookie header, Magpie JSON, desktop .cookies array, pure cpa_ Key
    const pJwt = parseBohriumSessionInput({ brmToken: sampleJwt });
    assert.equal(pJwt.hasBrmToken, true);
    assert.equal(pJwt.uid, "880123");
    assert.equal(pJwt.orgId, "660456");

    const pCookie = parseBohriumSessionInput({ cookieHeader: `Cookie: foo=1; brmToken=${sampleJwt}; bar=2` });
    assert.equal(pCookie.credentials.brmToken, sampleJwt);

    const pMagpie = parseBohriumSessionInput({ sessionJson: JSON.stringify({ access: sampleKey, refresh: sampleJwt, uid: "880123", accountId: "DrBohr" }) });
    assert.equal(pMagpie.credentials.apiKey, sampleKey);
    assert.equal(pMagpie.credentials.brmToken, sampleJwt);
    assert.equal(pMagpie.nickname, "DrBohr");

    const pDesktop = parseBohriumSessionInput({ sessionJson: JSON.stringify([{ raw_cookie: `brmToken=${sampleJwt}; Path=/; HttpOnly` }]) });
    assert.equal(pDesktop.credentials.brmToken, sampleJwt);

    const pKeyOnly = parseBohriumSessionInput({ apiKey: sampleKey, inviteRef: "MYREF99" });
    assert.equal(pKeyOnly.hasApiKey, true);
    assert.equal(pKeyOnly.hasBrmToken, false);
    assert.equal(pKeyOnly.credentials.bindInviteRef, "MYREF99");

    // Sanitizer masks both JWT and cpa_ keys
    const masked = sanitizeBohriumText(`err token=${sampleJwt} key=${sampleKey}`);
    assert.ok(!masked.includes(sampleJwt) && !masked.includes(sampleKey));
    assert.ok(masked.includes("[token]") && masked.includes("[key]"));

    // 2. Mock transport covering portal, gateway, club, sb-cloud, platform-gateway & website
    let dailyDone = false;
    let writingReceived = false;
    let totalPhotons = 15000;
    let inviteCompleted = 4;
    let noviceDoneKeys = new Set();
    let createdKeyReqBody = null;
    let existingKeys = [];
    const queryEventCalls = [];

    const mockDoReq = async (opts) => {
        const u = String(opts.url || "");
        const m = String(opts.method || "GET").toUpperCase();

        if (u.endsWith("/portal-api/api-keys") && m === "GET") {
            return { status: 200, data: { code: 0, data: existingKeys } };
        }
        if (u.endsWith("/portal-config") && m === "GET") {
            return { status: 200, data: { payg_agreements: [{ key: "payg_tos", version: "2026.1" }] } };
        }
        if (u.endsWith("/portal-api/api-keys") && m === "POST") {
            createdKeyReqBody = opts.body;
            const created = { id: "key-new-1", key: sampleKey, name: opts.body.name, payment_method: opts.body.payment_method };
            existingKeys = [{ id: "key-new-1", name: opts.body.name, payment_method: opts.body.payment_method }];
            return { status: 200, data: { code: 0, data: created } };
        }
        if (u.includes("/portal-api/api-keys/") && u.endsWith("/reveal") && m === "POST") {
            return { status: 200, data: { code: 0, data: { key: sampleKey } } };
        }
        if (u.endsWith("/portal-api/overview")) {
            return { status: 200, data: { code: 0, data: { user_id: 880123, org_id: 660456, nickname: "SciResearcher" } } };
        }
        if (u.endsWith("/platform-gateway/v1/account/refresh_token") && m === "POST") {
            return { status: 200, data: { code: 0, data: { token: renewedJwt } } };
        }
        if (u.endsWith("/openapi/model-gateway/v1/models")) {
            return {
                status: 200,
                data: {
                    data: [
                        { id: "deepseek-v4.1-flash-1214", display_name: "DeepSeek V4.1 Flash", protocols: ["chat", "responses", "messages"], context_length: 131072, max_tokens: 32768, supports_reasoning: true, gateway: { capabilities: { tool_call: true }, reasoning: { supported: true, effort: { levels: ["low", "medium", "high"] } } } },
                        { id: "qwen4-max", display_name: "Qwen4 Max", protocols: ["chat", "responses", "messages"], context_length: 256000, max_tokens: 32768, supports_image_in: true, gateway: { capabilities: { tool_call: true }, modalities: { input: ["text", "image"] } } },
                        { id: "text-embedding-3", display_name: "Emb", protocols: ["embeddings"] },
                    ],
                },
            };
        }
        if (u.includes("/scix/llm/models")) {
            return {
                status: 200,
                data: {
                    data: [
                        { id: "deepseek-v4.1-flash-1214", presentation: { name: "DeepSeek V4.1 Flash", visible: true, usageMultiplier: 0.5 } },
                        { id: "qwen4-max", presentation: { name: "Qwen4 Max", visible: true, usageMultiplier: 2 } },
                    ],
                },
            };
        }
        if (u.includes("club.bohrium.com/api/plaza/tasks/claim") && m === "POST") {
            return { status: 200, data: { code: 0, data: {} } };
        }
        if (u.includes("club.bohrium.com/api/plaza/tasks") && m === "GET") {
            const st = dailyDone ? 1 : -1;
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        taskDate: "2026-12-16",
                        list: [
                            { taskKey: "bohrium_science_space_web", titleZh: "Web 端", status: st, rewardAmount: 100 },
                            { taskKey: "bohrium_science_space_client", titleZh: "客户端", status: st, rewardAmount: 100 },
                            { taskKey: "bohrium_literature_reading", titleZh: "文献阅读", status: st, rewardAmount: 100 },
                            { taskKey: "bohrium_academic_writing", titleZh: "学术写作", status: st, rewardAmount: 100 },
                            { taskKey: "bohrium_science_space_app", titleZh: "App 端", status: st, rewardAmount: 100 },
                        ],
                    },
                },
            };
        }
        if (u.includes("sb-cloud.dp.tech/api/v1/query-events") && m === "POST") {
            queryEventCalls.push(opts.body);
            if (opts.body?.task_key === "bohrium_science_space_client") {
                return { status: 400, data: { ok: false, error: "client_only" } };
            }
            if (queryEventCalls.length >= 4) dailyDone = true;
            if (inviteCompleted < 6 && opts.body?.task_key === "bohrium_science_space_web") {
                inviteCompleted += 1;
            }
            return { status: 200, data: { ok: true } };
        }
        if (u.includes("/scix/llm/chat/completions") && m === "POST") {
            assert.equal(opts.headers["X-SciX-Runtime"], "client");
            return { status: 200, data: "data: [DONE]\n\n" };
        }
        if (u.includes("/api/academic-writing/upgrade-reward")) {
            if (m === "GET") return { status: 200, data: { received: writingReceived } };
            writingReceived = true;
            totalPhotons += 20000;
            return { status: 200, data: { received: true, newlyGranted: true } };
        }
        if (u.includes("/scix/membership/client-activity")) {
            return { status: 200, data: { code: 0, data: { newUserBenefitFirstLogin: true, hasOldActivityLogin: false } } };
        }
        if (u.includes("/platform-gateway/v1/membership/receive_photon") && m === "POST") {
            assert.equal(opts.body?.eventSubject, "client_register");
            totalPhotons += 10000;
            return { status: 200, data: { code: 0, data: {} } };
        }
        if (u.includes("/platform-gateway/v1/novice_task/list")) {
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        tasks: [
                            { taskKey: "interest_tag_selection", taskNameZh: "选择兴趣标签", taskStatus: noviceDoneKeys.has("interest_tag_selection") ? 2 : 0 },
                            { taskKey: "open_paper_detail", taskNameZh: "查看论文详情", taskStatus: noviceDoneKeys.has("open_paper_detail") ? 2 : 0 },
                        ],
                        stageStatus: [{ completed: noviceDoneKeys.size >= 2, rewardDescZh: "200 光子" }],
                    },
                },
            };
        }
        if (u.includes("/platform-gateway/v1/novice_task/done") && m === "POST") {
            noviceDoneKeys.add(opts.body.action);
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        data: {
                            taskCompleted: true,
                            stageReward: noviceDoneKeys.size >= 2 ? { rewardType: "photon", rewardValue: 200, rewardDescZh: "200 光子" } : null,
                        },
                    },
                },
            };
        }
        if (u.includes("/platform-gateway/v1/activity/invite/ref")) {
            return { status: 200, data: { code: 0, data: { ref: "BOHR_TEST_REF" } } };
        }
        if (u.includes("/platform-gateway/v1/activity/invite/detail")) {
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        invitedCount: 3,
                        maxInvites: 200,
                        totalInviteReward: 15000,
                        invitee: {
                            status: "bound",
                            completedCount: inviteCompleted,
                            needCount: 6,
                            expired: false,
                            remainingDays: 5,
                            rewardNum: inviteCompleted >= 6 ? 10000 : 5000,
                            milestones: [
                                { count: 1, completed: true, rewardNum: 5000 },
                                { count: 6, completed: inviteCompleted >= 6, rewardNum: 5000 },
                            ],
                        },
                    },
                },
            };
        }
        if (u.includes("/platform-gateway/v1/benefits/quota/info")) {
            return {
                status: 200,
                data: { code: 0, data: { total: totalPhotons, quotaTotal: 5000, quotaAvailable: 4200, extraTotal: totalPhotons - 4200, nextResetDate: "2027-01-01" } },
            };
        }
        if (u.includes("/platform-gateway/v1/membership/info")) {
            return { status: 200, data: { code: 0, data: { level: "Plus", expireDate: "2027-02-01" } } };
        }
        if (u.includes("/bohrapi/v1/account/user/integral_page")) {
            return {
                status: 200,
                data: {
                    code: 0,
                    data: {
                        items: [
                            { id: "pk-1", name: "学术写作升级礼包", remaining: 20000, total: 20000, expireTime: Date.now() + 5 * 86400_000 },
                        ],
                    },
                },
            };
        }
        if (u.includes("/bohrapi/v1/account/user/integral")) {
            return { status: 200, data: { code: 0, data: { balance: totalPhotons } } };
        }
        throw new Error(`Unexpected mock URL: ${m} ${u}`);
    };

    // 3. Auto-create photon_only API key when none exists, then reveal when it exists
    const ensuredNew = await ensureBohriumGatewayKey(mockDoReq, sampleJwt);
    assert.equal(ensuredNew.apiKey, sampleKey);
    assert.equal(createdKeyReqBody.payment_method, "photon_only");
    assert.deepEqual(createdKeyReqBody.agreements, [{ key: "payg_tos", version: "2026.1" }]);
    const ensuredExisting = await ensureBohriumGatewayKey(mockDoReq, sampleJwt);
    assert.equal(ensuredExisting.apiKey, sampleKey);

    // 4. Token refresh
    const renewed = await refreshBohriumToken(mockDoReq, sampleJwt);
    assert.equal(renewed.brmToken, renewedJwt);

    // 5. Channel pod: 3-protocol routing + Sigma fallback + error classification + model sync
    const pod = createBohriumChannel({ requestJson: (_acc, opts) => mockDoReq(opts) });
    assert.equal(pod.meta.id, "bohrium");
    assert.equal(pod.meta.activities.length, 7);
    assert.ok(BOHRIUM_DEFAULT_MODELS.length >= 30);

    const accFull = { id: "acc-bohr-1", channelId: "bohrium", name: "bohr-test", credentials: { apiKey: sampleKey, brmToken: sampleJwt, uid: "880123", orgId: "660456", upstreamProtocol: "auto" } };
    const accJwtOnly = { id: "acc-bohr-2", channelId: "bohrium", name: "bohr-jwt", credentials: { brmToken: sampleJwt } };

    // OpenAI Chat
    const prepChat = pod.prepareChatRequest(accFull, { upstreamModel: "deepseek-v4.1-flash-1214", stream: true, body: { messages: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }], max_completion_tokens: 512 } });
    assert.equal(prepChat.url, `${BOHRIUM_GATEWAY_BASE}/chat/completions`);
    assert.equal(prepChat.headers.Authorization, `Bearer ${sampleKey}`);
    assert.equal(prepChat.body.messages[0].role, "system");
    assert.equal(prepChat.body.max_tokens, 512);
    assert.equal(prepChat.upstreamProtocol, "openai-chat");

    // Anthropic Messages (MUST use Authorization: Bearer, NOT x-api-key)
    const prepAnth = pod.prepareChatRequest(accFull, { upstreamModel: "qwen4-max", rawProtocol: "anthropic", rawBody: { model: "qwen4-max", max_tokens: 1024, messages: [{ role: "user", content: "hi" }] }, stream: false, body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(prepAnth.url, `${BOHRIUM_GATEWAY_BASE}/messages`);
    assert.equal(prepAnth.headers.Authorization, `Bearer ${sampleKey}`);
    assert.equal(prepAnth.headers["x-api-key"], undefined);
    assert.equal(prepAnth.headers["anthropic-version"], "2023-06-01");
    assert.equal(prepAnth.upstreamProtocol, "anthropic-messages");

    // OpenAI Responses
    const prepResp = pod.prepareChatRequest(accFull, { upstreamModel: "deepseek-v4.1-flash-1214", rawProtocol: "responses", stream: true, body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(prepResp.url, `${BOHRIUM_GATEWAY_BASE}/responses`);
    assert.equal(prepResp.upstreamProtocol, "openai-responses");

    // Sigma fallback when account has brmToken only
    const prepSigma = pod.prepareChatRequest(accJwtOnly, { upstreamModel: "dsflash-high", stream: false, body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(prepSigma.url, BOHRIUM_SIGMA_CHAT_URL);
    assert.equal(prepSigma.headers.Authorization, `Bearer ${sampleJwt}`);
    assert.equal(prepSigma.headers["X-Bohrium-Platform"], "web");

    // Error classification
    assert.equal(pod.classifyUpstreamError(401, { error: { message: "invalid api key" } }), "token_expired");
    assert.equal(pod.classifyUpstreamError(402, { error: { message: "光子不足" } }), "quota_limited");
    assert.equal(pod.classifyUpstreamError(429, { error: { message: "rate limit" } }), "quota_limited");
    assert.equal(pod.classifyUpstreamError(400, { error: { message: "content policy violation" } }), "content_blocked");
    assert.equal(pod.classifyUpstreamError(503, "upstream down"), "transient");

    // syncModels with Sigma multiplier enrichment
    const syncedModels = await pod.syncModels(accFull);
    assert.equal(syncedModels.length, 2);
    assert.equal(syncedModels.find((m) => m.modelId === "deepseek-v4.1-flash-1214").capabilities.credits, "0.5x");
    assert.equal(syncedModels.find((m) => m.modelId === "qwen4-max").capabilities.credits, "2x");
    assert.equal(syncedModels.find((m) => m.modelId === "qwen4-max").capabilities.vision, true);

    // 6. All 7 activities
    const awRes = await pod.executeActivity("academic_writing_reward", accFull);
    assert.equal(awRes.ok, true);
    assert.equal(awRes.claimedPoints, 20000);
    const awRes2 = await pod.executeActivity("academic_writing_reward", accFull);
    assert.equal(awRes2.ok, true);
    assert.equal(awRes2.alreadyClaimed, true);

    const deskRes = await pod.executeActivity("desktop_register_gift", accFull);
    assert.equal(deskRes.ok, true);
    assert.equal(deskRes.claimedPoints, 10000);

    const novRes = await pod.executeActivity("novice_tasks", accFull);
    assert.equal(novRes.ok, true);
    assert.equal(novRes.claimedPoints, 200);
    assert.match(novRes.message, /新手任务 2\/2 已完成/);

    const dailyRes = await pod.executeActivity("daily_checkin", accFull);
    assert.equal(dailyRes.ok, true);
    assert.match(dailyRes.message, /平台确认完成 5\/5/);

    const invActRes = await pod.executeActivity("invite_activity", accFull);
    assert.equal(invActRes.ok, true);
    assert.equal(invActRes.claimedPoints, 5000);
    assert.match(invActRes.message, /邀请活跃档达成/);

    const refActRes = await pod.executeActivity("get_invite_info", accFull);
    assert.equal(refActRes.ok, true);
    assert.equal(refActRes.referral.inviteCode, "BOHR_TEST_REF");
    assert.match(refActRes.referral.shareUrl, /bohrscience\/invite\?activityId=2&ref=BOHR_TEST_REF/);

    const balRes = await pod.executeActivity("get_balance", accFull);
    assert.equal(balRes.ok, true);
    assert.equal(balRes.quotaUpdate.remainKnown, true);
    assert.equal(balRes.quotaUpdate.remain, 45000);
    assert.equal(balRes.quotaUpdate.unit, "光子");
    assert.ok(balRes.quotaUpdate.packages.length >= 2);
    assert.ok(balRes.quotaUpdate.nearestExpiryAt > Date.now());

    // 7. Billing profile, renewal evaluation, scheduler proactive refresh, activity catalog & legacy importer
    assert.equal(CHANNEL_BILLING_PROFILES.bohrium.billingUnit, "光子");
    assert.equal(evaluateAccountRenewal(accFull).renewable, true);
    assert.equal(evaluateAccountRenewal({ channelId: "bohrium", credentials: { apiKey: sampleKey } }).status, "permanent");
    assert.equal(shouldProactivelyRefreshAccount("bohrium", { credentials: { brmToken: nearExpJwt, apiKey: sampleKey } }), true);
    assert.equal(shouldProactivelyRefreshAccount("bohrium", { credentials: { brmToken: sampleJwt, apiKey: sampleKey } }), false);
    assert.equal(classifyActivity("bohrium", { id: "daily_checkin" }).scheduleKind, "daily_checkin");
    assert.equal(classifyActivity("bohrium", { id: "academic_writing_reward" }).scheduleKind, "one_time");
    assert.equal(classifyActivity("bohrium", { id: "desktop_register_gift" }).scheduleKind, "one_time");
    assert.equal(classifyActivity("bohrium", { id: "novice_tasks" }).scheduleKind, "one_time");
    assert.equal(classifyActivity("bohrium", { id: "invite_activity" }).scheduleKind, "scheduled_recurring");
    assert.equal(classifyLegacyAccountChannel({ provider: "bohr" }), "bohrium");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://open.bohrium.com/openapi/model-gateway/v1" }), "bohrium");

    // 8. Admin API routes: account create, list (with referral field), referrals list, delete
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const createRes = await app.inject({
            method: "POST",
            url: "/api/channels/bohrium/accounts",
            payload: {
                name: "Bohrium Test",
                proxyMode: "direct",
                credentials: { sessionJson: JSON.stringify({ access: sampleKey, refresh: sampleJwt }) },
            },
        });
        assert.equal(createRes.statusCode, 200);
        const createdAcc = createRes.json().account;
        assert.equal(createdAcc.channelId, "bohrium");
        assert.ok(String(createdAcc.credentialsSummary.brmToken || "").includes("****"));
        assert.ok(String(createdAcc.credentialsSummary.apiKey || "").includes("****"));

        const listRes = await app.inject({ method: "GET", url: "/api/channels/bohrium/accounts" });
        assert.equal(listRes.statusCode, 200);
        assert.ok("referral" in listRes.json().accounts[0]);

        const refsRes = await app.inject({ method: "GET", url: "/api/channels/bohrium/referrals" });
        assert.equal(refsRes.statusCode, 200);
        assert.equal(refsRes.json().ok, true);

        const delRes = await app.inject({ method: "DELETE", url: `/api/channels/bohrium/accounts/${createdAcc.id}` });
        assert.equal(delRes.statusCode, 200);
    } finally {
        await app.close();
    }

    // 9. Frontend bundle UI parity
    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('bohrium:{icon:"BH"'), "index bundle missing bohrium branding badge");
    assert.ok(mainJs.includes('r.channelMeta.id==="bohrium"?(E(),R("div",{key:788}'), "index bundle missing bohrium manual token form");
    assert.ok(mainJs.includes('r.channelMeta.id==="phanthy-work"||r.channelMeta.id==="bohrium"'), "index bundle missing bohrium referral row pill");
    assert.ok(mainJs.includes("bohrium\\/|bohr\\/"), "index bundle missing bohrium prefix in normalizeModelKey");
    assert.equal(resolveBohriumProtocol("step-5", "anthropic", "auto"), "openai-chat");
});

test("82. v1.9.0: Optional Built-in Protocol Update & External-Key Push/Sync Hub — Two-Node Key Handshake, Instant Push, Extensible All-Clients Catalog, Runtime Header Injection & UI Parity", async () => {
    const fsMod = await import("node:fs");
    const {
        BUILTIN_CLIENT_CATALOG,
        ProtocolSyncManager,
        applyRuntimeProtocolOverrides,
    } = await import("../dist/core/disguise/protocol-sync-manager.js");

    // 1. Built-in extensible catalog covers all 25 channels including bohrium, trae, loomy, kiro, aws-quick, etc.
    assert.ok(BUILTIN_CLIENT_CATALOG.length >= 25, "BUILTIN_CLIENT_CATALOG should cover all channels");
    for (const reqKey of ["workbuddyCn", "phanthyWork", "bohrium", "trae", "loomy", "officeace", "stepcode", "kimiWork", "kiro", "awsQuick"]) {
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
            "phanthy-work", "bohrium", "raccoon",
            "workbuddy-cn", "workbuddy-intl",
            "zcode-cn", "zcode-intl",
            "qoder-cn", "qoder-intl",
            "autoclaw-cn", "autoclaw-intl",
            "trae", "loomy",
            "stepcode", "modelscope-cn", "modelscope-intl",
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
            raccoon: { ...getClientVersionSnapshot().clients.raccoon, activeVersion: "1.3.7" },
            chrome: { ...getClientVersionSnapshot().clients.chrome, activeVersion: "159.0.8154.150" },
        },
    };
    const auditHot = runDisguiseAudit({ hubDir: hubRoot, snapshot: fakeSnap, previousVersions: { raccoon: "1.3.6", chrome: "159.0.8154.112" } });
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
        assert.equal(cfgStatus.config.autoDeploy, false);
        assert.equal(cfgStatus.config.autoPush, false);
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
        const mockRaccoon = async (url) => ({ ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.7-win.exe" } });
        const det = await refreshAllClientVersions({ force: true, keys: ["raccoon"], apply: false, fetcher: mockRaccoon });
        assert.equal(det.results.raccoon.discovered, "1.3.7");
        assert.equal(det.results.raccoon.pending, true);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.6", "apply:false must not mutate runtime version");
        const app = await refreshAllClientVersions({ force: true, keys: ["raccoon"], fetcher: mockRaccoon });
        assert.equal(app.results.raccoon.changed, true);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.7");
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
        const fullFetcher = (raccoonVer = "1.3.7") => async (url) => {
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => `https://cdn.example/Raccoon-${raccoonVer}-x64.exe` } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.12.5" }) };
            if (url.includes("autoglm.aminer.cn")) return { ok: true, text: async () => "version: 2.9.0\n" };
            if (url.includes("autoglm-public-oss.z.ai")) return { ok: true, text: async () => "version: 2.9.1\n" };
            if (url.includes("marketplace.visualstudio.com")) return { ok: true, json: async () => ({ results: [{ extensions: [{ versions: [{ version: "26.11.400" }] }] }] }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("pypi.org/pypi/kimi-cli")) return { ok: true, json: async () => ({ info: { version: "1.52.0" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.3" }) };
            if (url.includes("anomalyco/opencode")) return { ok: false, status: 302, headers: { get: () => "https://github.com/anomalyco/opencode/releases/tag/v2.6.7" } };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.1\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.51.0"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.1" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("@openai/codex")) return { ok: true, json: async () => ({ version: "0.179.0" }) };
            if (url.includes("@google/gemini-cli")) return { ok: true, json: async () => ({ version: "0.74.1" }) };
            if (url.includes("download.desktop.kiro.dev")) return { ok: true, json: async () => ({ currentRelease: "1.7.76" }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.38" }] } } } }) };
            if (url.includes("loomyad.xunfei.cn")) return { ok: true, json: async () => ({ data: { version: "2.0.2" } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.81.0" }) };
            if (url.includes("@ai-sdk/provider-utils/latest")) return { ok: true, json: async () => ({ version: "5.0.98" }) };
            throw new Error("unexpected " + url);
        };
        const r1 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.7") });
        assert.equal(r1.newlyDetected.length, 1);
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.6", "runCheck must be detect-only (no runtime mutation)");
        assert.equal(alerts.length, 1);
        const dis = await mgr.performUpdateAction({ action: "dismiss", key: "raccoon", to: "1.3.7" });
        assert.equal(dis.pendingUpdates.length, 0);
        assert.equal(mgr.getStatus().dismissedCount, 1);
        const r2 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.7") });
        assert.equal(r2.newlyDetected.length, 0, "dismissed version must not re-trigger");
        assert.equal(r2.pendingUpdates.length, 0, "dismissed version must not re-enter pending");
        assert.equal(alerts.length, 1, "dismissed version must not re-alert");
        const r3 = await mgr.runCheck({ trigger: "manual", fetcher: fullFetcher("1.3.8") });
        assert.equal(r3.newlyDetected.length, 1, "a newer version must still be detected");
        assert.equal(r3.pendingUpdates[0].to, "1.3.8");

        // Deploy verifies runtime version actually changed
        await mgr.performUpdateAction({ action: "deploy", key: "raccoon", to: "1.3.8" });
        assert.equal(getDynamicClientVersion("raccoon"), "1.3.8");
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
                const base = vs.CLIENT_VERSION_DEFAULTS.opencode.version;
                ps.upsertClientProtocol({ key: "opencode", version: "9.9.9", allowDowngrade: true }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("opencode"), "9.9.9");
                ps.upsertClientProtocol({ key: "opencode", version: "9.9.9", notes: "edit" }, { source: "local" });
                assert.equal(ps.getStatus().clients.find((c) => c.key === "opencode").allowDowngrade, true, "allowDowngrade must survive an unrelated edit");
                ps.upsertClientProtocol({ key: "opencode", enabled: false }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("opencode"), base, "disabling the override must release the runtime version");
                ps.upsertClientProtocol({ key: "opencode", enabled: true }, { source: "local" });
                assert.equal(vs.getDynamicClientVersion("opencode"), "9.9.9");
                ps.deleteClientProtocol("opencode");
                assert.equal(vs.getDynamicClientVersion("opencode"), base, "deleting the override must release the runtime version");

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
    assert.ok(proJs.includes("isPublisher.value\n                            ? h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || c.active !== c.pending.to, onClick: () => runUpdateAction('push'"), "push-only button must require publisher role, no open review and the active version");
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
    assert.equal(CLIENT_VERSION_DEFAULTS.codex.version, "0.179.0");
    assert.match(buildCodexUserAgent({ uaOs: "Mac OS 15.5.0", uaArch: "arm64", uaTerminal: "iTerm.app/3.5.14" }), /^codex_cli_rs\/0\.179\.0 \(Mac OS 15\.5\.0; arm64\) iTerm\.app\/3\.5\.14$/);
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
        assert.match(lastReq.headers["user-agent"], /^codex_cli_rs\/0\.179\.0 /);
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
        assert.match(bal.message, /300 分钟窗口已用 12%/);
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 5. Billing profile, renewal badges, proactive refresh, activity catalog, legacy importer & UI parity
    assert.equal(CHANNEL_BILLING_PROFILES.codex.billingUnit, "ChatGPT 订阅");
    assert.equal(evaluateAccountRenewal({ channelId: "codex", credentials: { accessToken: accessTok, refreshToken: "rt_1" } }).badge, "可续期·Codex");
    assert.equal(evaluateAccountRenewal({ channelId: "codex", credentials: { accessToken: accessTok } }).status, "missing_material");
    assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: accessTok, refreshToken: "rt_1", expiresAt: Date.now() + 60_000 } }), true);
    assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: accessTok, refreshToken: "rt_1", expiresAt: Date.now() + 3600_000 } }), false);
    assert.equal(classifyActivity("codex", { id: "get_balance" }).scheduleKind, "query");
    assert.equal(classifyLegacyAccountChannel({ provider: "codex" }), "codex");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://chatgpt.com/backend-api/codex/responses" }), "codex");
    assert.ok(CODEX_DEFAULT_MODELS.length >= 9);

    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('codex:{icon:"CX"'), "index bundle missing codex branding badge");
    assert.ok(mainJs.includes('r.channelMeta.id==="codex"?(E(),R("div",{key:789}'), "index bundle missing codex manual token form");
    assert.ok(mainJs.includes("codex\\/|chatgpt\\/"), "index bundle missing codex prefix in normalizeModelKey");
});

test("88. v1.11.0: Antigravity (agy) pod & Cloud Code Assist core — v1internal envelope, OAuth refresh (Gemini/Antigravity client pairs), loadCodeAssist/onboard, quota buckets, cloudcode-gemini SSE unwrap, 3-protocol gateway, model catalogs & UI parity", async () => {
    const fsMod = await import("node:fs");
    const {
        createAntigravityChannel,
        ANTIGRAVITY_DEFAULT_MODELS,
    } = await import("../dist/channels/antigravity/index.js");
    const {
        buildCloudCodeBody,
        buildCloudCodeHeaders,
        buildCloudCodeTokenCredentials,
        cloudCodeVersion,
        parseCloudCodeAuthInput,
        refreshCloudCodeCredentials,
        resolveCloudCodeEndpoint,
        resolveGoogleTokenUrl,
        loadCloudCodeAssist,
        ensureCloudCodeReady,
        fetchCloudCodeQuota,
        buildQuotaUpdateFromBuckets,
        classifyCloudCodeError,
        cloudCodeCooldownMs,
    } = await import("../dist/channels/cloudcode-shared/core.js");
    const { cloudCodeOAuthClient } = await import("../dist/channels/cloudcode-shared/oauth-defaults.js");
    const { parseUpstreamStreamToCanonical } = await import("../dist/core/protocol/stream-translator.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { CLIENT_VERSION_DEFAULTS } = await import("../dist/core/disguise/version-sync.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { classifyLegacyAccountChannel } = await import("../dist/core/importer/legacy-importer.js");
    const { BUILTIN_CLIENT_CATALOG } = await import("../dist/core/disguise/protocol-sync-manager.js");

    const mkJwt = (payload) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const accessTok = mkJwt({ exp: Math.floor(Date.now() / 1000) + 3600, email: "cloud@example.com" });
    const idTok = mkJwt({ email: "cloud@example.com" });

    // 1. Credential parsing: oauth_creds.json, antigravity-oauth-token shape, plain refresh_token, projectId/client overrides
    const fromGeminiJson = parseCloudCodeAuthInput(JSON.stringify({ access_token: accessTok, refresh_token: "1//rt_gem", id_token: idTok, expiry_date: Date.now() + 3600_000, email: "cloud@example.com" }), "gemini");
    assert.equal(fromGeminiJson.credentials.accessToken, accessTok);
    assert.equal(fromGeminiJson.credentials.refreshToken, "1//rt_gem");
    assert.equal(fromGeminiJson.credentials.email, "cloud@example.com");
    assert.ok(fromGeminiJson.credentials.expiresAt > Date.now());
    const fromAgyJson = parseCloudCodeAuthInput(JSON.stringify({ token: { access_token: accessTok, refresh_token: "1//rt_agy", expires_in: 3599 }, id_token_email: "agy@example.com" }), "antigravity");
    assert.equal(fromAgyJson.credentials.refreshToken, "1//rt_agy");
    assert.equal(fromAgyJson.credentials.email, "agy@example.com");
    assert.ok(fromAgyJson.credentials.expiresAt > Date.now());
    const fromPlain = parseCloudCodeAuthInput("1//plain_refresh", "gemini");
    assert.equal(fromPlain.credentials.refreshToken, "1//plain_refresh");
    assert.equal(fromPlain.credentials.accessToken, "");
    assert.throws(() => parseCloudCodeAuthInput("{}", "gemini"), /必须提供 access_token 或 refresh_token/);
    const withOverrides = buildCloudCodeTokenCredentials({ refreshToken: "1//rt_x", projectId: "proj-override", clientId: "cid-1", clientSecret: "csec-1", email: "o@x.com" }, "gemini");
    assert.equal(withOverrides.credentials.projectId, "proj-override");
    assert.equal(withOverrides.credentials.clientId, "cid-1");
    assert.equal(withOverrides.credentials.clientSecret, "csec-1");

    // 2. OAuth client profiles: user override always wins; configured defaults (data/oauth-defaults.json or env) must be distinct per profile;
    //    when no defaults are configured the lookup must fail with an actionable error (never embed secrets in source).
    assert.deepEqual(cloudCodeOAuthClient("gemini", { clientId: "custom-id", clientSecret: "custom-sec" }), { id: "custom-id", secret: "custom-sec" });
    let gemClient = null;
    let agyClient = null;
    try {
        gemClient = cloudCodeOAuthClient("gemini", {});
        agyClient = cloudCodeOAuthClient("antigravity", {});
    } catch (err) {
        assert.match(String(err.message), /clientId\/clientSecret|CPH_.*CLIENT_ID|oauth-defaults\.json/, "missing default client must produce an actionable error");
    }
    if (gemClient && agyClient) {
        assert.ok(gemClient.id.endsWith(".apps.googleusercontent.com") && gemClient.secret.startsWith("GOCSPX-"));
        assert.ok(agyClient.id.endsWith(".apps.googleusercontent.com") && agyClient.secret.startsWith("GOCSPX-"));
        assert.notEqual(gemClient.id, agyClient.id, "Gemini CLI and Antigravity must use distinct OAuth clients");
    }

    // 3. Endpoint / version / header disguise (fail-closed for foreign hosts)
    assert.equal(cloudCodeVersion("gemini"), CLIENT_VERSION_DEFAULTS.geminiCli.version);
    assert.equal(cloudCodeVersion("antigravity"), CLIENT_VERSION_DEFAULTS.antigravity.version);
    assert.equal(CLIENT_VERSION_DEFAULTS.geminiCli.version, "0.74.1");
    assert.equal(CLIENT_VERSION_DEFAULTS.antigravity.version, "1.6.2");
    assert.equal(resolveCloudCodeEndpoint({}, "gemini"), "https://cloudcode-pa.googleapis.com");
    assert.equal(resolveCloudCodeEndpoint({}, "antigravity"), "https://daily-cloudcode-pa.googleapis.com");
    assert.equal(resolveCloudCodeEndpoint({ endpoint: "https://evil.example.com" }, "gemini"), "https://cloudcode-pa.googleapis.com", "foreign endpoint must fail closed");
    assert.equal(resolveGoogleTokenUrl({ tokenUrl: "https://evil.example.com/token" }), "https://oauth2.googleapis.com/token", "foreign token URL must fail closed");
    const gemHdrs = buildCloudCodeHeaders({ accessToken: accessTok, projectId: "proj-1" }, "gemini", "gemini-3.1-pro-preview", "text/event-stream");
    assert.equal(gemHdrs.Authorization, `Bearer ${accessTok}`);
    assert.match(gemHdrs["User-Agent"], /^GeminiCLI\/0\.74\.1\/gemini-3\.1-pro-preview /);
    const agyHdrs = buildCloudCodeHeaders({ accessToken: accessTok, projectId: "proj-1" }, "antigravity", "gemini-4-argon-high", "text/event-stream");
    assert.match(agyHdrs["User-Agent"], /^antigravity\/1\.6\.2 /);

    // 4. Request envelope: { model, project, user_prompt_id, request: { contents, systemInstruction, tools, toolConfig, generationConfig, session_id } }
    const env = buildCloudCodeBody({
        messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "get_x", description: "d", parameters: { type: "object", properties: { a: { type: "string" } } } } }],
        tool_choice: "auto",
        max_tokens: 512,
        temperature: 0.2,
    }, { model: "gemini-3.1-pro-preview", projectId: "proj-1", sessionId: "sess-1" });
    assert.equal(env.model, "gemini-3.1-pro-preview");
    assert.equal(env.project, "proj-1");
    assert.ok(env.user_prompt_id);
    assert.equal(env.request.session_id, "sess-1");
    assert.equal(env.request.systemInstruction.parts[0].text, "sys");
    assert.equal(env.request.contents[0].parts[0].text, "hi");
    assert.equal(env.request.tools[0].functionDeclarations[0].name, "get_x");
    assert.equal(env.request.toolConfig.functionCallingConfig.mode, "AUTO");
    assert.equal(env.request.generationConfig.maxOutputTokens, 512);
    assert.equal(env.request.generationConfig.temperature, 0.2);

    // 5. cloudcode-gemini SSE unwrap parser (wrapped { response, traceId } envelope + error envelope)
    async function* chunksOf(arr) { for (const x of arr) yield x; }
    const parseEv = async (chunks) => { const out = []; for await (const ev of parseUpstreamStreamToCanonical("cloudcode-gemini", chunks)) out.push(ev); return out; };
    const parsedOk = await parseEv(chunksOf([
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "think", thought: true }, { text: "HELLO" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 14 } }, traceId: "t1" })}\n\n`,
    ]));
    assert.ok(parsedOk.some((e) => e.type === "reasoning" && e.text === "think"), "thought parts must map to reasoning");
    assert.ok(parsedOk.some((e) => e.type === "text" && e.text === "HELLO"));
    assert.ok(parsedOk.some((e) => e.type === "usage" && e.input === 8 && e.output === 6 && e.reasoningTokens === 2));
    assert.ok(parsedOk.some((e) => e.type === "finish" && e.reason === "stop"));
    const parsedTool = await parseEv(chunksOf([
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "fc_1", name: "get_x", args: { a: "1" } } }] }, finishReason: "STOP" }] }, traceId: "t2" })}\n\n`,
    ]));
    assert.ok(parsedTool.some((e) => e.type === "tool_call" && e.name === "get_x" && e.id === "fc_1" && JSON.parse(e.argumentsDelta).a === "1"));
    assert.ok(parsedTool.some((e) => e.type === "finish" && e.reason === "tool_calls"));
    const parsedErr = await parseEv(chunksOf([
        `data: ${JSON.stringify({ error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } })}\n\n`,
    ]));
    assert.ok(parsedErr.some((e) => e.type === "error" && /Resource exhausted/.test(e.message)));

    // 6. Mock upstream E2E: token refresh, loadCodeAssist/onboardUser, retrieveUserQuota, 3-protocol gateway, models
    const http = await import("node:http");
    let lastReq = null;
    let tokenCalls = [];
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
            lastReq = { url: req.url, method: req.method, headers: req.headers, rawBody: raw, json: raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null };
            if (req.url === "/token") {
                const form = new URLSearchParams(raw);
                tokenCalls.push({ client_id: form.get("client_id"), client_secret: form.get("client_secret"), refresh_token: form.get("refresh_token"), grant_type: form.get("grant_type") });
                return json(200, { access_token: accessTok, refresh_token: "1//rt_rotated", expires_in: 3599, id_token: idTok });
            }
            if (req.url.includes("v1internal:streamGenerateContent")) {
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "CLOUD_OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } }, traceId: "t1" })}\n\n`);
                res.end();
                return;
            }
            if (req.url.includes("v1internal:loadCodeAssist")) {
                return json(200, { currentTier: { id: "free-tier", name: "Free" }, cloudaicompanionProject: "proj-from-assist" });
            }
            if (req.url.includes("v1internal:retrieveUserQuota")) {
                assert.equal(JSON.parse(raw).project, "proj-from-assist");
                return json(200, { buckets: [{ modelId: "gemini-3.1-pro-preview", tokenType: "REQUESTS", remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600_000).toISOString() }, { modelId: "gemini-3.1-pro-preview", tokenType: "TOKENS", remainingFraction: 0.5 }] });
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
        const fakeTransport = {
            async requestJson(_acc, opts) {
                const r = await fetch(opts.url, { method: opts.method || "GET", headers: opts.headers, body: typeof opts.body === "string" ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined });
                const rawText = await r.text();
                let data = null; try { data = JSON.parse(rawText); } catch {}
                return { status: r.status, headers: Object.fromEntries(r.headers.entries()), data, rawText };
            },
        };
        // Refresh with Gemini CLI profile & Antigravity profile → per-profile OAuth client pairs sent to token endpoint
        const gRef = await refreshCloudCodeCredentials(fakeTransport, { id: "g1", credentials: { refreshToken: "1//rt_g", tokenUrl: `${base}/token`, ...(gemClient ? {} : { clientId: "gem-test-id", clientSecret: "gem-test-secret" }) } }, "gemini");
        assert.equal(gRef.credentials.accessToken, accessTok);
        assert.equal(gRef.credentials.refreshToken, "1//rt_rotated");
        assert.equal(tokenCalls[0].client_id, gemClient ? gemClient.id : "gem-test-id");
        assert.equal(tokenCalls[0].client_secret, gemClient ? gemClient.secret : "gem-test-secret");
        assert.equal(tokenCalls[0].grant_type, "refresh_token");
        const aRef = await refreshCloudCodeCredentials(fakeTransport, { id: "a1", credentials: { refreshToken: "1//rt_a", tokenUrl: `${base}/token`, ...(agyClient ? {} : { clientId: "agy-test-id", clientSecret: "agy-test-secret" }) } }, "antigravity");
        assert.equal(aRef.credentials.refreshToken, "1//rt_rotated");
        assert.equal(tokenCalls[1].client_id, agyClient ? agyClient.id : "agy-test-id");
        assert.equal(tokenCalls[1].client_secret, agyClient ? agyClient.secret : "agy-test-secret");
        if (gemClient && agyClient) assert.notEqual(tokenCalls[0].client_id, tokenCalls[1].client_id);

        // loadCodeAssist + ensureCloudCodeReady fills projectId/tier
        const assist = await loadCloudCodeAssist(fakeTransport, { id: "g1", credentials: { accessToken: accessTok, endpoint: base } }, "gemini");
        assert.equal(assist.projectId, "proj-from-assist");
        assert.equal(assist.tier, "free-tier");
        const ready = await ensureCloudCodeReady(fakeTransport, { id: "g1", credentials: { accessToken: accessTok, refreshToken: "1//rt", expiresAt: Date.now() + 3600_000, endpoint: base } }, "gemini");
        assert.equal(ready.projectId, "proj-from-assist");
        assert.equal(ready.tierName, "Free");

        // Quota buckets → quotaUpdate
        const q = await fetchCloudCodeQuota(fakeTransport, { id: "g1", credentials: { accessToken: accessTok, projectId: "proj-from-assist", endpoint: base } }, "gemini");
        const qu = buildQuotaUpdateFromBuckets(q.data.buckets, "Free");
        assert.equal(qu.remainKnown, true);
        assert.equal(qu.remain, 50, "minimum remainingFraction across buckets must be used");
        assert.ok(qu.packages.length >= 2);

        // Create Antigravity account via admin API with endpoint override and run 3-protocol gateway E2E
        const ar = await app.inject({ method: "POST", url: "/api/channels/antigravity/accounts", payload: { name: "AgyMock", proxyMode: "direct", credentials: { access_token: accessTok, refresh_token: "1//rt", expiry_date: Date.now() + 3600_000, projectId: "proj-from-assist", endpoint: base } } });
        assert.equal(ar.statusCode, 200, ar.body);
        const agyId = ar.json().account.id;
        assert.ok(String(ar.json().account.credentialsSummary.accessToken || "").includes("****"));
        await app.inject({ method: "POST", url: "/api/global-router/routes", payload: { unifiedModel: "gemini-4-argon-high", displayName: "Gemini 4 Argon", enabled: true, targets: [{ channelId: "antigravity", accountId: agyId, upstreamModel: "gemini-4-argon-high", priority: 1, enabled: true }] } });

        const rChat = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-4-argon-high", messages: [{ role: "user", content: "hi" }], stream: false } });
        assert.equal(rChat.statusCode, 200, rChat.body);
        assert.equal(rChat.json().choices[0].message.content, "CLOUD_OK");
        assert.match(lastReq.url, /\/v1internal:streamGenerateContent\?alt=sse$/);
        assert.match(lastReq.headers["user-agent"], /^antigravity\/1\.6\.2 /);
        assert.equal(lastReq.json.model, "gemini-4-argon-high");
        assert.equal(lastReq.json.project, "proj-from-assist");
        assert.ok(Array.isArray(lastReq.json.request.contents));

        const rMsg = await app.inject({ method: "POST", url: "/v1/messages", payload: { model: "gemini-4-argon-high", max_tokens: 100, messages: [{ role: "user", content: "hi" }] } });
        assert.equal(rMsg.statusCode, 200, rMsg.body);
        assert.equal(rMsg.json().content[0].text, "CLOUD_OK");

        const rResp = await app.inject({ method: "POST", url: "/v1/responses", payload: { model: "gemini-4-argon-high", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } });
        assert.equal(rResp.statusCode, 200, rResp.body);
        assert.equal(rResp.json().output_text, "CLOUD_OK");

        // Streaming + activity quota route
        const rStream = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-4-argon-high", messages: [{ role: "user", content: "hi" }], stream: true } });
        assert.equal(rStream.statusCode, 200, rStream.body);
        assert.ok(rStream.body.includes("CLOUD_OK"));
        const balRes = await app.inject({ method: "POST", url: "/api/channels/antigravity/activities/get_balance/run", payload: { accountId: agyId } });
        assert.equal(balRes.statusCode, 200, balRes.body);
        const bal = balRes.json().result;
        assert.equal(bal.success, true, bal.message);
        assert.match(bal.message, /剩余 50%/);

        // Error classification & cooldown
        assert.equal(classifyCloudCodeError(401, { error: { message: "UNAUTHENTICATED" } }), "token_expired");
        assert.equal(classifyCloudCodeError(429, { error: { status: "RESOURCE_EXHAUSTED", message: "quota" } }), "quota_limited");
        assert.equal(classifyCloudCodeError(400, { error: { message: "API key not valid" } }), "fatal");
        assert.equal(classifyCloudCodeError(503, { error: { message: "UNAVAILABLE" } }), "upstream_error");
        assert.ok(cloudCodeCooldownMs(429, { error: { message: "Resource exhausted, retry after 30s" } }, {}) > 0);
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 7. Billing, renewal, scheduler, importer, catalogs, version-sync & UI parity
    assert.ok(CHANNEL_BILLING_PROFILES.gemini && CHANNEL_BILLING_PROFILES.antigravity);
    assert.equal(evaluateAccountRenewal({ channelId: "antigravity", credentials: { accessToken: accessTok, refreshToken: "1//rt" } }).badge, "可续期·Google");
    assert.equal(evaluateAccountRenewal({ channelId: "antigravity", credentials: { accessToken: accessTok } }).status, "missing_material");
    assert.equal(shouldProactivelyRefreshAccount("antigravity", { credentials: { accessToken: accessTok, refreshToken: "1//rt", expiresAt: Date.now() + 60_000 } }), true);
    assert.equal(shouldProactivelyRefreshAccount("antigravity", { credentials: { accessToken: accessTok, refreshToken: "1//rt", expiresAt: Date.now() + 3600_000 } }), false);
    assert.equal(classifyLegacyAccountChannel({ provider: "agy" }), "antigravity");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://daily-cloudcode-pa.googleapis.com/v1internal" }), "antigravity");
    assert.ok(ANTIGRAVITY_DEFAULT_MODELS.length >= 20);
    assert.ok(BUILTIN_CLIENT_CATALOG.some((c) => c.key === "codex" && c.channelId === "codex"));
    assert.ok(BUILTIN_CLIENT_CATALOG.some((c) => c.key === "gemini" && c.channelId === "gemini"));
    assert.ok(BUILTIN_CLIENT_CATALOG.some((c) => c.key === "antigravity" && c.channelId === "antigravity"));

    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('gemini:{icon:"GM"') && mainJs.includes('antigravity:{icon:"AG"'), "index bundle missing gemini/antigravity branding badges");
    assert.ok(mainJs.includes('r.channelMeta.id==="gemini"?(E(),R("div",{key:790}'), "index bundle missing gemini web manual token form");
    assert.ok(mainJs.includes('r.channelMeta.id==="antigravity"?(E(),R("div",{key:788}'), "index bundle missing antigravity manual token form");
    assert.ok(mainJs.includes("antigravity\\/|agy\\/"), "index bundle missing antigravity prefix in normalizeModelKey");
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
        resolveCloudCodeEndpoint,
        resolveGoogleTokenUrl,
        ensureCloudCodeReady,
    } = await import("../dist/channels/cloudcode-shared/core.js");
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
        assert.match(official.message, /300 分钟窗口已用 42%/);
        assert.match(official.message, /\[gpt-5\.5-codex\] 60 分钟窗口已用 60%/);
        assert.match(official.message, /余额 12\.5/);
        assert.match(official.message, /消费控制剩余 70%/);
        const primaryPkg = official.quotaUpdate.packages.find((p) => p.name === "300 分钟窗口");
        assert.ok(primaryPkg && primaryPkg.remain === 58 && primaryPkg.expiryAt > Date.now());

        const legacy = quotaUpdateFromUsage({ plan_type: "plus", rate_limits: { primary: { used_percent: 12, window_minutes: 300 } }, credits: { balance: 100, unlimited: false } });
        assert.equal(legacy.quotaUpdate.remain, 88);
        assert.match(legacy.message, /300 分钟窗口已用 12%/);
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
            assert.equal(resolveCloudCodeEndpoint({ endpoint: "http://cloudcode-pa.googleapis.com" }, "gemini"), "https://cloudcode-pa.googleapis.com");
            assert.equal(resolveCloudCodeEndpoint({ endpoint: "http://127.0.0.1:9999" }, "antigravity"), "https://cloudcode-pa.googleapis.com");
            assert.equal(resolveCloudCodeEndpoint({ endpoint: "https://daily-cloudcode-pa.googleapis.com" }, "antigravity"), "https://daily-cloudcode-pa.googleapis.com");
            assert.equal(resolveGoogleTokenUrl({ tokenUrl: "http://oauth2.googleapis.com/token" }), "https://oauth2.googleapis.com/token");
            assert.equal(resolveGoogleTokenUrl({ tokenUrl: "https://oauth2.googleapis.com/token" }), "https://oauth2.googleapis.com/token");
        } finally {
            process.env.NODE_ENV = prevNodeEnv;
        }
    }

    // 3. Codex 8-day lastRefresh rule (scheduler + pod ensureReadyForChat) & CloudCode JWT exp derivation
    {
        const farExpTok = mkJwt({ exp: nowSec + 3600 });
        assert.equal(shouldProactivelyRefreshAccount("codex", { credentials: { accessToken: farExpTok, refreshToken: "rt_1", lastRefresh: Date.now() - 9 * 86400_000 } }), true, "stale lastRefresh (>8d) must trigger refresh");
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

        // CloudCode: derive expiry from access JWT exp when expiresAt is absent
        const tokenCalls = [];
        const ccTransport = {
            async requestJson(_acc, opts) {
                tokenCalls.push(opts.url);
                return { status: 200, data: { access_token: farExpTok, expires_in: 3599 } };
            },
        };
        const refreshed = await ensureCloudCodeReady(ccTransport, {
            id: "g1",
            credentials: { accessToken: oldAccessTok, refreshToken: "1//rt", projectId: "proj-1", clientId: "cid", clientSecret: "csec" },
        }, "gemini");
        assert.equal(tokenCalls.length, 1, "JWT exp within 5 min must trigger refresh even without expiresAt");
        assert.equal(tokenCalls[0], "https://oauth2.googleapis.com/token");
        assert.equal(refreshed.accessToken, farExpTok);
        tokenCalls.length = 0;
        const notNeeded = await ensureCloudCodeReady(ccTransport, {
            id: "g2",
            credentials: { accessToken: farExpTok, refreshToken: "1//rt", projectId: "proj-1", clientId: "cid", clientSecret: "csec" },
        }, "gemini");
        assert.equal(notNeeded, null);
        assert.equal(tokenCalls.length, 0);
    }

    // 4. Antigravity probe skip (no permanent failure) + codex/gemini registry probes
    {
        resetDynamicClientVersions();
        const probeFetcher = async (url) => {
            if (url.includes("@openai/codex/latest")) return { ok: true, json: async () => ({ version: "0.180.0" }) };
            if (url.includes("@google/gemini-cli/latest")) return { ok: true, json: async () => ({ version: "0.74.1" }) };
            if (url.includes("xiaohuanxiong.com")) return { ok: false, status: 307, headers: { get: () => "https://cdn.example/RaccoonWork-1.3.6-win.exe" } };
            if (url.includes("workbuddy.cn")) return { ok: true, json: async () => ({ version: "5.13.2" }) };
            if (url.includes("workbuddy.ai")) return { ok: true, json: async () => ({ version: "5.12.5" }) };
            if (url.includes("autoglm.aminer.cn")) return { ok: true, text: async () => "version: 2.9.0\n" };
            if (url.includes("autoglm-public-oss.z.ai")) return { ok: true, text: async () => "version: 2.9.1\n" };
            if (url.includes("marketplace.visualstudio.com")) return { ok: true, json: async () => ({ results: [{ extensions: [{ versions: [{ version: "26.11.400" }] }] }] }) };
            if (url.includes("pypi.org/pypi/modelscope")) return { ok: true, json: async () => ({ info: { version: "1.40.3" } }) };
            if (url.includes("pypi.org/pypi/kimi-cli")) return { ok: true, json: async () => ({ info: { version: "1.52.0" } }) };
            if (url.includes("qodercli")) return { ok: true, json: async () => ({ version: "1.2.3" }) };
            if (url.includes("anomalyco/opencode")) return { ok: false, status: 302, headers: { get: () => "https://github.com/anomalyco/opencode/releases/tag/v2.6.7" } };
            if (url.includes("zcode.z.ai")) return { ok: true, text: async () => "version: 4.2.1\npath: https://cdn.example/zcode.exe\n" };
            if (url.includes("doubao.com")) return { ok: true, text: async () => '<script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"pc_version":"3.51.0"}}}};</script>' };
            if (url.includes("phanthy-dev")) return { ok: true, json: async () => ({ version: "2.56.1" }) };
            if (url.includes("phanthy-code-launcher")) return { ok: true, json: async () => ({ version: "0.4.4" }) };
            if (url.includes("chrome-for-testing")) return { ok: true, json: async () => ({ channels: { Stable: { version: "159.0.8154.112" } } }) };
            if (url.includes("download.desktop.kiro.dev")) return { ok: true, json: async () => ({ currentRelease: "1.7.76" }) };
            if (url.includes("api.trae.ai")) return { ok: true, json: async () => ({ data: { manifest: { win32: { versions: [{ version: "3.6.38" }] } } } }) };
            if (url.includes("loomyad.xunfei.cn")) return { ok: true, json: async () => ({ data: { version: "2.0.2" } }) };
            if (url.includes("/openai/latest")) return { ok: true, json: async () => ({ version: "7.81.0" }) };
            if (url.includes("@ai-sdk/provider-utils/latest")) return { ok: true, json: async () => ({ version: "5.0.98" }) };
            throw new Error("unexpected url " + url);
        };
        assert.equal(isProbeSupportedClient("antigravity"), false);
        assert.equal(isProbeSupportedClient("gemini"), false);
        assert.deepEqual([...NO_PROBE_CLIENT_KEYS].sort(), ["antigravity", "gemini"]);
        assert.equal(isProbeSupportedClient("codex"), true);
        assert.equal(isProbeSupportedClient("geminiCli"), true);
        const sync = await refreshAllClientVersions({ force: true, apply: false, fetcher: probeFetcher });
        assert.equal(sync.results.antigravity.skipped, "no_probe_source");
        assert.equal(sync.results.antigravity.ok, true);
        assert.equal(sync.results.gemini.skipped, "no_probe_source");
        assert.equal(sync.results.gemini.ok, true);
        assert.equal(sync.skippedCount, 2);
        assert.deepEqual([...sync.skippedKeys].sort(), ["antigravity", "gemini"]);
        assert.equal(sync.failCount, 0, "all probe-supported clients must succeed in mock");
        assert.equal(sync.results.codex.discovered, "0.180.0");
        assert.equal(sync.results.geminiCli.discovered, "0.74.1");
        assert.equal(sync.clients.antigravity.lastError, null, "skipped antigravity must not record a probe error");
        assert.equal(sync.clients.gemini.lastError, null, "skipped gemini web must not record a probe error");
        resetDynamicClientVersions();

        // Watch manager surfaces skipped state without a probe failure
        const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-watch-v1112-"));
        const db = createDatabase(":memory:");
        const mgr = new DisguiseWatchManager({ db, rootDir: pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), ".."), downloadsRoot: tmpDir });
        try {
            mgr.saveConfig({ enabled: false, downloadEnabled: false, auditEnabled: false, notifyWebhook: false });
            const res = await mgr.runCheck({ trigger: "manual", fetcher: probeFetcher });
            assert.equal(res.ok, true);
            assert.equal(res.state.latest.antigravity.skipped, "no_probe_source");
            assert.equal(res.state.latest.antigravity.ok, true);
            assert.equal(res.state.latest.antigravity.error, null);
            assert.equal(res.state.latest.gemini.skipped, "no_probe_source");
            assert.equal(res.state.latest.gemini.ok, true);
            assert.equal(res.state.latest.gemini.error, null);
            assert.equal(res.sync.skippedCount, 2);
            assert.equal(res.sync.failCount, 0);
            assert.equal(res.state.lastCheckSummary.skippedCount, 2);
        } finally {
            resetDynamicClientVersions();
            mgr.stopSchedule();
            db.close();
            fsMod.rmSync(tmpDir, { recursive: true, force: true });
        }
    }

    // 5. resolveArtifactUrl for codex / gemini / antigravity (stubbed fetch, no network)
    {
        const origFetch = globalThis.fetch;
        try {
            const calls = [];
            globalThis.fetch = async (url, init) => {
                calls.push(String(url));
                if (String(url).includes("registry.npmmirror.com/@openai/codex/0.169.0-linux-x64")) {
                    return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmmirror.com/@openai/codex/-/codex-0.169.0-linux-x64.tgz", integrity: "sha512-abc" } }), { status: 200, headers: { "content-type": "application/json" } });
                }
                if (String(url).includes("registry.npmmirror.com/@google/gemini-cli/0.74.0")) {
                    return new Response("nope", { status: 404 });
                }
                if (String(url).includes("registry.npmjs.org/@google/gemini-cli/0.74.0")) {
                    return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.74.0.tgz" } }), { status: 200, headers: { "content-type": "application/json" } });
                }
                return new Response("not found", { status: 404 });
            };
            const codexRes = await resolveArtifactUrl("codex", "0.169.0");
            assert.equal(codexRes.url, "https://registry.npmmirror.com/@openai/codex/-/codex-0.169.0-linux-x64.tgz");
            assert.equal(codexRes.integrity, "sha512-abc");
            const gemRes = await resolveArtifactUrl("gemini", "1.0.0");
            assert.match(gemRes.skipped, /no public distribution URL/, "gemini web has no downloadable artifact");
            const gemCliRes = await resolveArtifactUrl("geminiCli", "0.74.0");
            assert.equal(gemCliRes.url, "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-0.74.0.tgz", "geminiCli must fall back to npmjs when npmmirror 404s");
            const agyRes = await resolveArtifactUrl("antigravity", "1.5.32");
            assert.match(agyRes.skipped, /no public distribution URL/);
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

        // 6b. Antigravity PATCH: new sessionJson replaces tokens, preserves projectId/clientId/clientSecret/endpoint
        const gr = await app.inject({
            method: "POST",
            url: "/api/channels/antigravity/accounts",
            payload: { name: "AgyPatch", proxyMode: "direct", credentials: { access_token: oldAccessTok, refresh_token: "rt_g_old", expiry_date: Date.now() + 3600_000, projectId: "proj-keep", clientId: "cid-keep", clientSecret: "csec-keep", endpoint: base } },
        });
        assert.equal(gr.statusCode, 200, gr.body);
        const gemAccId = gr.json().account.id;
        const gPatch = await app.inject({
            method: "PATCH",
            url: `/api/channels/antigravity/accounts/${gemAccId}`,
            payload: { credentials: { sessionJson: JSON.stringify({ access_token: newAccessTok, refresh_token: "rt_g_new", expiry_date: Date.now() + 7200_000, email: "gnew@example.com" }) } },
        });
        assert.equal(gPatch.statusCode, 200, gPatch.body);
        const gExp = await app.inject({ method: "GET", url: `/api/channels/antigravity/accounts/${gemAccId}/export-credential` });
        const gCreds = gExp.json().bundle.account.credentials;
        assert.equal(gCreds.accessToken, newAccessTok);
        assert.equal(gCreds.refreshToken, "rt_g_new");
        assert.equal(gCreds.email, "gnew@example.com");
        assert.equal(gCreds.projectId, "proj-keep", "projectId must survive sessionJson replacement");
        assert.equal(gCreds.clientId, "cid-keep", "clientId override must survive sessionJson replacement");
        assert.equal(gCreds.clientSecret, "csec-keep", "clientSecret override must survive sessionJson replacement");
        assert.equal(gCreds.endpoint, base, "endpoint must survive sessionJson replacement");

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

test("91. v1.11.3: Gemini Web (gemini.google.com) client reverse proxy — cookie session parse, RotateCookies, /app init tokens, StreamGenerate request (99 slots) + frame parser, GetUserStatus dynamic models, quota/usage, error codes, 3-protocol gateway E2E, PATCH cookie replacement, single-flight init & UI parity", async () => {
    const fsMod = await import("node:fs");
    const {
        createGeminiChannel,
        GEMINI_WEB_DEFAULT_MODELS,
        GEMINI_DEFAULT_MODELS,
        GEMINI_WEB_ORIGIN,
        GEMINI_WEB_RPC,
        parseGeminiWebSessionInput,
        buildGeminiWebTokenCredentials,
        normalizeGeminiWebCookieString,
        mergeGeminiWebSetCookies,
        extractCookieValue,
        extractGeminiWebInitTokens,
        GeminiWebFrameParser,
        parseGeminiWebResponseItems,
        extractGeminiWebRpcResults,
        buildGeminiWebGenerateRequest,
        buildGeminiWebModelHeader,
        buildGeminiWebToolTurn,
        computeGeminiWebCapacity,
        parseGeminiWebAvailableModel,
        resolveGeminiWebModel,
        classifyGeminiWebError,
        geminiWebCooldownMs,
        resolveGeminiWebEndpoint,
        resolveGeminiWebRotateUrl,
        fetchGeminiWebUserStatus,
        fetchGeminiWebUsageInfo,
        fetchGeminiWebQuota,
        buildGeminiWebQuotaUpdate,
        initGeminiWebSession,
        rotateGeminiWebCookies,
        ensureGeminiWebReady,
        refreshGeminiWebCredentials,
    } = await import("../dist/channels/gemini/index.js");
    const { parseUpstreamStreamToCanonical } = await import("../dist/core/protocol/stream-translator.js");
    const { CHANNEL_BILLING_PROFILES } = await import("../dist/db/repos/credit-token-ratios.js");
    const { CLIENT_VERSION_DEFAULTS, NO_PROBE_CLIENT_KEYS, isProbeSupportedClient } = await import("../dist/core/disguise/version-sync.js");
    const { evaluateAccountRenewal } = await import("../dist/db/repos/account-repo.js");
    const { shouldProactivelyRefreshAccount } = await import("../dist/core/scheduler/channel-scheduler.js");
    const { classifyLegacyAccountChannel } = await import("../dist/core/importer/legacy-importer.js");
    const { BUILTIN_CLIENT_CATALOG } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { resolveArtifactUrl } = await import("../dist/core/disguise/disguise-audit.js");
    const { AccountTransport } = await import("../dist/core/egress/account-transport.js");

    // 1. Cookie / credential parsing across all accepted shapes
    const psid = "g.a000-test-psid-value";
    const psidts = "sidts-test-value";
    const rawCookie = `__Secure-1PSID=${psid}; __Secure-1PSIDTS=${psidts}; SID=abc; NID=xyz`;
    const fromStr = parseGeminiWebSessionInput(rawCookie);
    assert.equal(fromStr.hasSession, true);
    assert.equal(extractCookieValue(fromStr.credentials.cookieHeader, "__Secure-1PSID"), psid);
    assert.equal(extractCookieValue(fromStr.credentials.cookieHeader, "__Secure-1PSIDTS"), psidts);
    assert.equal(fromStr.credentials.language, "en-US");
    const fromJsonArr = parseGeminiWebSessionInput(JSON.stringify([
        { name: "__Secure-1PSID", value: psid, domain: ".google.com", path: "/" },
        { name: "__Secure-1PSIDTS", value: psidts, domain: ".google.com", path: "/" },
        { name: "evil", value: "x", domain: ".evil.com", path: "/" },
        { name: "NID", value: "n", domain: ".google.com", path: "/" },
    ]));
    assert.equal(fromJsonArr.hasSession, true);
    assert.equal(extractCookieValue(fromJsonArr.credentials.cookieHeader, "__Secure-1PSID"), psid);
    assert.ok(!fromJsonArr.credentials.cookieHeader.includes("evil"));
    const fromObj = parseGeminiWebSessionInput({ cookieHeader: "Cookie: __Secure-1PSID=quoted; __Secure-1PSIDTS=t", language: "zh-CN", email: "web@example.com" });
    assert.equal(extractCookieValue(fromObj.credentials.cookieHeader, "__Secure-1PSID"), "quoted");
    assert.equal(fromObj.credentials.language, "zh-CN");
    assert.equal(fromObj.credentials.email, "web@example.com");
    const fromNested = parseGeminiWebSessionInput({ sessionJson: JSON.stringify({ cookies: [{ name: "__Secure-1PSID", value: "nested-psid" }] }) });
    assert.equal(extractCookieValue(fromNested.credentials.cookieHeader, "__Secure-1PSID"), "nested-psid");
    assert.equal(parseGeminiWebSessionInput("no-cookie-here").hasSession, false);
    const tokCreds = buildGeminiWebTokenCredentials({ cookieHeader: rawCookie, language: "ja" });
    assert.equal(tokCreds.hasSession, true);
    assert.equal(tokCreds.credentials.language, "ja");
    assert.equal(normalizeGeminiWebCookieString([{ name: "__Secure-1PSID", value: "a" }]), "__Secure-1PSID=a");
    // Set-Cookie merge must not let an expired deletion wipe a valid auth cookie
    const merged = mergeGeminiWebSetCookies(rawCookie, ["__Secure-1PSIDTS=new-ts; Path=/; Max-Age=3600", "__Secure-1PSID=; Max-Age=0", "NID=2; Path=/"]);
    assert.equal(extractCookieValue(merged, "__Secure-1PSID"), psid, "valid auth cookie must survive Max-Age=0 cleanup");
    assert.equal(extractCookieValue(merged, "__Secure-1PSIDTS"), "new-ts");

    // 2. Endpoint allow-list (https-only, foreign hosts fail closed outside tests)
    assert.equal(resolveGeminiWebEndpoint({}), "https://gemini.google.com");
    assert.equal(resolveGeminiWebEndpoint({ endpoint: "https://evil.example.com" }), "https://gemini.google.com");
    assert.equal(resolveGeminiWebEndpoint({ endpoint: "http://gemini.google.com" }), "https://gemini.google.com");
    assert.equal(resolveGeminiWebEndpoint({ endpoint: "http://127.0.0.1:9999" }), "http://127.0.0.1:9999", "localhost allowed in test env");
    assert.equal(resolveGeminiWebRotateUrl({ rotateUrl: "https://evil.example.com/rot" }), "https://accounts.google.com/RotateCookies");
    assert.equal(resolveGeminiWebRotateUrl({ rotateUrl: "http://127.0.0.1:9999/rot" }), "http://127.0.0.1:9999/rot");

    // 3. /app init tokens extraction
    const initHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AT-TOKEN-1","cfb2h":"boq_gemini-web_20261216.07_p0","FdrFJe":"-123456789","TuX5cc":"en-US","qKIAYe":"feeds/mcudyrk2a4khkz"};</script></html>`;
    const tokens = extractGeminiWebInitTokens(initHtml);
    assert.deepEqual(tokens, { at: "AT-TOKEN-1", bl: "boq_gemini-web_20261216.07_p0", fsid: "-123456789", language: "en-US", pushId: "feeds/mcudyrk2a4khkz" });
    assert.equal(extractGeminiWebInitTokens("<html>no tokens</html>"), null);

    // 4. StreamGenerate request builder: 81-element inner list, model headers, session uuid, URL params, form body
    const gen = buildGeminiWebGenerateRequest({ cookieHeader: rawCookie, at: "AT-1", bl: "bl-1", fsid: "-99", language: "en-US" }, {
        prompt: "hello",
        model: {
            modelId: "gemini-flash",
            upstreamId: "fbb127bbb056c959",
            modelNumber: 1,
            capacity: 1,
            capacityField: 12,
            modelHeader: buildGeminiWebModelHeader("fbb127bbb056c959", "1", 1),
        },
        reqid: 11111,
        uuid: "11111111-2222-3333-4444-555555555555",
    });
    assert.match(gen.url, /^https:\/\/gemini\.google\.com\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate\?hl=en-US&_reqid=11111&rt=c&bl=bl-1&f\.sid=-99$/);
    assert.equal(gen.inner.length, 99);
    assert.equal(gen.inner[0][0], "hello");
    assert.equal(gen.inner[1][0], "en-US");
    assert.equal(gen.inner[7], 1, "streaming flag must be set");
    assert.equal(gen.inner[79], 1, "model number must be mirrored from header");
    assert.equal(gen.inner[80], 1);
    assert.equal(gen.inner[59], "11111111-2222-3333-4444-555555555555");
    assert.equal(gen.headers.Origin, "https://gemini.google.com");
    assert.equal(gen.headers["X-Same-Domain"], "1");
    assert.match(gen.headers["x-goog-ext-525005358-jspb"], /^\["11111111-2222-3333-4444-555555555555",1\]$/);
    const mh = JSON.parse(gen.headers["x-goog-ext-525001261-jspb"]);
    assert.equal(mh[4], "fbb127bbb056c959");
    assert.equal(mh[11], 1);
    assert.equal(mh[mh.length - 2], 1);
    assert.equal(typeof mh[mh.length - 1], "string");
    assert.ok(gen.headers.Cookie.includes(`__Secure-1PSID=${psid}`));
    const form = new URLSearchParams(gen.body);
    assert.equal(form.get("at"), "AT-1");
    const parsedFreq = JSON.parse(form.get("f.req"));
    assert.equal(parsedFreq[0], null);
    assert.equal(JSON.parse(parsedFreq[1])[0][0], "hello");
    const extGen = buildGeminiWebGenerateRequest({ cookieHeader: rawCookie, at: "AT-1" }, { prompt: "x", model: { upstreamId: "fbb127bbb056c959", modelNumber: 1, modelHeader: buildGeminiWebModelHeader("fbb127bbb056c959", "1", 1) }, extendedThinking: true });
    assert.equal(extGen.inner[80], 2);
    // Tool turn prompt injection
    const toolTurn = buildGeminiWebToolTurn({
        messages: [{ role: "user", content: "weather?" }],
        tools: [{ type: "function", function: { name: "get_weather", description: "d", parameters: { type: "object" } } }],
    });
    assert.equal(toolTurn.active, true);
    assert.ok(toolTurn.prompt.includes(toolTurn.marker));
    assert.ok(toolTurn.prompt.includes("get_weather"));
    assert.equal(buildGeminiWebToolTurn({ messages: [{ role: "user", content: "hi" }] }).active, false);

    // 5. Frame parser: length-prefixed UTF-16 frames, )]}' prefix, incremental chunking, RPC extraction
    const frameItem = ["wrb.fr", null, JSON.stringify([null, ["c_1", "r_1"], null, null, [["rc_1", ["Hello."], null, null, null, null, null, null, [2], "en"]]])];
    const frameJson = JSON.stringify([frameItem]);
    const wire = `)]}'\n\n${frameJson.length}\n${frameJson}\n`;
    const parser = new GeminiWebFrameParser();
    const half = Math.floor(wire.length / 2);
    const f1 = parser.feed(wire.slice(0, half));
    const f2 = parser.feed(wire.slice(half));
    const allFrames = [...f1, ...f2, ...parser.flush()];
    assert.equal(allFrames.length, 1);
    assert.equal(allFrames[0][0], "wrb.fr");
    const rpcBody = JSON.stringify([null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1000, [["cf41b0e0dd7d53e5", "Auto", "desc", [], 1, null, null, null, null, 6, "Auto", "Auto", "Auto"]]]);
    const rpcFrame = JSON.stringify([["wrb.fr", "otAQ7b", rpcBody]]);
    const rpcWire = `)]}'\n\n${rpcFrame.length}\n${rpcFrame}\n`;
    assert.equal(parseGeminiWebResponseItems(rpcWire).length, 1);
    const rpcRes = extractGeminiWebRpcResults(rpcWire, "otAQ7b");
    assert.equal(rpcRes.rejected, false);
    assert.equal(rpcRes.results[0][14], 1000);
    const rejectedWire = `${JSON.stringify([["wrb.fr", "otAQ7b", null, null, null, [7]]]).length}\n${JSON.stringify([["wrb.fr", "otAQ7b", null, null, null, [7]]])}`;
    assert.equal(extractGeminiWebRpcResults(rejectedWire, "otAQ7b").rejected, true);

    // 6. Stream translator: text deltas, thoughts, artifacts cleanup, completion, error codes, tool-turn parsing
    async function* chunksOf(arr) { for (const x of arr) yield x; }
    const mkInner = (text, extra = {}) => { const c = ["rc_1", [text], null, null, null, null, null, null, [extra.indicator ?? 2], "en"]; while (c.length < 37) c.push(null); c[37] = extra.thoughts ? [[extra.thoughts]] : null; return JSON.stringify([null, ["c_1", "r_1"], null, null, [c]]); };
    const mkFrame = (inner) => { const j = JSON.stringify([["wrb.fr", null, inner]]); return `${j.length}\n${j}\n`; };
    const streamEv = async (chunks) => { const out = []; for await (const ev of parseUpstreamStreamToCanonical("gemini-web", chunks)) out.push(ev); return out; };
    const ev1 = await streamEv(chunksOf([`)]}'\n\n${mkFrame(mkInner("Hel", { indicator: 1 }))}${mkFrame(mkInner("Hello.", { indicator: 2 }))}`]));
    assert.deepEqual(ev1.filter((e) => e.type === "text").map((e) => e.text).join(""), "Hello.");
    assert.ok(ev1.some((e) => e.type === "finish" && e.reason === "stop"));
    const ev2 = await streamEv(chunksOf([mkFrame(mkInner("Answer", { thoughts: "think", indicator: 2 }))]));
    assert.ok(ev2.some((e) => e.type === "reasoning" && e.text === "think"));
    assert.ok(ev2.some((e) => e.type === "text" && e.text === "Answer"));
    const evErr = await streamEv(chunksOf([`${JSON.stringify([["wrb.fr", null, null, null, null, [null, null, [[null, [1037]]]]]]).length}\n${JSON.stringify([["wrb.fr", null, null, null, null, [null, null, [[null, [1037]]]]]])}`]));
    assert.ok(evErr.some((e) => e.type === "error" && /1037/.test(e.message) && e.statusCode === 429));
    const evTool = await streamEv(chunksOf([mkFrame(mkInner(JSON.stringify({ cph_tool_calls_x: [{ name: "get_weather", arguments: { city: "BJ" } }] }), { indicator: 2 }))]));
    // toolTurn is only active when the caller opts in; without it the raw text passes through.
    assert.ok(evTool.some((e) => e.type === "text"));
    const toolMarker = "cph_tool_calls_abc";
    const toolInner = JSON.stringify([null, ["c_1", "r_1"], null, null, [["rc_1", [JSON.stringify({ [toolMarker]: [{ name: "get_weather", arguments: { city: "BJ" } }] })], null, null, null, null, null, null, [2], "en"]]]);
    const evTool2 = [];
    for await (const ev of parseUpstreamStreamToCanonical("gemini-web", chunksOf([mkFrame(toolInner)]), { toolTurn: { active: true, marker: toolMarker, names: ["get_weather"], forced: false, parallel: true } })) evTool2.push(ev);
    assert.ok(evTool2.some((e) => e.type === "tool_call" && e.name === "get_weather" && JSON.parse(e.argumentsDelta).city === "BJ"));
    assert.ok(evTool2.some((e) => e.type === "finish" && e.reason === "tool_calls"));

    // 7. Model discovery / capacity / resolution
    const capFree = computeGeminiWebCapacity([9, 38], [2, 140]);
    assert.deepEqual(capFree, { capacity: 1, capacityField: 12 });
    assert.deepEqual(computeGeminiWebCapacity([16], []), { capacity: 3, capacityField: 12 });
    assert.deepEqual(computeGeminiWebCapacity([], [115]), { capacity: 4, capacityField: 12 });
    assert.deepEqual(computeGeminiWebCapacity([21], []), { capacity: 1, capacityField: 13 });
    const autoModel = parseGeminiWebAvailableModel(["cf41b0e0dd7d53e5", "Auto", "Adapts to your needs", [], 1, null, null, null, null, 6, "Auto", "Auto", "Auto"], capFree);
    assert.equal(autoModel.modelId, "gemini-auto");
    assert.equal(autoModel.upstreamId, "cf41b0e0dd7d53e5");
    assert.equal(autoModel.modelNumber, 6);
    assert.ok(autoModel.aliases.includes("gemini/gemini-auto"));
    const flashModel = parseGeminiWebAvailableModel(["fbb127bbb056c959", "Flash", "Fast", [], 1, null, null, null, null, 1, "Flash", "Gemini Flash", "Fast"], capFree);
    assert.equal(flashModel.displayName, "Gemini Flash");
    assert.equal(flashModel.modelNumber, 1);
    const resolved = resolveGeminiWebModel("gemini-flash", [autoModel, flashModel]);
    assert.equal(resolved.upstreamId, "fbb127bbb056c959");
    assert.equal(resolveGeminiWebModel("unknown-model", [autoModel, flashModel], { allowDefault: true }), null);
    assert.equal(GEMINI_WEB_DEFAULT_MODELS.length >= 4, true);
    assert.equal(GEMINI_DEFAULT_MODELS, GEMINI_WEB_DEFAULT_MODELS);

    // 8. Error classification & cooldown
    assert.equal(classifyGeminiWebError(401, ""), "token_expired");
    assert.equal(classifyGeminiWebError(403, "forbidden"), "token_expired");
    assert.equal(classifyGeminiWebError(200, { error_code: 1037 }), "quota_limited");
    assert.equal(classifyGeminiWebError(200, "usage_limit"), "quota_limited");
    assert.equal(classifyGeminiWebError(200, "1013 temporary error"), "transient");
    assert.equal(classifyGeminiWebError(200, "1060 temporarily blocked"), "fatal");
    assert.equal(classifyGeminiWebError(400, "model header invalid 1052"), "fatal");
    assert.equal(classifyGeminiWebError(200, "safety blocked"), "content_blocked");
    assert.equal(classifyGeminiWebError(503, "unavailable"), "upstream_error");
    assert.equal(classifyGeminiWebError(429, ""), "quota_limited");
    assert.ok(geminiWebCooldownMs(429, "1037 usage limit", {}) >= 30 * 60_000);
    assert.ok(geminiWebCooldownMs(401, "", {}) > 0);

    // 9. Mock upstream E2E: large headers (/app ~30KB), init tokens, RotateCookies, StreamGenerate, batchexecute RPCs, 3-protocol gateway, activity
    const http = await import("node:http");
    let lastReq = null;
    let initCalls = 0;
    let rotateCalls = 0;
    let streamCalls = 0;
    let rpcCalls = [];
    const BIG_HEADER = "a".repeat(36000);
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const json = (code, obj, extraHeaders = {}) => { res.writeHead(code, { "Content-Type": "application/json", ...extraHeaders }); res.end(JSON.stringify(obj)); };
            lastReq = { url: req.url, method: req.method, headers: req.headers, rawBody: raw };
            const u = new URL(req.url, "http://127.0.0.1");
            if (u.pathname === "/app") {
                initCalls++;
                res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": ["__Secure-1PSIDTS=rotated-ts-1; Path=/; Secure; HttpOnly"], "X-Pad": BIG_HEADER });
                res.end(`<html><script>window.WIZ_global_data = {"SNlM0e":"AT-MOCK-1","cfb2h":"boq_gemini-web_20261217.01_p0","FdrFJe":"-777777","TuX5cc":"en-US","qKIAYe":"feeds/mcudyrk2a4khkz","Ylro7b":"pctx-mock-1"};</script></html>`);
                return;
            }
            if (u.pathname === "/RotateCookies") {
                rotateCalls++;
                assert.equal(raw, '[000,"-0000000000000000000"]');
                json(200, {}, { "Set-Cookie": ["__Secure-1PSIDTS=rotated-ts-2; Path=/; Secure; HttpOnly"] });
                return;
            }
            if (u.pathname.endsWith("/StreamGenerate")) {
                streamCalls++;
                const form = new URLSearchParams(raw);
                assert.equal(form.get("at"), "AT-MOCK-1");
                const fReq = JSON.parse(form.get("f.req"));
                const inner = JSON.parse(fReq[1]);
                assert.equal(inner.length, 99);
                assert.equal(u.searchParams.get("bl"), "boq_gemini-web_20261217.01_p0");
                assert.equal(u.searchParams.get("f.sid"), "-777777");
                assert.match(req.headers["x-goog-ext-525005358-jspb"], /^\["[0-9A-F-]{36}",1\]$/);
                const mkInner = (text, ind) => JSON.stringify([null, ["c_mock", "r_mock"], null, null, [["rc_mock", [text], null, null, null, null, null, null, [ind], "en"]]]);
                const mkFrame = (innerStr) => { const j = JSON.stringify([["wrb.fr", null, innerStr]]); return `${j.length}\n${j}\n`; };
                res.writeHead(200, { "Content-Type": "application/json", "Connection": "close" });
                res.write(`)]}'\n\n${mkFrame(mkInner("GEM", 1))}`);
                res.write(mkFrame(mkInner("GEMINI_WEB_OK", 2)));
                res.end();
                return;
            }
            if (u.pathname.endsWith("/batchexecute")) {
                const form = new URLSearchParams(raw);
                const fReq = JSON.parse(form.get("f.req"));
                const rpcid = fReq[0][0][0];
                rpcCalls.push({ rpcid, sourcePath: u.searchParams.get("source-path"), at: form.get("at") });
                const wrap = (id, bodyObj) => { const j = JSON.stringify([["wrb.fr", id, JSON.stringify(bodyObj)]]); return `${j.length}\n${j}\n`; };
                if (rpcid === "otAQ7b") {
                    const body = [];
                    body[14] = 1000;
                    body[15] = [
                        ["cf41b0e0dd7d53e5", "Auto", "Adapts to your needs", [], 1, null, null, null, null, 6, "Auto", "Auto", "Auto"],
                        ["fbb127bbb056c959", "Flash", "Fast", [], 1, null, null, null, null, 1, "Flash", "Gemini Flash", "Fast"],
                    ];
                    body[16] = [9, 38];
                    body[17] = [2, 140];
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(`)]}'\n\n${wrap("otAQ7b", body)}`);
                    return;
                }
                if (rpcid === "qpEbW") {
                    const body = [[[[11, 11, 0, 1], null, 25, [Math.floor(Date.now() / 1000) + 3600], 100, 75]]];
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(`)]}'\n\n${wrap("qpEbW", body)}`);
                    return;
                }
                if (rpcid === "jSf9Qc") {
                    const body = [2, [[100, 0.2, 1, [[Math.floor(Date.now() / 1000) + 7200]]], [50, 0.5, 2, [[Math.floor(Date.now() / 1000) + 86400]]]], false];
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(`)]}'\n\n${wrap("jSf9Qc", body)}`);
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(`)]}'\n\n${wrap(rpcid, [])}`);
                return;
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
        // 9a. AccountTransport must honor maxHeaderSize for the ~30KB /app response headers
        const tr = new AccountTransport({ resolveProxy: () => null });
        const accountStub = { id: "tr1", proxyMode: "direct" };
        let defaultOverflowed = false;
        try {
            await tr.requestJson(accountStub, { method: "GET", url: `${base}/app`, timeoutMs: 5000 });
        } catch (err) {
            defaultOverflowed = /overflow|Parse Error/i.test(String(err?.message || err?.code || ""));
        }
        assert.equal(defaultOverflowed, true, "default 16KB header limit must overflow on ~30KB /app headers (regression guard for maxHeaderSize)");
        const bigRes = await tr.requestJson(accountStub, { method: "GET", url: `${base}/app`, maxHeaderSize: 131072, timeoutMs: 5000 });
        assert.equal(bigRes.status, 200);
        assert.ok(bigRes.rawText.includes("SNlM0e"));

        // 9b. Direct pod helpers against mock upstream
        const mockAccount = { id: "gw1", name: "GemMock", proxyMode: "direct", credentials: { cookieHeader: rawCookie, endpoint: base, rotateUrl: `${base}/RotateCookies`, uploadUrl: `${base}/upload`, language: "en-US" } };
        const pod = createGeminiChannel(tr);
        initCalls = 0;
        rotateCalls = 0;
        const readyCreds = await ensureGeminiWebReady(tr, mockAccount);
        assert.equal(initCalls, 1);
        assert.equal(readyCreds.at, "AT-MOCK-1");
        assert.equal(readyCreds.bl, "boq_gemini-web_20261217.01_p0");
        assert.equal(readyCreds.fsid, "-777777");
        assert.ok(["rotated-ts-1", "rotated-ts-2"].includes(extractCookieValue(readyCreds.cookieHeader, "__Secure-1PSIDTS")), "rotated __Secure-1PSIDTS must be persisted");
        assert.equal(rotateCalls, 1, "ensureReadyForChat must rotate __Secure-1PSIDTS before /app init");
        const refreshed = await refreshGeminiWebCredentials(tr, { ...mockAccount, credentials: { ...mockAccount.credentials, ...readyCreds } });
        assert.equal(refreshed.credentials.at, "AT-MOCK-1");
        assert.ok(rotateCalls >= 1);
        const statusRes = await fetchGeminiWebUserStatus(tr, mockAccount, { ...mockAccount.credentials, ...readyCreds });
        assert.equal(statusRes.statusCode, 1000);
        assert.equal(statusRes.models.length, 2);
        const usageRes = await fetchGeminiWebUsageInfo(tr, mockAccount, { ...mockAccount.credentials, ...readyCreds });
        assert.equal(usageRes.usage.tierLabel, "PRO");
        assert.equal(usageRes.usage.current_5h.usagePercentage, 20);
        assert.equal(usageRes.usage.weekly.usagePercentage, 50);
        assert.equal(rpcCalls.find((c) => c.rpcid === "jSf9Qc").sourcePath, "/usage");
        const quotaRes = await fetchGeminiWebQuota(tr, mockAccount, { ...mockAccount.credentials, ...readyCreds });
        assert.ok(Object.keys(quotaRes.quotas).length >= 1);
        const qu = buildGeminiWebQuotaUpdate(usageRes.usage, quotaRes.quotas);
        assert.equal(qu.remainKnown, true);
        assert.equal(qu.remain, 50, "min remaining across usage windows and quotas");
        assert.ok(qu.packages.length >= 2);
        const syncModels = await pod.syncModels({ ...mockAccount, credentials: { ...mockAccount.credentials, ...readyCreds } });
        assert.equal(syncModels.length, 2);
        assert.equal(syncModels[0].modelId, "gemini-auto");
        assert.equal(syncModels[1].upstreamId, "fbb127bbb056c959");
        assert.equal(syncModels[1].capabilities.geminiWeb.hexId, "fbb127bbb056c959");

        // 9c. Admin API E2E: create account from cookie, PATCH with new cookie JSON, 3-protocol gateway, activity, single-flight init
        const cr = await app.inject({ method: "POST", url: "/api/channels/gemini/accounts", payload: { name: "GemWeb", proxyMode: "direct", credentials: { cookieHeader: rawCookie, endpoint: base, rotateUrl: `${base}/RotateCookies`, uploadUrl: `${base}/upload` } } });
        assert.equal(cr.statusCode, 200, cr.body);
        const gemId = cr.json().account.id;
        assert.ok(String(cr.json().account.credentialsSummary.cookieHeader || "").includes("****"));
        const badCreate = await app.inject({ method: "POST", url: "/api/channels/gemini/accounts", payload: { name: "Bad", proxyMode: "direct", credentials: { cookieHeader: "foo=bar" } } });
        assert.equal(badCreate.statusCode, 400);
        const patch = await app.inject({ method: "PATCH", url: `/api/channels/gemini/accounts/${gemId}`, payload: { credentials: { cookieHeader: JSON.stringify([{ name: "__Secure-1PSID", value: "patched-psid" }, { name: "__Secure-1PSIDTS", value: "patched-ts" }]) } } });
        assert.equal(patch.statusCode, 200, patch.body);
        const expRes = await app.inject({ method: "GET", url: `/api/channels/gemini/accounts/${gemId}/export-credential` });
        const expCreds = expRes.json().bundle.account.credentials;
        assert.equal(extractCookieValue(expCreds.cookieHeader, "__Secure-1PSID"), "patched-psid");
        assert.equal(expCreds.endpoint, base, "endpoint must survive cookie replacement");
        assert.equal(expCreds.rotateUrl, `${base}/RotateCookies`, "rotateUrl must survive cookie replacement");
        // Restore original psid for mock assertions
        await app.inject({ method: "PATCH", url: `/api/channels/gemini/accounts/${gemId}`, payload: { credentials: { cookieHeader: rawCookie } } });
        await app.inject({ method: "POST", url: "/api/global-router/routes", payload: { unifiedModel: "gemini-flash", displayName: "Gemini Flash", enabled: true, targets: [{ channelId: "gemini", accountId: gemId, upstreamModel: "gemini-flash", priority: 1, enabled: true }] } });
        // RotateCookies freshness guard skips the first rotation within 30 minutes of lastRotateAt; clear the
        // stored timestamps so the pre-chat ensureReadyForChat performs one rotation + one /app init.
        await app.inject({ method: "PATCH", url: `/api/channels/gemini/accounts/${gemId}`, payload: { credentials: { lastInitAt: 0, lastRotateAt: 0 } } });
        initCalls = 0;
        rotateCalls = 0;
        streamCalls = 0;
        const [rChat, rChat2] = await Promise.all([
            app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-flash", messages: [{ role: "user", content: "hi" }], stream: false } }),
            app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-flash", messages: [{ role: "user", content: "hi" }], stream: false } }),
        ]);
        assert.equal(rChat.statusCode, 200, rChat.body);
        assert.equal(rChat2.statusCode, 200, rChat2.body);
        assert.equal(rChat.json().choices[0].message.content, "GEMINI_WEB_OK");
        assert.equal(rChat2.json().choices[0].message.content, "GEMINI_WEB_OK");
        assert.equal(initCalls, 1, "concurrent pre-chat /app init must single-flight");
        assert.equal(rotateCalls, 1, "concurrent pre-chat rotation must single-flight");
        assert.equal(streamCalls, 2);
        assert.equal(lastReq.method, "POST");
        assert.match(lastReq.headers["user-agent"], /Chrome\/159\.0\.0\.0/);
        const rMsg = await app.inject({ method: "POST", url: "/v1/messages", payload: { model: "gemini-flash", max_tokens: 100, messages: [{ role: "user", content: "hi" }] } });
        assert.equal(rMsg.statusCode, 200, rMsg.body);
        assert.equal(rMsg.json().content[0].text, "GEMINI_WEB_OK");
        const rResp = await app.inject({ method: "POST", url: "/v1/responses", payload: { model: "gemini-flash", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } });
        assert.equal(rResp.statusCode, 200, rResp.body);
        assert.equal(rResp.json().output_text, "GEMINI_WEB_OK");
        const rStream = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-flash", messages: [{ role: "user", content: "hi" }], stream: true } });
        assert.equal(rStream.statusCode, 200, rStream.body);
        const streamText = rStream.body.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => { try { return JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || ""; } catch { return ""; } }).join("");
        assert.equal(streamText, "GEMINI_WEB_OK", "streamed SSE deltas must reassemble to the full text");
        const balRes = await app.inject({ method: "POST", url: "/api/channels/gemini/activities/get_balance/run", payload: { accountId: gemId } });
        assert.equal(balRes.statusCode, 200, balRes.body);
        const bal = balRes.json().result;
        assert.equal(bal.success, true, bal.message);
        assert.match(bal.message, /Gemini Web/);
        assert.match(bal.message, /剩余/);

        // 9d. Error path: StreamGenerate 401 triggers refreshCredentials (RotateCookies + /app) and retry
        let failOnce = true;
        const authSrv = http.createServer((req, res) => {
            const chunks = []; req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const u = new URL(req.url, "http://127.0.0.1");
                if (u.pathname === "/app") {
                    res.writeHead(200, { "Content-Type": "text/html" });
                    res.end(`<html>"SNlM0e":"AT-2" "cfb2h":"bl2" "FdrFJe":"-2" "TuX5cc":"en-US" "qKIAYe":"feeds/x"</html>`);
                    return;
                }
                if (u.pathname === "/RotateCookies") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); return; }
                if (u.pathname.endsWith("/StreamGenerate")) {
                    if (failOnce) {
                        failOnce = false;
                        res.writeHead(401, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "UNAUTHENTICATED" }));
                        return;
                    }
                    const inner = JSON.stringify([null, ["c", "r"], null, null, [["rc", ["RETRY_OK"], null, null, null, null, null, null, [2], "en"]]]);
                    const j = JSON.stringify([["wrb.fr", null, inner]]);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(`${j.length}\n${j}\n`);
                    return;
                }
                res.writeHead(404); res.end("{}");
            });
        });
        await new Promise((r) => authSrv.listen(0, "127.0.0.1", r));
        const authBase = `http://127.0.0.1:${authSrv.address().port}`;
        const cr3 = await app.inject({ method: "POST", url: "/api/channels/gemini/accounts", payload: { name: "GemRetry", proxyMode: "direct", credentials: { cookieHeader: rawCookie, endpoint: authBase, rotateUrl: `${authBase}/RotateCookies` } } });
        const retryId = cr3.json().account.id;
        await app.inject({ method: "POST", url: "/api/global-router/routes", payload: { unifiedModel: "gemini-retry", displayName: "Gemini Retry", enabled: true, targets: [{ channelId: "gemini", accountId: retryId, upstreamModel: "gemini-auto", priority: 1, enabled: true }] } });
        const rr = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-retry", messages: [{ role: "user", content: "hi" }], stream: false } });
        assert.equal(rr.statusCode, 200, rr.body);
        assert.equal(rr.json().choices[0].message.content, "RETRY_OK");
        await new Promise((r) => authSrv.close(r));
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }

    // 10. Billing, renewal, scheduler, importer, catalogs, disguise metadata & UI parity
    assert.ok(CHANNEL_BILLING_PROFILES.gemini && /网页客户端/.test(CHANNEL_BILLING_PROFILES.gemini.note));
    assert.equal(evaluateAccountRenewal({ channelId: "gemini", credentials: { cookieHeader: rawCookie } }).badge, "Cookie 会话");
    assert.equal(evaluateAccountRenewal({ channelId: "gemini", credentials: {} }).status, "missing_material");
    assert.equal(shouldProactivelyRefreshAccount("gemini", { credentials: { cookieHeader: rawCookie, lastRotateAt: Date.now() - 31 * 60_000, lastInitAt: Date.now() } }), true);
    assert.equal(shouldProactivelyRefreshAccount("gemini", { credentials: { cookieHeader: rawCookie, lastRotateAt: Date.now() - 5 * 60_000, lastInitAt: Date.now() - 5 * 60_000 } }), false);
    assert.equal(classifyLegacyAccountChannel({ provider: "gemini" }), "gemini");
    assert.equal(classifyLegacyAccountChannel({ provider: "gemini-web" }), "gemini");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://gemini.google.com/app" }), "gemini");
    assert.equal(classifyLegacyAccountChannel({ endpoint: "https://cloudcode-pa.googleapis.com/v1internal" }), null);
    assert.equal(CLIENT_VERSION_DEFAULTS.geminiCli.version, "0.74.1");
    assert.equal(NO_PROBE_CLIENT_KEYS.includes("gemini"), true);
    assert.equal(isProbeSupportedClient("gemini"), false);
    assert.equal(isProbeSupportedClient("geminiCli"), true);
    assert.ok(BUILTIN_CLIENT_CATALOG.some((c) => c.key === "gemini" && c.channelId === "gemini" && c.autoProbe === false));
    assert.match((await resolveArtifactUrl("gemini", "1.0.0")).skipped, /no public distribution URL/);

    const mainJs = fsMod.readFileSync(new URL("../dist/web/assets/index-BFEKiyvp.js", import.meta.url), "utf8");
    assert.ok(mainJs.includes('r.channelMeta.id==="gemini"?(E(),R("div",{key:790}'), "gemini web manual token form missing");
    assert.ok(mainJs.includes("Gemini 网页 Cookie（需含 __Secure-1PSID"), "gemini web login form label missing");
    assert.ok(mainJs.includes('r.channelMeta.id==="antigravity"?(E(),R("div",{key:788}'), "antigravity manual token form missing");
    assert.ok(mainJs.includes("language:\"\""), "loginForm language field missing");
    const accountsTab = fsMod.readFileSync(new URL("../web/src/components/AccountsTab.vue", import.meta.url), "utf8");
    assert.ok(accountsTab.includes("channelMeta.id === 'gemini'") && accountsTab.includes("Gemini 网页 Cookie"));
});

test("92. v1.11.4: Gemini Web reference parity — SAPISIDHASH auth, subset RotateCookies + 429 backoff, XSRF self-heal, 99-slot request with mode/think header split & no-hang/tool slots, two-step upload + attachments + context file, Set-Cookie absorption, quota kind 6/Workspace 1007/extra quota/abuse, resync & cleanup & UI markup, 1061/1100/1155/inner[31] classification", async () => {
    const http = await import("node:http");
    const cryptoMod = await import("node:crypto");
    const { createGeminiChannel } = await import("../dist/channels/gemini/index.js");
    const {
        buildGeminiWebSapisidHash,
        geminiWebCookieSubset,
        geminiWebCookieIdentity,
        absorbGeminiWebSetCookies,
        resolveGeminiWebThinkWire,
        detectGeminiWebMime,
        buildGeminiWebGenerateRequest,
        buildGeminiWebModelHeader,
        buildGeminiWebAttachmentRefs,
        buildGeminiWebContextFilePrompt,
        applyGeminiWebMode8Slots,
        applyGeminiWebNoHangSlots,
        parseGeminiWebUsageInfo,
        parseGeminiWebTier,
        parseGeminiWebRotateRetryAfterMs,
        fetchGeminiWebUsageInfo,
        fetchGeminiWebExtraQuota,
        fetchGeminiWebAbuseStatus,
        buildGeminiWebQuotaUpdate,
        hasGeminiWebBardErrorCode,
        extractGeminiWebUpstreamModel,
        classifyGeminiWebError,
        initGeminiWebSession,
        ensureGeminiWebReady,
        rotateGeminiWebCookies,
        extractCookieValue,
        GEMINI_WEB_TIER_WORKSPACE,
        GEMINI_WEB_MAX_PROMPT_BYTES,
    } = await import("../dist/channels/gemini-web-shared/core.js");
    const { parseUpstreamStreamToCanonical } = await import("../dist/core/protocol/stream-translator.js");
    const { AccountTransport } = await import("../dist/core/egress/account-transport.js");

    // 1. Auth/cookie helpers
    const cookie = "__Secure-1PSID=psid-1; __Secure-1PSIDTS=ts-1; SAPISID=sapisid-abc; SIDCC=scc; NID=nid";
    const auth = buildGeminiWebSapisidHash(cookie, 1700000000000);
    const expectHash = cryptoMod.createHash("sha1").update("1700000000 sapisid-abc https://gemini.google.com").digest("hex");
    assert.equal(auth, `SAPISIDHASH 1700000000_${expectHash}`);
    assert.equal(buildGeminiWebSapisidHash("NID=x"), "");
    assert.equal(geminiWebCookieSubset(cookie, ["__Secure-1PSID", "__Secure-1PSIDTS"]), "__Secure-1PSID=psid-1; __Secure-1PSIDTS=ts-1");
    assert.equal(geminiWebCookieIdentity(cookie), "sapisid-abc|psid-1");
    // Set-Cookie absorption rotates non-identity cookies but rejects account swaps
    const abs = absorbGeminiWebSetCookies(cookie, ["__Secure-1PSIDTS=ts-2; Path=/", "SIDCC=newcc; Path=/"]);
    assert.ok(abs && abs.cookieHeader.includes("__Secure-1PSIDTS=ts-2") && abs.cookieHeader.includes("SIDCC=newcc"));
    assert.equal(absorbGeminiWebSetCookies(cookie, ["__Secure-1PSID=other-psid; Path=/"]), null, "identity cookie swap must be rejected");
    assert.equal(absorbGeminiWebSetCookies(cookie, ["__Secure-1PSIDTS=ts-1; Path=/"]), null, "no-op returns null");
    assert.equal(resolveGeminiWebThinkWire({ reasoning_effort: "high" }), 2);
    assert.equal(resolveGeminiWebThinkWire({ reasoning_effort: "medium" }), 4);
    assert.equal(resolveGeminiWebThinkWire({ reasoning_effort: "none" }), 1);
    assert.equal(resolveGeminiWebThinkWire({}, { modelId: "gemini-x-thinking" }), 2);
    assert.equal(resolveGeminiWebThinkWire({ reasoning_effort: "low" }, { extendedThinking: true }), 1);
    assert.equal(detectGeminiWebMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])), "image/png");
    assert.equal(detectGeminiWebMime(Buffer.from("%PDF-1.7")), "application/pdf");
    assert.equal(detectGeminiWebMime(Buffer.from("plain"), "application/octet-stream"), "application/octet-stream");

    // 2. Request builder: 99 slots, header mode/think/uuid split, no-hang matrix, anon mode, tools, attachments
    const modelFlash = { modelId: "gemini-flash", upstreamId: "fbb127bbb056c959", modelNumber: 1, mode: 1, anonMode: 6, capacity: 1, capacityField: 12 };
    const credsBase = { cookieHeader: cookie, at: "AT-1", bl: "boq_gemini-web-uiserver_20261007.01_p0", fsid: "-9", language: "en-US" };
    const g1 = buildGeminiWebGenerateRequest(credsBase, { prompt: "hi", model: modelFlash, tier: 2, thinkWire: 1, uuid: "AAAA-1111", headerUuid: "BBBB-2222" });
    assert.equal(g1.inner.length, 99);
    assert.equal(g1.inner[79], 1);
    assert.equal(g1.inner[80], 1);
    assert.equal(g1.inner[49], 40, "paid signed-in mode 1 normal think gets no-hang slot 40");
    assert.equal(g1.inner[96], 0);
    assert.equal(g1.inner[6][0], 1);
    assert.equal(g1.inner[55], null);
    const h1 = JSON.parse(g1.headers["x-goog-ext-525001261-jspb"]);
    assert.equal(h1[4], "fbb127bbb056c959");
    assert.equal(h1[11], 1);
    assert.equal(h1[14], 1);
    assert.equal(h1[15], 1);
    assert.equal(h1[16], "BBBB-2222", "header uuid is separate from inner[59]");
    assert.equal(g1.inner[59], "AAAA-1111");
    assert.equal(g1.headers["x-goog-ext-525005358-jspb"], '["AAAA-1111",1]');
    assert.match(g1.headers.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
    assert.equal(g1.headers["X-Goog-AuthUser"], "0");
    assert.equal(g1.headers.Referer, "https://gemini.google.com/app");
    assert.equal(g1.headers["x-goog-ext-73010990-jspb"], "[0,0,0]");
    // Free account: no 49; think=2 adds 96=1 and header slot 15=2 while no-hang is skipped
    const g2 = buildGeminiWebGenerateRequest(credsBase, { prompt: "hi", model: modelFlash, tier: 1, thinkWire: 2, temporary: true });
    assert.equal(g2.inner[49], null);
    assert.equal(g2.inner[80], 2);
    assert.equal(g2.inner[96], 1);
    assert.equal(g2.inner[45], 1, "temporary chat on signed-in");
    assert.equal(JSON.parse(g2.headers["x-goog-ext-525001261-jspb"])[15], 2);
    // Workspace: mode 3 gets 49=0 instead of 40
    const modelPro = { modelId: "gemini-pro", upstreamId: "e6fa609c3fa255c0", modelNumber: 3, mode: 3, capacity: 1, capacityField: 12 };
    const g3 = buildGeminiWebGenerateRequest(credsBase, { prompt: "hi", model: modelPro, tier: GEMINI_WEB_TIER_WORKSPACE });
    assert.equal(g3.inner[49], 0);
    const g3b = buildGeminiWebGenerateRequest(credsBase, { prompt: "hi", model: modelPro, tier: 2 });
    assert.equal(g3b.inner[49], 40);
    // Mode 8 slot set
    const inner8 = new Array(99).fill(null);
    applyGeminiWebMode8Slots(inner8);
    assert.equal(inner8[6][0], 1); assert.deepEqual(inner8[30], []); assert.equal(inner8[49], 40);
    assert.equal(inner8[68], 2); assert.equal(inner8[83], 1); assert.equal(inner8[91], 1); assert.equal(inner8[96], 1); assert.equal(inner8[98], 1);
    // Anonymous uses anon mode and never sends 45/49/tier slots
    const gAnon = buildGeminiWebGenerateRequest({ at: "AT-GUEST", bl: "bl" }, { prompt: "hi", model: modelFlash, tier: 2, temporary: true });
    assert.equal(gAnon.inner[79], 6);
    assert.equal(gAnon.inner[49], null);
    assert.equal(gAnon.inner[45], null);
    assert.equal(gAnon.headers.Authorization, undefined);
    // Media tool / aspect / attachment refs
    const gTool = buildGeminiWebGenerateRequest(credsBase, { prompt: "draw", model: modelFlash, tool: 14, toolOption: 64 });
    assert.equal(gTool.inner[49], 14);
    assert.deepEqual(gTool.inner[55], [[64]]);
    const gVid = buildGeminiWebGenerateRequest(credsBase, { prompt: "vid", model: modelFlash, tool: 2, videoAspect: 17 });
    assert.deepEqual(gVid.inner[55], [[17]]);
    const refs = buildGeminiWebAttachmentRefs([{ ref: "/contrib_service/ttl_1d/a", name: "a.png", kind: 1, mime: "image/png" }, { ref: "/x", name: "f.txt" }]);
    assert.deepEqual(refs[0], [["/contrib_service/ttl_1d/a", 1, null, "image/png"], "a.png", null, null, null, null, null, null, [0]]);
    assert.equal(refs[1][0][1], 3);
    assert.equal(refs[1][0][3], "text/plain");
    const gAtt = buildGeminiWebGenerateRequest(credsBase, { prompt: "see", model: modelFlash, reqFileData: refs });
    assert.equal(gAtt.inner[0][3], refs);
    // Context-file prompt
    assert.ok(buildGeminiWebContextFilePrompt("hello").includes("message.txt"));
    assert.ok(buildGeminiWebContextFilePrompt("hello").includes("hello"));
    const huge = "x".repeat(20000);
    assert.ok(buildGeminiWebContextFilePrompt(huge).includes("read it from there"));

    // 3. Usage / quota parsing
    const nowSec = Math.floor(Date.now() / 1000);
    const usageBody = [2, [[100, 0.2, 1, [[nowSec + 3600]]], [50, 0.5, 2, [[nowSec + 86400]]], [15, 0, 6, null, null, [[nowSec + 86400]], 15]], false];
    const parsedUsage = parseGeminiWebUsageInfo(usageBody).usage;
    assert.equal(parsedUsage.tierLabel, "PRO");
    assert.equal(parsedUsage.ai_credits_remaining, 15);
    assert.equal(parsedUsage.overageCredits.kind, 6);
    assert.equal(parsedUsage.buckets.length, 3);
    const wrapRpc = (rpcid, body, extra = "") => {
        const j = `[["wrb.fr","${rpcid}",${JSON.stringify(JSON.stringify(body))}]]`;
        return `)]}'\n\n${j.length}\n${j}\n${extra}`;
    };
    assert.equal(parseGeminiWebTier(wrapRpc("jSf9Qc", usageBody)), 2);
    const wsBody = `["er",null,null,null,[[["BardErrorInfo",[1007]]]]]`;
    assert.equal(parseGeminiWebTier(wrapRpc("jSf9Qc", null, wsBody)), GEMINI_WEB_TIER_WORKSPACE);
    assert.equal(parseGeminiWebRotateRetryAfterMs(`)]}'\n\n[["identity.hfcr",600],["di",12]]`), 600000);
    assert.equal(parseGeminiWebRotateRetryAfterMs("garbage"), 600000);
    const qu = buildGeminiWebQuotaUpdate(parsedUsage, {});
    assert.ok(qu.packages.some((p) => /AI Credits/.test(p.name)));
    assert.equal(qu.remain, 50);
    const wsQu = buildGeminiWebQuotaUpdate({ workspace: true, tierLabel: "WORKSPACE" }, {});
    assert.equal(wsQu.remainKnown, false);
    assert.match(wsQu.planName, /WORKSPACE/);

    // 4. Error classification & BardErrorInfo helpers
    assert.equal(classifyGeminiWebError(200, { error_code: 1061 }), "fatal");
    assert.equal(classifyGeminiWebError(403, { error_code: 1061 }), "fatal");
    assert.equal(classifyGeminiWebError(200, "BardErrorInfo\\\",[1100]"), "content_blocked");
    assert.equal(classifyGeminiWebError(200, "1155 empty response"), "transient");
    assert.equal(classifyGeminiWebError(400, `[["er",null,null,400,[[{"48448350":["xsrf",1]}]]]]`), "token_expired");
    assert.equal(hasGeminiWebBardErrorCode('x "BardErrorInfo\\",[1096] y "BardErrorInfo\\",[1061]', 1061), true);
    assert.equal(hasGeminiWebBardErrorCode('x "BardErrorInfo\\",[1096]', 1061), false);
    assert.equal(extractGeminiWebUpstreamModel('\\"fbb127bbb056c959\\",null,null,\\"4 Hydrogen\\",true'), "4 Hydrogen");

    // 5. Stream translator: resync after rewrite, citations, code artifacts, UI markup, placeholders, failure reply, upstream model
    async function* chunksOf(arr) { for (const x of arr) yield x; }
    const mkInner = (text, extra = {}) => {
        const c = ["rc_1", [text], null, null, null, null, null, null, [extra.indicator ?? 2], "en"];
        while (c.length < 43) c.push(null);
        c[37] = extra.thoughts ? [[extra.thoughts]] : null;
        if (extra.model) c[42] = extra.model;
        const inner = [null, ["c_1", "r_1"], null, null, [c]];
        while (inner.length < 32) inner.push(null);
        if (extra.fail) inner[31] = true;
        return JSON.stringify(inner);
    };
    const mkFrame = (inner) => { const j = JSON.stringify([["wrb.fr", null, inner]]); return `${j.length}\n${j}\n`; };
    const streamEv = async (chunks, opts) => { const out = []; for await (const ev of parseUpstreamStreamToCanonical("gemini-web", chunks, opts)) out.push(ev); return out; };
    const textOf = (evs) => evs.filter((e) => e.type === "text").map((e) => e.text).join("");
    // Rewrite resync (#135/#137): previously sent truncated text is replaced, remaining content still delivered
    const rw1 = await streamEv(chunksOf([mkFrame(mkInner("第一步运行 `x. ", { indicator: 1 }))]));
    assert.equal(textOf(rw1), "第一步运行 `x.");
    const rw2 = await streamEv(chunksOf([mkFrame(mkInner("第一步运行 `x. ", { indicator: 1 })), mkFrame(mkInner("第一步运行 `x.` 然后看输出。", { indicator: 2 }))]));
    assert.equal(textOf(rw2), "第一步运行 `x.` 然后看输出。");
    // Citation stripping outside fences, kept inside code fences
    const citeEv = await streamEv(chunksOf([mkFrame(mkInner("Hello [cite: 1] world [cite_start]ok[cite_end]\n```\nlet a=[cite: 2]\n```", { indicator: 2 }))]));
    assert.equal(textOf(citeEv), "Hello  world ok\n```\nlet a=[cite: 2]\n```");
    // Code artifacts stripped; artifact-only reply falls back to normal fence
    const artEv = await streamEv(chunksOf([mkFrame(mkInner("before\n```python?code_reference&code_event_index=0\nprint(1)\n```\nafter", { indicator: 2 }))]));
    assert.equal(textOf(artEv), "before\nafter");
    const artOnly = await streamEv(chunksOf([mkFrame(mkInner("```python?code_reference&code_event_index=0\nprint(1)\n```", { indicator: 2 }))]));
    assert.match(textOf(artOnly), /```python[\s\S]*print\(1\)/);
    // Placeholders removed
    const phEv = await streamEv(chunksOf([mkFrame(mkInner("A http://googleusercontent.com/image_generation_content/0_1\nB http://googleusercontent.com/action_card_content/2\nC", { indicator: 2 }))]));
    assert.equal(textOf(phEv), "A B C");
    // UI markup -> Markdown
    const seqEv = await streamEv(chunksOf([mkFrame(mkInner('<Sequence>\n<Step title="One" subtitle="s1">\nBody A\n</Step>\n<Step title="Two">\nBody B\n</Step>\n</Sequence>', { indicator: 2 }))]));
    assert.equal(textOf(seqEv), "**1. One** — s1\n\nBody A\n\n**2. Two**\n\nBody B");
    const tplEv = await streamEv(chunksOf([mkFrame(mkInner('<TemplateWidget header_title="List" templateName="checklist">\n```json\n{"items":[{"label":"a","checked":true},{"label":"b","sublines":["x"]}]}\n```\n</TemplateWidget>', { indicator: 2 }))]));
    assert.equal(textOf(tplEv), "**List**\n\n- [x] a\n- [ ] b — x");
    const followEv = await streamEv(chunksOf([mkFrame(mkInner('Pick:\n<FollowUp label="More" query="more"/>\nNext', { indicator: 2 }))]));
    assert.equal(textOf(followEv), "Pick:\nMore\nNext");
    // Streaming UI tag held until closed: prefixes stay stable (no partial tag leakage before the next frame)
    {
        let releaseGate;
        const gate = new Promise((r) => { releaseGate = r; });
        async function* slowChunks() {
            yield mkFrame(mkInner("Hi\n<Sequence>\n<Step title=\"A\">\nbody", { indicator: 1 }));
            await gate;
            yield mkFrame(mkInner("Hi\n<Sequence>\n<Step title=\"A\">\nbody\n</Step>\n</Sequence>", { indicator: 2 }));
        }
        const slowIt = parseUpstreamStreamToCanonical("gemini-web", slowChunks())[Symbol.asyncIterator]();
        const firstEv = await slowIt.next();
        assert.equal(firstEv.value.type, "text");
        assert.equal(firstEv.value.text, "Hi", "open UI block must be held until its closing tag arrives");
        const pendingNext = slowIt.next();
        const raced = await Promise.race([pendingNext.then((v) => ({ v })), new Promise((r) => setTimeout(() => r("waiting"), 5))]);
        assert.equal(raced, "waiting", "parser must wait for the closing frame while holding incomplete markup");
        releaseGate();
        const rest = [await pendingNext];
        for (let nx = await slowIt.next(); !nx.done; nx = await slowIt.next()) rest.push(nx);
        const slowText = [firstEv, ...rest].map((x) => x.value).filter((e) => e && e.type === "text").map((e) => e.text).join("");
        assert.equal(slowText, "Hi\n**1. A**\n\nbody");
    }
    // Trailing unstable link trimmed while streaming, released on final
    const linkEv = await streamEv(chunksOf([mkFrame(mkInner("See https://exa", { indicator: 1 })), mkFrame(mkInner("See https://example.com/x", { indicator: 2 }))]));
    assert.equal(textOf(linkEv), "See https://example.com/x");
    // Failure reply (inner[31]) surfaces as error before emitting text
    const failEv = await streamEv(chunksOf([mkFrame(mkInner("I seem to be encountering an error", { fail: true }))]));
    assert.ok(failEv.some((e) => e.type === "error" && e.statusCode === 503));
    assert.equal(textOf(failEv), "");
    // Upstream reported model detection
    let reported = "";
    await streamEv(chunksOf([mkFrame(mkInner("hi", { model: "4 Hydrogen" }))]), { onUpstreamModel: (m) => { reported = m; } });
    assert.equal(reported, "4 Hydrogen");

    // 6. Mock upstream E2E: subset rotation + headers, XSRF self-heal, upload flow, Set-Cookie absorption, tier/usage/extra/abuse
    const calls = [];
    let streamAttempt = 0;
    let xsrf = "AT-1";
    let uploadStage = 0;
    const mockSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const u = new URL(req.url, "http://127.0.0.1");
            calls.push({ path: u.pathname, method: req.method, headers: req.headers, raw, query: u.searchParams });
            const json = (code, obj, extra = {}) => { res.writeHead(code, { "Content-Type": "application/json", ...extra }); res.end(JSON.stringify(obj)); };
            if (u.pathname === "/app") {
                res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": ["SIDCC=app-cc; Path=/"] });
                res.end(`<html>"SNlM0e":"${xsrf}":"cfb2h":"boq_gemini-web-uiserver_20261007.01_p0" "FdrFJe":"-777" "TuX5cc":"en-US" "qKIAYe":"feeds/mock" "Ylro7b":"pctx-mock"</html>`);
                return;
            }
            if (u.pathname === "/RotateCookies") {
                assert.equal(req.headers.cookie.replace(/__Secure-1PSID=[^;]+/, "__Secure-1PSID=X").replace(/__Secure-1PSIDTS=[^;]+/, "__Secure-1PSIDTS=Y"), "__Secure-1PSID=X; __Secure-1PSIDTS=Y", "RotateCookies must send only PSID+PSIDTS subset");
                assert.equal(req.headers.accept, "*/*");
                assert.equal(req.headers["sec-fetch-mode"], "cors");
                assert.equal(req.headers.origin, "https://accounts.google.com");
                assert.equal(raw, '[000,"-0000000000000000000"]');
                if (process.env.MOCK_ROTATE_429 === "1") {
                    res.writeHead(429, { "Content-Type": "application/json" });
                    res.end(`)]}'\n\n[["identity.hfcr",600],["di",12]]`);
                    return;
                }
                json(200, {}, { "Set-Cookie": ["__Secure-1PSIDTS=ts-rotated; Path=/; Secure"] });
                return;
            }
            if (u.pathname === "/upload-start") {
                uploadStage = 1;
                assert.match(req.headers["content-type"], /x-www-form-urlencoded/);
                assert.equal(req.headers["x-goog-upload-command"], "start");
                assert.equal(req.headers["x-goog-upload-protocol"], "resumable");
                assert.equal(req.headers["push-id"], "feeds/mock");
                assert.equal(req.headers["x-client-pctx"], "pctx-mock");
                assert.match(raw, /^File name: /);
                res.writeHead(200, { "x-goog-upload-url": `http://127.0.0.1:${mockSrv.address().port}/upload-finalize`, "Content-Type": "text/plain" });
                res.end("");
                return;
            }
            if (u.pathname === "/upload-finalize") {
                assert.equal(req.headers["x-goog-upload-command"], "upload, finalize");
                assert.equal(req.headers["x-goog-upload-offset"], "0");
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("/contrib_service/ttl_1d/mock-ref");
                return;
            }
            if (u.pathname.endsWith("/StreamGenerate")) {
                streamAttempt++;
                const form = new URLSearchParams(raw);
                assert.match(req.headers.authorization || "", /^SAPISIDHASH \d+_[0-9a-f]{40}$/, "StreamGenerate must carry SAPISIDHASH");
                assert.equal(req.headers["x-goog-authuser"], "0");
                assert.equal(req.headers["user-agent"].includes("Mozilla/5.0"), true);
                // XSRF self-heal: first attempt gets HTTP 400 xsrf, gateway refreshing credentials then retries with AT-2
                if (streamAttempt === 1) {
                    json(400, `[["er",null,null,400,[[{"48448350":["xsrf",1]}]]]]`);
                    xsrf = "AT-2";
                    return;
                }
                assert.equal(form.get("at"), "AT-2", "retry after XSRF heal must use refreshed token");
                const inner = JSON.parse(JSON.parse(form.get("f.req"))[1]);
                assert.equal(inner.length, 99);
                const mh = JSON.parse(req.headers["x-goog-ext-525001261-jspb"]);
                assert.equal(mh[14], inner[79]);
                assert.equal(mh[15], inner[80]);
                assert.equal(typeof mh[16], "string");
                if (inner[0][3]) {
                    assert.equal(Array.isArray(inner[0][3]), true);
                    assert.equal(inner[0][3][0][0][0], "/contrib_service/ttl_1d/mock-ref");
                    assert.equal(inner[0][3][0][0][1], 1);
                }
                const mk = (text, ind) => JSON.stringify([null, ["c_e2e", "r_e2e"], null, null, [["rc_e2e", [text], null, null, null, null, null, null, [ind], "en"]]]);
                const fr = (s) => { const j = JSON.stringify([["wrb.fr", null, s]]); return `${j.length}\n${j}\n`; };
                res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": ["__Secure-1PSIDTS=ts-from-stream; Path=/; Secure"] });
                res.end(`)]}'\n\n${fr(mk("E2E_ATTACH_OK", 2))}`);
                return;
            }
            if (u.pathname.endsWith("/batchexecute")) {
                const form = new URLSearchParams(raw);
                const fReq = JSON.parse(form.get("f.req"));
                const rpcid = fReq[0][0][0];
                const wrap = (id, bodyObj) => { const j = `[["wrb.fr","${id}",${JSON.stringify(JSON.stringify(bodyObj))}]]`; return `)]}'\n\n${j.length}\n${j}\n`; };
                if (rpcid === "otAQ7b") {
                    const body = [];
                    body[14] = 1000;
                    body[15] = [["fbb127bbb056c959", "Flash", "Fast", [], 1, null, null, null, null, 1, "Flash", "Gemini Flash", "Fast"]];
                    body[16] = [9, 38]; body[17] = [2, 140];
                    res.writeHead(200, { "Content-Type": "application/json" }); res.end(wrap("otAQ7b", body)); return;
                }
                if (rpcid === "jSf9Qc") {
                    res.writeHead(200, { "Content-Type": "application/json" }); res.end(wrap("jSf9Qc", usageBody)); return;
                }
                if (rpcid === "aPya6c") {
                    res.writeHead(200, { "Content-Type": "application/json" }); res.end(wrap("aPya6c", [false, 0.25, [nowSec + 3600]])); return;
                }
                if (rpcid === "GPRiHf") {
                    res.writeHead(200, { "Content-Type": "application/json" }); res.end(wrap("GPRiHf", [[], [null, 2000000, null, [null, "signal-x"]]])); return;
                }
                res.writeHead(200, { "Content-Type": "application/json" }); res.end(wrap(rpcid, [])); return;
            }
            res.writeHead(404); res.end("{}");
        });
    });
    await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${mockSrv.address().port}`;
    const prevAllowLocal = process.env.ALLOW_LOCAL_PROXY;
    process.env.ALLOW_LOCAL_PROXY = "true";
    const app = await buildApp({ dbPath: ":memory:", disableScheduler: true });
    try {
        const tr = new AccountTransport({ resolveProxy: () => null });
        const acc = { id: "p1", name: "P", proxyMode: "direct", credentials: { cookieHeader: "__Secure-1PSID=psid-e2e; __Secure-1PSIDTS=ts-e2e; SAPISID=sap-e2e; SIDCC=old", endpoint: base, rotateUrl: `${base}/RotateCookies`, uploadUrl: `${base}/upload`, language: "en-US" } };
        // ensureGeminiWebReady: rotation uses subset + full headers, /app returns tokens+pctx, absorbs cookies
        const ready = await ensureGeminiWebReady(tr, acc);
        assert.equal(ready.at, "AT-1");
        assert.equal(ready.pctx, "pctx-mock");
        assert.equal(ready.pushId, "feeds/mock");
        assert.equal(ready.bl, "boq_gemini-web-uiserver_20261007.01_p0");
        assert.equal(extractCookieValue(ready.cookieHeader, "__Secure-1PSIDTS"), "ts-rotated");
        assert.ok(ready.cookieHeader.includes("SIDCC=app-cc"));
        assert.ok(ready.lastRotateAttemptAt > 0);
        // XSRF error detection + validation
        const appRes = await initGeminiWebSession(tr, acc, ready);
        assert.equal(appRes.tokens.at, "AT-1");
        // Extra quota / abuse / usage helpers
        const credsFull = { ...acc.credentials, ...ready };
        const usageFull = await fetchGeminiWebUsageInfo(tr, acc, credsFull);
        assert.equal(usageFull.usage.ai_credits_remaining, 15);
        const extra = await fetchGeminiWebExtraQuota(tr, acc, credsFull);
        assert.equal(extra.extra.is_blocked, false);
        assert.equal(extra.extra.usage_percentage, 25);
        const abuse = await fetchGeminiWebAbuseStatus(tr, acc, credsFull);
        assert.equal(abuse.abuse.is_clean, false);
        assert.equal(abuse.abuse.status_code, 2);
        assert.equal(abuse.abuse.signal, "signal-x");
        // RotateCookies 429 backoff parsing via ensure (mock 429 path not enabled here; parse helper covered above)

        // Gateway E2E: XSRF 400 self-heal -> refresh (RotateCookies + /app) -> retry; attachments via two-step upload; cookie absorption persisted
        const pod = createGeminiChannel(tr);
        const prep = await pod.prepareChatRequest({ id: "prep", credentials: credsFull }, {
            model: "gemini-flash", upstreamModel: "gemini-flash", stream: true,
            body: { messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" } }] }] },
        });
        assert.equal(prep.headers.Authorization.startsWith("SAPISIDHASH "), true);
        assert.match(prep.disguiseReport, /attachments=1/);
        const prepInner = JSON.parse(JSON.parse(new URLSearchParams(prep.body).get("f.req"))[1]);
        assert.equal(prepInner[0][3][0][0][0], "/contrib_service/ttl_1d/mock-ref");

        const cr = await app.inject({ method: "POST", url: "/api/channels/gemini/accounts", payload: { name: "Parity", proxyMode: "direct", credentials: { cookieHeader: "__Secure-1PSID=psid-e2e; __Secure-1PSIDTS=ts-e2e; SAPISID=sap-e2e; SIDCC=old", endpoint: base, rotateUrl: `${base}/RotateCookies`, uploadUrl: `${base}/upload` } } });
        assert.equal(cr.statusCode, 200, cr.body);
        const gemId = cr.json().account.id;
        await app.inject({ method: "POST", url: "/api/global-router/routes", payload: { unifiedModel: "gemini-parity", displayName: "GP", enabled: true, targets: [{ channelId: "gemini", accountId: gemId, upstreamModel: "gemini-flash", priority: 1, enabled: true }] } });
        await app.inject({ method: "PATCH", url: `/api/channels/gemini/accounts/${gemId}`, payload: { credentials: { lastInitAt: 0, lastRotateAt: 0 } } });
        const r = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: { model: "gemini-parity", messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" } }] }], stream: false } });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().choices[0].message.content, "E2E_ATTACH_OK");
        assert.ok(calls.some((c) => c.path === "/upload-start"), "two-step upload start must be called");
        assert.ok(calls.some((c) => c.path === "/upload-finalize"), "two-step upload finalize must be called");
        assert.ok(streamAttempt >= 2, "XSRF 400 must self-heal and retry");
        const exp = await app.inject({ method: "GET", url: `/api/channels/gemini/accounts/${gemId}/export-credential` });
        assert.equal(extractCookieValue(exp.json().bundle.account.credentials.cookieHeader, "__Secure-1PSIDTS"), "ts-from-stream", "Set-Cookie absorption from StreamGenerate must persist to the account");

        // Long prompt (>128KB) with signed-in cookie: converted to message.txt attachment + short instruction
        const bigText = "A".repeat(GEMINI_WEB_MAX_PROMPT_BYTES + 2000);
        const prepBig = await pod.prepareChatRequest({ id: "prep-big", credentials: credsFull }, {
            model: "gemini-flash", upstreamModel: "gemini-flash", stream: true,
            body: { messages: [{ role: "user", content: bigText }] },
        });
        const bigForm = new URLSearchParams(prepBig.body);
        const bigInner = JSON.parse(JSON.parse(bigForm.get("f.req"))[1]);
        assert.ok(typeof bigInner[0][0] === "string" && bigInner[0][0].length < 500, "long prompt must be replaced by a short instruction");
        assert.equal(bigInner[0][3][0][1], "message.txt");
        assert.equal(bigInner[0][3][0][0][1], 3);
        assert.ok(Buffer.byteLength(bigForm.get("f.req"), "utf8") < 5000, "request body must shrink below the 130KB upstream limit");
    } finally {
        await app.close();
        await new Promise((r) => mockSrv.close(r));
        if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_PROXY = prevAllowLocal;
        else delete process.env.ALLOW_LOCAL_PROXY;
    }
});

test('94. Monitor renders server settings, preserves edits across refresh and isolates role saves', async (t) => {
    const { create_SettingsDisguiseWatchPanel } = await import('../dist/web/assets/cph-pro-views.js');
    const doc = new EventTarget();
    let mount, unmount;
    const patch = [];
    const runtime = {
        vue: {
            defineComponent: component => component,
            ref: value => ({ value }),
            computed: fn => ({ get value() { return fn(); } }),
            createVNode: (tag, props, children) => ({ tag, props: props || {}, children }),
            normalizeClass: value => value,
            onMounted: cb => { mount = cb; },
            onUnmounted: cb => { unmount = cb; },
        },
        async apiFetch(path, options) {
            const watch = path.includes('disguise-watch');
            const config = watch ? { intervalMin: 120, enabled: true } : { nodeName: 'saved' };
            if (options?.method === 'PATCH') {
                const changes = JSON.parse(options.body);
                patch.push(changes);
                Object.assign(config, changes);
            }
            return { config, state: {}, snapshot: { clients: {} } };
        },
    };
    const prev = { document: globalThis.document, __CPH_RUNTIME__: globalThis.__CPH_RUNTIME__ };
    t.after(() => {
        unmount?.();
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
    });
    globalThis.document = doc;
    globalThis.__CPH_RUNTIME__ = runtime;
    const render = create_SettingsDisguiseWatchPanel().setup({}, { emit() {} });
    function nodes(v) {
        if (Array.isArray(v)) return v.flatMap(nodes);
        return v?.tag ? [v, ...nodes(v.children)] : [];
    }
    const find = (tag, predicate) => nodes(render()).find(v => v.tag === tag && predicate(v));
    const click = label => find('button', v => v.children === label).props.onClick();
    const tick = () => new Promise(resolve => setImmediate(resolve));
    mount();
    await tick();
    const openEntry = label => find('button', v => v.props['aria-label'] === label).props.onClick();
    openEntry('上游对接');
    assert.ok(find('div', v => v.props['data-role'] === 'up'));
    openEntry('下游推送');
    assert.ok(find('div', v => v.props['data-role'] === 'down'));
    openEntry('自动更新');
    assert.deepEqual(patch, [], 'navigation must not enable roles or change scheduling');
    click('巡检设置');
    const interval = () => find('select', () => true).props;
    assert.equal(interval().value, '120');
    interval().onChange({ target: { value: '15' } });
    doc.dispatchEvent(new Event('visibilitychange'));
    await tick();
    assert.equal(interval().value, '15');
    await click('保存监控配置');
    click('协议同步');
    const node = () => find('input', v => v.props.placeholder?.includes('main-node')).props;
    node().onInput({ target: { value: 'unsaved' } });
    const roles = nodes(render()).filter(v => v.props.type === 'checkbox');
    await roles[1].props.onChange({ target: { checked: true } });
    assert.equal(node().value, 'unsaved');
    assert.deepEqual(patch, [{ intervalMin: 15 }, { receiverEnabled: true }]);
    click('放弃未保存修改');
    assert.equal(node().value, 'saved');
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
        assert.equal(j.channelModels.gemini.find((m) => m.modelId === 'gemini-pro').canonicalKey, 'gemini-pro');
        assert.ok(j.routes.every((x) => typeof x.canonicalKey === 'string'));
        const src = fsMod.readFileSync(new URL('../web/overlays/cph-router-pro.js', import.meta.url), 'utf8');
        assert.ok(src.includes('modelOptionLabel(m)') && !src.includes('}, m.upstreamId || m.modelId)))'), 'target dropdown must show readable labels');
    } finally { await app.close(); }
});


test('102. Account-dependent catalogs (Gemini Web) union every enabled account on model sync instead of the first account only', async () => {
    const fsMod = await import('node:fs');
    const syncSrc = fsMod.readFileSync(new URL('../dist/routes/admin-channels.js', import.meta.url), 'utf8');
    assert.ok(syncSrc.includes('pod.meta.unionModelSync === true) && !requestedAccountId'), 'sync must honor unionModelSync');
    const { CHANNEL_IDS } = await import('../dist/types/channel.js');
    const { createChannelRegistry } = await import('../dist/channels/registry.js');
    const registry = createChannelRegistry({});
    assert.deepEqual(CHANNEL_IDS.filter((cid) => registry[cid].meta.unionModelSync === true), ['gemini']);
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
        assert.equal((await app.inject({ method: 'GET', url: '/api/channels/gemini/models' })).json().models.length, 6);
    } finally { await app.close(); }
});


test("103. Comprehensive Disguise Upgrade — 24-client probes, dynamic Kiro/Trae/Loomy/Kimi/ModelScope/OpenCode/AWS-Quick headers, ASAR/shared-core analyzer extraction, ProtocolWatch snapshot/durable-rollback linkage & AutoClaw 2.9+ 404 checkin fallback", async () => {
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { CLIENT_VERSION_DEFAULTS, setDynamicClientVersion, resetDynamicClientVersions, getDynamicClientVersion, getClientVersionSnapshot } = await import("../dist/core/disguise/version-sync.js");
    const { runDisguiseAudit } = await import("../dist/core/disguise/disguise-audit.js");
    const { extractArtifactSignals, collectExistingDisguise, detectExtractorTools } = await import("../dist/core/disguise/disguise-ai-analyzer.js");
    const { ProtocolSyncManager } = await import("../dist/core/disguise/protocol-sync-manager.js");
    const { ProtocolWatchManager } = await import("../dist/core/disguise/protocol-watch-manager.js");
    const { buildKiroHeaders, getKiroIdeVersion } = await import("../dist/channels/kiro/index.js");
    const { buildTraeSoloHeaders, buildTraeUgHeaders, getTraeIdeVersion } = await import("../dist/channels/trae/index.js");
    const { buildLoomyClientHeader, buildLoomyDesktopUserAgent, getLoomyAppVersion } = await import("../dist/channels/loomy/index.js");
    const { buildKimiWorkGatewayHeaders, buildKimiRefreshHeaders } = await import("../dist/channels/kimi-work/index.js");
    const { getModelScopeSdkUa } = await import("../dist/channels/modelscope-shared/core.js");
    const { openCodeV1ModelUserAgent } = await import("../dist/channels/opencode/index.js");
    const { getQuickAppVersion } = await import("../dist/channels/aws-quick/oauth.js");
    const { createAutoClawChannel } = await import("../dist/channels/autoclaw-shared/core.js");
    const { createDatabase } = await import("../dist/db/index.js");

    // 1. Full 24-client audit baseline is 0 FAIL / 0 WARN
    resetDynamicClientVersions();
    const hubRoot = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), "..");
    const audit = runDisguiseAudit({ hubDir: hubRoot, snapshot: getClientVersionSnapshot(), previousVersions: {} });
    assert.equal(audit.versionRows.length, 24);
    assert.equal(audit.summary.fail, 0, JSON.stringify(audit.findings));
    assert.equal(audit.summary.warn, 0, JSON.stringify(audit.findings));

    // 2. All newly wired dynamic channels reflect runtime upgrades immediately
    try {
        setDynamicClientVersion("kiro", "1.8.0");
        assert.equal(getKiroIdeVersion(), "1.8.0");
        assert.ok(buildKiroHeaders({ credentials: {} }, "tok")["User-Agent"].includes("KiroIDE-1.8.0-"));

        setDynamicClientVersion("trae", "3.7.0");
        assert.equal(getTraeIdeVersion(), "3.7.0");
        assert.equal(buildTraeSoloHeaders({ accessToken: "t" }, false)["X-Ide-Version"], "3.7.0");
        assert.equal(buildTraeSoloHeaders({ accessToken: "t" }, false)["User-Agent"], "Trae/3.7.0");
        assert.ok(buildTraeUgHeaders("t")["User-Agent"].includes("Trae/3.7.0"));

        setDynamicClientVersion("loomy", "2.1.0");
        assert.equal(getLoomyAppVersion(), "2.1.0");
        assert.equal(buildLoomyClientHeader(), "loomy-desktop/2.1.0");
        assert.ok(buildLoomyDesktopUserAgent().includes("Loomy/2.1.0"));

        setDynamicClientVersion("kimiCodeCli", "1.60.0");
        setDynamicClientVersion("kimiWork", "3.3.0");
        assert.equal(buildKimiWorkGatewayHeaders("d1", "n1")["User-Agent"], "kimi-code-cli/1.60.0");
        assert.equal(buildKimiRefreshHeaders()["x-msh-version"], "3.3.0");
        assert.ok(buildKimiRefreshHeaders()["User-Agent"].includes("kimi-desktop/3.3.0"));

        setDynamicClientVersion("openaiJs", "7.90.0");
        assert.equal(getModelScopeSdkUa(), "OpenAI/JS 7.90.0");

        setDynamicClientVersion("aiSdkUtils", "5.1.0");
        assert.ok(openCodeV1ModelUserAgent("openai-chat").includes("ai-sdk/provider-utils/5.1.0"));

        setDynamicClientVersion("awsQuick", "1.3.0");
        assert.equal(getQuickAppVersion(), "1.3.0");
    } finally {
        resetDynamicClientVersions();
    }

    // 3. Synthetic pure-JS ASAR extraction + shared-core existing disguise collection
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "cph-asar-test-"));
    try {
        const jsPayload = Buffer.from("const headers = { 'User-Agent': 'WorkBuddy/5.14.0 CLI/2.190.0', 'X-Custom-Ver': '5.14.0' }; const url = 'https://copilot.tencent.com/v2/chat';", "utf8");
        const headerObj = { files: { "main.js": { size: jsPayload.length, offset: "0" } } };
        const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
        const alignedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
        const pad = Buffer.alloc(alignedJsonLen - jsonBuf.length);
        const headerSize = 8 + alignedJsonLen;
        const pickle = Buffer.alloc(16);
        pickle.writeUInt32LE(4, 0);
        pickle.writeUInt32LE(headerSize, 4);
        pickle.writeUInt32LE(headerSize - 4, 8);
        pickle.writeUInt32LE(jsonBuf.length, 12);
        const asarFile = pathMod.join(tmpDir, "app.asar");
        fsMod.writeFileSync(asarFile, Buffer.concat([pickle, jsonBuf, pad, jsPayload]));

        const sig = await extractArtifactSignals(asarFile, { key: "workbuddyCn", version: "5.14.0" });
        assert.equal(sig.available, true);
        assert.equal(sig.fileType, "asar");
        assert.equal(sig.scannedFiles, 1);
        assert.ok(sig.runtimeVersions.includes("CLI/2.190.0"));
        assert.ok(sig.userAgents.some((u) => u.includes("WorkBuddy/5.14.0")));
        assert.ok(sig.headers.some((h) => h.includes("X-Custom-Ver")));
        assert.ok(sig.endpoints.some((e) => e.includes("copilot.tencent.com")));

        const exQoder = collectExistingDisguise({ rootDir: hubRoot, key: "qoder" });
        assert.ok(exQoder.sourceSnippets.length > 0, "qoder must collect snippets from qoder-shared");
        const exAutoClaw = collectExistingDisguise({ rootDir: hubRoot, key: "autoclawCn" });
        assert.ok(exAutoClaw.sourceSnippets.length > 0, "autoclawCn must collect snippets from autoclaw-shared");
        const tools = detectExtractorTools();
        assert.equal(typeof tools.unzip, "boolean");
        assert.equal(typeof tools.sevenZip, "boolean");
    } finally {
        fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. ProtocolWatch configPackage snapshot & durable rollback via onRollbackVersion
    const db = createDatabase(":memory:");
    try {
        resetDynamicClientVersions();
        const ps = new ProtocolSyncManager({ db });
        const pw = new ProtocolWatchManager({
            db,
            onRollbackVersion: (k, v) => ps.upsertClientProtocol({ key: k, version: v, allowDowngrade: true }, { source: "protocol-watch-rollback" }),
        });
        pw.recordDeploySnapshot("pre-deploy:qoder");
        ps.upsertClientProtocol({ key: "qoder", version: "1.9.9" }, { source: "disguise-deploy" });
        pw.recordDeploySnapshot("post-deploy:qoder@1.9.9");
        assert.equal(getDynamicClientVersion("qoder"), "1.9.9");
        pw.performAction({ action: "rollback" });
        assert.equal(getDynamicClientVersion("qoder"), CLIENT_VERSION_DEFAULTS.qoder.version);
        // Verify rollback persisted in ProtocolSyncManager across fresh reload!
        const ps2 = new ProtocolSyncManager({ db });
        assert.equal(ps2.getStatus().clients.find((c) => c.key === "qoder").version, CLIENT_VERSION_DEFAULTS.qoder.version);
    } finally {
        resetDynamicClientVersions();
        db.close();
    }

    // 5. AutoClaw 2.9+ checkin gracefully falls back on HTTP 404 from sunset autoclaw-task-complete
    const seenUrls = [];
    const mockAcTransport = {
        async requestJson(_acc, req) {
            seenUrls.push(req.url);
            if (req.url.includes("autoclaw-task-complete")) return { status: 404, headers: {}, data: {}, rawText: "404 page not found" };
            if (req.url.includes("/userapi/v1/user-info")) return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: "{}" };
            if (req.url.includes("ledgers_std")) return { status: 200, headers: {}, data: { code: 0, data: { items: [] } }, rawText: "{}" };
            return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: "{}" };
        },
    };
    const acPod = createAutoClawChannel(mockAcTransport, "cn");
    const chk = await acPod.executeActivity("checkin", { id: "ac-1", credentials: { accessToken: "jwt-1" }, fingerprint: {} });
    assert.equal(chk.success, true, "AutoClaw 2.9+ 404 checkin must gracefully fall back to login-activity flow");
    assert.ok(seenUrls.some((u) => u.includes("/userapi/v1/user-info")));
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
