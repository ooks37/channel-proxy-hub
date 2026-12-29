import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import { WebhookNotifier } from '../../src/core/alerts/webhook-notifier.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';
import { buildApp } from '../../src/app.js';
import { createDatabase } from '../../src/db/index.js';
import { ApiKeyRepo } from '../../src/db/repos/api-key-repo.js';
import { refreshCurrentAccount } from '../../src/core/router/single-flight-refresh.js';

const base = '/api/channels/custom-api';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture(upstreamProtocol = 'openai-chat') {
  vi.stubEnv('ALLOW_LOCAL_WEBHOOK', 'true');
  const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
  const received: any[] = [];
  let pause: Promise<void> | undefined;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    received.push(data);
    await pause;
    const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
    if (upstreamProtocol !== 'openai-chat') {
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({id:'test', model:'demo-x', type:'message', role:'assistant', content:[{type:'text',text:'yes'}],
        object:'response', status:'completed', output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'yes'}]}], usage:{input_tokens:10,output_tokens:20}}));
      return;
    }
    if (data.stream) {
      res.setHeader('content-type', 'text/event-stream');
      res.end(`data: ${JSON.stringify({ id: 'chatcmpl-lab', model: 'demo-x', object: 'chat.completion.chunk', choices: [{index: 0, delta: {content: 'yes'}, finish_reason: 'stop'}], usage })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({id: 'chatcmpl-lab', object: 'chat.completion', model: 'demo-x', usage,
      choices: [{index: 0, message: {role:'assistant', content:'yes'}, finish_reason:'stop'}]}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port: number}).port;
  const call = (url: string, payload?: any, key?: any, method?: any) => app.inject({
    method: method || (payload ? 'POST' : 'GET'), url, payload,
    headers: key ? {authorization: `Bearer ${key.keyValue}`} : {},
  });
  const account = (await call(`${base}/accounts`, { name:'mock', enabled:true, credentials:{
    baseUrl:`http://127.0.0.1:${port}`, apiKey:'dummy', upstreamProtocol, supportedModels:'demo-x',
  }})).json().account;
  await call(`${base}/models`, {modelId:'demo-x', aliases:['demo-alias'], enabled:true});
  const key = async (opts: any) => (await call('/api/keys', {name:'test', ...opts})).json().key;
  const current = async (k: any) => (await call('/api/keys')).json().keys.find((x: any) => x.id === k.id);
  const chat = (k: any, opts = {}) => call('/custom-api/v1/chat/completions', {
    model:'demo-x', messages:[{role:'user',content:'hi'}], stream:false, ...opts,
  }, k);
  const close = async () => { server.closeAllConnections(); server.close(); await app.close(); };
  return { call, account, key, current, chat, received, close, waitFor: (p: Promise<void>) => { pause = p; } };
}

