import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import {
  acquireCustomApiKeySlot, countHealthyCustomApiKeys, createCustomApiChannel,
  getCustomApiKeyPoolStatus, hashCustomApiKey as fp, markCustomApiKeyFailed,
  pickCustomApiKey as pick, recordCustomApiKeyResult, releaseCustomApiKeySlot,
} from '../../src/channels/custom-api/index.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';

const base = '/api/channels/custom-api';
const endpoint = (id: string, extra = {}) => ({
  id, name: id, channelId: 'custom-api', enabled: true, maxConcurrency: 4, priority: 1,
  credentials: { baseUrl: 'https://relay.invalid/v1', apiKey: 'alpha,beta', supportedModels: '*', ...extra },
});

describe('Custom API key pool', () => {
  it.each(['round-robin', 'priority', 'weighted-rr', 'least-latency', 'random'])(
    '%s never falls back to an unavailable key', keyStrategy => {
      const acc = endpoint(keyStrategy, { keyStrategy, _keyProfiles: {
        [fp('alpha')]: { enabled: false }, [fp('beta')]: { dailyReqLimit: 1 },
      }});
      expect(pick(acc)).toMatchObject({ key: 'beta', enabledCount: 1, healthyRemaining: 0 });
      expect(() => pick(acc, { keyIndex: 0 })).toThrow(/停用/);
      const slot = acquireCustomApiKeySlot(acc.id, 'beta');
      try {
        expect(getCustomApiKeyPoolStatus(acc)[1]).toMatchObject({ inFlight: 1, dailyLimited: true });
        expect(() => pick(acc)).toThrow(/日限/);
      } finally { releaseCustomApiKeySlot(slot); }
      recordCustomApiKeyResult(acc, 'beta', { ok: true });
      expect(countHealthyCustomApiKeys(acc)).toBe(0);
      expect(() => pick(acc)).toThrow(/日限/);
    });

  it('distinguishes a disabled single key from an intentionally anonymous endpoint', () => {
    const acc = endpoint('off', {apiKey:'only', _keyProfiles:{ [fp('only')]:{enabled:false} }});
    expect(() => pick(acc)).toThrow(/可用/);
    expect(pick(endpoint('anon',{apiKey:''})).total).toBe(0);
  });

  it('keeps resource affinity after reordering and refuses a missing or stale key', () => {
    const original = pick(endpoint('media'), { keyIndex: 0 });
    const ref = {keyFingerprint: original.fingerprint, keyIndex: original.index};
    expect(pick(endpoint('media', {apiKey:'beta,alpha'}), ref).key).toBe('alpha');
    expect(() => pick(endpoint('media', {apiKey:'beta'}), ref)).toThrow(/不存在/);
    expect(() => pick(endpoint('media'), {keyIndex: 2})).toThrow(/不存在/);
  });

  it('honors the configured primary under load and uses smooth weighted rotation', () => {
    const acc = endpoint('primary',{keyStrategy:'priority'});
    const slot = acquireCustomApiKeySlot(acc.id, 'alpha');
    try {
      expect(pick(acc).key).toBe('alpha');
      expect(pick(endpoint('primary')).key).toBe('beta');
    } finally { releaseCustomApiKeySlot(slot); }
    const weighted = endpoint('weights', {keyStrategy:'weighted-rr',
      _keyProfiles: { [fp('alpha')]: {weight:3}, [fp('beta')]: {weight:1} }});
    expect(Array.from({length:40}, () => pick(weighted).key).filter(k => k === 'alpha')).toHaveLength(30);
  });

  it('uses mapped cooldowns for selection, routing, recovery and failover', async () => {
    const acc = endpoint('rate', {modelMapping:'alias=actual'});
    const backup = endpoint('backup');
    const route = {id:'r',unifiedModel:'alias',strategy:'channel-then-expiry',enabled:true,queueTimeoutMs:0,
      targets:[acc, backup].map((a,i) => ({channelId:'custom-api', accountId:a.id, upstreamModel:'alias', priority:i+1, enabled:true}))};
    const router = new GlobalSmartRouter({findRoute:()=>route, listChannelAccounts:()=>[acc,backup]});
    const now = Date.now();
    markCustomApiKeyFailed(acc,'alpha',50000,'slow down',429,'actual');
    expect(pick(acc,{model:'actual'}).key).toBe('beta');
    markCustomApiKeyFailed(acc,'beta',20000,'slow down',429,'actual');
    expect(router.isAvailableForModel(acc,'alias',now)).toBe(false);
    expect(router.isAvailableForModel(acc,'other',now)).toBe(true);
    expect(router.isAvailableForModel(acc,'alias',now+30000)).toBe(true);
    const lease = await router.acquireRouteLease('alias',{});
    expect(lease.account.id).toBe('backup');
    router.releaseLease(lease,{success:true});
  });
});

