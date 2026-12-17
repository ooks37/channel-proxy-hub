// Magpie gateway config, import-link builder and companion provider plugin source.

export const MAGPIE_DEFAULT_PORT = 3425;
export const MAGPIE_DEFAULT_BASE_URL = `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}`;
export const MAGPIE_PROVIDER_ID = 'zyapi';
export const MAGPIE_PROVIDER_PACKAGE = 'zyapi-magpie-provider';

export const MAGPIE_PROTOCOL_VALUES = ['auto', 'openai-chat', 'anthropic-messages', 'openai-responses'];
export const MAGPIE_SESSION_HEADER = 'x-magpie-session';
export const MAGPIE_ACCOUNT_HEADER = 'x-magpie-account';
export const MAGPIE_LIMIT_RESET_HEADER = 'x-magpie-limit-reset';

export function resolveMagpiePort(rawPort, env = process.env) {
    const n = Number(rawPort ?? env?.MAGPIE_GATEWAY_PORT ?? MAGPIE_DEFAULT_PORT);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
        return MAGPIE_DEFAULT_PORT;
    }
    return n;
}

export function resolveMagpieDefaultBaseUrl(env = process.env) {
    const rawEnvUrl = String(env?.MAGPIE_GATEWAY_URL || '').trim();
    if (rawEnvUrl) {
        try {
            return normalizeMagpieBaseUrl(rawEnvUrl);
        }
        catch {
            // fall through to port default
        }
    }
    return `http://127.0.0.1:${resolveMagpiePort(undefined, env)}`;
}

