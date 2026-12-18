// Magpie account console: an admin-authenticated, allowlisted proxy to the
// managed Magpie's loopback web API (127.0.0.1:3430). The browser never sees
// the web key; every response is rebuilt from a small whitelist so API keys,
// tokens and internal provider fields cannot leak back to the console.

import { registerEmbeddedMagpie } from './magpie-embedded.js';
import { existsSync, readFileSync } from 'node:fs';
import { getAdminPasswordConfig } from '../core/auth/admin-auth.js';
import { vendors, subscriptions, plugins } from '../channels/magpie/directory.js';

const DEFAULT_WEB_URL = 'http://127.0.0.1:3430';
const DEFAULT_WEB_ENV = '/opt/zyapi-magpie/web.env';
const CONTROLLER = '/opt/zyapi-magpie/controller';

const VENDOR_IDS = new Set(vendors.map((row) => row[0]));
const SUB_IDS = new Set(subscriptions.map((row) => row[0]));
const PLUGIN_SPECS = new Set(plugins.map((row) => row[0]));

// Mirrors Magpie 0.1.6651's movable built-ins. Only used to validate an install
// request; Magpie remains the authority and may withdraw a plugin.
const MOVES_TO = {
    antigravity: '@magpie-community/opencode-antigravity-auth',
    'commandcode-plan': '@magpie-community/opencode-commandcode-auth',
    cursor: '@magpie-community/opencode-cursor-auth',
    devin: '@magpie-community/opencode-devin-auth',
    factory: '@magpie-community/opencode-factory-auth',
    grok: '@magpie-community/opencode-grok-auth',
    kiro: '@magpie-community/opencode-kiro-auth',
    'mimo-app': '@magpie-community/opencode-mimo-auth',
    qoder: '@magpie-community/opencode-qoder-auth',
    'qoder-cn': '@magpie-community/opencode-qoder-auth',
    workbuddy: '@magpie-community/opencode-workbuddy-auth',
    'workbuddy-ai': '@magpie-community/opencode-workbuddy-auth',
    zcode: '@magpie-community/opencode-zcode-auth',
    zed: '@magpie-community/opencode-zed-auth',
};
const MOVES_TO_SPECS = new Set(Object.values(MOVES_TO));

// Built-in sign-ins that this Magpie version still runs itself. The others are
// retired and served by the community plugin named in MOVES_TO.
const BUILTIN_SUBS = new Set(['claude', 'codex', 'chatgpt-api', 'copilot', 'gemini']);
const NO_KEY_PRESETS = new Set(['opencode-zen', 'kilo', 'ollama', 'lmstudio', 'omlx', 'mlx-serve', 'llamacpp', 'gpustack']);
const LOCAL_PRESETS = new Set(['ollama', 'lmstudio', 'omlx', 'mlx-serve', 'llamacpp', 'gpustack']);
const SPECIAL_PRESETS = new Set(['azure', 'remote-magpie', 'bailian-decision', 'cloudflare-jev', 'google-vertex', ...LOCAL_PRESETS]);

const LOCAL_URLS = {
    ollama: { chat: 'http://localhost:11434/v1', anthropic: 'http://localhost:11434', decide: 'http://localhost:11434/v1' },
    lmstudio: { chat: 'http://localhost:1234/v1' },
    omlx: { chat: 'http://localhost:8000/v1', responses: 'http://localhost:8000/v1', anthropic: 'http://localhost:8000', decide: 'http://localhost:8000/v1' },
    'mlx-serve': { chat: 'http://localhost:11234/v1', responses: 'http://localhost:11234/v1', anthropic: 'http://localhost:11234', decide: 'http://localhost:11234/v1' },
    llamacpp: { chat: 'http://localhost:9931/v1', anthropic: 'http://localhost:9931', decide: 'http://localhost:9931/v1' },
    gpustack: { chat: 'http://localhost/v1' },
};

