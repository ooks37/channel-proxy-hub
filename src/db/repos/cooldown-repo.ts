import type { SqliteDatabase } from '../index.js';

export interface ModelCooldownRecord {
  accountId: string;
  model: string;
  cooldownUntil: number;
  consecutiveFailures: number;
  last429At: number | null;
  reason: string | null;
}

const BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 3_600_000]; // 1m -> 5m -> 15m -> 60m
const SINK_429_WINDOW_MS = 30 * 60_000; // 30 minutes

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase() || '*';
}

export class CooldownRepo {
  private readonly cache = new Map<string, ModelCooldownRecord>();
  private readonly halfOpenInFlight = new Set<string>();

  constructor(private readonly db: SqliteDatabase) {
    this.hydrateFromDb();
  }

  private key(accountId: string, model: string): string {
    return `${accountId}::${normalizeModelKey(model)}`;
  }

  private hydrateFromDb(): void {
    const now = Date.now();
    const rows = this.db
      .prepare('SELECT * FROM account_model_cooldowns WHERE cooldown_until > ? OR (last_429_at IS NOT NULL AND last_429_at > ?)')
      .all(now, now - SINK_429_WINDOW_MS);
    for (const r of rows) {
      const rec: ModelCooldownRecord = {
        accountId: String(r.account_id),
        model: String(r.model),
        cooldownUntil: Number(r.cooldown_until ?? 0),
        consecutiveFailures: Number(r.consecutive_failures ?? 0),
        last429At: r.last_429_at != null ? Number(r.last_429_at) : null,
        reason: r.reason != null ? String(r.reason) : null,
      };
      this.cache.set(this.key(rec.accountId, rec.model), rec);
    }
  }

  private persist(rec: ModelCooldownRecord): void {
    this.db
      .prepare(
        `INSERT INTO account_model_cooldowns
         (account_id, model, cooldown_until, consecutive_failures, last_429_at, reason)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, model) DO UPDATE SET
           cooldown_until = excluded.cooldown_until,
           consecutive_failures = excluded.consecutive_failures,
           last_429_at = excluded.last_429_at,
           reason = excluded.reason`
      )
      .run(
        rec.accountId,
        rec.model,
        rec.cooldownUntil,
        rec.consecutiveFailures,
        rec.last429At,
        rec.reason
      );
  }

  /**
   * Checks whether (accountId, model) is blocked by active cooldown or an already-running half-open probe.
   * When cooldown has just expired with consecutiveFailures > 0, allows ONE half-open probe at a time.
   */
  isBlocked(accountId: string, model: string, now = Date.now()): boolean {
    const k = this.key(accountId, model);
    const wildcardKey = this.key(accountId, '*');
    const rec = this.cache.get(k) ?? this.cache.get(wildcardKey);
    if (!rec) return false;
    if (rec.cooldownUntil > now) return true;
    // Cooldown expired: half-open circuit breaker permits only 1 probe concurrently
    if (rec.consecutiveFailures > 0 && this.halfOpenInFlight.has(k)) {
      return true;
    }
    return false;
  }

  /** Marks half-open probe started if this (accountId, model) just emerged from cooldown */
  beginAttempt(accountId: string, model: string, now = Date.now()): boolean {
    const k = this.key(accountId, model);
    const rec = this.cache.get(k);
    if (rec && rec.consecutiveFailures > 0 && rec.cooldownUntil <= now) {
      this.halfOpenInFlight.add(k);
      return true;
    }
    return false;
  }

  /** Releases a half-open probe lock without recording either success or failure (e.g. client abort / 4xx / test) */
  cancelAttempt(accountId: string, model: string): void {
    this.halfOpenInFlight.delete(this.key(accountId, model));
  }

  /** Returns true if (accountId, model) suffered a 429 within the last 30 minutes (429-Sink deprioritization) */
  isIn429Sink(accountId: string, model: string, now = Date.now()): boolean {
    const rec = this.cache.get(this.key(accountId, model)) ?? this.cache.get(this.key(accountId, '*'));
    return Boolean(rec?.last429At && now - rec.last429At < SINK_429_WINDOW_MS);
  }

  /** Exponential backoff: 1m -> 5m -> 15m -> 60m (or custom floor cooldownMs) */
  recordFailure(
    accountId: string,
    model: string,
    opts: { is429?: boolean; cooldownMs?: number; reason?: string } = {}
  ): ModelCooldownRecord {
    const now = Date.now();
    const normModel = normalizeModelKey(model);
    const k = this.key(accountId, normModel);
    this.halfOpenInFlight.delete(k);

    const prev = this.cache.get(k);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const stepMs = BACKOFF_STEPS_MS[Math.min(failures - 1, BACKOFF_STEPS_MS.length - 1)];
    const durationMs = opts.cooldownMs != null ? Math.max(opts.cooldownMs, failures > 1 ? stepMs : opts.cooldownMs) : stepMs;

    const rec: ModelCooldownRecord = {
      accountId,
      model: normModel,
      cooldownUntil: now + durationMs,
      consecutiveFailures: failures,
      last429At: opts.is429 ? now : prev?.last429At ?? null,
      reason: opts.reason ?? prev?.reason ?? null,
    };
    this.cache.set(k, rec);
    this.persist(rec);
    return rec;
  }

  recordSuccess(accountId: string, model: string): void {
    const k = this.key(accountId, model);
    this.halfOpenInFlight.delete(k);
    const prev = this.cache.get(k);
    if (!prev) return;
    // Reset failure counter & active cooldown; keep last429At history intact for 30m sink only if still recent
    const next: ModelCooldownRecord = {
      ...prev,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      reason: null,
    };
    if (!next.last429At || Date.now() - next.last429At >= SINK_429_WINDOW_MS) {
      this.cache.delete(k);
      this.db
        .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?')
        .run(accountId, normalizeModelKey(model));
    } else {
      this.cache.set(k, next);
      this.persist(next);
    }
  }

  clearAccountCooldowns(accountId: string, model?: string): number {
    if (model && model.trim()) {
      const norm = normalizeModelKey(model);
      const k = this.key(accountId, norm);
      this.halfOpenInFlight.delete(k);
      this.cache.delete(k);
      const res = this.db
        .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ? AND model = ?')
        .run(accountId, norm);
      return Number(res.changes);
    }
    for (const k of Array.from(this.cache.keys())) {
      if (k.startsWith(`${accountId}::`)) {
        this.cache.delete(k);
        this.halfOpenInFlight.delete(k);
      }
    }
    const res = this.db
      .prepare('DELETE FROM account_model_cooldowns WHERE account_id = ?')
      .run(accountId);
    return Number(res.changes);
  }

  listActiveForAccount(accountId: string, now = Date.now()): ModelCooldownRecord[] {
    const list: ModelCooldownRecord[] = [];
    for (const rec of this.cache.values()) {
      if (rec.accountId === accountId && rec.cooldownUntil > now) {
        list.push(rec);
      }
    }
    return list.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  }

  listAllActive(now = Date.now()): Record<string, ModelCooldownRecord[]> {
    const map: Record<string, ModelCooldownRecord[]> = {};
    for (const rec of this.cache.values()) {
      if (rec.cooldownUntil > now) {
        (map[rec.accountId] ??= []).push(rec);
      }
    }
    return map;
  }
}
