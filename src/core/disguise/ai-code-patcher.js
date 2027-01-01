// Unrestricted AI Source-Code Patcher for channel-proxy-hub (v1.36.0).
// Allows the hub's AI model to directly modify channel adapter implementations —
// including encryption/signing, authentication, token refresh, request/response schemas,
// headers, and API endpoints — strictly scoped to target channel/protocol source files,
// with isolated syntax validation, atomic pre-patch backup snapshots, dist/ parity sync,
// live canary verification, and automatic/one-click rollback.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BUILTIN_CLIENT_CATALOG } from './protocol-sync-manager.js';

const execFileAsync = promisify(execFile);

const CHANNEL_SHARED_DIRS = Object.freeze({
    'workbuddy-cn': ['workbuddy-shared'],
    'workbuddy-intl': ['workbuddy-shared'],
    'qoder-cn': ['qoder-shared'],
    'qoder-intl': ['qoder-shared'],
    'zcode-cn': ['zcode-shared'],
    'zcode-intl': ['zcode-shared'],
    'doubao': ['doubao-shared'],
    'doubao-work': ['doubao-shared'],
    'modelscope-cn': ['modelscope-shared'],
});

const CHANNEL_EXTRA_PROTOCOL_FILES = Object.freeze({
    'muse-ai': ['src/core/protocol/muse-ai-hatch.js'],
    'modelscope-cn': ['src/core/protocol/modelscope-images.js'],
});

const MAX_PROMPT_FILES = 10;
const MAX_SINGLE_FILE_BYTES = 80 * 1024;
const MAX_TOTAL_PROMPT_BYTES = 180 * 1024;
const MAX_BACKUPS_LIST = 30;

function priorityScore(relPath) {
    const low = relPath.toLowerCase();
    if (/crypto|sign|auth|billing|claims|disguise/.test(low)) return 100;
    if (/core|protocol|hatch|body/.test(low)) return 80;
    if (/index\.js$/.test(low)) return 60;
    return 40;
}

/**
 * Resolve all editable source files belonging to a built-in client key or channel ID.
 * Confined strictly to src/channels/<channel>* and designated src/core/protocol/* files.
 */
export function resolveTargetChannelFiles(rootDir, clientKeyOrChannelId) {
    const rootAbs = path.resolve(rootDir);
    const rawKey = String(clientKeyOrChannelId || '').trim();
    const cat = BUILTIN_CLIENT_CATALOG.find(
        (c) => c.key === rawKey || c.channelId === rawKey || (Array.isArray(c.channelIds) && c.channelIds.includes(rawKey)),
    );
    const channelIds = [];
    if (cat) {
        if (Array.isArray(cat.channelIds) && cat.channelIds.length > 0) {
            for (const cid of cat.channelIds) {
                if (cid && cid !== '*' && !channelIds.includes(cid)) channelIds.push(cid);
            }
        }
        else if (cat.channelId && cat.channelId !== '*') {
            channelIds.push(cat.channelId);
        }
    }
    else if (rawKey && /^[a-z0-9-]+$/.test(rawKey)) {
        channelIds.push(rawKey);
    }

    const dirs = new Set();
    const extraFiles = new Set();
    for (const cid of channelIds) {
        dirs.add(path.join('src', 'channels', cid));
        for (const sh of CHANNEL_SHARED_DIRS[cid] || []) {
            dirs.add(path.join('src', 'channels', sh));
        }
        for (const ef of CHANNEL_EXTRA_PROTOCOL_FILES[cid] || []) {
            extraFiles.add(ef);
        }
    }

    const found = [];
    const seen = new Set();
    const pushFile = (relPath) => {
        const norm = relPath.replace(/\\/g, '/');
        if (seen.has(norm)) return;
        const abs = path.resolve(rootAbs, norm);
        if (!abs.startsWith(rootAbs + path.sep)) return;
        try {
            const st = fs.statSync(abs);
            if (!st.isFile() || !norm.endsWith('.js')) return;
            const content = fs.readFileSync(abs, 'utf8');
            seen.add(norm);
            found.push({ relPath: norm, absPath: abs, content, bytes: Buffer.byteLength(content, 'utf8') });
        }
        catch { /* ignore missing */ }
    };

    for (const relDir of dirs) {
        const absDir = path.resolve(rootAbs, relDir);
        if (!absDir.startsWith(rootAbs + path.sep)) continue;
        try {
            const entries = fs.readdirSync(absDir, { withFileTypes: true });
            for (const ent of entries) {
                if (ent.isFile() && ent.name.endsWith('.js')) {
                    pushFile(path.posix.join(relDir.replace(/\\/g, '/'), ent.name));
                }
            }
        }
        catch { /* dir may not exist */ }
    }
    for (const ef of extraFiles) pushFile(ef);

    found.sort((a, b) => priorityScore(b.relPath) - priorityScore(a.relPath) || a.relPath.localeCompare(b.relPath));
    return {
        key: cat?.key || rawKey,
        label: cat?.label || rawKey,
        channelId: channelIds[0] || rawKey,
        channelIds,
        files: found,
    };
}

