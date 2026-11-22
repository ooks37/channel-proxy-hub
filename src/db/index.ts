import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface StatementLike {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(...params: unknown[]): T[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  transaction<T>(fn: () => T): T;
  close(): void;
}

class NodeSqliteAdapter implements SqliteDatabase {
  private db: any;
  constructor(dbPath: string) {
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(dbPath);
  }
  exec(sql: string): void {
    this.db.exec(sql);
  }
  prepare(sql: string): StatementLike {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params: unknown[]) => stmt.run(...params),
      get: <T = Record<string, unknown>>(...params: unknown[]) => stmt.get(...params) as T | undefined,
      all: <T = Record<string, unknown>>(...params: unknown[]) => stmt.all(...params) as T[],
    };
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
  close(): void {
    this.db.close();
  }
}

class BetterSqliteAdapter implements SqliteDatabase {
  private db: any;
  constructor(dbPath: string) {
    const Database = require('better-sqlite3');
    this.db = new Database(dbPath);
  }
  exec(sql: string): void {
    this.db.exec(sql);
  }
  prepare(sql: string): StatementLike {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params: unknown[]) => stmt.run(...params),
      get: <T = Record<string, unknown>>(...params: unknown[]) => stmt.get(...params) as T | undefined,
      all: <T = Record<string, unknown>>(...params: unknown[]) => stmt.all(...params) as T[],
    };
  }
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
  close(): void {
    this.db.close();
  }
}

function openSqliteEngine(dbPath: string): SqliteDatabase {
  try {
    return new BetterSqliteAdapter(dbPath);
  } catch {
    return new NodeSqliteAdapter(dbPath);
  }
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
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
  disguise_report TEXT,
  error_msg TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_logs_channel_time ON channel_request_logs(channel_id, created_at DESC);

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
`;

export function createDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = openSqliteEngine(dbPath);
  db.exec(SCHEMA_SQL);

  // Idempotent additive migrations for existing SQLite databases
  const reqCols = new Set(
    db
      .prepare('PRAGMA table_info(channel_request_logs)')
      .all()
      .map((c) => String(c.name))
  );
  const migrations: Array<[string, string]> = [
    ['ttft_ms', 'ALTER TABLE channel_request_logs ADD COLUMN ttft_ms INTEGER'],
    ['api_key_id', 'ALTER TABLE channel_request_logs ADD COLUMN api_key_id TEXT'],
    ['api_key_name', 'ALTER TABLE channel_request_logs ADD COLUMN api_key_name TEXT'],
    ['is_test', 'ALTER TABLE channel_request_logs ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0'],
    ['trace_json', 'ALTER TABLE channel_request_logs ADD COLUMN trace_json TEXT'],
    ['debug_req_json', 'ALTER TABLE channel_request_logs ADD COLUMN debug_req_json TEXT'],
    ['debug_res_json', 'ALTER TABLE channel_request_logs ADD COLUMN debug_res_json TEXT'],
  ];
  for (const [col, sql] of migrations) {
    if (!reqCols.has(col)) {
      db.exec(sql);
    }
  }

  const cfgCols = new Set(
    db
      .prepare('PRAGMA table_info(channel_configs)')
      .all()
      .map((c) => String(c.name))
  );
  if (!cfgCols.has('extra_schedules_json')) {
    db.exec("ALTER TABLE channel_configs ADD COLUMN extra_schedules_json TEXT NOT NULL DEFAULT '[]'");
  }

  const pxCols = new Set(
    db
      .prepare('PRAGMA table_info(channel_proxies)')
      .all()
      .map((c) => String(c.name))
  );
  const pxMigrations: Array<[string, string]> = [
    ['probe_ok', 'ALTER TABLE channel_proxies ADD COLUMN probe_ok INTEGER'],
    ['last_error', 'ALTER TABLE channel_proxies ADD COLUMN last_error TEXT'],
    ['group_tag', "ALTER TABLE channel_proxies ADD COLUMN group_tag TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, sql] of pxMigrations) {
    if (!pxCols.has(col)) {
      db.exec(sql);
    }
  }

  return db;
}
