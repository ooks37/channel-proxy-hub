// Built-in client disguise audit & official artifact resolver for channel-proxy-hub.
// Ported from /www/dd-disguise-watch (audit.mjs + download.mjs) as an optional, zero-dependency module.
// Compares live channel disguise constants / UAs against the active client version snapshot,
// scans stale old-version residue, and resolves official installer URLs for new versions.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CLIENT_VERSION_DEFAULTS, compareSemver, getDynamicClientVersion } from './version-sync.js';
import { assertSafeOutboundUrl, assertSafeResolvedHost } from '../egress/ssrf-guard.js';

const FETCH_TIMEOUT_MS = 20_000;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap
const ARTIFACT_MAX_REDIRECTS = 5;
const ARTIFACT_IDLE_TIMEOUT_MS = 60_000; // abort when no body bytes arrive for 60s
const ARTIFACT_TOTAL_TIMEOUT_MS = 30 * 60_000; // hard cap for one artifact download
const ARTIFACT_DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024; // keep >= 2 GiB free for SQLite/WAL/logs
const ARTIFACT_UNKNOWN_SIZE_ESTIMATE = 600 * 1024 * 1024; // assumed size when no Content-Length
const ARTIFACT_DOWNLOADS_IN_FLIGHT = new Set();

/** Probe/download UA follows the runtime (hot-deployed) Chrome disguise version instead of a frozen literal. */
function getProbeUa() {
    const v = getDynamicClientVersion('chrome', CLIENT_VERSION_DEFAULTS.chrome?.version) || '159.0.8154.112';
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
}

