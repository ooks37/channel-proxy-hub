import { setResolvedZCodeAppVersion, resetResolvedZCodeAppVersion } from '../../channels/zcode-shared/disguise.js';

const SAFE_VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,3}(?:[-_][0-9A-Za-z.]{1,16})?$/;
const DEFAULT_REFRESH_TTL_MS = 12 * 3600_000;
const PROBE_TIMEOUT_MS = 12_000;

export const CLIENT_VERSION_DEFAULTS = Object.freeze({
    workbuddyCn: { version: '5.13.2', label: 'WorkBuddy 国内版', source: 'https://www.workbuddy.cn/v2/update' },
    workbuddyIntl: { version: '5.13.4', label: 'WorkBuddy 国际版', source: 'https://www.workbuddy.ai/v2/update' },
    autoclawCn: { version: '2.9.0', label: 'AutoClaw 国内版', source: 'https://autoglm.aminer.cn/.../latest.yml' },
    autoclawIntl: { version: '2.9.1', label: 'AutoClaw 国际版', source: 'https://autoglm-public-oss.z.ai/.../latest.yml' },
    raccoon: { version: '1.3.6', label: 'Raccoon 小浣熊', source: 'https://www.xiaohuanxiong.com/download/catalog' },
    codearts: { version: '26.11.400', label: 'CodeArts 插件', source: 'VS Code Marketplace (HuaweiCloud.vscode-codebot)' },
    modelscopeSdk: { version: '1.40.3', label: 'ModelScope SDK', source: 'https://pypi.org/pypi/modelscope/json' },
    qoder: { version: '1.2.6', label: 'Qoder CLI', source: 'https://registry.npmmirror.com/@qoder-ai/qodercli/latest' },
    opencode: { version: '2.6.7', label: 'OpenCode CLI', source: 'https://github.com/anomalyco/opencode/releases/latest' },
    zcode: { version: '4.2.1', label: 'ZCode Desktop', source: 'https://zcode.z.ai/api/v1/releases/electron/manifest' },
    doubao: { version: '3.51.4', label: '豆包 / 豆包工作 PC', source: 'https://www.doubao.com/chat/ (_ROUTER_DATA pc_version)' },
    phanthyWork: { version: '2.56.3', label: 'PhanthyWork 桌面端', source: 'https://agi-phanthy-dev-1252788780.cos.ap-beijing.myqcloud.com/releases/work/updater-v3/windows-x86_64.json' },
    phanthyLauncher: { version: '0.4.4', label: 'Phanthy Code Launcher', source: 'https://registry.npmmirror.com/phanthy-code-launcher/latest' },
    chrome: { version: '159.0.8154.112', label: 'Chrome Stable', source: 'chrome-for-testing last-known-good-versions' },
    codex: { version: '0.180.0', label: 'OpenAI Codex CLI', source: 'https://registry.npmjs.org/@openai/codex/latest' },
    gemini: { version: '1.0.0', label: 'Gemini Web (gemini.google.com)', source: 'manual (web build label cfb2h synced per account at init)' },
    geminiCli: { version: '0.74.1', label: 'Gemini CLI (legacy CloudCode reference)', source: 'https://registry.npmjs.org/@google/gemini-cli/latest' },
    antigravity: { version: '1.6.2', label: 'Antigravity CLI (agy)', source: 'manual (agy 1.6.2 binary)' },
    kiro: { version: '1.7.76', label: 'AWS Kiro IDE', source: 'https://prod.download.desktop.kiro.dev/stable/metadata-win32-x64-user-stable.json' },
    trae: { version: '3.6.38', label: 'Trae 国际 IDE', source: 'https://api.trae.ai/icube/api/v1/native/version/trae/latest' },
    loomy: { version: '2.0.2', label: '讯飞 Loomy 桌面端', source: 'https://loomyad.xunfei.cn/api/v1/version/latest' },
    kimiCodeCli: { version: '1.52.0', label: 'Kimi Code CLI', source: 'https://pypi.org/pypi/kimi-cli/json' },
    openaiJs: { version: '7.82.1', label: 'OpenAI JS SDK (ModelScope)', source: 'https://registry.npmmirror.com/openai/latest' },
    aiSdkUtils: { version: '5.0.99', label: 'AI SDK Provider Utils (OpenCode)', source: 'https://registry.npmmirror.com/@ai-sdk/provider-utils/latest' },
    githubCopilot: { version: '0.48.1', label: 'GitHub Copilot Chat', source: 'VS Code Marketplace (GitHub.copilot-chat)' },
    cline: { version: '4.1.30', label: 'Cline', source: 'VS Code Marketplace (saoudrizwan.claude-dev)' },
    factory: { version: '1.42.0', label: 'Factory Droid CLI', source: 'https://registry.npmmirror.com/droid/latest' },
    opendesign: { version: '0.1.4', label: 'Open Design CLI', source: 'https://registry.npmmirror.com/opencode-opendesign-auth/latest' },
    muse: { version: '1.5.5', label: 'Meta Muse Code', source: 'https://api.meta.ai/muse-code/channels/muse-stable' },
});