// Bailian's decision endpoint is at the key's workspace host. Kept in step with
// Magpie's own preset regions; the live preset, when readable, wins.
const BAILIAN_REGIONS = {
    'cn-beijing': { name: '北京', template: 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' },
    'ap-southeast-1': { name: '新加坡', template: 'https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' },
    'us-east-1': { name: '弗吉尼亚', template: 'https://{WorkspaceId}.us-east-1.maas.aliyuncs.com/compatible-mode/v1' },
    'eu-central-1': { name: '法兰克福', template: 'https://{WorkspaceId}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1' },
    'ap-northeast-1': { name: '东京', template: 'https://{WorkspaceId}.ap-northeast-1.maas.aliyuncs.com/compatible-mode/v1' },
    'cn-hongkong': { name: '香港', template: 'https://{WorkspaceId}.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1' },
    'token-plan': { name: 'Token Plan · 北京', template: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' },
};

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEY_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SIGNIN_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const AGENT_RE = /^(?:plugin:)?[a-z0-9][a-z0-9-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

class ConsoleError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const bad = (message) => new ConsoleError(400, message);

function cleanText(value, max, label = '内容', required = false) {
    const text = String(value ?? '').trim();
    if (!text) {
        if (required)
            throw bad(`${label}不能为空`);
        return '';
    }
    if (CONTROL_RE.test(text))
        throw bad(`${label}包含不允许的控制字符`);
    if (text.length > max)
        throw bad(`${label}过长`);
    return text;
}

function cleanName(value) {
    const name = cleanText(value, 60, '名称');
    if (name && !/^[^\u0000-\u001f\u007f]+$/.test(name))
        throw bad('名称包含不允许的字符');
    return name;
}

function apiKeyOf(value, required) {
    const key = String(value ?? '').trim();
    if (!key) {
        if (required)
            throw bad('请填写 API Key');
        return '';
    }
    if (!/^[!-~]{1,4096}$/.test(key))
        throw bad('API Key 必须为单行可打印字符');
    return key;
}

function httpUrl(raw, label, { defaultScheme = 'https', required = true } = {}) {
    let text = cleanText(raw, 2048, label, required);
    if (!text)
        return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text))
        text = `${defaultScheme}://${text}`;
    let url;
    try {
        url = new URL(text);
    }
    catch {
        throw bad(`${label}不是有效的地址`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw bad(`${label}只支持 http 或 https`);
    if (!url.hostname || url.username || url.password)
        throw bad(`${label}不能包含账号或密码`);
    return url.toString().replace(/\/+$/, '');
}

function originOf(raw, label) {
    const text = cleanText(raw, 2048, label);
    if (!text)
        return '';
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
    let url;
    try {
        url = new URL(withScheme);
    }
    catch {
        throw bad(`${label}不是有效的地址`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw bad(`${label}只支持 http 或 https`);
    if (!url.hostname || url.username || url.password)
        throw bad(`${label}不能包含账号或密码`);
    return url.origin;
}

function moveUrl(raw, origin) {
    if (!raw || !origin)
        return raw;
    try {
        const source = new URL(raw);
        const target = new URL(origin);
        source.protocol = target.protocol;
        source.hostname = target.hostname;
        source.port = target.port;
        return source.toString().replace(/\/+$/, '');
    }
    catch {
        return raw;
    }
}

function projectId(value) {
    const project = cleanText(value, 64, 'Google Cloud 项目 ID');
    if (project && !/^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/i.test(project))
        throw bad('Google Cloud 项目 ID 格式无效');
    return project;
}

function vertexBody(input) {
    const source = input && typeof input.vertex === 'object' && input.vertex ? input.vertex : {};
    const project = projectId(input?.project ?? source.project);
    let location = cleanText(input?.location ?? source.location, 40, 'Vertex 区域').toLowerCase();
    if (!location)
        location = 'global';
    if (!/^(global|us|eu|[a-z]+-[a-z]+[0-9])$/.test(location))
        throw bad('Vertex 区域格式无效');
    const credentials = cleanText(input?.credentials ?? source.credentials, 400, '凭据文件路径');
    if (credentials && (!credentials.startsWith('/') || credentials.split('/').includes('..')))
        throw bad('凭据文件必须是服务器上的绝对路径');
    const impersonate = cleanText(input?.impersonate ?? source.impersonate, 200, '服务账号邮箱');
    const baseUrl = cleanText(input?.baseUrl ?? source.baseUrl, 2048, 'Vertex Base URL');
    const vertex = {};
    if (project)
        vertex.project = project;
    vertex.location = location;
    if (credentials)
        vertex.credentials = credentials;
    if (impersonate)
        vertex.impersonate = impersonate;
    if (baseUrl)
        vertex.baseUrl = httpUrl(baseUrl, 'Vertex Base URL');
    return vertex;
}

function bailianDecide(input, presetDef) {
    const regionId = cleanText(input?.region, 40, '区域') || 'cn-beijing';
    const workspace = cleanText(input?.workspace, 64, 'Workspace ID');
    if (workspace && !/^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/.test(workspace))
        throw bad('Workspace ID 格式无效');
    const liveRegion = Array.isArray(presetDef?.regions) ? presetDef.regions.find((r) => r && r.id === regionId) : null;
    const template = liveRegion?.decide || BAILIAN_REGIONS[regionId]?.template || '';
    if (!template)
        throw bad('未知的百炼区域');
    if (template.includes('{WorkspaceId}')) {
        if (!workspace)
            throw bad('请填写 API Key 所属的 Workspace ID');
        return template.split('{WorkspaceId}').join(workspace);
    }
    return template;
}

/**
 * Build the exact body Magpie's `POST /api/provider/save` expects for an entry
 * in the catalog. `presetDef` is the live preset metadata when available.
 */
export function buildProviderSaveBody(input = {}, presetDef = null) {
    const preset = String(input?.preset || '').trim();
    if (!VENDOR_IDS.has(preset))
        throw bad('未知的供应商预设');
    const name = cleanName(input?.name);
    const keyRequired = !NO_KEY_PRESETS.has(preset) && preset !== 'google-vertex';
    const key = apiKeyOf(input?.apiKey ?? input?.key, keyRequired);
    const body = { preset, new: true };
    if (name)
        body.name = name;

    if (preset === 'azure') {
        const endpoint = cleanText(input?.endpoint, 2048, 'Azure 端点', true);
        const value = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(endpoint)
            ? `https://${endpoint.toLowerCase()}.openai.azure.com`
            : httpUrl(endpoint, 'Azure 端点');
        body.chat = value;
        body.key = key;
        return body;
    }
    if (preset === 'remote-magpie') {
        body.chat = httpUrl(input?.endpoint, '远程 Magpie 地址', { defaultScheme: 'http', required: true });
        body.key = key;
        return body;
    }
    if (preset === 'bailian-decision') {
        body.decide = bailianDecide(input, presetDef);
        body.key = key;
        return body;
    }
    if (preset === 'cloudflare-jev') {
        const decide = httpUrl(input?.decide ?? input?.endpoint, 'Jev 地址', { required: false });
        if (decide)
            body.decide = decide;
        body.key = key;
        return body;
    }
    if (preset === 'google-vertex') {
        const vertex = vertexBody(input);
        if (!vertex.project && !key)
            throw bad('Vertex 需要 Cloud 项目 ID 或 API Key');
        body.vertex = vertex;
        if (key)
            body.key = key;
        return body;
    }
    if (LOCAL_PRESETS.has(preset)) {
        const address = originOf(input?.address ?? input?.endpoint, '服务地址');
        const urls = presetDef && typeof presetDef === 'object'
            ? { chat: presetDef.chat, responses: presetDef.responses, anthropic: presetDef.anthropic, decide: presetDef.decide }
            : LOCAL_URLS[preset];
        if (address) {
            for (const field of ['chat', 'responses', 'anthropic', 'decide']) {
                if (urls?.[field])
                    body[field] = moveUrl(urls[field], address);
            }
            if (preset === 'gpustack' && body.chat && !/\/v1\/?$/.test(body.chat))
                body.chat = `${address}/v1`;
        }
        if (key)
            body.key = key;
        return body;
    }

    // Every other preset is the vendor's fixed endpoints plus a key. The few
    // that need no key (OpenCode Zen, Kilo's free models) may leave it blank.
    if (key)
        body.key = key;
    return body;
}

function publicUrl(value) {
    const text = String(value || '').trim();
    if (!text || text.length > 2048)
        return '';
    try {
        const url = new URL(text);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return '';
        if (url.username || url.password)
            return '';
        return text;
    }
    catch {
        return '';
    }
}

function publicText(value, max) {
    return String(value ?? '').replace(CONTROL_RE, ' ').trim().slice(0, max);
}

/** Rebuild one provider from Magpie's answer, keeping no secret or internal field. */
export function publicProvider(p) {
    if (!p || typeof p !== 'object')
        return null;
    const keyList = Array.isArray(p.keyList) ? p.keyList : [];
    const logins = Array.isArray(p.account?.logins) ? p.account.logins : [];
    return {
        id: String(p.id || '').slice(0, 64),
        name: publicText(p.name || p.id, 80),
        preset: String(p.preset || '').slice(0, 64),
        icon: String(p.icon || '').slice(0, 64),
        host: String(p.host || '').slice(0, 200),
        off: Boolean(p.off),
        ready: Boolean(p.ready),
        modelsCount: Array.isArray(p.models) ? p.models.length : 0,
        exposed: Number(p.exposed || 0) || 0,
        key: {
            set: Boolean(p.key?.set),
            masked: publicText(p.key?.masked, 64),
            optional: Boolean(p.key?.optional),
        },
        keys: keyList.slice(0, 100).map((k) => ({
            id: String(k.id || '').slice(0, 64),
            name: publicText(k.name, 60),
            masked: publicText(k.masked, 64),
            on: Boolean(k.on),
            active: Boolean(k.active),
            protocol: String(k.protocol || '').slice(0, 20),
            plan: String(k.plan || '').slice(0, 40),
        })),
        account: p.account ? {
            agent: String(p.account.agent || '').slice(0, 64),
            agentName: publicText(p.account.agentName, 60),
            user: publicText(p.account.user, 200),
            plan: publicText(p.account.plan, 80),
            logins: logins.slice(0, 100).map((l) => ({
                agent: String(l.agent || '').slice(0, 64),
                user: publicText(l.user, 200),
                plan: publicText(l.plan, 80),
                on: Boolean(l.on),
                active: Boolean(l.active),
                own: Boolean(l.own),
                lapsed: publicText(l.lapsed, 80),
            })),
        } : null,
        endpoints: {
            chat: publicUrl(p.chat),
            responses: publicUrl(p.responses),
            anthropic: publicUrl(p.anthropic),
            decide: publicUrl(p.decide),
        },
        vertex: p.vertex ? {
            project: String(p.vertex.project || '').slice(0, 64),
            location: String(p.vertex.location || '').slice(0, 40),
        } : null,
    };
}

function publicPresetDef(p) {
    const regions = Array.isArray(p.regions) ? p.regions : [];
    return {
        id: String(p.id || '').slice(0, 64),
        name: publicText(p.name, 80),
        kind: String(p.kind || '').slice(0, 20),
        noKey: Boolean(p.noKey),
        keyHint: publicText(p.keyHint, 120),
        note: publicText(p.note, 160),
        endpoint: publicText(p.endpoint, 200),
        endpointHint: publicText(p.endpointHint, 400),
        chat: publicUrl(p.chat),
        endpointNeeded: publicText(p.endpointNeeded, 160),
        website: publicUrl(p.website),
        keysUrl: publicUrl(p.keysUrl),
        regionLabel: publicText(p.regionLabel, 40),
        decide: publicText(p.decide, 300),
        vertex: Boolean(p.vertex),
        regions: regions.slice(0, 20).map((r) => ({
            id: String(r.id || '').slice(0, 40),
            name: publicText(r.name, 60),
            decide: publicText(r.decide, 300),
        })),
    };
}

export function publicPluginProvider(pp) {
    if (!pp || typeof pp !== 'object')
        return null;
    return {
        id: String(pp.id || '').slice(0, 64),
        pid: String(pp.pid || '').slice(0, 64),
        name: publicText(pp.name, 80),
        icon: String(pp.icon || '').slice(0, 64),
        spec: String(pp.spec || '').slice(0, 200),
        signedIn: Boolean(pp.signedIn),
        keys: Boolean(pp.keys),
        models: Number(pp.models || 0) || 0,
        risk: Boolean(pp.risk),
        riskNote: publicText(pp.riskNote, 400),
        importable: Boolean(pp.importable),
        methods: (Array.isArray(pp.methods) ? pp.methods : []).slice(0, 12).map((m) => {
            const out = {
                type: String(m.type || '').slice(0, 20),
                label: publicText(m.label, 120),
                placeholder: publicText(m.placeholder, 120),
                keyless: Boolean(m.keyless),
                keyAsked: Boolean(m.keyAsked),
            };
            if (m.labels && typeof m.labels === 'object')
                out.labels = Object.fromEntries(Object.entries(m.labels).slice(0, 8).map(([k, v]) => [String(k).slice(0, 8), publicText(v, 120)]));
            return out;
        }),
    };
}

export function publicSignIn(st) {
    if (!st || typeof st !== 'object')
        return null;
    return {
        id: SIGNIN_ID_RE.test(String(st.id || '')) ? String(st.id) : '',
        agent: String(st.agent || '').slice(0, 64),
        state: String(st.state || '').slice(0, 20),
        url: publicUrl(st.url),
        code: publicText(st.code, 64),
        pasteCallback: Boolean(st.pasteCallback),
        pasteCode: Boolean(st.pasteCode),
        pasteKey: Boolean(st.pasteKey),
        keysURL: publicUrl(st.keysURL),
        instructions: publicText(st.instructions, 1200),
        installing: publicText(st.installing, 80),
        user: publicText(st.user, 200),
        plan: publicText(st.plan, 80),
        using: Boolean(st.using),
        again: Boolean(st.again),
        error: publicText(st.error, 400),
        callbackBlocked: publicText(st.callbackBlocked, 40),
        callbackPort: Number(st.callbackPort || 0) || 0,
        afterPage: Boolean(st.afterPage),
        proxy: publicText(st.proxy, 200),
        linkOnly: Boolean(st.linkOnly),
    };
}

export function publicPrompt(prompt) {
    if (!prompt || typeof prompt !== 'object')
        return null;
    return {
        type: String(prompt.type || 'text').slice(0, 20),
        key: String(prompt.key || '').slice(0, 64),
        message: publicText(prompt.message, 400),
        messages: prompt.messages && typeof prompt.messages === 'object'
            ? Object.fromEntries(Object.entries(prompt.messages).slice(0, 8).map(([k, v]) => [String(k).slice(0, 8), publicText(v, 400)]))
            : undefined,
        placeholder: publicText(prompt.placeholder, 160),
        options: (Array.isArray(prompt.options) ? prompt.options : []).slice(0, 20).map((o) => ({
            label: publicText(o.label, 160),
            value: publicText(o.value, 200),
            hint: publicText(o.hint, 240),
            labels: o.labels && typeof o.labels === 'object'
                ? Object.fromEntries(Object.entries(o.labels).slice(0, 8).map(([k, v]) => [String(k).slice(0, 8), publicText(v, 160)]))
                : undefined,
        })),
    };
}

export function publicHeld(held) {
    if (!held || typeof held !== 'object')
        return null;
    const findings = Array.isArray(held.report?.findings) ? held.report.findings : [];
    const report = {
        warns: findings.filter((f) => f && f.level === 'warn').length,
        more: Number(held.report?.more || 0) || 0,
        findings: findings.slice(0, 30).map((f) => ({
            kind: String(f.kind || '').slice(0, 30),
            level: String(f.level || '').slice(0, 10),
            file: publicText(f.file, 200),
            line: Number(f.line || 0) || 0,
            text: publicText(f.text, 200),
        })),
    };
    return { spec: String(held.spec || '').slice(0, 200), report };
}

export function publicError(data, text) {
    const message = data && typeof data === 'object'
        ? (typeof data.error === 'string' ? data.error : typeof data.message === 'string' ? data.message : '')
        : String(text || '');
    return safeErrorText(message || text || 'Magpie 操作失败');
}

export function safeErrorText(value) {
    return String(value || '')
        .replace(/MAGPIE_WEB_KEY\s*=\s*\S+/gi, 'MAGPIE_WEB_KEY=***')
        .replace(/magpie_web_\d+\s*=\s*\S+/gi, 'magpie_web_***=***')
        .replace(/\b(sk|mgw|cf|fk)-[A-Za-z0-9._-]{8,}/g, '$1-***')
        .replace(/[?&]k=[^&\s]+/g, 'k=***')
        .replace(CONTROL_RE, ' ')
        .trim()
        .slice(0, 320);
}

function webConfig(env = process.env) {
    const raw = String(env.CPH_MAGPIE_WEB_URL || DEFAULT_WEB_URL).trim().replace(/\/+$/, '');
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new ConsoleError(503, 'Magpie 控制接口地址无效');
    }
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'http:' || !loopback || url.username || url.password || (url.pathname !== '/' && url.pathname !== ''))
        throw new ConsoleError(503, 'Magpie 控制接口必须是本机 HTTP 地址');
    let key = String(env.CPH_MAGPIE_WEB_KEY || '').trim();
    if (!key) {
        const file = String(env.CPH_MAGPIE_WEB_KEY_FILE || DEFAULT_WEB_ENV);
        try {
            const text = readFileSync(file, 'utf8');
            const match = text.match(/^\s*MAGPIE_WEB_KEY\s*=\s*([A-Za-z0-9._~-]{16,256})\s*$/m);
            key = match ? match[1] : '';
        }
        catch {
            key = '';
        }
    }
    return { origin: url.origin, port: Number(url.port || 80), key };
}

async function webFetch(path, { method = 'GET', body, timeoutMs = 15000 } = {}) {
    const cfg = webConfig();
    if (!cfg.key)
        throw new ConsoleError(503, '服务器上的 Magpie 未开启账号管理接口');
    const headers = {
        Accept: 'application/json',
        Cookie: `magpie_web_${cfg.port}=${cfg.key}`,
    };
    if (body !== undefined)
        headers['Content-Type'] = 'application/json';
    let response;
    try {
        response = await fetch(cfg.origin + path, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
    catch {
        throw new ConsoleError(502, '无法连接服务器上的 Magpie 控制接口');
    }
    const text = await response.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    }
    catch {
        data = null;
    }
    if (!response.ok) {
        if (response.status === 401 || response.status === 403)
            throw new ConsoleError(502, 'Magpie 控制接口拒绝了网页密钥');
        if (response.status === 404)
            throw new ConsoleError(404, 'Magpie 控制接口没有该对象');
        throw new ConsoleError(502, publicError(data, text));
    }
    return data;
}

async function readProviders() {
    return await webFetch('/api/providers', { timeoutMs: 15000 });
}

async function readPlugins() {
    return await webFetch('/api/plugins', { timeoutMs: 25000 });
}

function publicInstalled(list) {
    return (Array.isArray(list) ? list : []).slice(0, 200).map((p) => ({
        spec: String(p.spec || '').slice(0, 200),
        off: Boolean(p.off),
        error: publicText(p.error, 300),
        version: String(p.version || '').slice(0, 64),
        latest: String(p.latest || '').slice(0, 64),
        providers: (Array.isArray(p.providers) ? p.providers : []).slice(0, 20).map((x) => publicText(x, 60)),
        moved: (Array.isArray(p.moved) ? p.moved : []).slice(0, 20).map((x) => String(x).slice(0, 64)),
        auto: Boolean(p.auto),
        pinned: Boolean(p.pinned),
    }));
}

// In-memory job for the long Magpie operations (a first plugin install can
// download Bun; removing one and refreshing every model also take a while).
let webJob = null;
const webHistory = [];

function beginJob(label, task) {
    if (webJob)
        return null;
    const job = { label, startedAt: Date.now() };
    webJob = job;
    const finish = (success, detail, extra = {}) => {
        webHistory.unshift({ ...job, success, detail, ...extra });
        webHistory.splice(12);
        webJob = null;
    };
    Promise.resolve()
        .then(task)
        .then((result) => {
            if (result?.held)
                finish(false, `插件检查发现 ${result.held.report?.warns || 0} 项告警，确认后可继续安装`, { held: result.held });
            else
                finish(true, result?.detail || '完成');
        }, (error) => finish(false, safeErrorText(error?.message || '未完成')));
    return job;
}

async function consoleState() {
    const base = {
        available: false,
        error: '',
        providers: [],
        presets: [],
        pluginProviders: [],
        installed: [],
        bun: false,
        pluginsError: '',
        movable: [],
        movesTo: {},
        noNew: [],
        onPlugins: [],
        job: webJob,
        history: webHistory.slice(0, 12),
    };
    try {
        webConfig();
    }
    catch (error) {
        return { ...base, error: error.message };
    }
    let providersData;
    try {
        providersData = await readProviders();
    }
    catch (error) {
        return { ...base, error: error.message };
    }
    let pluginsData = null;
    let pluginsError = '';
    try {
        pluginsData = await readPlugins();
    }
    catch (error) {
        pluginsError = error.message;
    }
    const providers = (Array.isArray(providersData?.providers) ? providersData.providers : []).map(publicProvider).filter(Boolean);
    const presets = (Array.isArray(providersData?.presets) ? providersData.presets : []).map(publicPresetDef);
    const pluginProviders = (Array.isArray(providersData?.plugins) ? providersData.plugins : []).map(publicPluginProvider).filter(Boolean);
    return {
        ...base,
        available: true,
        providers,
        presets,
        pluginProviders,
        installed: publicInstalled(pluginsData?.plugins),
        bun: Boolean(pluginsData?.bun),
        pluginsError,
        movable: (Array.isArray(providersData?.movable) ? providersData.movable : []).map((x) => String(x).slice(0, 64)),
        movesTo: Object.fromEntries(Object.entries(providersData?.movesTo && typeof providersData.movesTo === 'object' ? providersData.movesTo : {}).slice(0, 40).map(([k, v]) => [String(k).slice(0, 64), String(v).slice(0, 200)])),
        noNew: (Array.isArray(providersData?.noNew) ? providersData.noNew : []).map((x) => String(x).slice(0, 64)),
        onPlugins: (Array.isArray(providersData?.onPlugins) ? providersData.onPlugins : []).map((x) => String(x).slice(0, 64)),
        job: webJob,
        history: webHistory.slice(0, 12),
    };
}

function pluginSpecAllowed(spec) {
    const text = String(spec || '').trim();
    if (!/^(@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,100}(@[0-9A-Za-z._-]{1,40})?$/.test(text))
        return false;
    const base = text.lastIndexOf('@') > 0 ? text.slice(0, text.lastIndexOf('@')) : text;
    return PLUGIN_SPECS.has(base) || MOVES_TO_SPECS.has(base);
}

function signinSite(agent, site) {
    const value = cleanText(site, 100, '登录方式');
    if (!value)
        return '';
    if (agent === 'codex' && value === 'device')
        return value;
    if (agent === 'zcode' && ['zai', 'zai_cn', 'bigmodel'].includes(value))
        return value;
    if (agent === 'copilot' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/.test(value))
        return value;
    throw bad('不支持的登录方式');
}

function cleanInputs(raw) {
    if (raw === undefined || raw === null)
        return {};
    if (typeof raw !== 'object' || Array.isArray(raw))
        throw bad('inputs 必须是对象');
    const entries = Object.entries(raw).slice(0, 24);
    const out = {};
    for (const [key, value] of entries) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key))
            throw bad('inputs 的字段名无效');
        out[key] = cleanText(value, 4096, `inputs.${key}`);
    }
    return out;
}

async function livePluginProviders() {
    const data = await readProviders().catch(() => null);
    return Array.isArray(data?.plugins) ? data.plugins : [];
}

async function ensurePluginProvider(pid) {
    const id = String(pid || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id))
        throw bad('插件提供者标识无效');
    const providers = await livePluginProviders();
    if (!providers.some((p) => p && p.pid === id))
        throw bad('没有找到该插件提供者，请先安装对应插件');
    return id;
}

