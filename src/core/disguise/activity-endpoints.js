import { assertSafeOutboundUrl, assertSafeResolvedHost } from '../egress/ssrf-guard.js';
// Activity (claim/checkin/quota) endpoint catalog + configurable candidate pool.
// Every channel is listed so protocol-watch coverage has no blind spot: detection
// runs off channel_activity_logs for ALL channels; address auto-switch only uses
// operator-configured candidates (never invented backup domains).
export const ACTIVITY_ENDPOINT_CATALOG = {
  'workbuddy-cn': { primary: 'https://www.workbuddy.cn', note: '签到/成长/礼包' },
  'workbuddy-intl': { primary: 'https://www.workbuddy.ai', note: '签到/保活' },
  'zcode-cn': { primary: 'https://zcode.z.ai', note: '领取/余额/日活，走动态映射' },
  'zcode-intl': { primary: 'https://zcode.z.ai', note: '领取/余额/日活，走动态映射' },
  'autoclaw-cn': { primary: 'https://autoglm-acceleration-api.zhipuai.cn', note: '活动/额度' },
  'autoclaw-intl': { primary: 'https://autoglm-api.autoglm.ai', note: '活动/额度' },
  raccoon: { primary: 'https://xiaohuanxiong.com', note: '首登礼包/日活' },
  trae: { primary: 'https://api.trae.cn', note: 'SOLO签到' },
  'modelscope-cn': { primary: 'https://modelscope.cn', note: '魔粒签到' },
  'modelscope-intl': { primary: 'https://www.modelscope.ai', note: '签到' },
  'qoder-cn': { primary: 'https://gateway.qoder.com.cn', note: '签到/额度' },
  'qoder-intl': { primary: 'https://api.qoder.sh', note: '签到/额度' },
  codearts: { primary: 'https://codearts.huaweicloud.com', note: '活动/额度' },
  loomy: { primary: 'https://loomyad.xunfei.cn', note: '活动/额度' },
  opencode: { primary: 'https://opencode.ai', note: '活动/额度' },
  officeace: { primary: 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com', note: 'bonus/claim，HMAC签名人工' },
  doubao: { primary: 'https://www.doubao.com', note: '活动/额度' },
  'doubao-work': { primary: 'https://www.doubao.com', note: '活动/额度' },
  stepcode: { primary: 'https://api.stepfun.com', note: '活动/额度' },
  'kimi-work': { primary: 'https://www.kimi.com', note: '会员/额度' },
  kiro: { primary: null, note: '区域化端点，日志巡检覆盖' },
  'aws-quick': { primary: 'https://quick.aws.com', note: '额度探测' },
  'phanthy-work': { primary: 'https://code.phanthy.com', note: '活动/额度' },
  bohrium: { primary: 'https://www.bohrium.com', note: '多项claim/余额' },
  codex: { primary: 'https://chatgpt.com', note: '额度探测' },
  gemini: { primary: 'https://gemini.google.com', note: '额度探测' },
  antigravity: { primary: 'https://daily-cloudcode-pa.googleapis.com', note: '额度探测' },
  muse: { primary: 'https://api.meta.ai', note: 'Muse Code 额度探测' },
  'github-copilot': { primary: 'https://api.github.com', note: 'Copilot 配额探测' },
  'minimax-code-cn': { primary: 'https://agent.minimaxi.com', note: '每日签到/积分/M Plan' },
  'minimax-code-intl': { primary: 'https://agent.minimax.io', note: '每日签到/Credits/M Plan' },
  mobook: { primary: 'https://api-gateway.shuwenda.com', note: '每日签到/墨滴余额' },
  meoo: { primary: 'https://meoo.com', note: '每日登录积分/余额' },
  bailucode: { primary: 'https://bailucode.com', note: '每日签到/通行证额度' },
  opendesign: { primary: 'https://amr-api.open-design.ai', note: 'Design Plan 额度探测' },
  cline: { primary: 'https://api.cline.bot', note: 'Cline 余额与限额' },
  factory: { primary: 'https://api.factory.ai', note: 'Factory 订阅限额' },
  nous: { primary: 'https://inference-api.nousresearch.com', note: 'Nous 模型与连通探测' },
  'custom-api': { primary: null, note: '用户自配地址，日志巡检覆盖' },
};

const CONFIG_KEY = 'activity_endpoint_config_v1';
const runtimeEndpointRewrites = new Map();

function validHttps(u) {
  try {
    const x = new URL(String(u || ''));
    const allowTestLocalHttp = (process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST))
      && process.env.ALLOW_LOCAL_UPSTREAM === 'true'
      && x.protocol === 'http:'
      && (x.hostname === '127.0.0.1' || x.hostname === 'localhost');
    if (x.protocol !== 'https:' && !allowTestLocalHttp) return null;
    if (x.username || x.password || x.search || x.hash) return null;
    assertSafeOutboundUrl(x, { allowLocal: allowTestLocalHttp });
    return x.origin + (x.pathname === '/' ? '' : x.pathname.replace(/\/+$/, ''));
  }
  catch { return null; }
}