// Clients without any public upstream version source (manual-only binaries). They remain in
// CLIENT_VERSION_DEFAULTS for disguise defaults/audit, but version probes must skip them instead of
// recording a permanent failure every scheduler/watch cycle.
export const NO_PROBE_CLIENT_KEYS = Object.freeze(['antigravity', 'gemini']);

export function isProbeSupportedClient(key) {
    return Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, key) && !NO_PROBE_CLIENT_KEYS.includes(key);
}

const runtimeState = new Map();
let lastFullSyncAt = 0;
let syncInFlight = null;

function isTestEnv() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

export function compareSemver(a, b) {
    const pa = String(a || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number(n) || 0);
    const pb = String(b || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number(n) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (va !== vb)
            return va > vb ? 1 : -1;
    }
    return 0;
}

function sanitizeVersion(raw) {
    const v = String(raw || '').trim().replace(/^v/i, '');
    return SAFE_VERSION_RE.test(v) && compareSemver(v, '0.0.0') > 0 ? v : null;
}

export function getDynamicClientVersion(key, fallback) {
    const st = runtimeState.get(key);
    if (st?.version)
        return st.version;
    return fallback || CLIENT_VERSION_DEFAULTS[key]?.version || '';
}

export function setDynamicClientVersion(key, rawVersion, meta = {}) {
    const v = sanitizeVersion(rawVersion);
    if (!v)
        return { accepted: false, reason: 'invalid_format' };
    const baseline = CLIENT_VERSION_DEFAULTS[key]?.version;
    const current = runtimeState.get(key)?.version || baseline;
    if (current && compareSemver(v, current) < 0 && !meta.allowDowngrade) {
        return { accepted: false, reason: 'older_than_current', current };
    }
    const now = Date.now();
    const prev = runtimeState.get(key);
    const changed = v !== (prev?.version || baseline);
    runtimeState.set(key, {
        version: v,
        checkedAt: now,
        updatedAt: changed ? now : (prev?.updatedAt || now),
        ok: true,
        error: null,
    });
    if (key === 'zcode') {
        setResolvedZCodeAppVersion(v);
    }
    return { accepted: true, changed, version: v };
}

/** Drop the runtime (hot-applied) version of one client so it falls back to the baked baseline. */
export function clearDynamicClientVersion(key) {
    const had = runtimeState.delete(key);
    if (key === 'zcode') {
        try {
            resetResolvedZCodeAppVersion();
        }
        catch {
            // ignore
        }
    }
    return had;
}

export function resetDynamicClientVersions() {
    runtimeState.clear();
    lastFullSyncAt = 0;
    try {
        resetResolvedZCodeAppVersion();
    }
    catch {
        // ignore
    }
}