function fetchWithTimeout(url, init = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(init.timeoutMs) || FETCH_TIMEOUT_MS);
    const { timeoutMs: _ignore, ...rest } = init;
    return fetch(url, { ...rest, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

async function assertSafeArtifactUrl(rawUrl) {
    const parsed = new URL(String(rawUrl || '').trim());
    assertSafeOutboundUrl(parsed);
    await assertSafeResolvedHost(parsed.hostname);
    return parsed.toString();
}

export const CONSTANT_SPECS = [
    { name: 'WB_CN_IDE_VERSION', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyCn' },
    { name: 'WB_INTL_IDE_VERSION', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyIntl' },
    { name: 'AUTOCLAW_CN_VERSION', file: 'src/channels/autoclaw-shared/core.js', key: 'autoclawCn' },
    { name: 'AUTOCLAW_INTL_VERSION', file: 'src/channels/autoclaw-shared/core.js', key: 'autoclawIntl' },
    { name: 'QODER_COSY_VERSION_CN', file: 'src/channels/qoder-shared/core.js', key: 'qoder' },
    { name: 'QODER_COSY_VERSION_INTL', file: 'src/channels/qoder-shared/core.js', key: 'qoder' },
    { name: 'RACCOON_CLIENT_VERSION', file: 'src/channels/raccoon/index.js', key: 'raccoon' },
    { name: 'OPENCODE_V1_CLIENT_VERSION', file: 'src/channels/opencode/index.js', key: 'opencode' },
    { name: 'ZCODE_APP_VERSION', file: 'src/channels/zcode-shared/disguise.js', key: 'zcode' },
    { name: 'DOUBAO_DEFAULT_PC_VERSION', file: 'src/channels/doubao-shared/index.js', key: 'doubao' },
    { name: 'CODEARTS_PLUGIN_VERSION', file: 'src/channels/codearts/index.js', key: 'codearts' },
    { name: 'KIRO_IDE_VERSION', file: 'src/channels/kiro/index.js', key: 'kiro' },
    { name: 'TRAE_IDE_VERSION', file: 'src/channels/trae/index.js', key: 'trae' },
    { name: 'LOOMY_APP_VERSION', file: 'src/channels/loomy/index.js', key: 'loomy' },
    { name: 'KIMI_CODE_CLI_VERSION', file: 'src/channels/kimi-work/index.js', key: 'kimiCodeCli' },
    { name: 'MODELSCOPE_OPENAI_JS_VERSION', file: 'src/channels/modelscope-shared/core.js', key: 'openaiJs' },
    { name: 'OPENCODE_AI_SDK_UTILS_VERSION', file: 'src/channels/opencode/index.js', key: 'aiSdkUtils' },
    { name: 'COPILOT_DEFAULT_CHAT_VERSION', file: 'src/channels/github-copilot/index.js', key: 'githubCopilot' },
    { name: 'CLINE_DEFAULT_VERSION', file: 'src/channels/cline/index.js', key: 'cline' },
    { name: 'FACTORY_DEFAULT_VERSION', file: 'src/channels/factory/index.js', key: 'factory' },
    { name: 'OPENDESIGN_CLI_VERSION', file: 'src/channels/opendesign/index.js', key: 'opendesign' },
    { name: 'MUSE_DEFAULT_VERSION', file: 'src/channels/muse/index.js', key: 'muse' },
];

export const FALLBACK_SPECS = [
    { name: 'phanthyWork fallback', key: 'phanthyWork', file: 'src/channels/phanthy-work/crypto.js', pattern: /getDynamicClientVersion\(\s*['"]phanthyWork['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'phanthyLauncher fallback', key: 'phanthyLauncher', file: 'src/channels/phanthy-work/crypto.js', pattern: /getDynamicClientVersion\(\s*['"]phanthyLauncher['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'CHROME_DISGUISE_FULL', key: 'chrome', file: 'src/core/auth/remote-browser-session.js', pattern: /CHROME_DISGUISE_FULL\s*=\s*['"]([0-9.]+)['"]/ },
    { name: 'CHROME_DISGUISE_MAJOR', key: 'chrome', file: 'src/core/auth/remote-browser-session.js', pattern: /CHROME_DISGUISE_MAJOR\s*=\s*['"]([0-9]+)['"]/ },
    { name: 'codex fallback', key: 'codex', file: 'src/channels/codex/auth.js', pattern: /getDynamicClientVersion\(\s*['"]codex['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'antigravity fallback', key: 'antigravity', file: 'src/channels/cloudcode-shared/core.js', pattern: /getDynamicClientVersion\(\s*['"]antigravity['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'geminiCli fallback', key: 'geminiCli', file: 'src/channels/cloudcode-shared/core.js', pattern: /getDynamicClientVersion\(\s*['"]geminiCli['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
];

export const UA_SPECS = [
    { name: 'WB_CN_CHAT_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyCn', prefix: 'WorkBuddy/', edition: 'cn' },
    { name: 'WB_INTL_CHAT_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyIntl', prefix: 'WorkBuddy/', edition: 'intl' },
    { name: 'MODELSCOPE_WEB_UA', file: 'src/channels/modelscope-shared/core.js', key: 'chrome', prefix: 'Chrome/' },
    { name: 'WB_WEB_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'chrome', prefix: 'Chrome/' },
    { name: 'TRAE_CLIENT_UA', file: 'src/channels/trae/index.js', key: 'trae', prefix: 'Trae/' },
    { name: 'MODELSCOPE_SDK_UA', file: 'src/channels/modelscope-shared/core.js', key: 'openaiJs', prefix: 'OpenAI/JS ' },
];

function readText(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    }
    catch {
        return null;
    }
}

function extractConst(text, name) {
    if (!text) return null;
    const re = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*[^;\\n]*?['"]([0-9][^'"]*)['"]`);
    const m = re.exec(text);
    return m ? m[1] : null;
}

/** Read baked-in CLIENT_VERSION_DEFAULTS from a hub source tree. */
export function readHubDefaults(hubDir) {
    const fp = path.join(hubDir, 'src/core/disguise/version-sync.js');
    const text = readText(fp);
    if (!text) return { error: `cannot read ${fp}` };
    const start = text.indexOf('CLIENT_VERSION_DEFAULTS');
    const block = text.slice(start, text.indexOf('});', start) + 3);
    const out = {};
    const re = /(\w+)\s*:\s*\{\s*version:\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(block))) out[m[1]] = m[2];
    return out;
}

/** Read channel disguise constants from hub source tree. */
export function readHubConstants(hubDir, activeVersions = {}) {
    const out = {};
    for (const spec of CONSTANT_SPECS) {
        const text = readText(path.join(hubDir, spec.file));
        out[spec.name] = text ? extractConst(text, spec.name) : null;
    }
    for (const spec of FALLBACK_SPECS) {
        const text = readText(path.join(hubDir, spec.file));
        const m = text ? spec.pattern.exec(text) : null;
        out[`fallback:${spec.name}`] = m ? m[1] : null;
    }
    for (const spec of UA_SPECS) {
        const text = readText(path.join(hubDir, spec.file));
        // Compare source UA literals against the baked module baseline (hot runtime overrides are tracked separately).
        const v = CLIENT_VERSION_DEFAULTS[spec.key]?.version || '';
        const needle = spec.prefix === 'WorkBuddy/' && spec.edition === 'intl'
            ? `WorkBuddy/${v} workbuddy-ai/${v}`
            : `${spec.prefix}${v}`;
        out[`UA:${spec.name}`] = {
            present: text !== null,
            contains: needle,
            ok: text !== null && text.includes(needle),
        };
    }
    return out;
}

/** Scan for previous-version literals left in the matching channel files. */
export function scanStaleVersions(hubDir, previousVersions = {}) {
    const hits = [];
    const srcRoot = path.join(hubDir, 'src');
    const files = [];
    (function walk(dir) {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.js')) files.push(p);
        }
    })(srcRoot);
    const hintFor = (key) => String(key).toLowerCase().replace(/sdk$/, '').replace(/\d+$/, '');
    for (const [key, needle] of Object.entries(previousVersions)) {
        if (!needle) continue;
        const hint = hintFor(key);
        for (const f of files) {
            const rel = path.relative(hubDir, f).split(path.sep).join('/').toLowerCase();
            if (hint && !rel.includes(hint)) continue;
            const lines = (readText(f) || '').split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!line.includes(needle)) continue;
                const trimmed = line.trim();
                if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
                hits.push({ key, version: needle, file: path.relative(hubDir, f).split(path.sep).join('/'), line: i + 1, text: trimmed.slice(0, 240) });
            }
        }
    }
    return hits;
}

/**
 * Run full request-disguise audit against the hub source tree.
 * @param {object} opts { hubDir, snapshot, previousVersions }
 */
export function runDisguiseAudit(opts = {}) {
    const hubDir = opts.hubDir || process.cwd();
    const snapshot = opts.snapshot || { clients: {} };
    const activeVersions = {};
    for (const [key, info] of Object.entries(snapshot.clients || {})) {
        activeVersions[key] = info.activeVersion || info.defaultVersion;
    }
    const defaults = readHubDefaults(hubDir);
    const constants = readHubConstants(hubDir, activeVersions);
    const findings = [];

    const versionRows = [];
    for (const [key, def] of Object.entries(CLIENT_VERSION_DEFAULTS)) {
        const active = activeVersions[key] || def.version;
        const baked = defaults[key] ?? null;
        const ok = baked === def.version;
        const upgraded = compareSemver(active, def.version) > 0;
        versionRows.push({ key, label: def.label, baked, defaultVersion: def.version, activeVersion: active, upgraded, ok });
        if (!ok) findings.push({ level: 'FAIL', area: 'version-sync', message: `${key}: CLIENT_VERSION_DEFAULTS ${baked} != module default ${def.version}` });
    }
    if (defaults.error) findings.push({ level: 'FAIL', area: 'version-sync', message: defaults.error });

    // Source constants are validated against the baked baseline. Runtime hot overrides
    // (applied via deploy / protocol-sync) are surfaced as info in versionRows.upgraded instead of noisy WARNs.
    const constantRows = [];
    for (const spec of CONSTANT_SPECS) {
        const val = constants[spec.name];
        const expect = CLIENT_VERSION_DEFAULTS[spec.key]?.version || null;
        const ok = val === expect;
        constantRows.push({ name: spec.name, file: spec.file, value: val, expect, ok });
        if (val === null) findings.push({ level: 'WARN', area: 'constant', message: `${spec.name} not found in ${spec.file}` });
        else if (!ok) findings.push({ level: 'WARN', area: 'constant', message: `${spec.name}=${val} != baked ${expect} (source constant needs sync)` });
    }
    for (const spec of FALLBACK_SPECS) {
        const val = constants[`fallback:${spec.name}`];
        const expect = CLIENT_VERSION_DEFAULTS[spec.key]?.version || null;
        const ok = spec.key === 'chrome' && spec.name === 'CHROME_DISGUISE_MAJOR'
            ? Boolean(val && (expect || '').startsWith(val))
            : val === expect;
        constantRows.push({ name: spec.name, file: spec.file, value: val, expect, ok: Boolean(ok) });
        if (!ok) findings.push({ level: 'WARN', area: 'constant', message: `${spec.name}=${val} expected~${expect}` });
    }
    for (const spec of UA_SPECS) {
        const info = constants[`UA:${spec.name}`] || {};
        constantRows.push({ name: `UA:${spec.name}`, file: spec.file, value: info.ok ? `contains ${info.contains}` : `MISSING (${info.contains || 'n/a'})`, expect: spec.key, ok: Boolean(info.ok) });
        if (!info.ok) findings.push({ level: 'WARN', area: 'ua', message: `${spec.name} missing "${info.contains}"` });
    }

    // Only scan stale residue for clients whose baked baseline has already advanced past the recorded previous version.
    const staleCandidates = {};
    for (const [key, prev] of Object.entries(opts.previousVersions || {})) {
        const baked = CLIENT_VERSION_DEFAULTS[key]?.version || '';
        if (prev && prev !== baked) staleCandidates[key] = prev;
    }
    const stale = scanStaleVersions(hubDir, staleCandidates);
    for (const h of stale) {
        findings.push({ level: 'WARN', area: 'stale', message: `old ${h.key} version ${h.version} still in ${h.file}:${h.line} — ${h.text}` });
    }

    const passCount = versionRows.filter((r) => r.ok).length + constantRows.filter((r) => r.ok).length;
    const failCount = findings.filter((f) => f.level === 'FAIL').length;
    const warnCount = findings.filter((f) => f.level === 'WARN').length;
    const upgradedRows = versionRows.filter((r) => r.upgraded);
    return {
        generatedAt: new Date().toISOString(),
        hubDir,
        versionRows,
        constantRows,
        stale,
        findings,
        upgradedCount: upgradedRows.length,
        summary: { pass: passCount, fail: failCount, warn: warnCount, upgraded: upgradedRows.length },
    };
}

async function fetchJson(url, init = {}) {
    const res = await fetchWithTimeout(url, { ...init, headers: { Accept: 'application/json', 'User-Agent': getProbeUa(), ...(init.headers || {}) } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

async function fetchText(url, init = {}) {
    const res = await fetchWithTimeout(url, { ...init, headers: { 'User-Agent': getProbeUa(), ...(init.headers || {}) } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}

function validArtifactVersion(raw) {
    const v = String(raw || '').trim();
    if (!/^[0-9A-Za-z._-]{1,48}$/.test(v) || v.includes('..')) return '';
    return v;
}

export const VERSION_ONLY_CLIENT_KEYS = Object.freeze(['doubao']);

/** Resolve the official download URL for one client key + version (best effort). */
export async function resolveArtifactUrl(key, version) {
    try {
        switch (key) {
            case 'workbuddyCn':
            case 'workbuddyIntl': {
                const host = key === 'workbuddyIntl' ? 'https://www.workbuddy.ai' : 'https://www.workbuddy.cn';
                const d = await fetchJson(`${host}/v2/update?platform=workbuddy-win32-x64-user`);
                if (d?.url) return { url: d.url, size: d.size || undefined };
                return { skipped: 'no url field in update JSON' };
            }
            case 'autoclawCn':
            case 'autoclawIntl': {
                const base = key === 'autoclawIntl'
                    ? 'https://autoglm-public-oss.z.ai/zwork/updates/production/official/win32-x64/'
                    : 'https://autoglm.aminer.cn/zwork/updates/production/official/win32-x64/';
                const txt = await fetchText(base + 'latest.yml', { headers: { Accept: 'text/yaml,text/plain,*/*' } });
                const m = /url:\s*([^\s]+)\s*$/m.exec(txt);
                if (m?.[1]) return { url: new URL(m[1], base).toString() };
                return { skipped: 'no url in latest.yml' };
            }
            case 'raccoon': {
                const res = await fetchWithTimeout('https://www.xiaohuanxiong.com/download/catalog?platform=windows-x64', { redirect: 'manual', headers: { 'User-Agent': getProbeUa() } });
                if (res.status >= 300 && res.status < 400 && res.headers.get('location')) return { url: res.headers.get('location') };
                return { skipped: `catalog HTTP ${res.status}` };
            }
            case 'codearts':
                return { url: `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/HuaweiCloud/vsextensions/vscode-codebot/${version}/vspackage` };
            case 'modelscopeSdk': {
                try {
                    const d = await fetchJson('https://pypi.org/pypi/modelscope/json');
                    const u = (d?.urls || []).find((x) => /\.tar\.gz$/.test(x.filename || ''))?.url || d?.urls?.[0]?.url;
                    if (u) return { url: u };
                }
                catch { /* fallback to Aliyun mirror */ }
                const html = await fetchText('https://mirrors.aliyun.com/pypi/simple/modelscope/', { headers: { Accept: 'text/html,*/*' } });
                const safeVer = validArtifactVersion(version);
                let bestUrl = null;
                for (const m of html.matchAll(/href=["']([^"']*modelscope-([0-9.]+)(?:\.tar\.gz|-py3[^"']*\.whl))(?:#[^"']*)?["']/gi)) {
                    if (safeVer && m[2] === safeVer) {
                        bestUrl = new URL(m[1], 'https://mirrors.aliyun.com/pypi/simple/modelscope/').toString();
                        if (m[1].endsWith('.tar.gz')) break;
                    }
                    else if (!bestUrl) {
                        bestUrl = new URL(m[1], 'https://mirrors.aliyun.com/pypi/simple/modelscope/').toString();
                    }
                }
                return bestUrl ? { url: bestUrl } : { skipped: 'no sdist url in pypi metadata' };
            }
            case 'qoder': {
                const safeVer = validArtifactVersion(version);
                const candidates = [];
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    if (safeVer) candidates.push(`${reg}/@qoder-ai/qodercli/${safeVer}`);
                    candidates.push(`${reg}/@qoder-ai/qodercli/latest`);
                }
                for (const u of candidates) {
                    try {
                        const d = await fetchJson(u);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    }
                    catch { /* try next registry */ }
                }
                return { skipped: 'no dist.tarball for @qoder-ai/qodercli' };
            }
            case 'opencode': {
                const d = await fetchJson(`https://api.github.com/repos/anomalyco/opencode/releases/tags/v${version}`);
                const assets = Array.isArray(d?.assets) ? d.assets : [];
                const pick = assets.find((a) => /linux[-_.]?(?:x64|amd64).*(?:.tar.gz|.tgz|.zip)$/i.test(a?.name || '') && !/musl|baseline/i.test(a?.name || ''))
                    || assets.find((a) => /linux[-_.]?(?:x64|amd64).*(?:.tar.gz|.tgz|.zip)$/i.test(a?.name || ''))
                    || assets.find((a) => /(?:.tar.gz|.tgz|.zip)$/i.test(a?.name || '') && !/.sha256|.sig|.asc$/i.test(a?.name || ''))
                    || assets[0];
                return pick?.browser_download_url ? { url: pick.browser_download_url, size: pick.size } : { skipped: 'no release assets for tag' };
            }
            case 'zcode': {
                const txt = await fetchText('https://zcode.z.ai/api/v1/releases/electron/manifest?platform=windows-x86_64&channel=1', {
                    headers: { Accept: 'text/yaml,text/plain,*/*', 'X-Platform': 'windows-x86_64', 'X-Release-Channel': 'stable' },
                });
                const m = /^path:\s*(\S+)/m.exec(txt);
                return m?.[1] ? { url: m[1] } : { skipped: 'no path in manifest' };
            }
            case 'doubao':
                return { skipped: 'no public installer URL (version only via _ROUTER_DATA pc_version)' };
            case 'phanthyWork': {
                const d = await fetchJson('https://agi-phanthy-dev-1252788780.cos.ap-beijing.myqcloud.com/releases/work/updater-v3/windows-x86_64.json');
                return d?.url ? { url: d.url } : { skipped: 'no url field' };
            }
            case 'phanthyLauncher': {
                const safeVer = validArtifactVersion(version);
                const candidates = [];
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    if (safeVer) candidates.push(`${reg}/phanthy-code-launcher/${safeVer}`);
                    candidates.push(`${reg}/phanthy-code-launcher/latest`);
                }
                for (const u of candidates) {
                    try {
                        const d = await fetchJson(u);
                        if (d?.dist?.tarball) return { url: d.dist.tarball };
                    }
                    catch { /* try next registry */ }
                }
                return { skipped: 'no dist.tarball for phanthy-code-launcher' };
            }
            case 'chrome':
                return { url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip` };
            case 'codex': {
                // Platform binary is published as the prerelease package `@openai/codex@<v>-linux-x64`;
                // the main package tarball only holds the JS wrapper. Prefer npmmirror, fallback npmjs.
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    try {
                        const d = await fetchJson(`${reg}/@openai/codex/${safeVer}-linux-x64`);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for codex platform package' };
            }
            case 'gemini':
                return { skipped: 'no public distribution URL (Gemini Web uses live browser session)' };
            case 'geminiCli': {
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    try {
                        const d = await fetchJson(`${reg}/@google/gemini-cli/${safeVer}`);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for gemini-cli package' };
            }
            case 'kiro': {
                // Prefer official Linux .tar.gz or macOS .zip archive over Windows Inno Setup .exe so
                // native tar/unzip extracts resources/app cleanly without Windows installer unpack limits.
                const sources = [
                    { url: 'https://prod.download.desktop.kiro.dev/stable/metadata-linux-x64-stable.json', extRe: /\.tar\.gz$|\.tgz$/i },
                    { url: 'https://prod.download.desktop.kiro.dev/stable/metadata-darwin-arm64-stable.json', extRe: /\.zip$/i },
                    { url: 'https://prod.download.desktop.kiro.dev/stable/metadata-win32-x64-user-stable.json', extRe: /\.exe$|\.zip$/i },
                ];
                for (const src of sources) {
                    try {
                        const d = await fetchJson(src.url);
                        const rels = Array.isArray(d?.releases) ? d.releases : [];
                        const match = rels.find((r) => src.extRe.test(String(r?.updateTo?.url || '')))
                            || rels.find((r) => !/\.(?:pem|bin|sig|asc|sha256)$/i.test(String(r?.updateTo?.url || '')));
                        const u = match?.updateTo?.url || (src.extRe.test(String(d?.url || '')) ? d.url : null);
                        if (u) return { url: u };
                    }
                    catch { /* try next platform */ }
                }
                return { skipped: 'no url in kiro metadata' };
            }
            case 'trae': {
                const d = await fetchJson('https://api.trae.ai/icube/api/v1/native/version/trae/latest?platform=win32&arch=x64');
                const manifest = d?.data?.manifest || {};
                const linuxVers = Array.isArray(manifest?.linux?.versions) ? manifest.linux.versions : [];
                const regionOrder = ['sg', 'va', 'cn', 'usttp'];
                const pickLinux = (arch) => {
                    const cands = linuxVers.filter((v) => v?.url && String(v.arch || '').toLowerCase() === arch);
                    if (!cands.length) return null;
                    const exact = version ? cands.filter((v) => String(v.version || '') === String(version)) : [];
                    const pool = exact.length ? exact : cands;
                    for (const reg of regionOrder) {
                        const hit = pool.find((v) => String(v.region || '').toLowerCase() === reg);
                        if (hit?.url) return hit.url;
                    }
                    return pool[0]?.url || null;
                };
                const linuxUrl = pickLinux('x64.tar.gz') || pickLinux('arm64.tar.gz');
                if (linuxUrl) return { url: linuxUrl };
                const u = manifest?.win32?.versions?.[0]?.url || manifest?.win32?.download?.[0]?.x64;
                return u ? { url: u } : { skipped: 'no url in trae manifest' };
            }
            case 'loomy': {
                const d = await fetchJson('https://loomyad.xunfei.cn/api/v1/version/latest');
                const u = d?.data?.downloadUrl || d?.data?.url || d?.data?.winUrl;
                return u ? { url: u } : { skipped: 'no public installer URL in loomy version JSON' };
            }
            case 'kimiCodeCli': {
                try {
                    const d = await fetchJson('https://pypi.org/pypi/kimi-cli/json');
                    const u = (d?.urls || []).find((x) => /\.tar\.gz$/.test(x.filename || ''))?.url || d?.urls?.[0]?.url;
                    if (u) return { url: u };
                }
                catch { /* fallback to Aliyun mirror */ }
                const html = await fetchText('https://mirrors.aliyun.com/pypi/simple/kimi-cli/', { headers: { Accept: 'text/html,*/*' } });
                let bestUrl = null;
                for (const m of html.matchAll(/href=["']([^"']*kimi[_-]cli-[0-9.]+(?:\.tar\.gz|-py3[^"']*\.whl))(?:#[^"']*)?["']/gi)) {
                    bestUrl = new URL(m[1], 'https://mirrors.aliyun.com/pypi/simple/kimi-cli/').toString();
                }
                return bestUrl ? { url: bestUrl } : { skipped: 'no sdist url in pypi metadata' };
            }
            case 'openaiJs': {
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    try {
                        const d = await fetchJson(`${reg}/openai/${safeVer}`);
                        if (d?.dist?.tarball) return { url: d.dist.tarball };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for openai package' };
            }
            case 'aiSdkUtils': {
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    try {
                        const d = await fetchJson(`${reg}/@ai-sdk/provider-utils/${safeVer}`);
                        if (d?.dist?.tarball) return { url: d.dist.tarball };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for @ai-sdk/provider-utils package' };
            }
            case 'githubCopilot': {
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                return { url: `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/GitHub/vsextensions/copilot-chat/${safeVer}/vspackage` };
            }
            case 'cline': {
                const safeVer = validArtifactVersion(version);
                if (!safeVer) return { skipped: 'invalid version' };
                return { url: `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/saoudrizwan/vsextensions/claude-dev/${safeVer}/vspackage` };
            }
            case 'factory': {
                const safeVer = validArtifactVersion(version);
                const candidates = [];
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    if (safeVer) candidates.push(`${reg}/droid/${safeVer}`);
                    candidates.push(`${reg}/droid/latest`);
                }
                for (const u of candidates) {
                    try {
                        const d = await fetchJson(u);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for droid package' };
            }
            case 'opendesign': {
                const safeVer = validArtifactVersion(version);
                const candidates = [];
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    if (safeVer) candidates.push(`${reg}/opencode-opendesign-auth/${safeVer}`);
                    candidates.push(`${reg}/opencode-opendesign-auth/latest`);
                }
                for (const u of candidates) {
                    try {
                        const d = await fetchJson(u);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for opencode-opendesign-auth package' };
            }
            case 'muse': {
                // @muse-code/sdk versions in lockstep with the Muse Code CLI binary (X.Y.Z matches X.Y.Z-R...)
                // and ships MSP schema fingerprint + protocol declarations (~358KB vs ~562MB raw binary).
                const baseVer = validArtifactVersion(String(version || '').split('-')[0]);
                const candidates = [];
                for (const reg of ['https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
                    if (baseVer) candidates.push(`${reg}/@muse-code/sdk/${baseVer}`);
                    candidates.push(`${reg}/@muse-code/sdk/latest`);
                }
                for (const u of candidates) {
                    try {
                        const d = await fetchJson(u);
                        if (d?.dist?.tarball) return { url: d.dist.tarball, ...(d.dist.integrity ? { integrity: d.dist.integrity } : {}) };
                    } catch {}
                }
                return { skipped: 'no dist.tarball for @muse-code/sdk package' };
            }
            case 'antigravity':
                return { skipped: 'no public distribution URL (agy manual binary)' };
            default:
                return { skipped: 'unknown client key' };
        }
    }
    catch (e) {
        return { skipped: `resolve error: ${e?.message || e}` };
    }
}

/** Download an artifact to <downloadsRoot>/<key>/<version>/<file> (skip if already present). */
export async function downloadArtifact(key, version, downloadsRoot) {
    const safeKey = String(key || '').trim();
    const safeVersion = String(version || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{1,48}$/.test(safeKey)) throw new Error('非法的客户端 key');
    if (!/^[0-9A-Za-z._-]{1,48}$/.test(safeVersion) || safeVersion.includes('..')) throw new Error('非法的版本号');
    const rootAbs = path.resolve(downloadsRoot);
    const resolved = await resolveArtifactUrl(safeKey, safeVersion);
    if (resolved.skipped || !resolved.url) {
        return { status: 'skipped', reason: resolved.skipped || 'no url' };
    }
    let safeUrl;
    try {
        safeUrl = await assertSafeArtifactUrl(resolved.url);
    }
    catch (err) {
        return { status: 'skipped', reason: `unsafe_url: ${err?.message || String(err)}` };
    }
    const dir = path.join(rootAbs, safeKey, safeVersion);
    let fileName = 'artifact.bin';
    try {
        fileName = decodeURIComponent(new URL(safeUrl).pathname.split('/').pop() || '') || `${safeKey}-${safeVersion}`;
    }
    catch {
        // keep fallback name
    }
    fileName = fileName.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 180) || 'artifact.bin';
    const file = path.resolve(dir, fileName);
    if (!file.startsWith(path.join(rootAbs, safeKey) + path.sep)) {
        throw new Error('安装包路径越界');
    }
    if (fs.existsSync(file)) {
        return { status: 'exists', url: safeUrl, file, size: fs.statSync(file).size };
    }
    // One in-flight download per target file (background auto-download + manual action may race on the same .part).
    if (ARTIFACT_DOWNLOADS_IN_FLIGHT.has(file)) {
        return { status: 'skipped', reason: 'download_in_progress' };
    }
    ARTIFACT_DOWNLOADS_IN_FLIGHT.add(file);
    const ctrl = new AbortController();
    let idleTimer = null;
    const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ctrl.abort(new Error('下载停滞超时')), ARTIFACT_IDLE_TIMEOUT_MS);
        idleTimer.unref?.();
    };
    const totalTimer = setTimeout(() => ctrl.abort(new Error('下载总时长超时')), ARTIFACT_TOTAL_TIMEOUT_MS);
    totalTimer.unref?.();
    const tmp = file + '.part';
    let out = null;
    try {
        armIdle();
        // Follow redirects manually so every hop is re-validated against the SSRF guard
        // (GitHub releases / VS Marketplace / npm tarballs all 30x to a CDN host).
        let currentUrl = safeUrl;
        let res = null;
        for (let hop = 0; hop <= ARTIFACT_MAX_REDIRECTS; hop++) {
            res = await fetch(currentUrl, { headers: { 'User-Agent': getProbeUa() }, redirect: 'manual', signal: ctrl.signal });
            if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
                try { await res.body?.cancel(); } catch { /* ignore */ }
                if (hop === ARTIFACT_MAX_REDIRECTS) throw new Error('重定向次数过多');
                currentUrl = await assertSafeArtifactUrl(new URL(res.headers.get('location'), currentUrl).toString());
                armIdle();
                continue;
            }
            break;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const declared = Number(res.headers.get('content-length')) || 0;
        if (declared > MAX_ARTIFACT_BYTES) throw new Error('安装包超过 1GiB 安全上限');
        fs.mkdirSync(dir, { recursive: true });
        assertDiskHeadroom(dir, declared);
        const hash = crypto.createHash('sha256');
        out = fs.createWriteStream(tmp);
        let size = 0;
        for await (const chunk of res.body) {
            armIdle();
            size += chunk.length;
            if (size > MAX_ARTIFACT_BYTES) {
                throw new Error('安装包超过 1GiB 安全上限');
            }
            hash.update(chunk);
            if (!out.write(chunk)) {
                await new Promise((resolve, reject) => {
                    const onDrain = () => { out.off('error', onErr); resolve(); };
                    const onErr = (e) => { out.off('drain', onDrain); reject(e); };
                    out.once('drain', onDrain);
                    out.once('error', onErr);
                });
            }
        }
        await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
        fs.renameSync(tmp, file);
        return { status: 'downloaded', url: currentUrl, file, size, sha256: hash.digest('hex') };
    }
    catch (err) {
        try { out?.destroy(); } catch { /* ignore */ }
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
    }
    finally {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        ARTIFACT_DOWNLOADS_IN_FLIGHT.delete(file);
    }
}

/** Refuse to start a download that would leave the volume with less than the reserve headroom. */
function assertDiskHeadroom(dir, declaredBytes) {
    if (typeof fs.statfsSync !== 'function') return;
    let st;
    try {
        st = fs.statfsSync(dir);
    }
    catch {
        return;
    }
    const free = Number(st.bavail) * Number(st.bsize);
    const need = (declaredBytes || ARTIFACT_UNKNOWN_SIZE_ESTIMATE) + ARTIFACT_DISK_RESERVE_BYTES;
    if (Number.isFinite(free) && free < need) {
        throw new Error(`磁盘剩余空间不足：可用 ${(free / 1073741824).toFixed(2)} GiB，需要至少 ${(need / 1073741824).toFixed(2)} GiB（含 ${(ARTIFACT_DISK_RESERVE_BYTES / 1073741824).toFixed(0)} GiB 保留），已跳过下载`);
    }
}

/**
 * Delete downloaded artifacts of `key` except the versions in `keepVersions`.
 * Only touches <downloadsRoot>/<key>/<version>/ directories; never follows symlinks.
 */
export function pruneArtifactDownloads(downloadsRoot, key, keepVersions = []) {
    const safeKey = String(key || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{1,48}$/.test(safeKey)) return { removed: [] };
    const keyDir = path.join(path.resolve(downloadsRoot), safeKey);
    const keep = new Set((keepVersions || []).map((v) => String(v)));
    const removed = [];
    let entries = [];
    try {
        entries = fs.readdirSync(keyDir, { withFileTypes: true });
    }
    catch {
        return { removed };
    }
    for (const ent of entries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (keep.has(ent.name)) continue;
        if (!/^[0-9A-Za-z._-]{1,48}$/.test(ent.name) || ent.name.includes('..')) continue;
        const target = path.join(keyDir, ent.name);
        const inFlight = Array.from(ARTIFACT_DOWNLOADS_IN_FLIGHT).some((f) => f.startsWith(target + path.sep));
        if (inFlight) continue;
        try {
            fs.rmSync(target, { recursive: true, force: true });
            removed.push(ent.name);
        }
        catch {
            // best-effort
        }
    }
    return { removed };
}
