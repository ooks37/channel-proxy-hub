#!/usr/bin/env node
/**
 * Syncs & syntax-checks all backend ESM source files from src/ -> dist/
 * while preserving dist/web/ frontend assets intact.
 *
 * Usage:
 *   node scripts/build-server.mjs          # validate & build src/ -> dist/
 *   node scripts/build-server.mjs --check  # verify src/ and dist/ are 100% in sync (CI gate)
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const distDir = path.join(rootDir, 'dist');
const checkOnly = process.argv.includes('--check');

function walkJs(dir, relBase = '', skipTopDirs = new Set()) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!relBase && skipTopDirs.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            out.push(...walkJs(full, rel, skipTopDirs));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            out.push(rel);
        }
    }
    return out.sort();
}

const srcFiles = walkJs(srcDir);
if (srcFiles.length === 0) {
    console.error('[build-server] ERROR: src/ contains no .js source files.');
    process.exit(1);
}

// 1. Syntax-check every source module
for (const rel of srcFiles) {
    execFileSync(process.execPath, ['--check', path.join(srcDir, rel)], { stdio: 'pipe' });
}

if (checkOnly) {
    const distFiles = walkJs(distDir, '', new Set(['web']));
    const srcSet = new Set(srcFiles);
    const distSet = new Set(distFiles);
    const diffs = [];
    for (const rel of srcFiles) {
        if (!distSet.has(rel)) {
            diffs.push(`missing in dist/: ${rel}`);
            continue;
        }
        const a = fs.readFileSync(path.join(srcDir, rel), 'utf8');
        const b = fs.readFileSync(path.join(distDir, rel), 'utf8');
        if (a !== b) diffs.push(`out of sync: ${rel}`);
    }
    for (const rel of distFiles) {
        if (!srcSet.has(rel)) diffs.push(`extra in dist/: ${rel}`);
    }
    if (diffs.length > 0) {
        console.error('[build-server] src/ and dist/ are out of sync:\n  ' + diffs.join('\n  '));
        console.error('Run `npm run build:server` to sync.');
        process.exit(1);
    }
    // 2. Verify web/overlays/ <-> dist/web/assets/ parity when present
    const overlaysDir = path.join(rootDir, 'web', 'overlays');
    const webAssetsDir = path.join(distDir, 'web', 'assets');
    if (fs.existsSync(overlaysDir) && fs.existsSync(webAssetsDir)) {
        const overlayDiffs = [];
        const overlayFiles = fs.readdirSync(overlaysDir).filter((f) => f.endsWith('.js')).sort();
        const assetOverlayFiles = fs.readdirSync(webAssetsDir).filter((f) => /^cph-.*\.js$/.test(f)).sort();
        const oSet = new Set(overlayFiles);
        const aSet = new Set(assetOverlayFiles);
        for (const f of overlayFiles) {
            if (!aSet.has(f)) {
                overlayDiffs.push(`missing in dist/web/assets/: ${f}`);
                continue;
            }
            if (!fs.readFileSync(path.join(overlaysDir, f)).equals(fs.readFileSync(path.join(webAssetsDir, f)))) {
                overlayDiffs.push(`overlay out of sync: ${f}`);
            }
        }
        for (const f of assetOverlayFiles) {
            if (!oSet.has(f)) overlayDiffs.push(`missing in web/overlays/: ${f}`);
        }
        if (overlayDiffs.length > 0) {
            console.error('[build-server] web/overlays/ and dist/web/assets/ are out of sync:\n  ' + overlayDiffs.join('\n  '));
            process.exit(1);
        }
    }
    // 3. Verify package.json <-> web bundle SemVer parity when bump-version.mjs & dist/web/index.html exist
    const bumpScript = path.join(__dirname, 'bump-version.mjs');
    if (fs.existsSync(bumpScript) && fs.existsSync(path.join(distDir, 'web', 'index.html'))) {
        execFileSync(process.execPath, [bumpScript, '--check'], { stdio: 'inherit' });
    }
    const webBuild = path.join(rootDir, 'scripts/build-web.mjs');
    if (fs.existsSync(webBuild)) execFileSync(process.execPath, [webBuild, '--check'], { stdio: 'inherit' });
    console.log(`[build-server] OK: ${srcFiles.length} modules verified (syntax + src/dist parity).`);
    process.exit(0);
}

// 2. Sync src/ -> dist/ cleanly while preserving dist/web/
let written = 0;
for (const rel of srcFiles) {
    const srcPath = path.join(srcDir, rel);
    const dstPath = path.join(distDir, rel);
    const content = fs.readFileSync(srcPath);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    if (!fs.existsSync(dstPath) || !fs.readFileSync(dstPath).equals(content)) {
        fs.writeFileSync(dstPath, content);
        written++;
    }
}

// Remove orphaned backend .js files in dist/ that no longer exist in src/
const srcSet = new Set(srcFiles);
for (const rel of walkJs(distDir, '', new Set(['web']))) {
    if (!srcSet.has(rel)) {
        fs.unlinkSync(path.join(distDir, rel));
    }
}

console.log(`[build-server] Built ${srcFiles.length} backend modules (${written} updated) -> dist/`);