describe('Key probes and failure isolation', () => {
  it('keeps model and balance checks on the selected key proxy, skipping disabled keys', async () => {
    const calls:any[] = [];
    const pod = createCustomApiChannel({requestJson: async (a:any, o:any) => {
      calls.push([a.proxyId, o.headers.Authorization]);
      return {status:200, data:o.url.endsWith('/models') ? ['one','models/two','ONE'] : {totalBalance:12}};
    }});
    const acc = endpoint('egress', {_keyProfiles:{
      [fp('alpha')]:{enabled:false}, [fp('beta')]:{proxyMode:'bound',proxyId:'proxy-two'},
    }});
    const result = await pod.executeActivity('probe_balance',acc);
    expect(result.data.allModels).toEqual(['one','two']);
    expect(calls).toEqual([['proxy-two','Bearer beta'],['proxy-two','Bearer beta']]);
  });

  it.each(['zen/v1','inference/openai/v1','inference/go/openai/v1'])('does not certify keys from public %s', async path => {
    const pod = createCustomApiChannel({requestJson:async()=>({status:200,data:{data:[
      {id:'big-pickle'},{id:'example-free'},{id:'paid-example'},
    ]}})});
    const acc = endpoint(path,{baseUrl:'https://opencode.ai/'+path});
    const noKey = {...acc,credentials:{...acc.credentials,apiKey:''}};
    const probe = await pod.executeActivity('probe_balance',noKey);
    expect(probe.success).toBe(false);
    expect(probe.data).toMatchObject({catalogOnly:true,allModels:['paid-example']});
    expect(await pod.probeModelKey(acc,'alpha')).toMatchObject({ok:false,catalogOnly:true});
    expect(getCustomApiKeyPoolStatus(acc)[0].successCount).toBe(0);
    await expect(pod.syncModels(noKey)).rejects.toThrow(/Console/);
    expect((await pod.syncModels(acc)).map((m:any)=>m.modelId)).toEqual(['paid-example']);
    expect(pod.classifyUpstreamError(403,{message:'model not permitted'})).toBe('fatal');
    expect(pod.classifyUpstreamError(401,{})).toBe('token_expired');
  });

  it('does not reset a rate-limited key on an inconclusive probe, strategy edit or cleanup of another key', async () => {
    const statuses = new Map([['a',401],['b',429],['c',403],['d',200],['e',404],['f',200]]);
    const transport = {
      agentFactory:{evictAll(){},evictAccount(){}},
      async requestJson(_:any, opts:any) {
        const key = opts.headers.Authorization.split(' ')[1];
        return {status:statuses.get(key),data:key==='d'?{error:'bad catalog'}:{data:['demo']}};
      },
    };
    const app = await buildApp({dbPath:':memory:',disableScheduler:true,transportOverride:transport});
    const post = (url:string, payload:any={},method:any='POST')=>app.inject({url:base+url,method,payload});
    try {
      const created=await post('/accounts',endpoint('test',{apiKey:'a,b,c,d,e,f'}));
      expect(created.statusCode,created.body).toBe(200);
      const path='/accounts/'+created.json().account.id;
      const report=(await post(path+'/probe-keys')).json();
      expect(report).toMatchObject({invalidKeys:1,healthyKeys:1,unverifiedKeys:1});
      expect(report.keyStatuses.map((s:any)=>s.todayRequests)).toEqual([0,0,0,0,0,0]);
      statuses.set('b',405);
      expect((await post(path+'/keys',{action:'probe-one',index:1})).json()).toMatchObject({ok:false,catalogOnly:true});
      expect((await post(path,{credentials:{keyStrategy:'weighted-rr'}},'PATCH')).statusCode).toBe(200);
      expect((await post(path+'/keys',{action:'remove',index:0,fingerprint:'stale'})).statusCode).toBe(404);
      const pruned=(await post(path+'/prune-dead-keys')).json();
      expect(pruned).toMatchObject({removedCount:1,remainingKeys:5});
      expect(pruned.keyStatuses[0]).toMatchObject({fingerprint:fp('b'),lastStatus:429,inCooldown:true});
    } finally {await app.close();}
  });
});

