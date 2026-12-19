// AI-powered Client Disguise Request Analyzer & Upgrade Planner.
// Unpacks a downloaded official client artifact (npm tarball, wheel/zip/vsix, or native binary),
// extracts real HTTP request signatures (User-Agent, X-* headers, API endpoints, version constants),
// compares them against this hub's existing channel disguise code & runtime protocol overrides,
// and uses the hub's active AI model to generate a structured, safe runtime override plan.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CLIENT_VERSION_DEFAULTS, getDynamicClientVersion } from './version-sync.js';
import { BUILTIN_CLIENT_CATALOG } from './protocol-sync-manager.js';

const MAX_SCAN_FILES = 350;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_STRINGS_BYTES = 600 * 1024 * 1024;
const NOISE_HOST_RE = /(?:github\.com|githubusercontent\.com|npmjs\.org|npmmirror\.com|w3\.org|json-schema\.org|opensource\.org|mozilla\.org|example\.com|localhost|127\.0\.0\.1|schema\.org|typescriptlang\.org|nodejs\.org|spdx\.org|creativecommons\.org|wikipedia\.org)/i;
const FORBIDDEN_HEADERS = new Set([
    'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-goog-api-key',
    'x-auth-token', 'x-access-token', 'x-session-token', 'x-protocol-sync-key',
    'chatgpt-account-id', 'cookie', 'set-cookie', 'host', 'origin', 'referer',
    'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect',
]);
const FORBIDDEN_PREFIXES = ['proxy-', 'x-forwarded-', 'x-real-', 'forwarded', 'via', 'cf-connecting-', 'cf-ray', 'x-original-', 'x-rewrite-'];

function isSafeOverrideHeader(name) {
    const clean = String(name || '').trim();
    if (!clean || !/^[A-Za-z0-9-]+$/.test(clean) || clean.length > 64) return false;
    const lower = clean.toLowerCase();
    if (lower === 'user-agent' || lower === 'content-type' || lower === 'accept' || lower === 'accept-encoding') return false;
    if (FORBIDDEN_HEADERS.has(lower)) return false;
    return !FORBIDDEN_PREFIXES.some((p) => lower === p || lower.startsWith(p));
}

function addUnique(set, value, max = 40) {
    if (set.size >= max) return;
    const clean = String(value || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 3 || clean.length > 260) return;
    set.add(clean);
}

