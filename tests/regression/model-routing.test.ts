import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createCustomApiChannel, matchCustomApiAccountModel as match } from '../../src/channels/custom-api/index.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';
import { computeSafeInputBudget } from '../../src/core/router/context-window.js';

const endpoint = (id: string, models: string[]) => ({
  id, name: id, channelId: 'custom-api', enabled: true, maxConcurrency: 2, remainCredits: 100,
  priority: 1, credentials: { _discoveredModels: models },
});

describe('Model identity and endpoint isolation', () => {
  it('respects empty and nonempty catalogs, explicit wildcard and per-account aliases', () => {
    expect(match(endpoint('one', []), 'unknown')).toBe(false);
    expect(match(endpoint('one', ['deepseek-flash']), 'gpt-x')).toBe(false);
    expect(match(endpoint('one', ['deepseek-flash']), 'DEEPSEEK-FLASH')).toBe('discovered');
    expect(match({credentials:{supportedModels:'*', _discoveredModels:[]}}, 'gpt-x')).toBe('wildcard');
    expect(match({credentials:{modelMapping:'ds=deepseek-flash'}}, 'gpt-x')).toBe(false);
    expect(match({credentials:{modelMapping:'ds=deepseek-flash'}}, 'ds')).toBe('exact');
    expect(match({credentials:{}}, '')).toBe('wildcard');
  });

  it.each(['channel-then-expiry','smart-health','weighted-rr','global-expiry-first','balance-first','cost-first','expiring-then-channel'])('never sends GPT to a DeepSeek endpoint during cooldown: %s', async strategy => {
    const accounts = [{...endpoint('unknown', []),credentials:{}}, endpoint('deep', ['deepseek-flash']), {...endpoint('gpt', ['gpt-x']), cooldownUntil:Date.now()+90000}];
    const route = {id:'r',unifiedModel:'gpt-x',strategy,enabled:true,queueTimeoutMs:0,stickyTtlSec:60,
      targets:[{channelId:'custom-api',upstreamModel:'gpt-x',enabled:true,priority:1}]};
    const router = new GlobalSmartRouter({findRoute:()=>route, listChannelAccounts:()=>accounts});
    expect(router.simulateRoute(route).selected).toBeNull();
    await expect(router.acquireRouteLease('gpt-x', {sessionKey:'a'})).rejects.toThrow();
    accounts[2].cooldownUntil = 0;
    const lease = await router.acquireRouteLease('gpt-x', {sessionKey:'a'});
    expect(lease.account.id).toBe('gpt');
    router.releaseLease(lease, {success:true});
    await expect(router.acquireRouteLease('gpt-x', {sessionKey:'a',excludeAccountIds:new Set(['gpt'])})).rejects.toThrow();
  });

  it('refuses a failed or malformed sync instead of returning manually seeded rows', async () => {
    for (const status of [401,403,200]) {
      const pod = createCustomApiChannel({requestJson:async()=>({status, data:{error:'bad'}})});
      await expect(pod.syncModels({id:'demo', credentials:{baseUrl:'https://example.invalid', apiKey:'dummy',supportedModels:'manual'}})).rejects.toThrow();
    }
  });

  it('preserves disabled status and manual limits when the Raccoon catalog adds -p; retries an expired catalog once', async () => {
    const id = 'sn-deepseek-v4-1-flash-1214';
    let catalogs = 0, refreshes = 0;
    const app = await buildApp({dbPath:':memory:',disableScheduler:true,transportOverride:{
      async requestJson(_a:any, o:any) {
        if (o.url.endsWith('/refresh')) { refreshes++; return {status:200,data:{code:0,data:{access_token:'new'}}}; }
        if (!o.url.endsWith('/model_catalog')) throw Error('unexpected request');
        if (!catalogs++) return {status:200,data:{code:200003}};
        return {status:200,data:{code:0,data:{categories:[{type:'chat',models:[{model_name:id+'-p',params:{context_window:512000,max_tokens:100000}}]}]}}};
      },
    }});
    try {
      const post = (path:string,payload:any) => app.inject({method:'POST',url:'/api/channels/raccoon/'+path,payload});
      await post('accounts',{name:'mock',credentials:{accessToken:'old',refreshToken:'mock'}});
      await post('models',{modelId:id,aliases:['my-local'],enabled:false,capabilities:{customLimits:true,maxInputTokens:120000}});
      const res = await post('models/sync',{});
      expect(res.statusCode,res.body).toBe(200);
      expect([catalogs,refreshes]).toEqual([2,1]);
      expect(res.json().models.filter((m:any)=>m.modelId.startsWith(id))).toMatchObject([{modelId:id,upstreamId:id+'-p',enabled:false,aliases:['my-local'],capabilities:{maxInputTokens:120000,maxOutputTokens:100000}}]);
    } finally {await app.close();}
  });

  it('reserves the full output and learns limits under the canonical model ID', () => {
    expect(computeSafeInputBudget(512000,32000)).toBe(471040);
    expect(computeSafeInputBudget(512000,100000)).toBe(412000);
    expect(computeSafeInputBudget(4096,4096)).toBe(0);
    const router = new GlobalSmartRouter({resolveCanonicalModel:()=> 'canonical',resolveModelContextLimit:()=>512000});
    router.recordContextOverflow('raccoon','canonical',300000,'maximum context length is 256000 tokens');
    expect(router.getTargetMaxContextTokens({channelId:'raccoon',upstreamModel:'legacy'})).toBe(256000);
  });
});