describe('Gateway dispatch with synthetic keys', () => {
  async function fixture(respond: (auth: string) => Promise<any>, profiles = {}) {
    const calls: string[] = [];
    const app = await buildApp({dbPath:':memory:',disableScheduler:true, transportOverride:{
      agentFactory:{evictAll(){},evictAccount(){}},
      async requestJson(_:any, opts:any) {
        if (opts.url.endsWith('/models')) return {status:200,data:{data:['demo']}};
        const auth = opts.headers.Authorization;
        calls.push(auth);
        const next = await respond(auth);
        const data = next || {id:'mock',object:'chat.completion',model:'demo',
          choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
        return {status:next?.status || 200,headers:{},data,rawText:JSON.stringify(data)};
      },
    }});
    const account = endpoint('gateway',{keyStrategy:'priority',supportedModels:'demo',_keyProfiles:profiles});
    const create = await app.inject({method:'POST',url:base+'/accounts',payload:account});
    expect(create.statusCode,create.body).toBe(200);
    const auth = (await app.inject({method:'POST',url:'/api/keys',payload:{name:'mock'}})).json().key.keyValue;
    const chat = async (content:string) => app.inject({
      method:'POST',url:'/custom-api/v1/chat/completions',headers:{authorization:'Bearer '+auth},
      payload:{model:'demo',messages:[{role:'user',content}],stream:false},
    });
    const state = async () => (await app.inject({url:base+'/runtime'})).json().endpoints[0].keyStatuses;
    return {app,chat,state,calls};
  }

  it('reserves the last daily slot before a second concurrent request selects a key',async()=>{
    let done!:()=>void;
    const gate = new Promise<void>(r=>{done=r;});
    let started!:()=>void;
    const ready = new Promise<void>(r=>{started=r;});
    const f = await fixture(async auth => {
      if (auth === 'Bearer alpha') {started(); await gate;}
    },{ [fp('alpha')]:{dailyReqLimit:1} });
    try {
      const first = f.chat('first');
      await Promise.race([ready,first.then(r=>{throw Error('Unexpected early reply: '+r.statusCode);})]);
      expect((await f.state())[0]).toMatchObject({inFlight:1,dailyLimited:true});
      const second = await f.chat('second');
      expect(second.statusCode,second.body).toBe(200);
      done();
      expect((await first).statusCode).toBe(200);
      expect(f.calls).toEqual(['Bearer alpha','Bearer beta']);
      expect((await f.state()).map((k:any)=>[k.inFlight,k.todayRequests])).toEqual([[0,1],[0,1]]);
    } finally {done();await f.app.close();}
  });

  it('rotates on a rejected key and counts each attempt only once',async()=>{
    const f=await fixture(async auth=>auth==='Bearer alpha'?{status:401,error:{message:'unauthorized'}}:null);
    try {
      const result=await f.chat('rotate');
      expect(result.statusCode,result.body).toBe(200);
      expect(f.calls).toEqual(['Bearer alpha','Bearer beta']);
      expect((await f.state()).map((k:any)=>[k.inFlight,k.lastStatus,k.todayRequests])).toEqual([[0,401,1],[0,200,1]]);
    } finally {await f.app.close();}
  });

  it('stops after a pool-wide TPM refusal even for a direct endpoint',async()=>{
    const f=await fixture(async()=>({status:429,error:{message:'resource pool instance tpm exhausted'}}));
    try {
      const result=await f.chat('shared');
      expect(result.statusCode,result.body).toBe(429);
      expect(f.calls).toEqual(['Bearer alpha']);
    } finally {await f.app.close();}
  });
});

describe('Structured key input', () => {
  it('uses only the credential for auth and keeps profile fields through preflight, batch, replace and append', async () => {
    const calls:string[] = [];
    const app = await buildApp({dbPath:':memory:',disableScheduler:true, transportOverride:{
      agentFactory:{evictAccount(){},evictAll(){}},
      async requestJson(_:any, opts:any) {
        calls.push(opts.headers.Authorization);
        return {status:200, data:{data:['demo']}};
      },
    }});
    const submit = (url:string, payload:any, method:any='POST') => app.inject({method,url:base+url,payload});
    try {
      const baseUrl='https://relay.invalid/v1';
      const raw='# comment\nalpha | note, west | direct | 15 | 9\nalpha\nbeta；gamma';
      const detect = await submit('/detect',{baseUrl,apiKey:raw});
      expect(detect.json().ok).toBe(true);
      expect([...new Set(calls)]).toEqual(['Bearer alpha']);
      const merged=await submit('/accounts/batch',{mode:'merge',baseUrl,maxConcurrency:1,apiKeysText:raw});
      expect(merged.statusCode,merged.body).toBe(200);
      const id=merged.json().accounts[0].id;
      const path='/accounts/'+id;
      const state=async()=> (await submit('/runtime',undefined,'GET')).json().endpoints.find((e:any)=>e.id===id);
      const ep=await state();
      expect(ep).toMatchObject({maxConcurrency:1,keyCount:3});
      expect(ep.keyStatuses[0]).toMatchObject({label:'note, west',weight:15,dailyReqLimit:9,proxyMode:'direct'});
      const replace=await submit(path,{credentials:{apiKey:'delta\t\tdirect\t17\t42\nalpha'}},'PATCH');
      expect(replace.statusCode,replace.body).toBe(200);
      const after=await state();
      expect(after.keyStatuses).toMatchObject([
        {fingerprint:fp('delta'),label:'',proxyMode:'direct',weight:17,dailyReqLimit:42},
        {fingerprint:fp('alpha'),label:'note, west',weight:15},
      ]);
      const append=await submit(path+'/keys',{action:'append',apiKeysText:'delta\nepsilon | fresh | direct | 3'});
      expect(append.json()).toMatchObject({addedCount:1,duplicateCount:1,totalKeys:3});
      const invalid=await submit(path,{credentials:{apiKey:'other | label | missing-proxy'}},'PATCH');
      expect(invalid.statusCode).toBe(400);
      expect((await state()).keyCount).toBe(3);
      const split=await submit('/accounts/batch',{mode:'split',baseUrl,apiKeysText:raw});
      expect(split.json().createdCount).toBe(3);
      const splitIds=split.json().accounts.map((a:any)=>a.id);
      const splitEndpoints=(await submit('/runtime',undefined,'GET')).json().endpoints.filter((e:any)=>splitIds.includes(e.id));
      expect(splitEndpoints.every((e:any)=>e.keyCount===1)).toBe(true);
      expect(splitEndpoints.find((e:any)=>e.keyStatuses[0].fingerprint===fp('alpha')).keyStatuses[0].weight).toBe(15);
    } finally { await app.close(); }
  });
});
