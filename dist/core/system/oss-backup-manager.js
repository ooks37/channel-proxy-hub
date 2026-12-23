/**
 * Automated & On-Demand OSS/S3 Cloud Backup Manager for Channel Proxy Hub.
 * Supports scheduled & manual gzipped SQLite (VACUUM INTO) + portable JSON backups,
 * rolling retention pruning, download, delete, and safe transactional hot-restore.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
import { CHANNEL_IDS } from '../../types/channel.js';
import { decryptCredentialsJson, encryptCredentialsJson } from '../security/credential-crypto.js';
import { assertBackupHeadroom, runOnlineSqliteBackup } from './sqlite-backup.js';
import {
    OSS_PROVIDERS,
    normalizeOssPrefix,
    ossDeleteObject,
    ossGetObject,
    ossListObjects,
    ossPutObject,
    testOssConnection,
    validateOssConfig,
} from './oss-client.js';

const require = createRequire(import.meta.url);

const OSS_CONFIG_META_KEY = 'oss_backup_config_v1';
const OSS_STATE_META_KEY = 'oss_backup_state_v1';
const VALID_SCHEDULES = new Set(['off', '6h', '12h', 'daily', 'weekly']);
const VALID_FORMATS = new Set(['both', 'sqlite', 'json']);
const MANAGED_BACKUP_RE = /^cph-backup-(\d{8}-\d{6})\.(db|json)(\.gz)?$/i;
const ALLOWED_BACKUP_FILE_RE = /\.(?:db|json)(?:\.gz)?$/i;

function maskSecret(secret) {
    const s = String(secret || '').trim();
    if (!s) return '';
    if (s.length <= 8) return '****';
    return `${s.slice(0, 2)}****${s.slice(-4)}`;
}

function beijingStamp(now = Date.now()) {
    const bj = new Date(now + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${bj.getUTCFullYear()}${p(bj.getUTCMonth() + 1)}${p(bj.getUTCDate())}-${p(bj.getUTCHours())}${p(bj.getUTCMinutes())}${p(bj.getUTCSeconds())}`;
}

function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}

function openReadOnlySqlite(filePath) {
    try {
        const Database = require('better-sqlite3');
        return new Database(filePath, { readonly: true, fileMustExist: true });
    }
    catch {
        const { DatabaseSync } = require('node:sqlite');
        return new DatabaseSync(filePath, { readOnly: true });
    }
}

export class OssBackupManager {
    constructor(deps) {
        this.db = deps.db;
        this.dbPath = deps.dbPath || '';
        this.proxyRepo = deps.proxyRepo || null;
        this.statsRepo = deps.statsRepo || null;
        this.notifier = deps.notifier || null;
        this.buildFullExportJson = deps.buildFullExportJson;
        this.importFullJson = deps.importFullJson;
        this._running = false;
        this._timer = null;
    }

    _readRawConfig() {
        const defaults = {
            enabled: false,
            provider: 'aliyun',
            endpoint: '',
            region: 'cn-hangzhou',
            bucket: '',
            accessKeyId: '',
            accessKeySecret: '',
            prefix: 'cph-backups/',
            forcePathStyle: false,
            proxyId: null,
            backupFormat: 'both',
            schedule: 'daily',
            scheduleHour: 3,
            keepCount: 14,
            notifyWebhook: true,
        };
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(OSS_CONFIG_META_KEY);
            if (!row?.value) return defaults;
            const parsed = decryptCredentialsJson(row.value);
            if (!parsed || typeof parsed !== 'object' || parsed.__decryptionError) return defaults;
            return {
                enabled: Boolean(parsed.enabled),
                provider: OSS_PROVIDERS.has(parsed.provider) ? parsed.provider : 'aliyun',
                endpoint: String(parsed.endpoint || '').trim(),
                region: String(parsed.region || 'cn-hangzhou').trim(),
                bucket: String(parsed.bucket || '').trim(),
                accessKeyId: String(parsed.accessKeyId || '').trim(),
                accessKeySecret: String(parsed.accessKeySecret || '').trim(),
                prefix: typeof parsed.prefix === 'string' ? parsed.prefix : 'cph-backups/',
                forcePathStyle: Boolean(parsed.forcePathStyle),
                proxyId: parsed.proxyId ? String(parsed.proxyId).trim() : null,
                backupFormat: VALID_FORMATS.has(parsed.backupFormat) ? parsed.backupFormat : 'both',
                schedule: VALID_SCHEDULES.has(parsed.schedule) ? parsed.schedule : 'daily',
                scheduleHour: Number.isFinite(Number(parsed.scheduleHour)) ? Math.max(0, Math.min(23, Math.round(Number(parsed.scheduleHour)))) : 3,
                keepCount: Number.isFinite(Number(parsed.keepCount)) ? Math.max(1, Math.min(100, Math.round(Number(parsed.keepCount)))) : 14,
                notifyWebhook: parsed.notifyWebhook !== false,
            };
        }
        catch {
            return defaults;
        }
    }

    _readState() {
        const fallback = {
            lastBackupAt: null,
            lastBackupOk: null,
            lastBackupError: null,
            lastBackupTrigger: null,
            lastBackupDurationMs: null,
            lastBackupFiles: [],
            history: [],
        };
        try {
            const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(OSS_STATE_META_KEY);
            if (!row?.value) return fallback;
            const parsed = safeJsonParse(row.value, null);
            if (!parsed || typeof parsed !== 'object') return fallback;
            return {
                ...fallback,
                ...parsed,
                lastBackupFiles: Array.isArray(parsed.lastBackupFiles) ? parsed.lastBackupFiles : [],
                history: Array.isArray(parsed.history) ? parsed.history.slice(0, 20) : [],
            };
        }
        catch {
            return fallback;
        }
    }

    _saveState(state) {
        try {
            this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(
                OSS_STATE_META_KEY,
                JSON.stringify(state),
            );
        }
        catch {
            // ignore state persistence failure
        }
    }

    _resolveEffectiveOssConfig(overrideCfg = null) {
        const saved = this._readRawConfig();
        const merged = overrideCfg && typeof overrideCfg === 'object' ? { ...saved, ...overrideCfg } : { ...saved };
        const incomingSecret = overrideCfg && typeof overrideCfg.accessKeySecret === 'string'
            ? overrideCfg.accessKeySecret.trim()
            : '';
        if (!incomingSecret || incomingSecret === '__KEEP__' || incomingSecret === maskSecret(saved.accessKeySecret)) {
            merged.accessKeySecret = saved.accessKeySecret;
        }
        else {
            merged.accessKeySecret = incomingSecret;
        }
        if (merged.proxyId) {
            const px = this.proxyRepo?.getById?.(String(merged.proxyId));
            if (!px) {
                throw new Error(`指定的出站代理节点不存在 (${merged.proxyId})`);
            }
            merged.proxyUrl = px.url;
        }
        else {
            merged.proxyId = null;
            merged.proxyUrl = null;
        }
        return merged;
    }

    getPublicConfig() {
        const cfg = this._readRawConfig();
        const { accessKeySecret, ...rest } = cfg;
        return {
            ...rest,
            hasSecret: Boolean(accessKeySecret),
            accessKeySecretMasked: maskSecret(accessKeySecret),
        };
    }

    computeNextRunAt(cfg = null, state = null, now = Date.now()) {
        const c = cfg || this._readRawConfig();
        if (!c.enabled || !c.schedule || c.schedule === 'off') return null;
        const st = state || this._readState();
        const last = Number(st.lastBackupAt || 0);
        if (c.schedule === '6h') {
            return last > 0 ? last + 6 * 3600_000 : now + 5 * 60_000;
        }
        if (c.schedule === '12h') {
            return last > 0 ? last + 12 * 3600_000 : now + 5 * 60_000;
        }
        const bj = new Date(now + 8 * 3600_000);
        const targetHour = Math.max(0, Math.min(23, Number(c.scheduleHour ?? 3)));
        if (c.schedule === 'daily') {
            let candidate = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), targetHour, 0, 0) - 8 * 3600_000;
            if (candidate <= now || (last > 0 && last >= candidate - 1800_000)) {
                candidate += 86400_000;
            }
            return candidate;
        }
        if (c.schedule === 'weekly') {
            // Every Sunday at targetHour (Beijing time)
            const dow = bj.getUTCDay();
            let daysUntilSun = (7 - dow) % 7;
            let candidate = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + daysUntilSun, targetHour, 0, 0) - 8 * 3600_000;
            if (candidate <= now || (last > 0 && last >= candidate - 1800_000)) {
                candidate += 7 * 86400_000;
            }
            return candidate;
        }
        return null;
    }

    getStatus() {
        const raw = this._readRawConfig();
        const state = this._readState();
        const pub = this.getPublicConfig();
        const configured = Boolean(raw.endpoint && raw.bucket && raw.accessKeyId && raw.accessKeySecret);
        return {
            config: pub,
            configured,
            running: this._running,
            nextRunAt: this.computeNextRunAt(raw, state),
            state,
        };
    }

    saveConfig(patch = {}) {
        const cur = this._readRawConfig();
        const next = { ...cur };
        if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
        if (patch.provider !== undefined) {
            const p = String(patch.provider || '').trim().toLowerCase();
            if (!OSS_PROVIDERS.has(p)) {
                throw new Error(`不支持的对象存储厂商: ${p}`);
            }
            next.provider = p;
        }
        if (patch.endpoint !== undefined) next.endpoint = String(patch.endpoint || '').trim().replace(/\/+$/, '');
        if (patch.region !== undefined) next.region = String(patch.region || '').trim() || (next.provider === 'r2' ? 'auto' : 'us-east-1');
        if (patch.bucket !== undefined) next.bucket = String(patch.bucket || '').trim();
        if (patch.accessKeyId !== undefined) next.accessKeyId = String(patch.accessKeyId || '').trim();
        if (patch.accessKeySecret !== undefined) {
            const sec = String(patch.accessKeySecret || '').trim();
            if (sec && sec !== '__KEEP__' && sec !== maskSecret(cur.accessKeySecret)) {
                next.accessKeySecret = sec;
            }
        }
        if (patch.prefix !== undefined) {
            next.prefix = normalizeOssPrefix(patch.prefix);
        }
        if (patch.forcePathStyle !== undefined) next.forcePathStyle = Boolean(patch.forcePathStyle);
        if (patch.proxyId !== undefined) {
            const pid = patch.proxyId ? String(patch.proxyId).trim() : null;
            if (pid && this.proxyRepo && !this.proxyRepo.getById(pid)) {
                throw new Error(`指定的出站代理节点不存在 (${pid})`);
            }
            next.proxyId = pid;
        }
        if (patch.backupFormat !== undefined) {
            const fmt = String(patch.backupFormat || '').trim().toLowerCase();
            if (!VALID_FORMATS.has(fmt)) throw new Error('备份格式仅支持 both / sqlite / json');
            next.backupFormat = fmt;
        }
        if (patch.schedule !== undefined) {
            const sch = String(patch.schedule || '').trim().toLowerCase();
            if (!VALID_SCHEDULES.has(sch)) throw new Error('定时周期仅支持 off / 6h / 12h / daily / weekly');
            next.schedule = sch;
        }
        if (patch.scheduleHour !== undefined) {
            const hr = Number(patch.scheduleHour);
            if (!Number.isFinite(hr) || hr < 0 || hr > 23) throw new Error('备份执行小时需在 0~23 之间');
            next.scheduleHour = Math.round(hr);
        }
        if (patch.keepCount !== undefined) {
            const kc = Number(patch.keepCount);
            if (!Number.isFinite(kc) || kc < 1 || kc > 100) throw new Error('保留份数需在 1~100 之间');
            next.keepCount = Math.round(kc);
        }
        if (patch.notifyWebhook !== undefined) next.notifyWebhook = Boolean(patch.notifyWebhook);

        // Validate strictly when enabled OR when any endpoint/bucket is supplied
        if (next.enabled || next.endpoint || next.bucket) {
            validateOssConfig(next, next.enabled);
        }

        this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(
            OSS_CONFIG_META_KEY,
            encryptCredentialsJson(next),
        );
        return this.getStatus();
    }

    async testConnection(overrideCfg = null) {
        const eff = this._resolveEffectiveOssConfig(overrideCfg);
        return testOssConnection(eff);
    }

    _assertSafeBackupKey(normCfg, rawKey) {
        const key = String(rawKey || '').trim().replace(/^\/+/, '');
        if (!key || key.includes('..') || /[\r\n\0]/.test(key)) {
            throw new Error('非法的云端备份对象路径');
        }
        if (normCfg.prefix && !key.startsWith(normCfg.prefix)) {
            throw new Error(`安全拦截：只能访问配置的备份目录 (${normCfg.prefix}) 下的文件`);
        }
        const fileName = path.posix.basename(key);
        if (!ALLOWED_BACKUP_FILE_RE.test(fileName)) {
            throw new Error('仅支持操作 .db.gz / .json.gz / .db / .json 备份文件');
        }
        return { key, fileName };
    }

    async listBackups() {
        const eff = this._resolveEffectiveOssConfig();
        const norm = validateOssConfig(eff, true);
        const objects = await ossListObjects(eff, norm.prefix, 250);
        const items = [];
        for (const obj of objects) {
            const fileName = path.posix.basename(obj.key);
            if (!fileName || fileName.startsWith('.')) continue;
            if (!ALLOWED_BACKUP_FILE_RE.test(fileName)) continue;
            const lower = fileName.toLowerCase();
            const kind = lower.includes('.db') ? 'sqlite' : 'json';
            const compressed = lower.endsWith('.gz');
            const m = MANAGED_BACKUP_RE.exec(fileName);
            const lastModifiedMs = obj.lastModified ? Date.parse(obj.lastModified) : null;
            items.push({
                key: obj.key,
                fileName,
                kind,
                compressed,
                size: Number(obj.size || 0),
                lastModified: obj.lastModified || '',
                lastModifiedMs: Number.isFinite(lastModifiedMs) ? lastModifiedMs : null,
                etag: obj.etag || '',
                batchId: m ? m[1] : null,
                restorable: true,
            });
        }
        items.sort((a, b) => {
            if (b.lastModifiedMs && a.lastModifiedMs && b.lastModifiedMs !== a.lastModifiedMs) {
                return b.lastModifiedMs - a.lastModifiedMs;
            }
            return b.fileName.localeCompare(a.fileName);
        });
        return {
            ok: true,
            provider: norm.provider,
            bucket: norm.bucket,
            prefix: norm.prefix,
            count: items.length,
            totalBytes: items.reduce((s, x) => s + Number(x.size || 0), 0),
            items,
        };
    }

    async runBackup({ trigger = 'manual', format = null } = {}) {
        if (this._running) {
            const err = new Error('已有 OSS 备份任务正在执行，请稍候');
            err.statusCode = 409;
            throw err;
        }
        const eff = this._resolveEffectiveOssConfig();
        const norm = validateOssConfig(eff, true);
        const targetFormat = VALID_FORMATS.has(format) ? format : (VALID_FORMATS.has(eff.backupFormat) ? eff.backupFormat : 'both');

        this._running = true;
        const t0 = Date.now();
        const stamp = beijingStamp(t0);
        const uploaded = [];
        let prunedCount = 0;

        try {
            // 1. Portable JSON backup (.json.gz)
            if (targetFormat === 'json' || targetFormat === 'both') {
                const exportObj = this.buildFullExportJson();
                const jsonBuf = Buffer.from(JSON.stringify(exportObj, null, 2), 'utf8');
                const gzBuf = await gzipAsync(jsonBuf, { level: 6 });
                const key = `${norm.prefix}cph-backup-${stamp}.json.gz`;
                const putRes = await ossPutObject(eff, key, gzBuf, 'application/gzip', 120_000);
                uploaded.push({
                    key: putRes.key,
                    fileName: path.posix.basename(putRes.key),
                    kind: 'json',
                    rawSize: jsonBuf.length,
                    size: putRes.size,
                    etag: putRes.etag,
                });
            }

            // 2. Full SQLite consistent hot snapshot (.db.gz) via async online backup (VACUUM INTO fallback)
            if (targetFormat === 'sqlite' || targetFormat === 'both') {
                const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-oss-snap-'));
                try {
                    try { fs.chmodSync(tmpDir, 0o700); } catch {}
                    const tmpDb = path.join(tmpDir, 'snapshot.db');
                    if (this.dbPath && this.dbPath !== ':memory:') {
                        assertBackupHeadroom(this.dbPath, tmpDir);
                    }
                    await runOnlineSqliteBackup(this.db, tmpDb);
                    const rawDbBuf = fs.readFileSync(tmpDb);
                    const gzBuf = await gzipAsync(rawDbBuf, { level: 6 });
                    const key = `${norm.prefix}cph-backup-${stamp}.db.gz`;
                    const putRes = await ossPutObject(eff, key, gzBuf, 'application/gzip', 180_000);
                    uploaded.push({
                        key: putRes.key,
                        fileName: path.posix.basename(putRes.key),
                        kind: 'sqlite',
                        rawSize: rawDbBuf.length,
                        size: putRes.size,
                        etag: putRes.etag,
                    });
                }
                finally {
                    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
                }
            }

            // 3. Rolling retention prune
            try {
                const keepCount = Math.max(1, Math.min(100, Number(eff.keepCount || 14)));
                const listed = await ossListObjects(eff, norm.prefix, 500);
                const groups = new Map();
                for (const obj of listed) {
                    const bn = path.posix.basename(obj.key);
                    const m = MANAGED_BACKUP_RE.exec(bn);
                    if (!m) continue;
                    const batchId = m[1];
                    const arr = groups.get(batchId) || [];
                    arr.push(obj.key);
                    groups.set(batchId, arr);
                }
                const sortedBatches = Array.from(groups.keys()).sort((a, b) => b.localeCompare(a));
                if (sortedBatches.length > keepCount) {
                    for (const staleBatch of sortedBatches.slice(keepCount)) {
                        for (const staleKey of groups.get(staleBatch) || []) {
                            await ossDeleteObject(eff, staleKey, 20_000);
                            prunedCount++;
                        }
                    }
                }
            }
            catch {
                // Best-effort prune never fails a successful upload
            }

            const durationMs = Math.max(1, Date.now() - t0);
            const prev = this._readState();
            const entry = {
                at: t0,
                trigger,
                ok: true,
                format: targetFormat,
                durationMs,
                files: uploaded,
                prunedCount,
                error: null,
            };
            this._saveState({
                lastBackupAt: t0,
                lastBackupOk: true,
                lastBackupError: null,
                lastBackupTrigger: trigger,
                lastBackupDurationMs: durationMs,
                lastBackupFiles: uploaded,
                history: [entry, ...(prev.history || [])].slice(0, 20),
            });

            return {
                ok: true,
                trigger,
                format: targetFormat,
                durationMs,
                uploaded,
                prunedCount,
            };
        }
        catch (err) {
            const msg = String(err?.message || 'OSS 备份失败').slice(0, 320);
            const durationMs = Math.max(1, Date.now() - t0);
            const prev = this._readState();
            const entry = {
                at: t0,
                trigger,
                ok: false,
                format: targetFormat,
                durationMs,
                files: uploaded,
                prunedCount: 0,
                error: msg,
            };
            this._saveState({
                ...prev,
                lastBackupAt: t0,
                lastBackupOk: false,
                lastBackupError: msg,
                lastBackupTrigger: trigger,
                lastBackupDurationMs: durationMs,
                history: [entry, ...(prev.history || [])].slice(0, 20),
            });
            if (eff.notifyWebhook && this.notifier) {
                void this.notifier.notify({
                    event: 'oss_backup_failed',
                    level: 'error',
                    targetId: 'oss-backup',
                    title: 'OSS 云备份执行失败',
                    message: `触发方式: ${trigger}，Bucket: ${norm.bucket}，错误: ${msg}`,
                }).catch(() => {});
            }
            throw new Error(msg);
        }
        finally {
            this._running = false;
        }
    }

    async downloadBackup(rawKey) {
        const eff = this._resolveEffectiveOssConfig();
        const norm = validateOssConfig(eff, true);
        const { key, fileName } = this._assertSafeBackupKey(norm, rawKey);
        const got = await ossGetObject(eff, key, 120_000);
        if (!got) {
            const err = new Error('云端备份文件不存在');
            err.statusCode = 404;
            throw err;
        }
        return {
            key,
            fileName,
            buffer: got.buffer,
            contentType: got.contentType,
            size: got.buffer.length,
        };
    }

    async deleteBackup(rawKey) {
        const eff = this._resolveEffectiveOssConfig();
        const norm = validateOssConfig(eff, true);
        const { key, fileName } = this._assertSafeBackupKey(norm, rawKey);
        await ossDeleteObject(eff, key, 30_000);
        return { ok: true, key, fileName };
    }

    _extractExportFromSqliteBuffer(dbBuf) {
        const magic = dbBuf.subarray(0, 16).toString('utf8');
        if (magic !== 'SQLite format 3\0') {
            throw new Error('无效的 SQLite 数据库文件（文件头校验失败）');
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-oss-restore-'));
        const tmpDbPath = path.join(tmpDir, 'restore.db');
        let snapDb = null;
        try {
            try { fs.chmodSync(tmpDir, 0o700); } catch {}
            fs.writeFileSync(tmpDbPath, dbBuf, { mode: 0o600 });
            snapDb = openReadOnlySqlite(tmpDbPath);

            const hasTable = (name) => Boolean(snapDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
            if (!hasTable('channel_accounts') || !hasTable('app_meta')) {
                throw new Error('该 SQLite 文件不是有效的 Channel Proxy Hub 备份库');
            }

            const readMetaJson = (k, fb = null) => {
                const row = snapDb.prepare('SELECT value FROM app_meta WHERE key = ?').get(k);
                return row?.value ? safeJsonParse(String(row.value), fb) : fb;
            };

            const globalSettings = readMetaJson('global_settings', null);
            const promptSanitizerRules = readMetaJson('prompt_sanitizer_rules', []);
            const accountLimiterRules = readMetaJson('account_limiter_rules', []);

            const proxies = hasTable('channel_proxies')
                ? snapDb.prepare('SELECT * FROM channel_proxies').all().map((r) => ({
                    id: String(r.id),
                    label: String(r.label || ''),
                    groupTag: r.group_tag != null ? String(r.group_tag) : '',
                    url: String(r.url || ''),
                }))
                : [];

            const apiKeyTable = hasTable('gateway_api_keys') ? 'gateway_api_keys' : (hasTable('api_keys') ? 'api_keys' : null);
            const apiKeys = apiKeyTable
                ? snapDb.prepare(`SELECT * FROM ${apiKeyTable}`).all().map((r) => ({
                    name: String(r.name || ''),
                    keyValue: String(r.key_value || ''),
                    enabled: Number(r.enabled) === 1,
                    allowedChannels: safeJsonParse(r.allowed_channels_json, []),
                    allowedModels: safeJsonParse(r.allowed_models_json, []),
                    expiresAt: r.expires_at != null ? Number(r.expires_at) : null,
                    rpmLimit: r.rpm_limit != null ? Number(r.rpm_limit) : null,
                    tpmLimit: r.tpm_limit != null ? Number(r.tpm_limit) : null,
                    maxTotalTokens: r.max_total_tokens != null ? Number(r.max_total_tokens) : null,
                    quotaPeriod: r.quota_period || 'total',
                }))
                : [];

            const globalRoutes = hasTable('global_model_routes')
                ? snapDb.prepare('SELECT * FROM global_model_routes').all().map((r) => ({
                    unifiedModel: String(r.unified_model),
                    displayName: String(r.display_name || r.unified_model),
                    aliases: safeJsonParse(r.aliases_json, []),
                    strategy: r.strategy,
                    stickyTtlSec: Number(r.sticky_ttl_sec ?? 1800),
                    queueTimeoutMs: Number(r.queue_timeout_ms ?? 15000),
                    maxRetries: r.max_retries != null ? Number(r.max_retries) : null,
                    enabled: Number(r.enabled) === 1,
                    targets: safeJsonParse(r.targets_json, []),
                }))
                : [];

            const channels = {};
            const cfgRows = hasTable('channel_configs') ? snapDb.prepare('SELECT * FROM channel_configs').all() : [];
            const cfgByCh = new Map(cfgRows.map((r) => [String(r.channel_id), r]));
            const accRows = snapDb.prepare('SELECT * FROM channel_accounts').all();
            const modelRows = hasTable('channel_models') ? snapDb.prepare('SELECT * FROM channel_models').all() : [];

            for (const cid of CHANNEL_IDS) {
                const cRow = cfgByCh.get(cid);
                const config = cRow ? {
                    apiKey: cRow.api_key,
                    autoCheckinEnabled: Number(cRow.auto_checkin_enabled) === 1,
                    checkinCron: cRow.checkin_cron,
                    autoClaimEnabled: Number(cRow.auto_claim_enabled) === 1,
                    claimCron: cRow.claim_cron,
                    defaultMaxConcurrency: Number(cRow.default_max_concurrency ?? 2),
                    loadBalanceStrategy: cRow.load_balance_strategy,
                    sessionAffinityTtlSec: Number(cRow.session_affinity_ttl_sec ?? 1800),
                    maxRetries: cRow.max_retries != null ? Number(cRow.max_retries) : null,
                    maxAccountsPerProxy: cRow.max_accounts_per_proxy != null ? Number(cRow.max_accounts_per_proxy) : null,
                    ...(cRow.extra_schedules_json ? { extraSchedules: safeJsonParse(cRow.extra_schedules_json, []) } : {}),
                } : undefined;
                const accounts = accRows.filter((a) => String(a.channel_id) === cid).map((a) => ({
                    id: String(a.id),
                    name: String(a.name || ''),
                    enabled: Number(a.enabled) === 1,
                    proxyMode: a.proxy_mode === 'bound' ? 'bound' : 'direct',
                    proxyId: a.proxy_id != null ? String(a.proxy_id) : null,
                    maxConcurrency: Number(a.max_concurrency ?? 2),
                    priority: Number(a.priority ?? 100),
                    weight: a.weight != null ? Number(a.weight) : 10,
                    remainCredits: a.remain_credits != null ? Number(a.remain_credits) : null,
                    nearestExpiryAt: a.nearest_expiry_at != null ? Number(a.nearest_expiry_at) : null,
                    credentials: decryptCredentialsJson(a.credentials_json),
                    fingerprint: safeJsonParse(a.fingerprint_json, {}),
                    quotaDetail: safeJsonParse(a.quota_detail_json, null),
                    checkinState: safeJsonParse(a.checkin_state_json, {}),
                }));
                const models = modelRows.filter((m) => String(m.channel_id) === cid).map((m) => ({
                    modelId: String(m.model_id),
                    upstreamId: String(m.upstream_id || m.model_id),
                    displayName: String(m.display_name || m.model_id),
                    aliases: safeJsonParse(m.aliases_json, []),
                    enabled: Number(m.enabled) === 1,
                    capabilities: safeJsonParse(m.capabilities_json, {}),
                }));
                if (config || accounts.length > 0 || models.length > 0) {
                    channels[cid] = { config, accounts, models };
                }
            }

            return {
                version: '1.0.0',
                exportedAt: Date.now(),
                globalSettings,
                apiKeys,
                proxies,
                globalRoutes,
                promptSanitizerRules,
                accountLimiterRules,
                channels,
            };
        }
        finally {
            if (snapDb) {
                try { snapDb.close(); } catch {}
            }
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        }
    }

    async restoreBackup(rawKey) {
        if (this._running) {
            const err = new Error('当前正在执行 OSS 备份任务，请稍后再恢复');
            err.statusCode = 409;
            throw err;
        }
        const dl = await this.downloadBackup(rawKey);
        const lower = dl.fileName.toLowerCase();
        const isGz = lower.endsWith('.gz');
        const isSqlite = lower.includes('.db');

        // Always create a local safety snapshot before restoring when using a file-backed SQLite DB
        let preRestoreSnapshot = null;
        if (this.dbPath && this.dbPath !== ':memory:' && this.statsRepo?.createHotBackup) {
            try {
                const dir = path.join(path.dirname(this.dbPath), 'backups');
                const snapRes = await this.statsRepo.createHotBackup(dir, 14);
                if (snapRes?.ok) preRestoreSnapshot = snapRes.fileName;
            }
            catch {
                // non-fatal
            }
        }

        const rawBuf = isGz
            ? await gunzipAsync(dl.buffer, { maxOutputLength: isSqlite ? 256 * 1024 * 1024 : 64 * 1024 * 1024 })
            : dl.buffer;

        let payload;
        if (isSqlite) {
            payload = this._extractExportFromSqliteBuffer(rawBuf);
        }
        else {
            try {
                payload = JSON.parse(rawBuf.toString('utf8'));
            }
            catch {
                throw new Error('云端 JSON 备份文件格式解析失败');
            }
        }

        const result = this.importFullJson(payload);
        return {
            ok: true,
            key: dl.key,
            fileName: dl.fileName,
            kind: isSqlite ? 'sqlite' : 'json',
            preRestoreSnapshot,
            ...result,
        };
    }

    async _checkScheduledRun() {
        if (this._running) return;
        const cfg = this._readRawConfig();
        if (!cfg.enabled || !cfg.schedule || cfg.schedule === 'off') return;
        if (!cfg.endpoint || !cfg.bucket || !cfg.accessKeyId || !cfg.accessKeySecret) return;

        const state = this._readState();
        const now = Date.now();
        const last = Number(state.lastBackupAt || 0);
        let due = false;
        if (cfg.schedule === '6h') {
            due = last <= 0 || (now - last) >= 6 * 3600_000;
        }
        else if (cfg.schedule === '12h') {
            due = last <= 0 || (now - last) >= 12 * 3600_000;
        }
        else if (cfg.schedule === 'daily') {
            const bj = new Date(now + 8 * 3600_000);
            const todaySlot = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), cfg.scheduleHour, 0, 0) - 8 * 3600_000;
            due = now >= todaySlot && last < todaySlot;
        }
        else if (cfg.schedule === 'weekly') {
            const bj = new Date(now + 8 * 3600_000);
            const dow = bj.getUTCDay();
            const weekSlot = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() - dow, cfg.scheduleHour, 0, 0) - 8 * 3600_000;
            due = now >= weekSlot && last < weekSlot;
        }
        if (due) {
            try {
                await this.runBackup({ trigger: 'scheduled' });
            }
            catch {
                // error already recorded & notified inside runBackup
            }
        }
    }

    startSchedule() {
        this.stopSchedule();
        this._timer = setInterval(() => {
            void this._checkScheduledRun();
        }, 5 * 60_000);
        this._timer.unref?.();
    }

    stopSchedule() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }
}
