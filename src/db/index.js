import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { computeCreditsCost, parseCreditMultiplier } from './repos/stats-repo.js';

const require = createRequire(import.meta.url);

export class NodeSqliteAdapter {
    db;
    txDepth = 0;
    constructor(dbPath) {
        const { DatabaseSync } = require('node:sqlite');
        this.db = new DatabaseSync(dbPath);
    }
    exec(sql) {
        this.db.exec(sql);
    }
    prepare(sql) {
        const stmt = this.db.prepare(sql);
        return {
            run: (...params) => stmt.run(...params),
            get: (...params) => stmt.get(...params),
            all: (...params) => stmt.all(...params),
        };
    }
    transaction(fn) {
        const nested = this.txDepth > 0;
        const spName = nested ? `sp_${this.txDepth}_${Date.now()}` : null;
        this.db.exec(nested ? `SAVEPOINT ${spName}` : 'BEGIN IMMEDIATE');
        this.txDepth++;
        let committed = false;
        try {
            const result = fn();
            this.db.exec(nested ? `RELEASE SAVEPOINT ${spName}` : 'COMMIT');
            committed = true;
            this.txDepth = Math.max(0, this.txDepth - 1);
            return result;
        }
        catch (err) {
            if (!committed) {
                this.txDepth = Math.max(0, this.txDepth - 1);
            }
            try {
                if (nested) {
                    this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
                    this.db.exec(`RELEASE SAVEPOINT ${spName}`);
                }
                else {
                    this.db.exec('ROLLBACK');
                }
            }
            catch {
                // ignore rollback error
            }
            throw err;
        }
    }
    close() {
        this.db.close();
    }
}

class BetterSqliteAdapter {
    db;
    constructor(dbPath) {
        const Database = require('better-sqlite3');
        this.db = new Database(dbPath);
    }
    exec(sql) {
        this.db.exec(sql);
    }
    prepare(sql) {
        const stmt = this.db.prepare(sql);
        return {
            run: (...params) => stmt.run(...params),
            get: (...params) => stmt.get(...params),
            all: (...params) => stmt.all(...params),
        };
    }
    transaction(fn) {
        return this.db.transaction(fn)();
    }
    close() {
        this.db.close();
    }
}