function isPermitted() {
    if (process.env.CPH_MAGPIE_WEB_URL && process.env.CPH_MAGPIE_WEB_KEY)
        return true;
    return process.platform === 'linux'
        && process.getuid?.() === 0
        && getAdminPasswordConfig().enabled
        && existsSync(CONTROLLER);
}

/**
 * Register the account console API. All writes stay on a fixed allowlist and
 * are proxied to the loopback Magpie web API; the web key is never returned.
 */
export function registerMagpieWeb(app, proxyRepo) {
    let writingProxy = false;
    const options = () => proxyRepo.listAll().filter(p => ['http', 'https', 'socks5', 'socks5h'].includes(p.protocol));
    const summarize = (settings) => {
        const list = options();
        const selected = list.find(p => p.url === settings.proxy);
        return {
            selection: selected?.id || (!settings.proxy ? 'auto' : settings.proxy === 'direct' ? 'direct' : 'custom'),
            nodes: list.map(({id, label, protocol, probeOk, hasAuth}) => ({id, label, protocol, probeOk, hasAuth})),
        };
    };
    app.get('/api/magpie/egress', async (_req, reply) => {
        if (!isPermitted() || !getAdminPasswordConfig().enabled) return reply.code(403).send({error: '请启用管理员登录和托管服务'});
        try { return summarize(await webFetch('/api/settings')); }
        catch { return reply.code(503).send({error: '无法读取 Magpie 网络设置，请检查服务状态'}); }
    });
    app.patch('/api/magpie/egress', async (req, reply) => {
        if (!isPermitted() || !getAdminPasswordConfig().enabled) return reply.code(403).send({error: '请启用管理员登录和托管服务'});
        if (writingProxy) return reply.code(409).send({error: '代理配置正在保存'});
        const id = req.body?.selection;
        const node = options().find(p => p.id === id);
        if (!node && id !== 'auto' && id !== 'direct') return reply.code(400).send({error: '请选择有效的代理节点'});
        if (node?.hasAuth && req.body?.confirmCredentials !== true) return reply.code(400).send({error: '请确认将节点认证信息保存至本机 Magpie'});
        writingProxy = true;
        try {
            const before = await webFetch('/api/settings');
            if (!before?.version || !before.theme) throw Error();
            const proxy = node?.url || (id === 'direct' ? 'direct' : '');
            await webFetch('/api/settings', {method: 'POST', body: {...before, proxy}});
            const actual = await webFetch('/api/settings');
            if ((actual.proxy || '') !== proxy) return reply.code(409).send({error: '回读与所选代理不一致，请刷新核对'});
            return summarize(actual);
        } catch { return reply.code(502).send({error: '未能确认 Magpie 代理设置，请刷新核对'}); }
        finally { writingProxy = false; }
    });
    registerEmbeddedMagpie(app, webConfig, isPermitted);
    app.get('/api/magpie/console', async () => await consoleState());

    app.post('/api/magpie/console', async (req, reply) => {
        if (!isPermitted())
            return reply.code(403).send({ error: '需要启用管理员密码，并由系统管理员安装服务控制器' });
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
        if (!body || typeof body.action !== 'string')
            return reply.code(400).send({ error: '请求格式无效' });
        const action = body.action;
        try {
            switch (action) {
                case 'provider.save': {
                    const preset = String(body.preset || '').trim();
                    let presetDef = null;
                    if (SPECIAL_PRESETS.has(preset)) {
                        const data = await readProviders().catch(() => null);
                        presetDef = (Array.isArray(data?.presets) ? data.presets : []).find((p) => p && p.id === preset) || null;
                    }
                    const payload = buildProviderSaveBody(body, presetDef);
                    await webFetch('/api/provider/save', { method: 'POST', body: payload, timeoutMs: 45000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'provider.toggle': {
                    const id = String(body.provider || '');
                    if (!PROVIDER_ID_RE.test(id))
                        throw bad('供应商标识无效');
                    if (typeof body.on !== 'boolean')
                        throw bad('开关状态无效');
                    await webFetch(`/api/provider/${body.on ? 'on' : 'off'}`, { method: 'POST', body: { id }, timeoutMs: 15000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'provider.delete': {
                    const id = String(body.provider || '');
                    if (!PROVIDER_ID_RE.test(id))
                        throw bad('供应商标识无效');
                    await webFetch('/api/provider/delete', { method: 'POST', body: { id }, timeoutMs: 20000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'provider.refresh': {
                    const id = String(body.provider || '');
                    if (!PROVIDER_ID_RE.test(id))
                        throw bad('供应商标识无效');
                    if (!beginJob('刷新供应商模型', async () => {
                        await webFetch('/api/provider/models', { method: 'POST', body: { id }, timeoutMs: 40000 });
                        return { detail: '模型已刷新' };
                    }))
                        return reply.code(409).send({ error: '已有操作进行中' });
                    return reply.code(202).send({ accepted: true, job: webJob });
                }
                case 'key.add': {
                    const id = String(body.provider || '');
                    if (!PROVIDER_ID_RE.test(id))
                        throw bad('供应商标识无效');
                    const key = apiKeyOf(body.apiKey, true);
                    const name = cleanName(body.name);
                    await webFetch('/api/keys/add', { method: 'POST', body: { id, key, ...(name ? { name } : {}) }, timeoutMs: 20000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'key.toggle':
                case 'key.remove': {
                    const id = String(body.provider || '');
                    const ref = String(body.ref || '');
                    if (!PROVIDER_ID_RE.test(id))
                        throw bad('供应商标识无效');
                    if (!KEY_REF_RE.test(ref))
                        throw bad('密钥标识无效');
                    if (action === 'key.toggle' && typeof body.on !== 'boolean')
                        throw bad('开关状态无效');
                    const op = action === 'key.remove' ? 'remove' : body.on ? 'on' : 'off';
                    await webFetch(`/api/keys/${op}`, { method: 'POST', body: { id, ref }, timeoutMs: 15000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'signin.start': {
                    const agent = String(body.agent || '');
                    if (!SUB_IDS.has(agent) || !BUILTIN_SUBS.has(agent))
                        throw bad('该订阅需要在 Magpie 中通过配套插件登录');
                    const site = signinSite(agent, body.site);
                    const state = await webFetch('/api/signin', {
                        method: 'POST',
                        body: { agent, ...(site ? { site } : {}), linkOnly: true, away: true },
                        timeoutMs: 40000,
                    });
                    return { ok: true, signin: publicSignIn(state) };
                }
                case 'signin.status': {
                    const id = String(body.id || '');
                    if (!SIGNIN_ID_RE.test(id))
                        throw bad('登录会话标识无效');
                    const state = await webFetch(`/api/signin/${id}`, { timeoutMs: 10000 });
                    return { ok: true, signin: publicSignIn(state) };
                }
                case 'signin.callback': {
                    const id = String(body.id || '');
                    if (!SIGNIN_ID_RE.test(id))
                        throw bad('登录会话标识无效');
                    const value = cleanText(body.url ?? body.value, 8192, '回调地址或授权码', true);
                    await webFetch(`/api/signin/${id}/callback`, { method: 'POST', body: { url: value }, timeoutMs: 40000 });
                    return { ok: true };
                }
                case 'signin.cancel': {
                    const id = String(body.id || '');
                    if (!SIGNIN_ID_RE.test(id))
                        throw bad('登录会话标识无效');
                    await webFetch(`/api/signin/${id}/cancel`, { method: 'POST', body: {}, timeoutMs: 10000 });
                    return { ok: true };
                }
                case 'signin.claudeToken': {
                    const token = cleanText(body.token, 4096, 'Setup Token', true);
                    if (!/^[!-~]{20,4096}$/.test(token))
                        throw bad('Setup Token 格式无效');
                    const data = await webFetch('/api/signin/claude-token', { method: 'POST', body: { token }, timeoutMs: 40000 });
                    return { ok: true, user: publicText(data?.user, 200) };
                }
                case 'plugin.prompt': {
                    const pid = await ensurePluginProvider(body.pid);
                    const method = Number(body.method);
                    if (!Number.isInteger(method) || method < 0 || method > 32)
                        throw bad('登录方式无效');
                    const inputs = cleanInputs(body.inputs);
                    const payload = { provider: pid, method, inputs };
                    if (body.key !== undefined) {
                        payload.key = cleanText(body.key, 64, '问题标识');
                        payload.value = cleanText(body.value, 4096, '回答');
                    }
                    const data = await webFetch('/api/plugin-signin/prompt', { method: 'POST', body: payload, timeoutMs: 40000 });
                    return {
                        ok: true,
                        prompt: publicPrompt(data?.prompt),
                        inputs: cleanInputs(data?.inputs || inputs),
                        error: data?.error ? publicText(data.error, 300) : '',
                    };
                }
                case 'plugin.signin': {
                    const pid = await ensurePluginProvider(body.pid);
                    const method = Number(body.method);
                    if (!Number.isInteger(method) || method < 0 || method > 32)
                        throw bad('登录方式无效');
                    const inputs = cleanInputs(body.inputs);
                    const payload = { provider: pid, method, inputs };
                    if (body.key !== undefined)
                        payload.key = apiKeyOf(body.key, false);
                    const data = await webFetch('/api/plugin-signin', { method: 'POST', body: payload, timeoutMs: 40000 });
                    if (data?.error)
                        throw new ConsoleError(400, publicError(data));
                    if (data?.state === 'done')
                        return { ok: true, done: true, signin: publicSignIn(data) };
                    return { ok: true, done: false, signin: publicSignIn(data) };
                }
                case 'plugin.add': {
                    const spec = String(body.spec || '').trim();
                    if (!pluginSpecAllowed(spec))
                        throw bad('该插件不在可安装的社区目录中');
                    const seen = Number(body.seen ?? 0);
                    if (!Number.isInteger(seen) || seen < 0 || seen > 10000)
                        throw bad('插件检查参数无效');
                    if (!beginJob('安装插件', async () => {
                        const data = await webFetch('/api/plugins/add', { method: 'POST', body: { spec, seen }, timeoutMs: 330000 });
                        if (data?.held)
                            return { held: publicHeld(data.held), detail: '插件检查有告警' };
                        return { detail: '插件已安装' };
                    }))
                        return reply.code(409).send({ error: '已有操作进行中' });
                    return reply.code(202).send({ accepted: true, job: webJob });
                }
                case 'plugin.remove': {
                    const spec = String(body.spec || '').trim();
                    if (!pluginSpecAllowed(spec))
                        throw bad('该插件不在可安装的社区目录中');
                    if (!beginJob('卸载插件', async () => {
                        await webFetch('/api/plugins/remove', { method: 'POST', body: { spec }, timeoutMs: 120000 });
                        return { detail: '插件已卸载' };
                    }))
                        return reply.code(409).send({ error: '已有操作进行中' });
                    return reply.code(202).send({ accepted: true, job: webJob });
                }
                case 'plugin.toggle': {
                    const spec = String(body.spec || '').trim();
                    if (!pluginSpecAllowed(spec))
                        throw bad('该插件不在可安装的社区目录中');
                    if (typeof body.off !== 'boolean')
                        throw bad('开关状态无效');
                    await webFetch('/api/plugins/off', { method: 'POST', body: { spec, off: body.off }, timeoutMs: 30000 });
                    return { ok: true, state: await consoleState() };
                }
                case 'account.toggle':
                case 'account.forget':
                case 'account.switch': {
                    const agent = String(body.agent || '');
                    const user = cleanText(body.user, 256, '账号', true);
                    if (!AGENT_RE.test(agent))
                        throw bad('账号类型无效');
                    if (action === 'account.toggle' && typeof body.on !== 'boolean')
                        throw bad('开关状态无效');
                    const op = action === 'account.toggle' ? (body.on ? 'on' : 'off') : action === 'account.forget' ? 'forget' : 'switch';
                    await webFetch(`/api/login/${op}`, { method: 'POST', body: { agent, user }, timeoutMs: 20000 });
                    return { ok: true, state: await consoleState() };
                }
                default:
                    return reply.code(400).send({ error: '不支持的控制操作' });
            }
        }
        catch (error) {
            const status = error instanceof ConsoleError ? error.status : 500;
            const message = error instanceof ConsoleError ? error.message : '操作未完成';
            return reply.code(status).send({ error: message });
        }
    });
}