function scanTextContent(text, out, fileLabel) {
    if (!text) return;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.length > 2000) continue;

        // 1. User-Agent patterns
        if (/user-agent|user_agent|useragent/i.test(line)) {
            const m = /['"`]([A-Za-z0-9_./+$;:()\- {}\[\]<>%]+)['"`]/g;
            let hit;
            while ((hit = m.exec(line)) !== null) {
                const v = hit[1];
                if (/\/[0-9${]|mozilla|chrome|electron|codex|opencode|gemini|qoder|workbuddy|autoclaw|raccoon|phanthy|zcode|modelscope/i.test(v)) {
                    addUnique(out.userAgents, v, 30);
                }
            }
            if (out.snippets.size < 20 && /[:=]\s*['"`]|User-Agent/i.test(line)) {
                addUnique(out.snippets, `${fileLabel}: ${line.trim().slice(0, 220)}`, 20);
            }
        }

        // 2. Custom headers (X-*, originator, openai-*, anthropic-*, client-version, etc.)
        const headerRe = /['"`]((?:x|X)-[A-Za-z0-9-]{2,48}|originator|openai-[a-z0-9-]+|anthropic-[a-z0-9-]+|client-version|app-version|sec-ch-ua(?:-[a-z-]+)?)['"`]\s*(?:[:,=]\s*(['"`][^'"`\r\n]{1,140}['"`]|[A-Za-z0-9_$.()+\- ]{1,80}))?/g;
        let hm;
        while ((hm = headerRe.exec(line)) !== null) {
            const hName = hm[1];
            const hVal = hm[2] ? hm[2].trim() : '';
            if (hName && !FORBIDDEN_HEADERS.has(hName.toLowerCase())) {
                addUnique(out.headers, hVal ? `${hName}: ${hVal}` : hName, 45);
                if (out.snippets.size < 20 && hVal) {
                    addUnique(out.snippets, `${fileLabel}: ${line.trim().slice(0, 220)}`, 20);
                }
            }
        }

        // 3. API endpoints
        if (line.includes('https://')) {
            const urlRe = /https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?/g;
            let um;
            while ((um = urlRe.exec(line)) !== null) {
                const u = um[0].replace(/[),.;'"`]+$/, '');
                if (NOISE_HOST_RE.test(u)) continue;
                if (/api|v1|v2|backend|chat|completions|responses|models|cloudcode|generativelanguage|openai|anthropic|z\.ai|workbuddy|qoder|opencode|aminer|xiaohuanxiong|phanthy|modelscope|doubao/i.test(u)) {
                    addUnique(out.endpoints, u.slice(0, 180), 35);
                }
            }
        }
    }
}

function scanBinaryStrings(binPath, out, fileLabel) {
    try {
        const st = fs.statSync(binPath);
        if (st.size === 0 || st.size > MAX_BINARY_STRINGS_BYTES) return;
        // Pass regex as argv $2 (POSIX ERE, no shell quoting pitfalls) so even 100KB minified JS lines
        // inside Bun/Electron/Rust binaries yield compact exact HTTP tokens without SIGPIPE throws.
        const pattern = '(codex_cli_rs/[0-9a-zA-Z._-]+|opencode/[0-9a-zA-Z._-]+|GeminiCLI/[0-9a-zA-Z._/-]+|WorkBuddy/[0-9a-zA-Z._-]+|Qoder/[0-9a-zA-Z._-]+|AutoClaw/[0-9a-zA-Z._-]+|x-(codex|goog|client|app|stainless|qoder|opencode|workbuddy|request)-[a-z0-9-]{2,32}|openai-beta|anthropic-version|anthropic-beta|originator|User-Agent[:= ]+[A-Za-z0-9_./+$;:() -]{4,80}|https://[a-z0-9.-]+\\.[a-z]{2,}/[A-Za-z0-9._~:/?#@!$&()*+,;=%-]{1,100})';
        const raw = execFileSync(
            'bash',
            [
                '-lc',
                'strings -n 8 "$1" | grep -oE -i -m 500 "$2" | sort -u | head -n 250 || true',
                '--',
                binPath,
                pattern,
            ],
            { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
        );
        for (const rawLine of raw.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.length > 260) continue;
            if (/^https:\/\//i.test(line)) {
                const u = line.split(/[\s'"`<>)]/)[0];
                if (u && !NOISE_HOST_RE.test(u) && /api|v1|v2|backend|chat|completions|responses|models|cloudcode|generativelanguage|openai|anthropic|opencode|qoder|workbuddy|autoclaw|z\.ai/i.test(u)) {
                    addUnique(out.endpoints, u.slice(0, 180), 35);
                }
            }
            else if (/(?:codex_cli_rs|opencode\/|GeminiCLI\/|WorkBuddy\/|Qoder\/|AutoClaw\/|User-Agent)/i.test(line)) {
                addUnique(out.userAgents, line.slice(0, 160), 30);
                addUnique(out.snippets, `${fileLabel}(bin): ${line.slice(0, 180)}`, 20);
            }
            else {
                const hm = line.match(/^((?:x|X)-[A-Za-z0-9-]{2,40}|originator|openai-beta|anthropic-version|anthropic-beta)$/);
                if (hm?.[1] && !FORBIDDEN_HEADERS.has(hm[1].toLowerCase())) {
                    addUnique(out.headers, hm[1], 45);
                }
            }
        }
    }
    catch {
        // best-effort binary string scan
    }
}

function walkFiles(dir, files = [], depth = 0) {
    if (depth > 8 || files.length >= MAX_SCAN_FILES) return files;
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return files;
    }
    for (const ent of entries) {
        if (files.length >= MAX_SCAN_FILES) break;
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name === '.git' || ent.name === '__pycache__' || ent.name === 'test' || ent.name === 'tests' || ent.name === 'docs') continue;
            walkFiles(full, files, depth + 1);
        }
        else if (ent.isFile()) {
            files.push(full);
        }
    }
    return files;
}

/**
 * Unpack and inspect a downloaded client artifact to extract HTTP request signatures.
 */
export function extractArtifactSignals(artifactFile, { key = '', version = '' } = {}) {
    const out = {
        userAgents: new Set(),
        headers: new Set(),
        endpoints: new Set(),
        snippets: new Set(),
    };
    const result = {
        available: false,
        file: artifactFile || null,
        fileType: 'none',
        fileSize: 0,
        scannedFiles: 0,
        packageMeta: null,
        userAgents: [],
        headers: [],
        endpoints: [],
        snippets: [],
    };
    if (!artifactFile || !fs.existsSync(artifactFile)) {
        return result;
    }
    const stat = fs.statSync(artifactFile);
    result.available = true;
    result.fileSize = stat.size;
    const lower = artifactFile.toLowerCase();
    let tmpDir = null;
    try {
        if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
            result.fileType = 'tar.gz';
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-disguise-'));
            execFileSync('tar', ['-xzf', artifactFile, '-C', tmpDir], { timeout: 25_000 });
        }
        else if (lower.endsWith('.zip') || lower.endsWith('.vsix') || lower.endsWith('.whl')) {
            result.fileType = path.extname(lower).slice(1);
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-disguise-'));
            execFileSync('unzip', ['-qo', artifactFile, '-d', tmpDir], { timeout: 25_000 });
        }
        else {
            result.fileType = path.extname(lower).slice(1) || 'binary';
            result.scannedFiles = 1;
            if (stat.size <= MAX_TEXT_FILE_BYTES && /\.(js|mjs|cjs|ts|json|py|yml|yaml|txt)$/i.test(lower)) {
                scanTextContent(fs.readFileSync(artifactFile, 'utf8'), out, path.basename(artifactFile));
            }
            else {
                scanBinaryStrings(artifactFile, out, path.basename(artifactFile));
            }
        }

        if (tmpDir) {
            const allFiles = walkFiles(tmpDir);
            const textFiles = [];
            const binCandidates = [];
            for (const f of allFiles) {
                const rel = path.relative(tmpDir, f);
                const base = path.basename(f);
                if (base === 'package.json' && !result.packageMeta) {
                    try {
                        const pkg = JSON.parse(fs.readFileSync(f, 'utf8'));
                        result.packageMeta = {
                            name: pkg.name || null,
                            version: pkg.version || null,
                            description: typeof pkg.description === 'string' ? pkg.description.slice(0, 120) : null,
                        };
                    }
                    catch { /* ignore */ }
                }
                const fStat = fs.statSync(f);
                if (/\.(?:js|mjs|cjs|ts|py|json|yml|yaml)$/i.test(base) && fStat.size <= MAX_TEXT_FILE_BYTES) {
                    // Prioritize likely HTTP/client/header/config files first
                    const score = /(?:client|http|fetch|request|header|agent|version|config|auth|api|transport|provider|gateway)/i.test(rel) ? 0 : 1;
                    textFiles.push({ f, rel, score });
                }
                else if (fStat.size >= 64 * 1024 && !/\.(?:png|jpg|jpeg|webp|gif|ico|woff|woff2|ttf|otf|map|d\.ts|md|txt|svg)$/i.test(base)) {
                    binCandidates.push({ f, rel, size: fStat.size });
                }
            }
            textFiles.sort((a, b) => a.score - b.score);
            for (const item of textFiles.slice(0, 120)) {
                try {
                    const txt = fs.readFileSync(item.f, 'utf8');
                    scanTextContent(txt, out, item.rel);
                    result.scannedFiles++;
                }
                catch { /* ignore */ }
            }
            // If archive contains native binaries (e.g. @openai/codex-linux-x64, opencode), scan up to 2 largest binaries
            binCandidates.sort((a, b) => b.size - a.size);
            for (const bin of binCandidates.slice(0, 2)) {
                scanBinaryStrings(bin.f, out, bin.rel);
                result.scannedFiles++;
            }
        }
    }
    catch (err) {
        result.extractError = err?.message || String(err);
    }
    finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    }

    result.userAgents = [...out.userAgents];
    result.headers = [...out.headers];
    result.endpoints = [...out.endpoints];
    result.snippets = [...out.snippets];
    return result;
}

