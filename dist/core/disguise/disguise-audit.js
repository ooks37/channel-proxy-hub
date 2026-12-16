// Built-in client disguise audit & official artifact resolver for channel-proxy-hub.
// Ported from /www/dd-disguise-watch (audit.mjs + download.mjs) as an optional, zero-dependency module.
// Compares live channel disguise constants / UAs against the active client version snapshot,
// scans stale old-version residue, and resolves official installer URLs for new versions.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CLIENT_VERSION_DEFAULTS, compareSemver } from './version-sync.js';
import { assertSafeOutboundUrl, assertSafeResolvedHost } from '../egress/ssrf-guard.js';

const PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.59 Safari/537.36';
const FETCH_TIMEOUT_MS = 20_000;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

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
];

export const FALLBACK_SPECS = [
    { name: 'phanthyWork fallback', key: 'phanthyWork', file: 'src/channels/phanthy-work/crypto.js', pattern: /getDynamicClientVersion\(\s*['"]phanthyWork['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'phanthyLauncher fallback', key: 'phanthyLauncher', file: 'src/channels/phanthy-work/crypto.js', pattern: /getDynamicClientVersion\(\s*['"]phanthyLauncher['"]\s*,\s*['"]([0-9.]+)['"]\s*\)/ },
    { name: 'CHROME_DISGUISE_FULL', key: 'chrome', file: 'src/core/auth/remote-browser-session.js', pattern: /CHROME_DISGUISE_FULL\s*=\s*['"]([0-9.]+)['"]/ },
    { name: 'CHROME_DISGUISE_MAJOR', key: 'chrome', file: 'src/core/auth/remote-browser-session.js', pattern: /CHROME_DISGUISE_MAJOR\s*=\s*['"]([0-9]+)['"]/ },
];

export const UA_SPECS = [
    { name: 'WB_CN_CHAT_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyCn', prefix: 'WorkBuddy/', edition: 'cn' },
    { name: 'WB_INTL_CHAT_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'workbuddyIntl', prefix: 'WorkBuddy/', edition: 'intl' },
    { name: 'MODELSCOPE_WEB_UA', file: 'src/channels/modelscope-shared/core.js', key: 'chrome', prefix: 'Chrome/' },
    { name: 'WB_WEB_UA', file: 'src/channels/workbuddy-shared/disguise.js', key: 'chrome', prefix: 'Chrome/' },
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
    const re = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*(?:[^;\\n]*?\\|\\|\\s*)?['"]([^'"]+)['"]`);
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
    return {
        generatedAt: new Date().toISOString(),
        hubDir,
        versionRows,
        constantRows,
        stale,
        findings,
        summary: { pass: passCount, fail: failCount, warn: warnCount },
    };
}

async function fetchJson(url, init = {}) {
    const res = await fetchWithTimeout(url, { ...init, headers: { Accept: 'application/json', 'User-Agent': PROBE_UA, ...(init.headers || {}) } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

async function fetchText(url, init = {}) {
    const res = await fetchWithTimeout(url, { ...init, headers: { 'User-Agent': PROBE_UA, ...(init.headers || {}) } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}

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
                const res = await fetchWithTimeout('https://www.xiaohuanxiong.com/download/catalog?platform=windows-x64', { redirect: 'manual', headers: { 'User-Agent': PROBE_UA } });
                if (res.status >= 300 && res.status < 400 && res.headers.get('location')) return { url: res.headers.get('location') };
                return { skipped: `catalog HTTP ${res.status}` };
            }
            case 'codearts':
                return { url: `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/HuaweiCloud/vsextensions/vscode-codebot/${version}/vspackage` };
            case 'modelscopeSdk': {
                const d = await fetchJson('https://pypi.org/pypi/modelscope/json');
                const u = (d?.urls || []).find((x) => /\.tar\.gz$/.test(x.filename || ''))?.url || d?.urls?.[0]?.url;
                return u ? { url: u } : { skipped: 'no sdist url in pypi metadata' };
            }
            case 'qoder': {
                const d = await fetchJson('https://registry.npmmirror.com/@qoder-ai/qodercli/latest');
                return d?.dist?.tarball ? { url: d.dist.tarball } : { skipped: 'no dist.tarball' };
            }
            case 'opencode': {
                const d = await fetchJson(`https://api.github.com/repos/anomalyco/opencode/releases/tags/v${version}`);
                const asset = (d?.assets || [])[0];
                return asset?.browser_download_url ? { url: asset.browser_download_url, size: asset.size } : { skipped: 'no release assets for tag' };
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
                const d = await fetchJson('https://registry.npmmirror.com/phanthy-code-launcher/latest');
                return d?.dist?.tarball ? { url: d.dist.tarball } : { skipped: 'no dist.tarball' };
            }
            case 'chrome':
                return { url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip` };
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
    const res = await fetchWithTimeout(safeUrl, { headers: { 'User-Agent': PROBE_UA }, timeoutMs: 120_000, redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + '.part';
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmp);
    let size = 0;
    try {
        for await (const chunk of res.body) {
            size += chunk.length;
            if (size > MAX_ARTIFACT_BYTES) {
                throw new Error('安装包超过 1GiB 安全上限');
            }
            out.write(chunk);
            hash.update(chunk);
        }
        await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
        fs.renameSync(tmp, file);
    }
    catch (err) {
        try { out.destroy(); } catch { /* ignore */ }
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
    }
    return { status: 'downloaded', url: safeUrl, file, size, sha256: hash.digest('hex') };
}