export function isLoopbackHostname(rawHost) {
    const host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/**
 * Normalize any pasted gateway URL (origin, /v1, /v1/chat/completions, …) into the
 * canonical loopback-or-origin base URL without a trailing slash or /v1 suffix.
 */
export function normalizeMagpieBaseUrl(rawBaseUrl, env = process.env) {
    let s = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!s) {
        return resolveMagpieDefaultBaseUrl(env);
    }
    // Bare host:port (no scheme) defaults to http
    if (/^[a-zA-Z0-9.-]+(?::\d+)?(?:\/|$)/.test(s) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
        s = `http://${s}`;
    }
    let u;
    try {
        u = new URL(s);
    }
    catch {
        throw new Error('Magpie 网关地址格式无效，应为 http://127.0.0.1:3425 或 https://<host>');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error(`Magpie 网关地址仅支持 http/https: ${u.protocol}`);
    }
    if (u.username || u.password) {
        throw new Error('Magpie 网关地址不能内嵌账号密码');
    }
    if (isLoopbackHostname(u.hostname)) {
        // Normalize localhost/::1 to IPv4 loopback so the SSRF allowlist and transport
        // DNS lookup stay deterministic (Node skips lookup for IP literals).
        const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname === '::1' ? '[::1]' : u.hostname;
        u.hostname = host;
    }
    // Drop API path suffixes commonly pasted from client configs
    let pathname = u.pathname.replace(/\/{2,}/g, '/');
    for (;;) {
        const prev = pathname;
        pathname = pathname
            .replace(/\/v1beta(?:\/models.*)?$/i, '')
            .replace(/\/v1(?:\/.*)?$/i, '')
            .replace(/\/(chat\/completions|messages|responses|models|images\/generations|images\/edits)$/i, '');
        if (pathname === prev)
            break;
    }
    pathname = pathname.replace(/\/+$/, '');
    const origin = `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
    return pathname && pathname !== '/' ? `${origin}${pathname}` : origin;
}

export function isMagpieLoopbackBaseUrl(baseUrl, env = process.env) {
    try {
        const u = new URL(normalizeMagpieBaseUrl(baseUrl, env));
        return isLoopbackHostname(u.hostname) && Number(u.port || 80) === resolveMagpiePort(undefined, env);
    }
    catch {
        return false;
    }
}

/**
 * Whether a base URL is allowed for an account: either the narrow loopback
 * allowlist (exactly the configured magpie port) or a plain public https host.
 * Plain http to a non-loopback host is rejected so keys are never sent in clear.
 */
export function assertSafeMagpieBaseUrl(baseUrl, env = process.env) {
    const normalized = normalizeMagpieBaseUrl(baseUrl, env);
    const u = new URL(normalized);
    if (isLoopbackHostname(u.hostname)) {
        const allowLocalTest = Boolean(env?.VITEST || env?.NODE_ENV === 'test' || env?.ALLOW_LOCAL_UPSTREAM === 'true');
        if (!allowLocalTest && Number(u.port || 80) !== resolveMagpiePort(undefined, env)) {
            throw new Error(`本机 Magpie 网关仅允许端口 ${resolveMagpiePort(undefined, env)}（收到 ${u.port || 80}）`);
        }
        return normalized;
    }
    if (u.protocol !== 'https:') {
        throw new Error('非本机 Magpie 网关必须使用 https（局域网共享请填 https 地址或先用 SSH 隧道映射到本机端口）');
    }
    return normalized;
}

export function resolveMagpieProtocol(modelId, explicitProtocol, rawProtocol) {
    const ov = String(explicitProtocol || 'auto').trim().toLowerCase();
    if (ov === 'openai-chat' || ov === 'anthropic-messages' || ov === 'openai-responses') {
        return ov;
    }
    // In auto mode the local gateway speaks all three protocols natively, so
    // keep the client's own wire shape whenever possible (zero translation).
    const raw = String(rawProtocol || '').trim().toLowerCase();
    if (raw === 'anthropic')
        return 'anthropic-messages';
    if (raw === 'responses')
        return 'openai-responses';
    const low = String(modelId || '').trim().toLowerCase();
    // Claude / Anthropic hints from magpie's own provider ids keep native
    // Messages shape when the client is an OpenAI chat caller too.
    if (raw !== 'responses' && (/^anthropic\//.test(low) || /claude[-_.]/.test(low))) {
        return 'anthropic-messages';
    }
    return 'openai-chat';
}

export function buildMagpieModelAliases(providerId, modelId) {
    const id = String(modelId || '').trim();
    if (!id)
        return [];
    const aliases = [`magpie/${id}`];
    const pid = String(providerId || '').trim();
    if (pid && id.toLowerCase().startsWith(`${pid.toLowerCase()}/`)) {
        const bare = id.slice(pid.length + 1);
        if (bare && bare !== id) {
            aliases.push(bare, `magpie/${bare}`);
        }
    }
    return Array.from(new Set(aliases));
}

/**
 * Build a Magpie provider import link (magpie://import?... plus the https
 * web fallback https://usemagpie.ai/import#...) pointing magpie at this hub.
 */
export function buildMagpieImportLink(input = {}) {
    const name = String(input.name || 'ZYAPI').trim() || 'ZYAPI';
    const chat = String(input.chat || '').trim();
    const anthropic = String(input.anthropic || '').trim() || (chat ? chat.replace(/\/v1\/?$/i, '') : '');
    const responses = String(input.responses || '').trim() || chat;
    const models = Array.isArray(input.models)
        ? input.models.map((m) => String(m || '').trim()).filter(Boolean)
        : String(input.models || '').split(/[,，\s]+/).map((m) => m.trim()).filter(Boolean);
    if (!chat) {
        throw new Error('生成 Magpie 导入链接需要本机 /v1 网关地址');
    }
    const params = new URLSearchParams();
    params.set('name', name);
    params.set('chat', chat);
    if (responses)
        params.set('responses', responses);
    if (anthropic)
        params.set('anthropic', anthropic);
    if (input.key) {
        params.set('key', String(input.key));
    }
    if (models.length > 0) {
        params.set('models', models.slice(0, 200).join(','));
    }
    if (input.website)
        params.set('website', String(input.website));
    const qs = params.toString();
    return {
        schemeUrl: `magpie://import?${qs}`,
        webUrl: `https://usemagpie.ai/import#${qs}`,
        cliCommand: `magpie import 'magpie://import?${qs}'`,
        params: { name, chat, responses, anthropic, models, hasKey: Boolean(input.key) },
    };
}

/**
 * Companion Magpie provider plugin source (OpenCode auth-hook / magpie plugin shape)
 * that exposes ZYAPI as a reqwest-signed provider inside magpie. The plugin has no
 * dependencies beyond Node's fetch: it asks the hub's Admin-authenticated config
 * endpoint? No — it reads the gateway key the admin pastes and proxies straight to
 * this hub's /v1 endpoints, listing the hub's enabled models.
 */