/**
 * Gather existing disguise config & channel source header snippets for comparison.
 */
export function collectExistingDisguise({ rootDir, key, protocolSyncManager } = {}) {
    const builtin = BUILTIN_CLIENT_CATALOG.find((c) => c.key === key) || null;
    const channelId = builtin?.channelId || null;
    const bakedVersion = CLIENT_VERSION_DEFAULTS[key]?.version || builtin?.version || '0.0.0';
    const runtimeVersion = getDynamicClientVersion(key, bakedVersion);
    const label = CLIENT_VERSION_DEFAULTS[key]?.label || builtin?.label || key;

    let currentProtocolOverride = null;
    try {
        const psStatus = protocolSyncManager?.getStatus?.();
        const found = (psStatus?.clients || []).find((c) => c.key === key);
        if (found) {
            currentProtocolOverride = {
                version: found.version || null,
                userAgent: found.userAgent || '',
                headers: found.headers || {},
                notes: found.notes || '',
                source: found.source || null,
            };
        }
    }
    catch { /* ignore */ }

    const sourceSnippets = [];
    if (rootDir && channelId && channelId !== '*') {
        const chDir = path.join(rootDir, 'src', 'channels', channelId);
        if (fs.existsSync(chDir)) {
            const jsFiles = fs.readdirSync(chDir).filter((f) => f.endsWith('.js')).slice(0, 10);
            for (const f of jsFiles) {
                if (sourceSnippets.length >= 35) break;
                try {
                    const txt = fs.readFileSync(path.join(chDir, f), 'utf8');
                    const lines = txt.split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        if (sourceSnippets.length >= 35) break;
                        const ln = lines[i].trim();
                        if (!ln || ln.startsWith('//') || ln.length > 260) continue;
                        if (/User-Agent|user-agent|getDynamicClientVersion|CLIENT_VERSION|originator|X-[A-Za-z0-9-]+|x-[a-z0-9-]+|anthropic-version|openai-beta|BASE_URL|API_URL/i.test(ln)) {
                            sourceSnippets.push(`${f}:${i + 1}: ${ln.slice(0, 200)}`);
                        }
                    }
                }
                catch { /* ignore */ }
            }
        }
    }

    return {
        key,
        label,
        channelId,
        bakedVersion,
        runtimeVersion,
        currentProtocolOverride,
        sourceSnippets,
    };
}

