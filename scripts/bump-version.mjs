#!/usr/bin/env node
/**
 * Unified SemVer release & asset cache-buster sync script.
 *
 * Usage:
 *   node scripts/bump-version.mjs --check       # verify version parity across packages & web bundles
 *   node scripts/bump-version.mjs 1.3.0         # set exact SemVer (X.Y.Z)
 *   node scripts/bump-version.mjs minor         # bump minor (e.g. 1.3.0 -> 1.4.0)
 *   node scripts/bump-version.mjs patch         # bump patch (e.g. 1.3.0 -> 1.3.1)
 *   node scripts/bump-version.mjs major         # bump major (e.g. 1.3.0 -> 2.0.0)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function readJson(relPath) {
    return JSON.parse(fs.readFileSync(path.join(rootDir, relPath), 'utf8'));
}

function writeJson(relPath, obj) {
    fs.writeFileSync(path.join(rootDir, relPath), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function computeTargetVersion(current, arg) {
    const m = SEMVER_RE.exec(String(current || '').trim());
    if (!m) throw new Error(`Invalid current version in package.json: ${current}`);
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    if (arg === 'major') return `${major + 1}.0.0`;
    if (arg === 'minor') return `${major}.${minor + 1}.0`;
    if (arg === 'patch') return `${major}.${minor}.${patch + 1}`;
    const cleaned = String(arg || '').trim().replace(/^v/i, '');
    if (!SEMVER_RE.test(cleaned)) {
        throw new Error(`Invalid target version "${arg}". Use major|minor|patch or X.Y.Z (e.g. 1.3.0).`);
    }
    return cleaned;
}

function replaceVersionInFile(relPath, replacers) {
    const full = path.join(rootDir, relPath);
    if (!fs.existsSync(full)) return false;
    let text = fs.readFileSync(full, 'utf8');
    const orig = text;
    for (const [re, replacement] of replacers) {
        text = text.replace(re, replacement);
    }
    if (text !== orig) {
        fs.writeFileSync(full, text, 'utf8');
        return true;
    }
    return false;
}

function overlayFiles() {
    return ['dist/web/assets', 'web/overlays'].flatMap(dir =>
        fs.readdirSync(path.join(rootDir, dir)).filter(f => /^cph-.*\.js$/.test(f)).map(f => `${dir}/${f}`));
}

function checkParity() {
    const pkg = readJson('package.json');
    const ver = String(pkg.version || '').trim();
    const errors = [];
    if (!SEMVER_RE.test(ver)) {
        errors.push(`package.json version "${ver}" is not valid SemVer (X.Y.Z)`);
    }
    const lockPath = path.join(rootDir, 'package-lock.json');
    if (fs.existsSync(lockPath)) {
        const lock = readJson('package-lock.json');
        if (lock.version !== ver) errors.push(`package-lock.json version (${lock.version}) !== ${ver}`);
        if (lock.packages?.['']?.version && lock.packages[''].version !== ver) {
            errors.push(`package-lock.json packages[""].version (${lock.packages[''].version}) !== ${ver}`);
        }
    }
    const webPkgPath = path.join(rootDir, 'web/package.json');
    if (fs.existsSync(webPkgPath)) {
        const webPkg = readJson('web/package.json');
        if (webPkg.version !== ver) errors.push(`web/package.json version (${webPkg.version}) !== ${ver}`);
    }
    const webLock = readJson('web/package-lock.json');
    if (webLock.version !== ver || webLock.packages[''].version !== ver) errors.push('web/package-lock.json version mismatch');
    const htmlPath = path.join(rootDir, 'dist/web/index.html');
    if (fs.existsSync(htmlPath)) {
        const html = fs.readFileSync(htmlPath, 'utf8');
        for (const m of html.matchAll(/\?v=([A-Za-z0-9_.-]+)/g)) {
            if (m[1] !== ver) errors.push(`dist/web/index.html has ?v=${m[1]} (expected ${ver})`);
        }
    }
    const mainJsPath = path.join(rootDir, 'dist/web/assets/index-BFEKiyvp.js');
    if (fs.existsSync(mainJsPath)) {
        const js = fs.readFileSync(mainJsPath, 'utf8');
        const bv = js.match(/__CPH_BUNDLE_VER__\s*=\s*"([^"]+)"/);
        if (!bv || bv[1] !== ver) {
            errors.push(`dist/web/assets/index-BFEKiyvp.js __CPH_BUNDLE_VER__=${bv?.[1] || 'missing'} (expected ${ver})`);
        }
        for (const m of js.matchAll(/cph-[a-z0-9-]+\.js\?v=([A-Za-z0-9_.-]+)/g)) {
            if (m[1] !== ver) errors.push(`dist/web/assets/index-BFEKiyvp.js imports ?v=${m[1]} (expected ${ver})`);
        }
    }
    for (const rel of overlayFiles()) {
        const full = path.join(rootDir, rel);
        if (!fs.existsSync(full)) continue;
        const js = fs.readFileSync(full, 'utf8');
        for (const m of js.matchAll(/cph-[a-z0-9-]+\.js\?v=([A-Za-z0-9_.-]+)/g)) {
            if (m[1] !== ver) errors.push(`${rel} imports ?v=${m[1]} (expected ${ver})`);
        }
    }
    if (errors.length > 0) {
        console.error('[version] Parity check failed:\n  - ' + errors.join('\n  - '));
        process.exit(1);
    }
    console.log(`[version] OK: v${ver} verified across packages and web bundles.`);
}

const arg = process.argv[2];
if (!arg || arg === '--help' || arg === '-h') {
    console.log('Usage: node scripts/bump-version.mjs [--check | major | minor | patch | X.Y.Z]');
    process.exit(arg ? 0 : 1);
}

if (arg === '--check') {
    checkParity();
    process.exit(0);
}

const pkg = readJson('package.json');
const prevVer = pkg.version;
const nextVer = computeTargetVersion(prevVer, arg);

// 1. package.json
pkg.version = nextVer;
writeJson('package.json', pkg);

// 2. package-lock.json
if (fs.existsSync(path.join(rootDir, 'package-lock.json'))) {
    const lock = readJson('package-lock.json');
    lock.version = nextVer;
    if (lock.packages?.['']) lock.packages[''].version = nextVer;
    writeJson('package-lock.json', lock);
}

// 3. web/package.json
if (fs.existsSync(path.join(rootDir, 'web/package.json'))) {
    const webPkg = readJson('web/package.json');
    webPkg.version = nextVer;
    writeJson('web/package.json', webPkg);
}

const webLock = readJson('web/package-lock.json');
webLock.version = webLock.packages[''].version = nextVer;
writeJson('web/package-lock.json', webLock);

// 4. Web HTML & JS bundle cache-busters + __CPH_BUNDLE_VER__
replaceVersionInFile('dist/web/index.html', [
    [/(\.(?:js|css))\?v=[A-Za-z0-9_.-]+/g, `$1?v=${nextVer}`],
]);

replaceVersionInFile('dist/web/assets/index-BFEKiyvp.js', [
    [/__CPH_BUNDLE_VER__\s*=\s*"[^"]+"/g, `__CPH_BUNDLE_VER__="${nextVer}"`],
    [/(cph-[a-z0-9-]+\.js)\?v=[A-Za-z0-9_.-]+/g, `$1?v=${nextVer}`],
]);

for (const rel of overlayFiles()) {
    replaceVersionInFile(rel, [
        [/(cph-[a-z0-9-]+\.js)\?v=[A-Za-z0-9_.-]+/g, `$1?v=${nextVer}`],
    ]);
}

console.log(`[version] Bumped v${prevVer} -> v${nextVer}`);
checkParity();