export function getClientVersionSnapshot() {
    const clients = {};
    for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
        const st = runtimeState.get(key);
        clients[key] = {
            label: def.label,
            defaultVersion: def.version,
            activeVersion: st?.version || def.version,
            upgraded: Boolean(st?.version && compareSemver(st.version, def.version) > 0),
            checkedAt: st?.checkedAt || null,
            updatedAt: st?.updatedAt || null,
            lastOk: st ? Boolean(st.ok) : null,
            lastError: st?.error || null,
            source: def.source,
        };
    }
    return {
        lastFullSyncAt: lastFullSyncAt || null,
        clients,
    };
}

async function defaultFetch(url, init = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
        return await fetch(url, { ...init, signal: ctrl.signal });
    }
    finally {
        clearTimeout(timer);
    }
}

export async function probeVersion(key, fetcher) {
    const f = fetcher || defaultFetch;
    const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${getDynamicClientVersion('chrome')} Safari/537.36`;
    if (key === 'workbuddyCn' || key === 'workbuddyIntl') {
        const host = key === 'workbuddyIntl' ? 'https://www.workbuddy.ai' : 'https://www.workbuddy.cn';
        const res = await f(`${host}/v2/update?platform=workbuddy-win32-x64-user`, { headers: { Accept: 'application/json', 'User-Agent': ua } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const raw = String(data?.version || data?.data?.version || data?.latestVersion || data?.name || '').trim();
        // WorkBuddy desktop UA / X-IDE-Version strictly uses 3-segment semver (e.g. 5.12.3), stripping 4th build number
        const m = /^(\d+\.\d+\.\d+)/.exec(raw);
        return sanitizeVersion(m?.[1] || raw);
    }
    if (key === 'autoclawCn' || key === 'autoclawIntl') {
        const url = key === 'autoclawIntl'
            ? 'https://autoglm-public-oss.z.ai/zwork/updates/production/official/win32-x64/latest.yml'
            : 'https://autoglm.aminer.cn/zwork/updates/production/official/win32-x64/latest.yml';
        const res = await f(url, { headers: { Accept: 'text/yaml,text/plain,*/*', 'User-Agent': ua } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const txt = await res.text();
        const m = /^version:\s*([^\s#]+)/m.exec(txt);
        return sanitizeVersion(m?.[1]);
    }
    if (key === 'raccoon') {
        const res = await f('https://www.xiaohuanxiong.com/download/catalog?platform=windows-x64', {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': ua },
        });
        const loc = res.headers?.get?.('location') || '';
        const m = /(\d+\.\d+\.\d+(?:\.\d+)?)/.exec(loc);
        if (m?.[1]) return sanitizeVersion(m[1]);
        if (res.ok) {
            const txt = await res.text();
            const m2 = /(\d+\.\d+\.\d+)/.exec(txt);
            return sanitizeVersion(m2?.[1]);
        }
        throw new Error(`HTTP ${res.status}`);
    }
    if (key === 'codearts') {
        const res = await f('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json;api-version=3.0-preview.1',
                'User-Agent': ua,
            },
            body: JSON.stringify({
                filters: [{ criteria: [{ filterType: 7, value: 'HuaweiCloud.vscode-codebot' }], pageNumber: 1, pageSize: 1 }],
                assetTypes: [],
                flags: 514,
            }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return sanitizeVersion(data?.results?.[0]?.extensions?.[0]?.versions?.[0]?.version);
    }
    if (key === 'modelscopeSdk') {
        try {
            const res = await f('https://pypi.org/pypi/modelscope/json', { headers: { Accept: 'application/json', 'User-Agent': ua } });
            if (res.ok) {
                const data = await res.json();
                const v = sanitizeVersion(data?.info?.version);
                if (v) return v;
            }
        }
        catch {
            // Fall back to Mainland China PyPI mirror
        }
        const mirrorRes = await f('https://mirrors.aliyun.com/pypi/simple/modelscope/', { headers: { Accept: 'text/html,*/*', 'User-Agent': ua } });
        if (!mirrorRes.ok) throw new Error(`HTTP ${mirrorRes.status}`);
        const html = await mirrorRes.text();
        let best = null;
        for (const m of html.matchAll(/modelscope-(\d+\.\d+\.\d+)(?:\.tar\.gz|-py3)/g)) {
            const v = sanitizeVersion(m[1]);
            if (v && (!best || compareSemver(v, best) > 0)) best = v;
        }
        if (best) return best;
        throw new Error('mirror_parse_failed');
    }
    if (key === 'qoder') {
        for (const qUrl of [
            'https://registry.npmmirror.com/@qoder-ai/qodercli/latest',
            'https://registry.npmjs.org/@qoder-ai/qodercli/latest',
        ]) {
            try {
                const res = await f(qUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('qoder_registry_unreachable');
    }
    if (key === 'opencode') {
        // Use HTML redirect Location header instead of api.github.com to avoid 60 req/hr unauthenticated rate limits
        const res = await f('https://github.com/anomalyco/opencode/releases/latest', {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': ua },
        });
        const loc = res.headers?.get?.('location') || '';
        const m = /\/tag\/v?(\d+\.\d+\.\d+)/i.exec(loc);
        if (m?.[1]) return sanitizeVersion(m[1]);
        throw new Error(`HTTP ${res.status}`);
    }
    if (key === 'zcode') {
        const res = await f('https://zcode.z.ai/api/v1/releases/electron/manifest?platform=windows-x86_64&channel=1', {
            headers: { Accept: 'text/yaml,text/plain,*/*', 'X-Platform': 'windows-x86_64', 'X-Release-Channel': 'stable' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const txt = await res.text();
        const m = /^version:\s*([^\s#]+)/m.exec(txt);
        return sanitizeVersion(m?.[1]);
    }
    if (key === 'doubao') {
        const res = await f('https://www.doubao.com/chat/', {
            method: 'GET',
            redirect: 'manual',
            headers: { Accept: 'text/html', 'User-Agent': ua },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        const m = /window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/.exec(html);
        if (!m?.[1]) throw new Error('router_data_missing');
        const data = JSON.parse(m[1].trim().replace(/;$/, ''));
        const v = data?.loaderData?.chat_layout?.chat_layout?.pc_version;
        return sanitizeVersion(v);
    }
    if (key === 'phanthyWork') {
        const res = await f('https://agi-phanthy-dev-1252788780.cos.ap-beijing.myqcloud.com/releases/work/updater-v3/windows-x86_64.json', {
            headers: { Accept: 'application/json', 'User-Agent': ua },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const direct = sanitizeVersion(data?.version);
        if (direct) return direct;
        const m = /PhanthyWork-(\d+\.\d+\.\d+)/i.exec(String(data?.url || ''));
        return m?.[1] ? sanitizeVersion(m[1]) : null;
    }
    if (key === 'phanthyLauncher') {
        for (const pUrl of [
            'https://registry.npmmirror.com/phanthy-code-launcher/latest',
            'https://registry.npmjs.org/phanthy-code-launcher/latest',
        ]) {
            try {
                const res = await f(pUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('phanthy_launcher_registry_unreachable');
    }
    if (key === 'codex') {
        for (const rUrl of [
            'https://registry.npmmirror.com/@openai/codex/latest',
            'https://registry.npmjs.org/@openai/codex/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('codex_registry_unreachable');
    }
    if (key === 'geminiCli') {
        for (const rUrl of [
            'https://registry.npmmirror.com/@google/gemini-cli/latest',
            'https://registry.npmjs.org/@google/gemini-cli/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('gemini_cli_registry_unreachable');
    }
    if (key === 'chrome') {
        const res = await f('https://registry.npmmirror.com/-/binary/chrome-for-testing/last-known-good-versions.json', {
            headers: { Accept: 'application/json', 'User-Agent': ua },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return sanitizeVersion(data?.channels?.Stable?.version);
    }
    if (key === 'kiro') {
        const res = await f('https://prod.download.desktop.kiro.dev/stable/metadata-win32-x64-user-stable.json', {
            headers: { Accept: 'application/json', 'User-Agent': ua },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return sanitizeVersion(data?.currentRelease || data?.releases?.[0]?.version);
    }
    if (key === 'trae') {
        const res = await f('https://api.trae.ai/icube/api/v1/native/version/trae/latest?platform=win32&arch=x64', {
            headers: { Accept: 'application/json', 'User-Agent': ua },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const ver = data?.data?.manifest?.win32?.versions?.[0]?.version || data?.data?.version;
        return sanitizeVersion(ver);
    }
    if (key === 'loomy') {
        let lastErr = null;
        const backoffs = [600, 1500];
        const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const res = await f('https://loomyad.xunfei.cn/api/v1/version/latest', {
                    headers: { Accept: 'application/json', 'User-Agent': ua, Connection: 'close' },
                    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(12_000) : undefined,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                const v = sanitizeVersion(data?.data?.version || data?.version);
                if (v) return v;
                throw new Error('empty_version');
            }
            catch (err) {
                lastErr = err;
                if (attempt < backoffs.length && !isTest) {
                    await new Promise((r) => setTimeout(r, backoffs[attempt]));
                }
            }
        }
        throw lastErr || new Error('loomy_probe_failed');
    }
    if (key === 'kimiCodeCli') {
        try {
            const res = await f('https://pypi.org/pypi/kimi-cli/json', { headers: { Accept: 'application/json', 'User-Agent': ua } });
            if (res.ok) {
                const data = await res.json();
                const v = sanitizeVersion(data?.info?.version);
                if (v) return v;
            }
        }
        catch {
            // Fall back to Mainland China PyPI mirror
        }
        const mirrorRes = await f('https://mirrors.aliyun.com/pypi/simple/kimi-cli/', { headers: { Accept: 'text/html,*/*', 'User-Agent': ua } });
        if (!mirrorRes.ok) throw new Error(`HTTP ${mirrorRes.status}`);
        const html = await mirrorRes.text();
        let best = null;
        for (const m of html.matchAll(/kimi[_-]cli-(\d+\.\d+\.\d+)(?:\.tar\.gz|-py3)/gi)) {
            const v = sanitizeVersion(m[1]);
            if (v && (!best || compareSemver(v, best) > 0)) best = v;
        }
        if (best) return best;
        throw new Error('kimi_cli_mirror_parse_failed');
    }
    if (key === 'openaiJs') {
        for (const rUrl of [
            'https://registry.npmmirror.com/openai/latest',
            'https://registry.npmjs.org/openai/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('openai_js_registry_unreachable');
    }
    if (key === 'aiSdkUtils') {
        for (const rUrl of [
            'https://registry.npmmirror.com/@ai-sdk/provider-utils/latest',
            'https://registry.npmjs.org/@ai-sdk/provider-utils/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('ai_sdk_utils_registry_unreachable');
    }
    if (key === 'githubCopilot' || key === 'cline') {
        const extId = key === 'githubCopilot' ? 'GitHub.copilot-chat' : 'saoudrizwan.claude-dev';
        const res = await f('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json;api-version=3.0-preview.1',
                'User-Agent': ua,
            },
            body: JSON.stringify({
                filters: [{ criteria: [{ filterType: 7, value: extId }], pageNumber: 1, pageSize: 1 }],
                assetTypes: [],
                flags: 514,
            }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return sanitizeVersion(data?.results?.[0]?.extensions?.[0]?.versions?.[0]?.version);
    }
    if (key === 'factory') {
        for (const rUrl of [
            'https://registry.npmmirror.com/droid/latest',
            'https://registry.npmjs.org/droid/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('factory_registry_unreachable');
    }
    if (key === 'opendesign') {
        for (const rUrl of [
            'https://registry.npmmirror.com/opencode-opendesign-auth/latest',
            'https://registry.npmjs.org/opencode-opendesign-auth/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('opendesign_registry_unreachable');
    }
    if (key === 'muse') {
        try {
            const res = await f('https://api.meta.ai/muse-code/channels/muse-stable', {
                headers: { Accept: 'application/json', 'User-Agent': 'muse-code/launcher-4' },
            });
            if (res.ok) {
                const data = await res.json();
                const raw = String(data?.version || '').trim();
                const m = /^(\d+\.\d+\.\d+)/.exec(raw);
                const v = sanitizeVersion(m?.[1] || raw);
                if (v) return v;
            }
        } catch {}
        for (const rUrl of [
            'https://registry.npmmirror.com/@muse-code/sdk/latest',
            'https://registry.npmjs.org/@muse-code/sdk/latest',
        ]) {
            try {
                const res = await f(rUrl, { headers: { Accept: 'application/json', 'User-Agent': ua } });
                if (res.ok) {
                    const data = await res.json();
                    const v = sanitizeVersion(data?.version);
                    if (v) return v;
                }
            } catch {}
        }
        throw new Error('muse_version_unreachable');
    }
    return null;
}

export async function refreshAllClientVersions(opts = {}) {
    const now = Date.now();
    if (!opts.fetcher && isTestEnv()) {
        return { skipped: 'test_env', ...getClientVersionSnapshot() };
    }
    if (!opts.force && lastFullSyncAt > 0 && now - lastFullSyncAt < DEFAULT_REFRESH_TTL_MS) {
        return { skipped: 'fresh', ...getClientVersionSnapshot() };
    }
    if (syncInFlight) {
        return syncInFlight;
    }
    const requestedKeys = Array.isArray(opts.keys) && opts.keys.length > 0
        ? opts.keys.filter((k) => Object.prototype.hasOwnProperty.call(CLIENT_VERSION_DEFAULTS, k))
        : Object.keys(CLIENT_VERSION_DEFAULTS);
    const skippedKeys = requestedKeys.filter((k) => !isProbeSupportedClient(k));
    const keys = requestedKeys.filter((k) => isProbeSupportedClient(k));
    syncInFlight = (async () => {
        const results = {};
        let updatedCount = 0;
        let okCount = 0;
        let failCount = 0;
        for (const key of skippedKeys) {
            // No public upstream version source (manual-only binary): skip quietly, never mark as a probe failure.
            results[key] = { ok: true, skipped: 'no_probe_source', active: getDynamicClientVersion(key), changed: false };
        }
        await Promise.allSettled(keys.map(async (key) => {
            try {
                const ver = await probeVersion(key, opts.fetcher);
                if (!ver) {
                    throw new Error('empty_or_invalid_version');
                }
                if (opts.apply === false || opts.reviewFor?.(key)) {
                    // Detect-only mode: record the discovered version without mutating the runtime registry.
                    const cur = getDynamicClientVersion(key);
                    const pending = compareSemver(ver, cur) > 0;
                    okCount++;
                    if (pending) updatedCount++;
                    results[key] = { ok: true, discovered: ver, active: cur, changed: false, pending };
                }
                else {
                    const applied = setDynamicClientVersion(key, ver);
                    okCount++;
                    if (applied.changed) updatedCount++;
                    results[key] = { ok: true, discovered: ver, active: getDynamicClientVersion(key), changed: Boolean(applied.changed) };
                }
            }
            catch (err) {
                failCount++;
                const prev = runtimeState.get(key);
                runtimeState.set(key, {
                    version: prev?.version || CLIENT_VERSION_DEFAULTS[key].version,
                    checkedAt: Date.now(),
                    updatedAt: prev?.updatedAt || null,
                    ok: false,
                    error: err?.message || String(err),
                });
                results[key] = { ok: false, active: getDynamicClientVersion(key), error: err?.message || String(err) };
            }
        }));
        lastFullSyncAt = Date.now();
        return {
            ok: true,
            checkedCount: keys.length,
            okCount,
            failCount,
            skippedCount: skippedKeys.length,
            skippedKeys,
            updatedCount,
            results,
            ...getClientVersionSnapshot(),
        };
    })().finally(() => {
        syncInFlight = null;
    });
    return syncInFlight;
}