export function syncActivityEndpointCache(db) {
  runtimeEndpointRewrites.clear();
  if (!db) return;
  const all = readEndpointConfig(db);
  for (const channelId of Object.keys(ACTIVITY_ENDPOINT_CATALOG)) {
    const cat = ACTIVITY_ENDPOINT_CATALOG[channelId];
    const cfg = all[channelId];
    if (!cfg || typeof cfg !== 'object') continue;
    const primary = validHttps(cfg.primary) || cat?.primary || null;
    const active = validHttps(cfg.active) || primary;
    const catalogPrimary = cat?.primary || null;
    const sources = [...new Set([catalogPrimary, primary].filter((s) => s && s !== active))];
    if (active && sources.length > 0) {
      runtimeEndpointRewrites.set(channelId, { sources, active });
    }
  }
}

export function clearActivityEndpointCache() {
  runtimeEndpointRewrites.clear();
}

export function rewriteChannelEndpointUrl(channelId, rawUrl) {
  if (!channelId || !rawUrl) return rawUrl;
  const rule = runtimeEndpointRewrites.get(channelId);
  if (!rule || !rule.active || !Array.isArray(rule.sources) || rule.sources.length === 0) return rawUrl;
  const urlStr = String(rawUrl);
  for (const src of rule.sources) {
    if (urlStr === src) return rule.active;
    if (urlStr.startsWith(src)) {
      const nextCh = urlStr[src.length];
      if (nextCh === '/' || nextCh === '?' || nextCh === '#') {
        return rule.active + urlStr.slice(src.length);
      }
    }
  }
  return rawUrl;
}

export function readEndpointConfig(db) {
  try {
    const row = db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(CONFIG_KEY);
    const p = row?.value ? JSON.parse(row.value) : null;
    return (p && typeof p === 'object') ? p : {};
  } catch { return {}; }
}

export function endpointStateFor(db, channelId) {
  const cat = ACTIVITY_ENDPOINT_CATALOG[channelId] || { primary: null, note: '' };
  const cfg = readEndpointConfig(db)[channelId] || {};
  const candidates = (Array.isArray(cfg.candidates) ? cfg.candidates : []).map(validHttps).filter(Boolean);
  const primary = validHttps(cfg.primary) || cat.primary;
  const active = validHttps(cfg.active) || primary;
  return {
    channelId, primary, candidates, active,
    previous: validHttps(cfg.previous) || null,
    note: cat.note || '', configurable: true,
    autoSwitchReady: candidates.some((c) => c !== active),
    history: Array.isArray(cfg.history) ? cfg.history.slice(0, 20) : [],
  };
}

export function allEndpointStates(db) {
  return Object.keys(ACTIVITY_ENDPOINT_CATALOG).map((id) => endpointStateFor(db, id));
}

function saveAll(db, all) {
  db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_KEY, JSON.stringify(all));
  syncActivityEndpointCache(db);
}

export function saveEndpointConfig(db, channelId, patch = {}) {
  if (!ACTIVITY_ENDPOINT_CATALOG[channelId]) throw new Error('未知通道');
  const all = readEndpointConfig(db);
  const cur = all[channelId] || {};
  if (patch.primary !== undefined) {
    const v = validHttps(patch.primary);
    if (!v) throw new Error('主地址必须是 https URL');
    cur.primary = v; if (!cur.active) cur.active = v;
  }
  if (patch.candidates !== undefined) {
    if (!Array.isArray(patch.candidates)) throw new Error('候选地址必须是数组');
    const urls = [...new Set(patch.candidates.map(validHttps))];
    if (urls.includes(null) || urls.length > 5) throw new Error('仅支持最多 5 个有效 HTTPS 地址，不含凭据、参数或片段');
    cur.candidates = urls;
  }
  all[channelId] = cur; saveAll(db, all);
  return endpointStateFor(db, channelId);
}

export function switchEndpoint(db, channelId, target, reason = 'manual') {
  const st = endpointStateFor(db, channelId);
  const to = validHttps(target) || st.candidates.find((c) => c !== st.active);
  if (!to) throw new Error('没有可切换的候选地址（先在配置里填备用地址）');
  if (to === st.active) return { ...st, switched: false };
  const all = readEndpointConfig(db);
  const cur = all[channelId] || {};
  cur.previous = st.active; cur.active = to;
  cur.history = [{ at: new Date().toISOString(), from: st.active, to, reason }, ...(cur.history || [])].slice(0, 20);
  all[channelId] = cur; saveAll(db, all);
  return { ...endpointStateFor(db, channelId), switched: true, from: st.active, to };
}

export function rollbackEndpoint(db, channelId) {
  const st = endpointStateFor(db, channelId);
  if (!st.previous) throw new Error('没有可回滚的上一地址');
  return switchEndpoint(db, channelId, st.previous, 'rollback');
}

// A plain HTTP response or login page is not a readiness contract.
export async function probeEndpoint(base, timeoutMs = 6000) {
  const url = validHttps(base);
  if (!url) return { ok: false, reason: 'invalid-url' };
  let res;
  try {
    const parsed = new URL(url);
    await assertSafeResolvedHost(parsed.hostname, { allowLocal: parsed.protocol === 'http:' });
    res = await fetch(url, { method: 'GET', redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}`, status: res.status };
    if (!/^application\/json(?:;|$)/i.test(res.headers.get('content-type') || '')) return { ok: false, reason: 'not-json' };
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 16384) return { ok: false, reason: 'oversize' };
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data?.ready !== true || data.ok === false || data.error) return { ok: false, reason: 'not-ready' };
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, reason: String(err?.cause?.code || err?.name || 'probe-failed').slice(0, 80) };
  } finally { if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {}); }
}