export function buildMagpieProviderPluginSource(input = {}) {
    const hubUrl = String(input.hubUrl || 'http://127.0.0.1:3065').trim().replace(/\/+$/, '');
    const models = Array.isArray(input.models) ? input.models.map(String).filter(Boolean) : [];
    const pkgName = String(input.packageName || MAGPIE_PROVIDER_PACKAGE).trim() || MAGPIE_PROVIDER_PACKAGE;
    const providerId = MAGPIE_PROVIDER_ID;
    return `// ${pkgName} — magpie provider plugin for ZYAPI Channel Proxy Hub
// Generated by channel-proxy-hub. Add to magpie with:
//   magpie plugin add <path-to-this-folder>   (package.json main -> index.mjs)
// or paste this file into a local plugin folder beside a minimal package.json:
//   { "name": "${pkgName}", "type": "module", "main": "index.mjs", "keywords": ["magpie-plugin"] }
//
// The plugin exposes the hub as provider "${providerId}": sign in with a ZYAPI
// gateway API key (sk-cph-...), list the hub's /v1/models and forward every
// request to ${hubUrl}/v1.

const HUB_URL = ${JSON.stringify(hubUrl)};
const PROVIDER = ${JSON.stringify(providerId)};
const NAME = "ZYAPI";

const FALLBACK_MODELS = ${JSON.stringify(models.length ? models : ['deepseek-v4.1-flash', 'gpt-5.5', 'claude-sonnet-4-6'])};

function authKey(auth) {
  if (!auth) return "";
  if (auth.type === "api") return String(auth.key || "");
  return String(auth.access || auth.key || "");
}

function headersFor(auth, extra = {}) {
  const key = authKey(auth);
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "ZYAPI/1.0 (magpie)",
    ...extra,
  };
  if (key) headers.Authorization = "Bearer " + key;
  return headers;
}

async function listModels(key) {
  try {
    const res = await fetch(HUB_URL + "/v1/models", {
      headers: key ? { Authorization: "Bearer " + key, "User-Agent": "ZYAPI/1.0 (magpie)" } : { "User-Agent": "ZYAPI/1.0 (magpie)" },
    });
    if (!res.ok) return null;
    const json = await res.json();
    const rows = Array.isArray(json?.data) ? json.data : [];
    const ids = rows.map((m) => String(m?.id || "").trim()).filter(Boolean);
    return ids.length ? ids : null;
  } catch {
    return null;
  }
}

function modelEntry(id, row) {
  const entry = { id, name: String(row?.display_name || row?.name || id) };
  const ctx = Number(row?.context_window ?? row?.max_input_tokens ?? 0);
  const out = Number(row?.max_output_tokens ?? 0);
  if (ctx > 0 || out > 0) {
    entry.limit = {};
    if (ctx > 0) entry.limit.context = ctx;
    if (out > 0) entry.limit.output = out;
  }
  if (row?.supports_reasoning === true) entry.reasoning = true;
  if (row?.supports_tool_call === true) entry.tool_call = true;
  if (row?.supports_images === true) entry.modalities = { input: ["text", "image"], output: ["text"] };
  return entry;
}

export const ZyapiAuthPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider = cfg.provider ?? {};
    const was = cfg.provider[PROVIDER] ?? {};
    const models = { ...(was.models ?? {}) };
    for (const id of FALLBACK_MODELS) {
      if (!models[id]) models[id] = { name: id };
    }
    cfg.provider[PROVIDER] = {
      name: NAME,
      npm: "@ai-sdk/openai-compatible",
      api: HUB_URL + "/v1",
      ...was,
      models,
    };
  },
  auth: {
    provider: PROVIDER,
    methods: [
      {
        type: "api",
        label: "ZYAPI 网关 API Key（sk-cph-...）",
        placeholder: "sk-cph-...",
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth();
      const key = authKey(auth);
      return {
        baseURL: HUB_URL + "/v1",
        apiKey: key || "no-key",
        async fetch(input, init = {}) {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
          const target = url.startsWith(HUB_URL) ? url : HUB_URL + "/v1" + (url.startsWith("/") ? url : "/" + url);
          const headers = { ...(init.headers || {}), ...headersFor(auth) };
          return fetch(target, { ...init, headers });
        },
      };
    },
    async usage() {
      return { error: "ZYAPI quota is tracked by the hub itself; open the ZYAPI console for balances." };
    },
  },
  provider: {
    id: PROVIDER,
    async models(p, { auth } = {}) {
      const key = authKey(auth);
      const ids = await listModels(key);
      if (!ids) return p.models;
      const next = { ...p.models };
      for (const id of ids) {
        const row = { id };
        next[id] = { ...(next[id] || {}), ...modelEntry(id, row) };
      }
      return next;
    },
  },
});

export default ZyapiAuthPlugin;
`;
}

export function magpiePluginPackageJson(input = {}) {
    const pkgName = String(input.packageName || MAGPIE_PROVIDER_PACKAGE).trim() || MAGPIE_PROVIDER_PACKAGE;
    return JSON.stringify({
        name: pkgName,
        version: String(input.version || '1.0.0'),
        description: 'Magpie provider plugin exposing ZYAPI Channel Proxy Hub as a provider',
        type: 'module',
        main: 'index.mjs',
        keywords: ['magpie-plugin', 'opencode-plugin', 'provider'],
        magpie: {
            providers: {
                [MAGPIE_PROVIDER_ID]: { name: 'ZYAPI' },
            },
        },
    }, null, 2) + '\n';
}