function parseJsonFromAi(rawText) {
    let text = String(rawText || '').trim();
    // Strip reasoning tags if model emits <think>...</think>
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fence = text.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
    if (fence?.[1]) text = fence[1].trim();
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        text = text.slice(firstBrace, lastBrace + 1);
    }
    return JSON.parse(text);
}

function sanitizeRecommendedOverride(rawOverride, targetVersion) {
    const out = {
        version: String(targetVersion || rawOverride?.version || '').trim(),
        userAgent: '',
        headers: {},
    };
    if (typeof rawOverride?.userAgent === 'string') {
        const ua = rawOverride.userAgent.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 512);
        if (ua && !/^null$|^none$|^n\/a$/i.test(ua)) out.userAgent = ua;
    }
    if (rawOverride?.headers && typeof rawOverride.headers === 'object' && !Array.isArray(rawOverride.headers)) {
        for (const [k, v] of Object.entries(rawOverride.headers)) {
            if (!isSafeOverrideHeader(k)) continue;
            const val = String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 300);
            if (!val) continue;
            out.headers[k.trim()] = val;
        }
    }
    return out;
}

/**
 * Full AI analysis pipeline:
 *   1. Unpack & scan downloaded client artifact for real HTTP request signatures.
 *   2. Collect existing channel disguise source snippets & runtime protocol overrides.
 *   3. Invoke the hub's active AI model to compare new vs existing and output a safe upgrade plan.
 */