/**
 * Strictly verify that a patch target path belongs to the allowed channel source file set.
 * Never permits path traversal or modifying security/admin/DB/env files outside the target channel.
 */
export function validatePatchPath(rootDir, relPath, allowedRelPaths) {
    const clean = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || clean.includes('..') || /[\x00-\x1f\x7f]/.test(clean)) {
        throw new Error(`非法补丁路径: ${relPath}`);
    }
    if (!clean.startsWith('src/channels/') && !clean.startsWith('src/core/protocol/')) {
        throw new Error(`补丁路径超出渠道/协议源码范围: ${clean}`);
    }
    if (!clean.endsWith('.js')) {
        throw new Error(`仅支持修改 .js 源码模块: ${clean}`);
    }
    if (allowedRelPaths && !allowedRelPaths.has(clean)) {
        throw new Error(`文件不在当前目标渠道源码范围内: ${clean}`);
    }
    const rootAbs = path.resolve(rootDir);
    const abs = path.resolve(rootAbs, clean);
    if (!abs.startsWith(rootAbs + path.sep)) {
        throw new Error(`路径越界: ${clean}`);
    }
    return { relPath: clean, absPath: abs };
}

function extractFirstJsonObject(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : text;
    try {
        return JSON.parse(candidate);
    }
    catch {
        // Scan for balanced top-level {...}
        const start = candidate.indexOf('{');
        if (start < 0) return null;
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < candidate.length; i++) {
            const ch = candidate[i];
            if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    try { return JSON.parse(candidate.slice(start, i + 1)); }
                    catch { return null; }
                }
            }
        }
        return null;
    }
}

