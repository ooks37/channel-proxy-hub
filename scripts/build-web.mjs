// Assemble the customized release shell, not the older Vue base preview.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = path.join(root, 'web');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const dest = path.join(root, 'dist/web');
fs.mkdirSync(path.dirname(dest), { recursive: true });
const stage = fs.mkdtempSync(path.join(root, 'dist/.console-'));
const next = path.join(stage, 'next');
const old = path.join(stage, 'old');
const assets = path.join(next, 'assets');
try {
    fs.cpSync(path.join(web, 'public'), next, { recursive: true });
    fs.cpSync(path.join(web, 'overlays'), assets, { recursive: true });
    for (const name of fs.readdirSync(path.join(web, 'release'))) {
        const text = fs.readFileSync(path.join(web, 'release', name), 'utf8');
        fs.writeFileSync(path.join(name === 'index.html' ? next : assets, name), text.replaceAll('__RELEASE_VERSION__', version));
    }
    const html = fs.readFileSync(path.join(next, 'index.html'), 'utf8');
    if (!html.includes('cph-boot.js?') || !html.includes('data-main=')) throw Error('Missing console entry point');
    const files = fs.readdirSync(assets);
    for (const name of ['index.html', ...files.filter(f => f.endsWith('.js'))]) {
        const file = path.join(name === 'index.html' ? next : assets, name);
        if (name.endsWith('.js')) execFileSync(process.execPath, ['--check', file]);
        const text = fs.readFileSync(file, 'utf8');
        for (const [, asset, v] of text.matchAll(/([\w-]+\.(?:js|css))\?v=([\w.-]+)/g)) {
            if (!files.includes(asset) || v !== version) throw Error(`${name}: missing or stale ${asset}?v=${v}`);
        }
    }
    if (process.argv.includes('--check')) {
        for (const file of ['index.html', ...files.map(f => `assets/${f}`)]) {
            if (!fs.readFileSync(path.join(next, file)).equals(fs.readFileSync(path.join(dest, file)))) {
                throw Error(`Console output differs: ${file}. Run npm run build:web`);
            }
        }
    } else {
        if (fs.existsSync(dest)) {
            const unknown = fs.readdirSync(dest, { recursive: true }).filter(f => !fs.existsSync(path.join(next, f)));
            if (unknown.length) throw Error(`Unmanaged output, refusing to remove: ${unknown.join(', ')}`);
            fs.renameSync(dest, old);
        }
        try { fs.renameSync(next, dest); }
        catch (err) {
            if (fs.existsSync(old)) fs.renameSync(old, dest);
            throw err;
        }
        fs.rmSync(old, { recursive: true, force: true });
    }
    console.log(`Console ${version}: ${files.length} assets validated`);
} finally {
    if (!fs.existsSync(old)) fs.rmSync(stage, { recursive: true, force: true });
}