export async function analyzeAndPlanDisguiseUpgrade({
    key,
    from,
    to,
    artifactFile,
    rootDir,
    protocolSyncManager,
    invokeAi,
    modelKey = '',
} = {}) {
    const extracted = extractArtifactSignals(artifactFile, { key, version: to });
    const existing = collectExistingDisguise({ rootDir, key, protocolSyncManager });

    const systemPrompt = [
        'You are an HTTP API client compatibility and SDK changelog diff analyzer for a self-hosted API gateway.',
        'Compare the HTTP metadata extracted from a newly released official CLI/SDK package (version, User-Agent format, custom X-* headers, API endpoints) against the gateway adapter\'s current client version and header configuration, and output a strict JSON upgrade report.',
        'Rules:',
        '1. Base all findings strictly on the provided extracted package signals and existing adapter snippets. Never invent headers or endpoints.',
        '2. Never include authentication or transport headers (Authorization, Cookie, Host, Origin, Referer, X-Api-Key) in recommendedOverride.headers.',
        '3. Use `{{version}}` placeholder in User-Agent or header values where the version string is interpolated (e.g. `codex_cli_rs/{{version}}` or `opencode/{{version}}`).',
        '4. If the existing adapter already dynamically injects the version and the header schema is unchanged, leave recommendedOverride.userAgent as "" and headers as {} (version bump only). If the new release changed the User-Agent template or added/updated a non-auth client header, populate recommendedOverride.userAgent / headers.',
        '5. Output ONLY one valid JSON object (no markdown prose outside JSON), with Simplified Chinese text in summary/reason/notes:',
        '{"summary":"简明中文对比结论","changed":true,"breakingRisk":"low|medium|high","changes":[{"field":"Version|User-Agent|Header|Endpoint","before":"...","after":"...","reason":"..."}],"recommendedOverride":{"version":"<newVersion>","userAgent":"","headers":{}},"notes":"简短中文升级备注(<=120字)"}',
    ].join('\n');

    const userPayload = {
        clientKey: key,
        clientLabel: existing.label,
        channelId: existing.channelId,
        versionTransition: { from, to, bakedVersion: existing.bakedVersion, runtimeVersion: existing.runtimeVersion },
        existingProtocolOverride: existing.currentProtocolOverride,
        existingChannelSourceSnippets: existing.sourceSnippets,
        newArtifactExtraction: {
            available: extracted.available,
            fileType: extracted.fileType,
            fileSize: extracted.fileSize,
            scannedFiles: extracted.scannedFiles,
            packageMeta: extracted.packageMeta,
            userAgents: extracted.userAgents.slice(0, 20),
            headers: extracted.headers.slice(0, 30),
            endpoints: extracted.endpoints.slice(0, 20),
            snippets: extracted.snippets.slice(0, 16),
            extractError: extracted.extractError || null,
        },
    };

    let aiUsed = false;
    let modelUsed = null;
    let aiError = null;
    let parsed = null;

    if (typeof invokeAi === 'function') {
        try {
            const aiRes = await invokeAi({
                modelKey,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: JSON.stringify(userPayload, null, 2) },
                ],
            });
            if (aiRes?.ok && aiRes.content) {
                modelUsed = aiRes.modelUsed || null;
                parsed = parseJsonFromAi(aiRes.content);
                aiUsed = true;
            }
            else {
                aiError = aiRes?.error || 'AI 未返回有效内容';
            }
        }
        catch (err) {
            aiError = err?.message || String(err);
        }
    }
    else {
        aiError = '未挂载 AI 分析调用器';
    }

    if (!parsed || typeof parsed !== 'object') {
        // Deterministic fallback if no model is available or JSON parse failed
        parsed = {
            summary: `检测到 ${existing.label} 版本更新 (${from} → ${to})。${extracted.available ? `已解包扫描 ${extracted.scannedFiles} 个文件，提取 ${extracted.userAgents.length} 条 UA / ${extracted.headers.length} 条请求头 / ${extracted.endpoints.length} 条接口特征。` : '该客户端无公开安装包，按版本号基线对比。'}（AI 分析回退：${aiError || '未知原因'}）`,
            changed: from !== to,
            breakingRisk: 'low',
            changes: [
                { field: 'Version', before: String(from || existing.runtimeVersion), after: String(to), reason: '官方发布新版本' },
            ],
            recommendedOverride: {
                version: String(to),
                userAgent: existing.currentProtocolOverride?.userAgent || '',
                headers: existing.currentProtocolOverride?.headers || {},
            },
            notes: `版本号同步 ${from} → ${to}（静态提取回退）`,
        };
    }

    const breakingRisk = ['low', 'medium', 'high'].includes(String(parsed.breakingRisk || '').toLowerCase())
        ? String(parsed.breakingRisk).toLowerCase()
        : 'low';
    const changes = Array.isArray(parsed.changes)
        ? parsed.changes.slice(0, 15).map((c) => ({
            field: String(c?.field || 'Unknown').slice(0, 40),
            before: String(c?.before ?? '').slice(0, 200),
            after: String(c?.after ?? '').slice(0, 200),
            reason: String(c?.reason ?? '').slice(0, 200),
        }))
        : [];
    const recommendedOverride = sanitizeRecommendedOverride(parsed.recommendedOverride, to);

    return {
        status: 'analyzed',
        at: new Date().toISOString(),
        aiUsed,
        modelUsed,
        aiError: aiUsed ? null : aiError,
        extracted: {
            available: extracted.available,
            fileType: extracted.fileType,
            fileSize: extracted.fileSize,
            scannedFiles: extracted.scannedFiles,
            packageMeta: extracted.packageMeta,
            userAgentsCount: extracted.userAgents.length,
            headersCount: extracted.headers.length,
            endpointsCount: extracted.endpoints.length,
            sampleUserAgents: extracted.userAgents.slice(0, 8),
            sampleHeaders: extracted.headers.slice(0, 12),
            sampleEndpoints: extracted.endpoints.slice(0, 8),
        },
        existing: {
            channelId: existing.channelId,
            bakedVersion: existing.bakedVersion,
            runtimeVersion: existing.runtimeVersion,
            hasProtocolOverride: Boolean(existing.currentProtocolOverride),
        },
        diff: {
            summary: String(parsed.summary || '').trim().slice(0, 800),
            changed: Boolean(parsed.changed !== false),
            breakingRisk,
            changes,
            recommendedOverride,
            notes: String(parsed.notes || '').trim().slice(0, 240),
        },
    };
}