export function parseAiCodePatchPlan(rawText) {
    const parsed = extractFirstJsonObject(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('AI 未返回合法的 JSON 补丁方案');
    }
    const summary = String(parsed.summary || '').trim().slice(0, 400);
    const rationale = String(parsed.rationale || parsed.reason || '').trim().slice(0, 800);
    const rawDomains = Array.isArray(parsed.changedDomains) ? parsed.changedDomains : [];
    const changedDomains = [...new Set(rawDomains.map((d) => String(d || '').trim()).filter(Boolean))].slice(0, 10);
    if (!Array.isArray(parsed.edits)) {
        throw new Error('补丁 JSON 缺少 edits 数组');
    }
    const edits = [];
    for (const e of parsed.edits.slice(0, 30)) {
        if (!e || typeof e !== 'object') throw new Error('edits 包含无效条目');
        const file = String(e.file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
        const target = typeof e.target === 'string' ? e.target : '';
        const replacement = typeof e.replacement === 'string' ? e.replacement : null;
        if (!file) throw new Error('edit 缺少 file 路径');
        if (!target) throw new Error(`edit (${file}) 缺少非空 target 匹配片段`);
        if (replacement === null) throw new Error(`edit (${file}) 缺少 replacement 字符串`);
        edits.push({ file, target, replacement });
    }
    return { summary: summary || 'AI 渠道源码自愈补丁', rationale, changedDomains, edits };
}

/**
 * Apply exact search-and-replace edits in memory against original file contents.
 * Fails fast if any target snippet does not match uniquely.
 */
export function applyEditsToSources(rootDir, originalMap, edits, allowedRelPaths) {
    const nextMap = new Map(originalMap);
    const modifiedFiles = new Set();
    for (let i = 0; i < edits.length; i++) {
        const edit = edits[i];
        const { relPath } = validatePatchPath(rootDir, edit.file, allowedRelPaths);
        const cur = nextMap.get(relPath);
        if (typeof cur !== 'string') {
            throw new Error(`找不到源文件 ${relPath}`);
        }
        const firstIdx = cur.indexOf(edit.target);
        if (firstIdx < 0) {
            throw new Error(`第 ${i + 1} 条补丁在 ${relPath} 中未找到精确匹配的 target 代码片段`);
        }
        const secondIdx = cur.indexOf(edit.target, firstIdx + edit.target.length);
        if (secondIdx >= 0) {
            throw new Error(`第 ${i + 1} 条补丁的 target 在 ${relPath} 中出现多处匹配，请提供更多上下文使其唯一`);
        }
        const updated = cur.slice(0, firstIdx) + edit.replacement + cur.slice(firstIdx + edit.target.length);
        if (updated !== cur) {
            nextMap.set(relPath, updated);
            modifiedFiles.add(relPath);
        }
    }
    return { nextMap, modifiedFiles: [...modifiedFiles] };
}

/**
 * Syntax-verify every modified JS file in an isolated temp directory using `node --check`.
 */
export async function verifyPatchedFilesInSandbox({ patchedFiles }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-ai-patch-'));
    try {
        // Write a local package.json with type=module so `node --check` validates ESM syntax accurately
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"type":"module"}\n', 'utf8');
        for (const item of patchedFiles) {
            const safeRel = item.relPath.replace(/^src\//, '');
            const dst = path.join(tmpDir, safeRel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.writeFileSync(dst, item.content, 'utf8');
            try {
                await execFileAsync(process.execPath, ['--check', dst], { timeout: 15_000 });
            }
            catch (err) {
                const stderr = String(err?.stderr || err?.message || err).trim().slice(0, 400);
                throw new Error(`语法校验失败 (${item.relPath}): ${stderr}`);
            }
        }
        return { ok: true, checkedCount: patchedFiles.length };
    }
    finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

function mirrorSrcToDistPath(rootAbs, relPath) {
    if (!relPath.startsWith('src/')) return null;
    const distRel = `dist/${relPath.slice(4)}`;
    const distAbs = path.resolve(rootAbs, distRel);
    return distAbs.startsWith(rootAbs + path.sep) ? distAbs : null;
}

function writeAtomic(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
}

/**
 * Persist pre-patch backup snapshot and atomically write patched src/ + dist/ files.
 */
export function applyAndBuildCodePatch({ rootDir, patchId, key, from, to, summary, rationale, changedDomains = [], modelUsed = null, patchedFiles, backupsDir }) {
    const rootAbs = path.resolve(rootDir);
    const id = patchId || `aipatch-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const bDir = path.resolve(backupsDir || path.join(rootAbs, 'data', 'ai-patch-backups'));
    fs.mkdirSync(bDir, { recursive: true, mode: 0o700 });

    const snapshotFiles = patchedFiles.map((f) => ({
        relPath: f.relPath,
        originalContent: f.originalContent,
        patchedContent: f.content,
    }));
    const backupRecord = {
        patchId: id,
        key: String(key || ''),
        from: String(from || ''),
        to: String(to || ''),
        at: new Date().toISOString(),
        summary: String(summary || ''),
        rationale: String(rationale || ''),
        changedDomains,
        modelUsed,
        files: snapshotFiles,
        rolledBackAt: null,
    };
    const backupFile = path.join(bDir, `${id}.json`);
    fs.writeFileSync(backupFile, JSON.stringify(backupRecord, null, 2), { encoding: 'utf8', mode: 0o600 });

    const written = [];
    try {
        for (const f of snapshotFiles) {
            const srcAbs = path.resolve(rootAbs, f.relPath);
            writeAtomic(srcAbs, f.patchedContent);
            written.push(f);
            const distAbs = mirrorSrcToDistPath(rootAbs, f.relPath);
            if (distAbs && fs.existsSync(path.join(rootAbs, 'dist'))) {
                writeAtomic(distAbs, f.patchedContent);
            }
        }
    }
    catch (err) {
        // Atomic rollback on partial write failure
        for (const f of written) {
            try {
                const srcAbs = path.resolve(rootAbs, f.relPath);
                writeAtomic(srcAbs, f.originalContent);
                const distAbs = mirrorSrcToDistPath(rootAbs, f.relPath);
                if (distAbs && fs.existsSync(path.join(rootAbs, 'dist'))) {
                    writeAtomic(distAbs, f.originalContent);
                }
            }
            catch { /* best effort */ }
        }
        throw err;
    }

    return {
        patchId: id,
        backupFile,
        files: snapshotFiles.map((f) => f.relPath),
        at: backupRecord.at,
    };
}

/**
 * Restore all files in a patch snapshot back to their pre-patch original content (both src/ and dist/).
 */
export function rollbackCodePatch({ rootDir, patchId, backupsDir }) {
    const cleanId = String(patchId || '').trim();
    if (!cleanId || !/^[A-Za-z0-9._-]+$/.test(cleanId)) {
        throw new Error('无效的补丁 ID');
    }
    const rootAbs = path.resolve(rootDir);
    const bDir = path.resolve(backupsDir || path.join(rootAbs, 'data', 'ai-patch-backups'));
    const backupFile = path.join(bDir, `${cleanId}.json`);
    if (!backupFile.startsWith(bDir + path.sep) || !fs.existsSync(backupFile)) {
        throw new Error(`找不到补丁备份快照: ${cleanId}`);
    }
    const rec = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
    if (!Array.isArray(rec.files) || rec.files.length === 0) {
        throw new Error('补丁快照缺少文件记录');
    }
    const restored = [];
    for (const f of rec.files) {
        const cleanRel = String(f.relPath || '').replace(/\\/g, '/');
        if (!cleanRel.startsWith('src/channels/') && !cleanRel.startsWith('src/core/protocol/')) {
            throw new Error(`快照包含非法路径: ${cleanRel}`);
        }
        const srcAbs = path.resolve(rootAbs, cleanRel);
        if (!srcAbs.startsWith(rootAbs + path.sep)) throw new Error(`路径越界: ${cleanRel}`);
        writeAtomic(srcAbs, String(f.originalContent ?? ''));
        const distAbs = mirrorSrcToDistPath(rootAbs, cleanRel);
        if (distAbs && fs.existsSync(path.join(rootAbs, 'dist'))) {
            writeAtomic(distAbs, String(f.originalContent ?? ''));
        }
        restored.push(cleanRel);
    }
    rec.rolledBackAt = new Date().toISOString();
    try {
        fs.writeFileSync(backupFile, JSON.stringify(rec, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
    catch { /* ignore */ }
    return { ok: true, patchId: cleanId, key: rec.key, restored, rolledBackAt: rec.rolledBackAt };
}

/** List recent AI code patch backup metadata (without full file bodies) for UI display. */
export function listCodePatchBackups(backupsDir, limit = MAX_BACKUPS_LIST) {
    const bDir = path.resolve(backupsDir);
    if (!fs.existsSync(bDir)) return [];
    const items = [];
    try {
        for (const name of fs.readdirSync(bDir)) {
            if (!name.endsWith('.json')) continue;
            try {
                const rec = JSON.parse(fs.readFileSync(path.join(bDir, name), 'utf8'));
                items.push({
                    patchId: rec.patchId || name.replace(/\.json$/, ''),
                    key: rec.key || '',
                    from: rec.from || '',
                    to: rec.to || '',
                    at: rec.at || null,
                    summary: rec.summary || '',
                    rationale: rec.rationale || '',
                    changedDomains: Array.isArray(rec.changedDomains) ? rec.changedDomains : [],
                    modelUsed: rec.modelUsed || null,
                    files: Array.isArray(rec.files) ? rec.files.map((f) => f.relPath) : [],
                    rolledBackAt: rec.rolledBackAt || null,
                });
            }
            catch { /* skip corrupted */ }
        }
    }
    catch { return []; }
    items.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
    return items.slice(0, limit);
}

/**
 * End-to-end unrestricted AI Code-Patch pipeline for a target channel/client.
 * Permits modifying encryption, signing, authentication, token refresh, endpoints,
 * headers, and protocol parsers inside the target channel's files; verifies syntax in
 * an isolated sandbox, writes a pre-patch backup snapshot, applies to src/ + dist/,
 * and auto-rolls back if optional live canary verification fails.
 */
export async function runAiCodePatch({
    rootDir,
    key,
    from = '',
    to = '',
    instructions = '',
    evidence = null,
    diff = null,
    invokeAi,
    modelKey = '',
    backupsDir = null,
    verifyCanary = null,
} = {}) {
    const started = Date.now();
    if (typeof invokeAi !== 'function') {
        return { ok: false, status: 'error', error: '未挂载 AI 源码改写调用器', durationMs: Date.now() - started };
    }
    const target = resolveTargetChannelFiles(rootDir, key);
    if (target.files.length === 0) {
        return { ok: false, status: 'error', error: `未找到客户端 ${key} 对应的渠道源码文件`, durationMs: Date.now() - started };
    }

    const allowedRelPaths = new Set(target.files.map((f) => f.relPath));
    const originalMap = new Map(target.files.map((f) => [f.relPath, f.content]));

    // Build bounded prompt source bundle (prioritizing crypto / auth / billing / claims / disguise)
    const promptFiles = [];
    let totalBytes = 0;
    for (const f of target.files) {
        if (promptFiles.length >= MAX_PROMPT_FILES) break;
        if (f.bytes > MAX_SINGLE_FILE_BYTES) {
            const head = f.content.slice(0, Math.floor(MAX_SINGLE_FILE_BYTES / 2));
            const tail = f.content.slice(-Math.floor(MAX_SINGLE_FILE_BYTES / 4));
            if (totalBytes + head.length + tail.length <= MAX_TOTAL_PROMPT_BYTES) {
                promptFiles.push({ file: f.relPath, truncated: true, content: `${head}\n/* ... truncated ... */\n${tail}` });
                totalBytes += head.length + tail.length;
            }
            continue;
        }
        if (totalBytes + f.bytes > MAX_TOTAL_PROMPT_BYTES) continue;
        promptFiles.push({ file: f.relPath, truncated: false, content: f.content });
        totalBytes += f.bytes;
    }

    const systemPrompt = [
        '你是 channel-proxy-hub 的高级协议逆向与自主修复工程师。',
        '管理员已明确授权：你可以直接修改目标渠道源码中的任意实现，包括但不限于：加密/解密、请求签名算法、鉴权/登录/刷新令牌逻辑、请求头、API 路径、活动/礼包领取逻辑以及流式/非流式协议编解码（不限制修改加密与鉴权实现）。',
        '安全边界：只能修改提供的目标渠道源码文件（src/channels/... 或 src/core/protocol/...），不得虚构不存在的文件路径，不得破坏 ESM 语法。',
        '请严格输出单个合法 JSON 对象（不要输出 JSON 之外的多余解释）：',
        '{"summary":"简明中文修改摘要(<=160字)","rationale":"修改原因与验证要点(<=300字)","changedDomains":["crypto|auth|protocol|endpoint|headers|schema|activity"],"edits":[{"file":"src/channels/...","target":"原文件中精确且唯一匹配的代码片段（含足够上下文）","replacement":"替换后的完整代码片段"}]}',
        '如果核对后确认现有源码完全兼容无需改动，返回 edits: [] 并在 summary 说明原因。',
    ].join('\n');

    const userPayload = {
        clientKey: target.key,
        clientLabel: target.label,
        channelIds: target.channelIds,
        versionTransition: { from: String(from || ''), to: String(to || '') },
        ...(instructions ? { adminInstructions: String(instructions).slice(0, 1000) } : {}),
        ...(diff ? { detectedDiff: diff } : {}),
        ...(evidence ? { upstreamEvidence: evidence } : {}),
        sourceFiles: promptFiles,
    };

    const baseMessages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(userPayload) },
    ];

    let modelUsed = null;
    let plan = null;
    let applied = null;
    let lastError = null;
    let currentMessages = baseMessages;

    for (let attempt = 1; attempt <= 2; attempt++) {
        const aiRes = await invokeAi({ modelKey, messages: currentMessages, maxTokens: 4096 });
        if (!aiRes?.ok || !aiRes.content) {
            lastError = aiRes?.error || 'AI 未返回有效补丁内容';
            break;
        }
        modelUsed = aiRes.modelUsed || modelUsed;
        try {
            plan = parseAiCodePatchPlan(aiRes.content);
            if (plan.edits.length === 0) {
                return {
                    ok: true,
                    status: 'no_changes_needed',
                    summary: plan.summary,
                    rationale: plan.rationale,
                    changedDomains: plan.changedDomains,
                    modelUsed,
                    files: [],
                    durationMs: Date.now() - started,
                };
            }
            const { nextMap, modifiedFiles } = applyEditsToSources(rootDir, originalMap, plan.edits, allowedRelPaths);
            if (modifiedFiles.length === 0) {
                return {
                    ok: true,
                    status: 'no_changes_needed',
                    summary: plan.summary,
                    rationale: plan.rationale,
                    changedDomains: plan.changedDomains,
                    modelUsed,
                    files: [],
                    durationMs: Date.now() - started,
                };
            }
            const patchedFiles = modifiedFiles.map((relPath) => ({
                relPath,
                originalContent: originalMap.get(relPath),
                content: nextMap.get(relPath),
            }));
            await verifyPatchedFilesInSandbox({ patchedFiles });
            applied = { plan, patchedFiles };
            break;
        }
        catch (err) {
            lastError = err?.message || String(err);
            if (attempt < 2) {
                currentMessages = [
                    ...baseMessages,
                    { role: 'assistant', content: String(aiRes.content).slice(0, 3000) },
                    { role: 'user', content: `上一次补丁未通过校验（错误：${lastError}）。请修正 target 匹配或语法错误，仅输出一个合法 JSON 对象。` },
                ];
            }
        }
    }

    if (!applied) {
        return {
            ok: false,
            status: 'error',
            error: lastError || 'AI 源码补丁生成或校验失败',
            modelUsed,
            durationMs: Date.now() - started,
        };
    }

    const writeRes = applyAndBuildCodePatch({
        rootDir,
        key: target.key,
        from,
        to,
        summary: applied.plan.summary,
        rationale: applied.plan.rationale,
        changedDomains: applied.plan.changedDomains,
        modelUsed,
        patchedFiles: applied.patchedFiles,
        backupsDir,
    });

    let canary = null;
    if (typeof verifyCanary === 'function') {
        try {
            canary = await verifyCanary({ key: target.key, version: to, files: writeRes.files, patchId: writeRes.patchId });
        }
        catch (err) {
            canary = { status: 'inconclusive', summary: `探活异常: ${err?.message || err}` };
        }
        if (canary?.status === 'failed') {
            let rolledBack = false;
            try {
                rollbackCodePatch({ rootDir, patchId: writeRes.patchId, backupsDir });
                rolledBack = true;
            }
            catch { rolledBack = false; }
            return {
                ok: false,
                status: 'rolled_back',
                patchId: writeRes.patchId,
                rolledBack,
                summary: applied.plan.summary,
                rationale: applied.plan.rationale,
                changedDomains: applied.plan.changedDomains,
                modelUsed,
                files: writeRes.files,
                canary,
                error: `补丁应用后实网金丝雀探活失败，已${rolledBack ? '自动回滚原源码' : '尝试回滚失败'}：${canary.summary || ''}`,
                durationMs: Date.now() - started,
            };
        }
    }

    return {
        ok: true,
        status: 'patched',
        patchId: writeRes.patchId,
        at: writeRes.at,
        summary: applied.plan.summary,
        rationale: applied.plan.rationale,
        changedDomains: applied.plan.changedDomains,
        modelUsed,
        files: writeRes.files,
        canary,
        reloadRecommended: true,
        durationMs: Date.now() - started,
    };
}
