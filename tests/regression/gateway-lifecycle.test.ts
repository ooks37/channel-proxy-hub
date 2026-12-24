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