function openSqliteEngine(dbPath) {
    try {
        return new BetterSqliteAdapter(dbPath);
    }
    catch {
        return new NodeSqliteAdapter(dbPath);
    }
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -16000;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_configs (
  channel_id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  auto_checkin_enabled INTEGER NOT NULL DEFAULT 0,
  checkin_cron TEXT NOT NULL DEFAULT '0 9 * * *',
  auto_claim_enabled INTEGER NOT NULL DEFAULT 0,
  claim_cron TEXT NOT NULL DEFAULT '5 9 * * *',
  default_max_concurrency INTEGER NOT NULL DEFAULT 2,
  load_balance_strategy TEXT NOT NULL DEFAULT 'expiry-first',
  session_affinity_ttl_sec INTEGER NOT NULL DEFAULT 1800,
  max_retries INTEGER,
  max_accounts_per_proxy INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_proxies (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  label TEXT NOT NULL,
  protocol TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT,
  password TEXT,
  exit_ip TEXT,
  exit_region TEXT,
  latency_ms INTEGER,
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_proxies_channel ON channel_proxies(channel_id);

CREATE TABLE IF NOT EXISTS channel_accounts (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  proxy_mode TEXT NOT NULL DEFAULT 'direct',
  proxy_id TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  priority INTEGER NOT NULL DEFAULT 100,
  weight INTEGER NOT NULL DEFAULT 10,
  remain_credits REAL,
  nearest_expiry_at INTEGER,
  credentials_json TEXT NOT NULL,
  fingerprint_json TEXT NOT NULL DEFAULT '{}',
  quota_detail_json TEXT,
  checkin_state_json TEXT NOT NULL DEFAULT '{}',
  cooldown_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_accounts_channel ON channel_accounts(channel_id);

CREATE TABLE IF NOT EXISTS channel_models (
  channel_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  upstream_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (channel_id, model_id)
);

CREATE TABLE IF NOT EXISTS global_model_routes (
  id TEXT PRIMARY KEY,
  unified_model TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  strategy TEXT NOT NULL DEFAULT 'channel-then-expiry',
  sticky_ttl_sec INTEGER NOT NULL DEFAULT 1800,
  queue_timeout_ms INTEGER NOT NULL DEFAULT 3000,
  max_retries INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  targets_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  proxy_id TEXT,
  proxy_label TEXT,
  model TEXT NOT NULL,
  upstream_model TEXT,
  route_source TEXT NOT NULL DEFAULT 'channel',
  status_code INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  output_tps REAL,
  disguise_report TEXT,
  error_msg TEXT,
  sticky_hit INTEGER NOT NULL DEFAULT 0,
  credits_cost REAL NOT NULL DEFAULT 0,
  credit_multiplier REAL,
  attempts_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_logs_channel_time ON channel_request_logs(channel_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_req_logs_account_time ON channel_request_logs(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_hourly_stats (
  channel_id TEXT NOT NULL,
  hour_key TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  success_requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, hour_key)
);

CREATE TABLE IF NOT EXISTS channel_daily_stats (
  channel_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  success_requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, day_key)
);

CREATE TABLE IF NOT EXISTS gateway_api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_value TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  allowed_channels_json TEXT NOT NULL DEFAULT '[]',
  allowed_models_json TEXT NOT NULL DEFAULT '[]',
  request_count INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL DEFAULT '',
  proxy_id TEXT,
  proxy_url TEXT,
  activity_id TEXT NOT NULL,
  activity_name TEXT NOT NULL,
  success INTEGER NOT NULL,
  already_completed INTEGER NOT NULL DEFAULT 0,
  reward_summary TEXT,
  message TEXT NOT NULL,
  raw_detail_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_act_logs_channel_time ON channel_activity_logs(channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS account_model_cooldowns (
  account_id TEXT NOT NULL,
  model TEXT NOT NULL,
  cooldown_until INTEGER NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_429_at INTEGER,
  reason TEXT,
  PRIMARY KEY (account_id, model)
);
CREATE INDEX IF NOT EXISTS idx_cooldowns_account ON account_model_cooldowns(account_id);

CREATE TABLE IF NOT EXISTS account_credit_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  remain_credits REAL,
  used_credits REAL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_snap_acc_time ON account_credit_snapshots(account_id, created_at DESC);
`;

export function createDatabase(dbPath) {
    if (dbPath !== ':memory:') {
        const dir = path.dirname(dbPath);
        fs.mkdirSync(dir, { recursive: true });
    }
    const db = openSqliteEngine(dbPath);
    db.exec(SCHEMA_SQL);

    // Idempotent additive migrations for existing SQLite databases
    const reqCols = new Set(db
        .prepare('PRAGMA table_info(channel_request_logs)')
        .all()
        .map((c) => String(c.name)));
    const migrations = [
        ['ttft_ms', 'ALTER TABLE channel_request_logs ADD COLUMN ttft_ms INTEGER'],
        ['api_key_id', 'ALTER TABLE channel_request_logs ADD COLUMN api_key_id TEXT'],
        ['api_key_name', 'ALTER TABLE channel_request_logs ADD COLUMN api_key_name TEXT'],
        ['is_test', 'ALTER TABLE channel_request_logs ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0'],
        ['trace_json', 'ALTER TABLE channel_request_logs ADD COLUMN trace_json TEXT'],
        ['debug_req_json', 'ALTER TABLE channel_request_logs ADD COLUMN debug_req_json TEXT'],
        ['debug_res_json', 'ALTER TABLE channel_request_logs ADD COLUMN debug_res_json TEXT'],
        ['output_tps', 'ALTER TABLE channel_request_logs ADD COLUMN output_tps REAL'],
        ['sticky_hit', 'ALTER TABLE channel_request_logs ADD COLUMN sticky_hit INTEGER NOT NULL DEFAULT 0'],
        ['credits_cost', 'ALTER TABLE channel_request_logs ADD COLUMN credits_cost REAL NOT NULL DEFAULT 0'],
        ['credit_multiplier', 'ALTER TABLE channel_request_logs ADD COLUMN credit_multiplier REAL'],
        ['attempts_count', 'ALTER TABLE channel_request_logs ADD COLUMN attempts_count INTEGER NOT NULL DEFAULT 1'],
    ];
    for (const [col, sql] of migrations) {
        if (!reqCols.has(col)) {
            db.exec(sql);
        }
    }
    if (!reqCols.has('output_tps')) {
        db.exec(`UPDATE channel_request_logs SET output_tps = ROUND(output_tokens / ((CASE WHEN ttft_ms IS NOT NULL AND latency_ms > ttft_ms + 20 THEN latency_ms - ttft_ms ELSE latency_ms END) / 1000.0), 1) WHERE output_tps IS NULL AND output_tokens > 0 AND latency_ms > 0`);
    }
    if (!reqCols.has('sticky_hit')) {
        db.exec(`UPDATE channel_request_logs SET sticky_hit = 1 WHERE trace_json LIKE '%"stickyHit":true%'`);
    }
    if (!reqCols.has('attempts_count')) {
        const rows = db.prepare('SELECT id, trace_json FROM channel_request_logs WHERE trace_json IS NOT NULL').all();
        const upd = db.prepare('UPDATE channel_request_logs SET attempts_count = ? WHERE id = ?');
        for (const r of rows) {
            try {
                const arr = JSON.parse(String(r.trace_json));
                if (Array.isArray(arr) && arr.length > 1) {
                    upd.run(arr.length, r.id);
                }
            }
            catch {
                // ignore
            }
        }
    }
    if (!reqCols.has('credits_cost')) {
        const modRows = db.prepare('SELECT channel_id, model_id, upstream_id, aliases_json, capabilities_json FROM channel_models').all();
        const multMap = new Map();
        for (const mr of modRows) {
            try {
                const caps = JSON.parse(String(mr.capabilities_json || '{}'));
                const mult = parseCreditMultiplier(caps?.credits);
                if (mult == null)
                    continue;
                const cid = String(mr.channel_id);
                multMap.set(`${cid}::${String(mr.model_id).toLowerCase()}`, mult);
                if (mr.upstream_id)
                    multMap.set(`${cid}::${String(mr.upstream_id).toLowerCase()}`, mult);
                const als = JSON.parse(String(mr.aliases_json || '[]'));
                if (Array.isArray(als)) {
                    for (const al of als) {
                        if (al)
                            multMap.set(`${cid}::${String(al).toLowerCase()}`, mult);
                    }
                }
            }
            catch {
                // ignore
            }
        }
        const logRows = db.prepare('SELECT id, channel_id, model, upstream_model, status_code, is_test, input_tokens, output_tokens, cached_tokens FROM channel_request_logs WHERE is_test = 0 AND status_code >= 200 AND status_code < 300').all();
        const updCred = db.prepare('UPDATE channel_request_logs SET credit_multiplier = ?, credits_cost = ? WHERE id = ?');
        for (const lr of logRows) {
            const cid = String(lr.channel_id);
            const mult = multMap.get(`${cid}::${String(lr.upstream_model || '').toLowerCase()}`) ??
                multMap.get(`${cid}::${String(lr.model || '').toLowerCase()}`) ??
                null;
            if (mult != null) {
                const cost = computeCreditsCost({
                    inputTokens: lr.input_tokens,
                    outputTokens: lr.output_tokens,
                    cachedTokens: lr.cached_tokens,
                    multiplier: mult,
                });
                updCred.run(mult, cost, lr.id);
            }
        }
    }

    const accCols = new Set(db
        .prepare('PRAGMA table_info(channel_accounts)')
        .all()
        .map((c) => String(c.name)));
    if (!accCols.has('weight')) {
        db.exec('ALTER TABLE channel_accounts ADD COLUMN weight INTEGER NOT NULL DEFAULT 10');
        // Backfill custom-api weights saved in credentials_json into channel_accounts.weight
        const capiRows = db.prepare("SELECT id, credentials_json FROM channel_accounts WHERE channel_id = 'custom-api'").all();
        const updW = db.prepare('UPDATE channel_accounts SET weight = ? WHERE id = ?');
        for (const r of capiRows) {
            try {
                const raw = String(r.credentials_json || '');
                if (raw.startsWith('{')) {
                    const obj = JSON.parse(raw);
                    const w = Number(obj?.weight);
                    if (Number.isFinite(w) && w >= 1 && w <= 100) {
                        updW.run(Math.round(w), r.id);
                    }
                }
            }
            catch {
                // ignore encrypted/non-JSON credentials
            }
        }
    }

    const cfgCols = new Set(db
        .prepare('PRAGMA table_info(channel_configs)')
        .all()
        .map((c) => String(c.name)));
    if (!cfgCols.has('extra_schedules_json')) {
        db.exec("ALTER TABLE channel_configs ADD COLUMN extra_schedules_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cfgCols.has('max_retries')) {
        db.exec('ALTER TABLE channel_configs ADD COLUMN max_retries INTEGER');
    }
    if (!cfgCols.has('max_accounts_per_proxy')) {
        db.exec('ALTER TABLE channel_configs ADD COLUMN max_accounts_per_proxy INTEGER');
    }

    const routeCols = new Set(db
        .prepare('PRAGMA table_info(global_model_routes)')
        .all()
        .map((c) => String(c.name)));
    if (!routeCols.has('max_retries')) {
        db.exec('ALTER TABLE global_model_routes ADD COLUMN max_retries INTEGER');
    }

    const pxCols = new Set(db
        .prepare('PRAGMA table_info(channel_proxies)')
        .all()
        .map((c) => String(c.name)));
    const pxMigrations = [
        ['probe_ok', 'ALTER TABLE channel_proxies ADD COLUMN probe_ok INTEGER'],
        ['last_error', 'ALTER TABLE channel_proxies ADD COLUMN last_error TEXT'],
        ['group_tag', "ALTER TABLE channel_proxies ADD COLUMN group_tag TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, sql] of pxMigrations) {
        if (!pxCols.has(col)) {
            db.exec(sql);
        }
    }

    const keyCols = new Set(db
        .prepare('PRAGMA table_info(gateway_api_keys)')
        .all()
        .map((c) => String(c.name)));
    const keyMigrations = [
        ['expires_at', 'ALTER TABLE gateway_api_keys ADD COLUMN expires_at INTEGER'],
        ['rpm_limit', 'ALTER TABLE gateway_api_keys ADD COLUMN rpm_limit INTEGER'],
        ['tpm_limit', 'ALTER TABLE gateway_api_keys ADD COLUMN tpm_limit INTEGER'],
        ['max_total_tokens', 'ALTER TABLE gateway_api_keys ADD COLUMN max_total_tokens INTEGER'],
        ['quota_period', "ALTER TABLE gateway_api_keys ADD COLUMN quota_period TEXT NOT NULL DEFAULT 'never'"],
        ['quota_reset_at', 'ALTER TABLE gateway_api_keys ADD COLUMN quota_reset_at INTEGER'],
    ];
    for (const [col, sql] of keyMigrations) {
        if (!keyCols.has(col)) {
            db.exec(sql);
        }
    }

    const hourlyCols = new Set(db
        .prepare('PRAGMA table_info(channel_hourly_stats)')
        .all()
        .map((c) => String(c.name)));
    if (!hourlyCols.has('credits_cost')) {
        db.exec('ALTER TABLE channel_hourly_stats ADD COLUMN credits_cost REAL NOT NULL DEFAULT 0');
    }
    if (!hourlyCols.has('error_requests')) {
        db.exec('ALTER TABLE channel_hourly_stats ADD COLUMN error_requests INTEGER NOT NULL DEFAULT 0');
    }

    const dailyCols = new Set(db
        .prepare('PRAGMA table_info(channel_daily_stats)')
        .all()
        .map((c) => String(c.name)));
    if (!dailyCols.has('credits_cost')) {
        db.exec('ALTER TABLE channel_daily_stats ADD COLUMN credits_cost REAL NOT NULL DEFAULT 0');
    }
    if (!dailyCols.has('total_latency_ms')) {
        db.exec('ALTER TABLE channel_daily_stats ADD COLUMN total_latency_ms INTEGER NOT NULL DEFAULT 0');
    }
    if (!dailyCols.has('error_requests')) {
        db.exec('ALTER TABLE channel_daily_stats ADD COLUMN error_requests INTEGER NOT NULL DEFAULT 0');
    }

    db.exec(`
CREATE INDEX IF NOT EXISTS idx_req_logs_created_at ON channel_request_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_req_logs_test_time ON channel_request_logs(is_test, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_req_logs_account_test_time ON channel_request_logs(account_id, is_test, created_at);
CREATE INDEX IF NOT EXISTS idx_req_logs_test_channel ON channel_request_logs(is_test, channel_id);
CREATE INDEX IF NOT EXISTS idx_req_logs_sticky_time ON channel_request_logs(is_test, sticky_hit, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_req_logs_created_id ON channel_request_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_req_logs_test_channel_time ON channel_request_logs(is_test, channel_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_act_logs_created_at ON channel_activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_act_logs_created_id ON channel_activity_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_act_logs_channel_acc_act ON channel_activity_logs(channel_id, account_id, activity_id, id DESC);
`);
    const backfillDone = db.prepare("SELECT value FROM app_meta WHERE key = 'daily_rollup_backfill_v1'").get();
    if (!backfillDone) {
        const tzOffsetMs = 8 * 3600_000;
        const pad2 = (n) => String(n).padStart(2, '0');
        const logsForRollup = db
            .prepare('SELECT channel_id, status_code, input_tokens, output_tokens, cached_tokens, latency_ms, credits_cost, created_at FROM channel_request_logs WHERE is_test = 0')
            .all();
        if (logsForRollup.length > 0) {
            const dailyAgg = new Map();
            const hourlyAgg = new Map();
            for (const lr of logsForRollup) {
                const bj = new Date(Number(lr.created_at || 0) + tzOffsetMs);
                const y = bj.getUTCFullYear();
                const m = pad2(bj.getUTCMonth() + 1);
                const d = pad2(bj.getUTCDate());
                const h = pad2(bj.getUTCHours());
                const dayKey = `${y}-${m}-${d}`;
                const hourKey = `${dayKey} ${h}:00`;
                const cid = String(lr.channel_id);
                const ok = Number(lr.status_code) >= 200 && Number(lr.status_code) < 300 ? 1 : 0;
                const err = ok ? 0 : 1;
                const cost = Number(lr.credits_cost ?? 0);
                const lat = Number(lr.latency_ms ?? 0);
                const dKey = `${cid}::${dayKey}`;
                let dbuk = dailyAgg.get(dKey);
                if (!dbuk) {
                    dbuk = { cid, dayKey, credits: 0, lat: 0, err: 0 };
                    dailyAgg.set(dKey, dbuk);
                }
                dbuk.credits += cost;
                dbuk.lat += lat;
                dbuk.err += err;

                const hKey = `${cid}::${hourKey}`;
                let hbuk = hourlyAgg.get(hKey);
                if (!hbuk) {
                    hbuk = { cid, hourKey, credits: 0, err: 0 };
                    hourlyAgg.set(hKey, hbuk);
                }
                hbuk.credits += cost;
                hbuk.err += err;
            }
            const updDaily = db.prepare('UPDATE channel_daily_stats SET credits_cost = ROUND(?, 3), total_latency_ms = ?, error_requests = ? WHERE channel_id = ? AND day_key = ?');
            for (const b of dailyAgg.values()) {
                updDaily.run(b.credits, Math.round(b.lat), b.err, b.cid, b.dayKey);
            }
            const updHourly = db.prepare('UPDATE channel_hourly_stats SET credits_cost = ROUND(?, 3), error_requests = ? WHERE channel_id = ? AND hour_key = ?');
            for (const b of hourlyAgg.values()) {
                updHourly.run(b.credits, b.err, b.cid, b.hourKey);
            }
        }
        db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('daily_rollup_backfill_v1', ?)").run(String(Date.now()));
    }
    return db;
}