describe('Gateway lifecycle', () => {
  it('does not restore stale settings when a delayed model sync finishes after an edit', async () => {
    const f = await fixture();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const received = new Promise<void>(resolve => { started = resolve; });
    const server = http.createServer(async (_, res) => {
      started();
      await gate;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({data:[{id:'demo-x'}]}));
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as {port:number}).port;
      const path = `${base}/accounts/${f.account.id}`;
      const patch = (credentials:any) => f.call(path, {credentials}, undefined, 'PATCH');
      await patch({baseUrl:`http://127.0.0.1:${port}`});
      const sync = Promise.resolve(f.call(`${path}/sync-models`, {}));
      await received;
      await patch({supportedModels:'only-new'});
      release();
      expect((await sync).statusCode).toBe(502);
      expect((await f.call(`${base}/runtime`)).json().endpoints[0].supportedModels).toBe('only-new');
    } finally { release(); server.closeAllConnections(); server.close(); await f.close(); }
  });

  it('keeps masked header and body secrets during edits, honors clearing and redacts exports', async () => {
    const f = await fixture();
    try {
      const path = `${base}/accounts/${f.account.id}`;
      const marker = 'test-private-marker';
      const creds = {customHeaders:JSON.stringify({'X-Token':marker}), extraBodyJson:JSON.stringify({secret:marker, nested:{token:marker}}),
        balanceEndpoint:`https://example.invalid/usage?token=${marker}`};
      await f.call(path, {credentials:creds}, undefined, 'PATCH');
      const masked = (await f.call(`${base}/export`)).json().endpoints[0];
      expect(JSON.stringify(masked)).not.toContain(marker);
      const updated = {customHeaders:JSON.stringify({...JSON.parse(masked.customHeaders), Region:'local'}),
        extraBodyJson:JSON.stringify({...JSON.parse(masked.extraBodyJson), temperature:0.3}), supportedModels:''};
      await f.call(path, {credentials:updated, clearCredentialKeys:['supportedModels']}, undefined, 'PATCH');
      const full = (await f.call(`${base}/export?includeSecrets=1`)).json().endpoints[0];
      expect(JSON.parse(full.customHeaders)).toEqual({'X-Token':marker, Region:'local'});
      expect(JSON.parse(full.extraBodyJson)).toEqual({secret:marker,nested:{token:marker},temperature:0.3});
      expect(full.supportedModels).toBe('');
    } finally { await f.close(); }
  });

  it('lists concrete models and mapping aliases separately for each endpoint', async () => {
    const f = await fixture();
    try {
      await f.call(`${base}/accounts/${f.account.id}`, {credentials:{
        supportedModels:'demo-x,other-*', modelMapping:'short=provider/long,alias-*=provider/*',
      }}, undefined, 'PATCH');
      const info = (await f.call('/api/global-router/routes')).json();
      expect(info.customApiEndpoints.find((e:any) => e.id === f.account.id).catalog).toEqual([
        {modelId:'demo-x', mappedModel:'demo-x'}, {modelId:'short', mappedModel:'provider/long'},
      ]);
    } finally { await f.close(); }
  });

  it('quick-add pins a known endpoint and appends the actual pod mapping without duplicates', async () => {
    const f = await fixture();
    try {
      const custom = `${base}/publish-to-router`;
      const payload = {quickAdd:true, pinAccount:true, accountId:f.account.id,
        models:[{unifiedModel:'demo-x', upstreamModel:'demo-x'}]};
      expect((await f.call(custom, {...payload, accountId:'missing'})).statusCode).toBe(409);
      expect((await f.call(custom, {...payload, models:[{upstreamModel:'wrong'}]})).statusCode).toBe(409);
      const route = (await f.call(custom, payload)).json().touched[0];
      expect(route.targets[0].accountId).toBe(f.account.id);
      expect((await f.call(custom, payload)).json().skippedCount).toBe(1);
      const pod = '/api/channels/workbuddy-intl';
      await f.call(`${pod}/models`, {modelId:'demo-x', upstreamId:'provider-x', enabled:true});
      const publish = (upstreamModel:string) => f.call(`${pod}/publish-to-router`, {
        quickAdd:true, models:[{unifiedModel:'demo-x', upstreamModel}],
      });
      expect((await publish('stale')).statusCode).toBe(409);
      const updated = (await publish('provider-x')).json().touched[0];
      expect(updated.id).toBe(route.id);
      expect(updated.targets).toEqual([route.targets[0], expect.objectContaining({priority:2, upstreamModel:'provider-x'})]);
      expect((await publish('provider-x')).json().skippedCount).toBe(1);
    } finally { await f.close(); }
  });

  it('preflights all endpoint pins before publishing and protects stale route edits', async () => {
    const f = await fixture();
    try {
      const publish = `${base}/publish-to-router`;
      const routes = '/api/global-router/routes';
      const model = { unifiedModel: 'probe-pin', upstreamModel: 'demo-x', accountId: f.account.id };
      expect((await f.call(publish, {pinAccount:true, models:['missing-pin']})).statusCode).toBe(400);
      expect((await f.call(publish, {models:[model, {...model, accountId:'deleted'}]})).statusCode).toBe(400);
      expect((await f.call(routes)).json().routes.some((r:any) => r.unifiedModel === model.unifiedModel)).toBe(false);
      const route = (await f.call(publish, {models:[model]})).json().touched[0];
      expect(route.targets[0].accountId).toBe(f.account.id);
      expect((await f.call(publish, {models:[model]})).json().skippedCount).toBe(1);
      const path = `${routes}/${route.id}`;
      const stale = {expectedUpdatedAt:route.updatedAt};
      const update = (await f.call(`${path}/reorder-targets`, {...stale, weightIndex:0, weight:5})).json();
      expect(update.route.updatedAt).toBeGreaterThan(route.updatedAt);
      expect((await f.call(`${path}/reorder-targets`, {...stale, weightIndex:0, weight:9})).statusCode).toBe(409);
      expect((await f.call(`${path}/optimize`, {...stale, apply:true})).statusCode).toBe(409);
      expect((await f.call(path, {...stale, enabled:false}, undefined, 'PUT')).statusCode).toBe(409);
      expect((await f.call(`${path}/reorder-targets`, {strategy:'unknown'})).statusCode).toBe(400);
      const legacy = (await f.call(path, {displayName:'compatible'}, undefined, 'PUT')).json().route;
      expect(legacy.targets[0].weight).toBe(5);
      expect(legacy.enabled).toBe(true);
    } finally { await f.close(); }
  });

  it('simulates the actual model mapping and forwards through the selected endpoint', async () => {
    const f = await fixture();
    try {
      const patch = {credentials:{modelMapping:'demo-x=vendor/demo-v2'}};
      expect((await f.call(`${base}/accounts/${f.account.id}`, patch, undefined, 'PATCH')).statusCode).toBe(200);
      const route = (await f.call(`${base}/publish-to-router`, {
        accountId:f.account.id, pinAccount:true, models:[{unifiedModel:'mapped-test',upstreamModel:'demo-x'}],
      })).json().touched[0];
      const sim = () => f.call(`/api/global-router/routes/${route.id}/simulate`, {});
      const selected = (await sim()).json().selected;
      expect(selected).toMatchObject({accountId:f.account.id, mappedModel:'vendor/demo-v2'});
      const k = await f.key({});
      const response = await f.call('/v1/chat/completions', {model:'mapped-test', messages:[{role:'user',content:'test'}]}, k);
      expect(response.statusCode).toBe(200);
      expect(f.received.at(-1).model).toBe(selected.mappedModel);
      expect(decodeURIComponent(response.headers['x-cph-upstream-model'] as string)).toBe(selected.mappedModel);
      await f.call(`${base}/accounts/${f.account.id}`, {enabled:false}, undefined, 'PATCH');
      const disabled = (await sim()).json();
      expect(disabled.selected).toBeNull();
      expect(disabled.skippedTargets[0].reason).toContain('停用');
      await f.call(`/api/global-router/routes/${route.id}`, {enabled:false}, undefined, 'PUT');
      expect((await sim()).json().skippedTargets[0].reason).toBe('全局路由已停用');
    } finally { await f.close(); }
  });

  it('rejects an unsupported pin and hides disabled targets from discovery and dispatch', async () => {
    const f = await fixture();
    try {
      const route = (upstreamModel:string) => f.call('/api/global-router/routes',{unifiedModel:'test-pin',queueTimeoutMs:0,
        targets:[{channelId:'custom-api',accountId:f.account.id,upstreamModel,priority:1,enabled:true}]});
      expect((await route('other')).statusCode).toBe(400);
      expect((await route('demo-x')).statusCode).toBe(200);
      await f.call(`${base}/models`,{modelId:'demo-x',enabled:false});
      const key = await f.key({});
      expect((await f.call('/v1/models/test-pin',undefined,key)).statusCode).toBe(404);
      expect((await f.call('/v1/chat/completions',{model:'test-pin',messages:[{role:'user',content:'hello'}]},key)).statusCode).toBeGreaterThanOrEqual(400);
      expect(f.received).toHaveLength(0);
    } finally { await f.close(); }
  });

  it('round trips alias-only IDs through discovery, detail and chat without granting the original name', async () => {
    const f = await fixture();
    try {
      const k = await f.key({allowedModels:['demo-al*']});
      const list = (await f.call('/custom-api/v1/models', undefined, k)).json().data;
      expect(list.map((x: any) => x.id)).toEqual(['demo-alias']);
      expect((await f.call('/custom-api/v1/models/demo-alias', undefined, k)).json().id).toBe('demo-alias');
      expect((await f.chat(k)).statusCode).toBe(403);
      expect((await f.chat(k, {model:list[0].id})).statusCode).toBe(200);
      await f.call('/api/global-router/routes', {unifiedModel:'main', aliases:['demo-alias'], enabled:true,
        targets:[{channelId:'custom-api', accountId:f.account.id, upstreamModel:'demo-x', priority:1, enabled:true}]});
      expect((await f.call('/v1/models', undefined, k)).json().data[0].id).toBe('demo-alias');
      expect((await f.call('/v1/models/demo-alias', undefined, k)).json().id).toBe('demo-alias');
      expect((await f.call('/v1/chat/completions', {model:'demo-alias', messages:[{role:'user', content:'hi'}]}, k)).statusCode).toBe(200);
    } finally { await f.close(); }
  });

  it('holds budget until stream completion, blocks parallel calls and releases on every exit', async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
      const k = await f.key({maxTotalTokens:40});
      f.waitFor(gate.promise);
      const first = f.chat(k, {stream:true}).then(r => r.statusCode);
      await vi.waitFor(() => expect(f.received.length).toBe(1));
      expect(f.received[0].max_tokens).toBeGreaterThan(0);
      expect(f.received[0].max_tokens).toBeLessThan(40);
      const blocked = await Promise.all([f.chat(k), f.chat(k)]);
      expect(blocked.map(r => r.statusCode)).toEqual([429,429]);
      gate.resolve();
      expect(await first).toBe(200);
      expect((await f.current(k)).totalTokens).toBe(30);
      expect(f.received.length).toBe(1);
      await f.call(`/api/keys/${k.id}/reset-usage`, {});
      expect((await f.chat(k, {model:'missing'})).statusCode).not.toBe(200);
      expect((await f.chat(k)).statusCode).toBe(200);
    } finally { gate.resolve(); await f.close(); }
  });

  it('invalidates old cache entries and ignores late writes from an older configuration', async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
      await f.call('/api/settings', {responseCacheEnabled:true}, undefined, 'PATCH');
      const k = await f.key({maxTotalTokens:500});
      f.waitFor(gate.promise);
      const pending = f.chat(k).then(r => r.statusCode);
      await vi.waitFor(() => expect(f.received.length).toBe(1));
      await f.call(`${base}/models`, {modelId:'demo-x',displayName:'edited'});
      gate.resolve();
      expect(await pending).toBe(200);
      expect((await f.chat(k)).headers['x-cph-cache']).toBe('MISS');
      expect((await f.chat(k)).headers['x-cph-cache']).toBe('HIT');
      expect((await f.current(k)).totalTokens).toBe(60);
      const other = await f.key({maxTotalTokens:1000});
      expect((await f.chat(other)).headers['x-cph-cache']).toBe('MISS');
      for (const enabled of [false,true]) await f.call(`${base}/models/batch-toggle`, {modelIds:['demo-x'],enabled});
      expect((await f.chat(k)).headers['x-cph-cache']).toBe('MISS');
    } finally { gate.resolve(); await f.close(); }
  });

  it.each(['anthropic-messages','openai-responses'])('caps native %s and records actual usage', async proto => {
    const f = await fixture(proto);
    try {
      const k = await f.key({maxTotalTokens:100});
      const anth = proto === 'anthropic-messages';
      const body = anth ? {messages:[{role:'user',content:'hi'}], max_tokens:512} : {input:'hi',max_output_tokens:512};
      const res = await f.call(`/custom-api/v1/${anth ? 'messages' : 'responses'}`, {model:'demo-x', ...body}, k);
      expect(res.statusCode, res.body).toBe(200);
      const limit = f.received[0][anth ? 'max_tokens' : 'max_output_tokens'];
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThan(100);
      expect((await f.current(k)).totalTokens).toBe(30);
    } finally { await f.close(); }
  });

  it('admits only one of three simultaneous non-stream requests against 40 tokens', async () => {
    const f = await fixture();
    try {
      const k = await f.key({maxTotalTokens:40,quotaPeriod:'daily'});
      const results = await Promise.all([f.chat(k),f.chat(k),f.chat(k)]);
      expect(results.map(r => r.statusCode).sort()).toEqual([200,429,429]);
      expect(f.received.length).toBe(1);
      expect((await f.current(k)).totalTokens).toBe(30);
      const clock = vi.spyOn(Date,'now').mockReturnValue(k.quotaResetAt + 1);
      expect((await f.current(k)).totalTokens).toBe(0);
      clock.mockRestore();
    } finally { await f.close(); }
  });

  it('requires real upstream success to close a gateway failure streak', async () => {
    const spy = vi.spyOn(WebhookNotifier.prototype, 'notify').mockResolvedValue({sent:true});
    const f = await fixture();
    try {
      await f.call('/api/settings', {responseCacheEnabled:true, alertFailureBurstThreshold:1}, undefined, 'PATCH');
      const k = await f.key({});
      expect((await f.chat(k)).statusCode).toBe(200);
      const events = () => spy.mock.calls.map(([alert]) => alert.event);
      for (let i = 0; i < 5 && !events().includes('gateway_failover_exhausted'); i++) await f.chat(k,{model:'missing'});
      expect(events()).toContain('gateway_failover_exhausted');
      expect((await f.chat(k)).headers['x-cph-cache']).toBe('HIT');
      expect(events()).not.toContain('gateway_recovered');
      for (const seed of [1,2]) expect((await f.chat(k,{seed})).statusCode).toBe(200);
      expect(events().filter(e => e === 'gateway_recovered')).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('uses the same model bucket depletion and recovery checks for discovery and dispatch', () => {
    const router = new GlobalSmartRouter({});
    const acc = {id:'test', channelId:'zcode-cn', enabled:true, remainCredits:100, quotaDetail:{packages:[{name:'demo-x',remain:0}]}};
    for (const remain of [0,10]) {
      acc.quotaDetail.packages[0].remain = remain;
      expect(router.isAvailableForModel(acc,'demo-x',Date.now())).toBe(remain > 0);
      expect(router.isEligibleForModel(acc,'demo-x',Date.now())).toBe(remain > 0);
    }
  });

  it('restores live budgets into a fresh app without reviving expired periods or overwriting existing usage', async () => {
    const f = await fixture();
    const restored = await buildApp({dbPath:':memory:',disableScheduler:true});
    try {
      const key = await f.key({maxTotalTokens:100,quotaPeriod:'daily'});
      await f.chat(key);
      const snapshot = (await f.call('/api/backup/export-json')).json();
      const saved = snapshot.apiKeys.find((x:any) => x.id === key.id);
      snapshot.apiKeys.push({...saved,name:'old',keyValue:'test-expired',quotaResetAt:Date.now()-1});
      const load = () => restored.inject({method:'POST',url:'/api/backup/import-json',payload:snapshot});
      expect((await load()).json().ok).toBe(true);
      const list = async () => (await restored.inject({method:'GET',url:'/api/keys'})).json().keys;
      const keys = await list();
      expect(keys.find((x:any) => x.name === 'old').totalTokens).toBe(0);
      expect(keys.find((x:any) => x.name === 'test')).toMatchObject({totalTokens:30, requestCount:1});
      saved.totalTokens = 0;
      await load();
      expect((await list()).find((x:any) => x.name === 'test').totalTokens).toBe(30);
    } finally { await restored.close(); await f.close(); }
  });

  it.each(['daily','monthly'])('rolls %s on admin reads and charges late completions only once', period => {
    const db = createDatabase(':memory:');
    try {
      const keys = new ApiKeyRepo(db);
      const k = keys.create({name:'test',quotaPeriod:period});
      const late = keys.create({name:'late',quotaPeriod:period});
      keys.recordUsage(k.id, 50);
      keys.recordUsage(late.id, 30);
      vi.spyOn(Date,'now').mockReturnValue(k.quotaResetAt! + 5000);
      keys.recordUsage(late.id, 7);
      const list = keys.listAll();
      expect(list.find(x => x.id === k.id)).toMatchObject({totalTokens:0,requestCount:0});
      expect(list.find(x => x.id === late.id)).toMatchObject({totalTokens:7,requestCount:1});
      expect(keys.getById(k.id)!.quotaResetAt).toBeGreaterThan(Date.now());
    } finally { db.close(); }
  });

  it('rolls back logs and counters together on settlement failure and releases holds once', () => {
    const db = createDatabase(':memory:');
    try {
      const keys = new ApiKeyRepo(db);
      const k = keys.create({name:'test',maxTotalTokens:100,tpmLimit:80});
      const a = keys.reserveBudget(k,10,20)!;
      const b = keys.reserveBudget(k,10,60)!;
      expect(b.output).toBe(40);
      a.release!(); a.release!();
      expect(keys.reservations.get(k.id)).toBe(50);
      b.release!();
      db.exec(`CREATE TABLE marker (n INTEGER); CREATE TRIGGER reject_usage BEFORE UPDATE ON gateway_api_keys BEGIN SELECT RAISE(ABORT,'mock failure'); END;`);
      expect(() => keys.recordUsage(k.id, 10, () => db.exec('INSERT INTO marker VALUES (1)'))).toThrow('mock failure');
      expect(db.prepare('SELECT * FROM marker').all()).toHaveLength(0);
      expect(keys.getById(k.id)!.totalTokens).toBe(0);
      expect(keys.getLiveRates(k.id).tpm).toBe(0);
    } finally { db.close(); }
  });

  it.each(['disabled','deleted','replaced'])('discards late refresh when account is %s', async action => {
    const original = {id:'a', enabled:true, credentials:{refreshToken:'old'}};
    let current: any = original;
    const repo = {getById:() => current, update:vi.fn()};
    const result = await refreshCurrentAccount({accountRepo:repo},'custom-api',original,async () => {
      current = action === 'deleted' ? null : action === 'disabled' ? {...original,enabled:false} : {...original,credentials:{refreshToken:'manual'}};
      return {credentials:{refreshToken:'late'}};
    });
    expect(repo.update).not.toHaveBeenCalled();
    expect(result).toMatchObject(action === 'replaced' ? {credentials:current.credentials} : {skippedDisabled:true});
  });
});
