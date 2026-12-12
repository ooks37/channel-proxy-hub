import crypto from 'node:crypto';
import type { SqliteDatabase } from '../../db/index.js';
import type { AccountRecord, ChannelId } from '../../types/channel.js';

export interface AccountLimiterRule {
  id: string;
  name: string;
  enabled: boolean;
  scope: 'channel' | 'account';
  channelId: ChannelId;
  accountId?: string | null;
  minRemainCredits: number | null;
  maxDailyTokens: number | null;
  maxDailyRequests: number | null;
  action: 'auto-skip' | 'auto-disable';
}

export interface AccountLimitEvaluation {
  limited: boolean;
  action?: 'auto-skip' | 'auto-disable';
  reason?: string;
  ruleId?: string;
  todayTokens: number;
  todayRequests: number;
}

const META_KEY = 'account_limiter_rules';

function beijingTodayStartMs(now = Date.now()): number {
  const bj = new Date(now + 8 * 3600_000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  return new Date(`${y}-${m}-${d}T00:00:00+08:00`).getTime();
}

export class AccountLimiter {
  private rules: AccountLimiterRule[] = [];
  private usageCache = new Map<string, { tokens: number; requests: number; ts: number; dayStartMs: number }>();

  constructor(
    private readonly db: SqliteDatabase,
    private readonly onAutoDisable?: (channelId: ChannelId, accountId: string, reason: string) => void
  ) {
    this.reload();
  }

  reload(): AccountLimiterRule[] {
    const row = this.db
      .prepare('SELECT value FROM app_meta WHERE key = ?')
      .get<{ value: string }>(META_KEY);
    if (!row?.value) {
      this.rules = [];
      return this.rules;
    }
    try {
      const parsed = JSON.parse(row.value);
      this.rules = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.rules = [];
    }
    return this.rules;
  }

  listRules(): AccountLimiterRule[] {
    return this.rules.map((r) => ({ ...r }));
  }

  saveRules(input: Array<Partial<AccountLimiterRule>>): AccountLimiterRule[] {
    const out: AccountLimiterRule[] = [];
    for (const r of input) {
      if (!r.channelId) continue;
      const toOptNum = (v: unknown) => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : null;
      };
      out.push({
        id: String(r.id || `lim-${crypto.randomBytes(4).toString('hex')}`),
        name: String(r.name || '额度限额规则').trim(),
        enabled: r.enabled !== false,
        scope: r.scope === 'account' && r.accountId ? 'account' : 'channel',
        channelId: r.channelId,
        accountId: r.scope === 'account' && r.accountId ? String(r.accountId) : null,
        minRemainCredits: toOptNum(r.minRemainCredits),
        maxDailyTokens: toOptNum(r.maxDailyTokens),
        maxDailyRequests: toOptNum(r.maxDailyRequests),
        action: r.action === 'auto-disable' ? 'auto-disable' : 'auto-skip',
      });
    }
    this.db
      .prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
      .run(META_KEY, JSON.stringify(out));
    this.rules = out;
    return this.listRules();
  }

  invalidateUsage(accountId?: string): void {
    if (accountId) this.usageCache.delete(accountId);
    else this.usageCache.clear();
  }

  getTodayUsage(accountId: string, now = Date.now()): { tokens: number; requests: number } {
    const startMs = beijingTodayStartMs(now);
    const cached = this.usageCache.get(accountId);
    if (cached && cached.dayStartMs === startMs && now - cached.ts < 5_000) {
      return { tokens: cached.tokens, requests: cached.requests };
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as reqs, COALESCE(SUM(input_tokens + output_tokens), 0) as toks
         FROM channel_request_logs
         WHERE account_id = ? AND is_test = 0 AND created_at >= ?`
      )
      .get<{ reqs: number; toks: number }>(accountId, startMs);
    const res = {
      tokens: Number(row?.toks ?? 0),
      requests: Number(row?.reqs ?? 0),
    };
    if (this.usageCache.size > 2048) {
      this.usageCache.clear();
    }
    this.usageCache.set(accountId, { ...res, ts: now, dayStartMs: startMs });
    return res;
  }

  evaluate(account: AccountRecord, enforceAutoDisable = false, now = Date.now()): AccountLimitEvaluation {
    const matching = this.rules.filter(
      (r) =>
        r.enabled &&
        r.channelId === account.channelId &&
        (r.scope === 'channel' || r.accountId === account.id)
    );
    if (matching.length === 0) {
      return { limited: false, todayTokens: 0, todayRequests: 0 };
    }

    const usage = this.getTodayUsage(account.id, now);
    for (const rule of matching) {
      let reason: string | null = null;
      if (
        rule.minRemainCredits !== null &&
        account.remainCredits !== null &&
        !account.quotaDetail?.unlimited &&
        account.remainCredits <= rule.minRemainCredits
      ) {
        reason = `剩余积分 ${account.remainCredits} ≤ 下限 ${rule.minRemainCredits} (${rule.name})`;
      } else if (rule.maxDailyTokens !== null && usage.tokens >= rule.maxDailyTokens) {
        reason = `今日 Tokens ${usage.tokens} ≥ 上限 ${rule.maxDailyTokens} (${rule.name})`;
      } else if (rule.maxDailyRequests !== null && usage.requests >= rule.maxDailyRequests) {
        reason = `今日请求 ${usage.requests} 次 ≥ 上限 ${rule.maxDailyRequests} (${rule.name})`;
      }
      if (reason) {
        if (enforceAutoDisable && rule.action === 'auto-disable' && account.enabled) {
          this.onAutoDisable?.(account.channelId, account.id, reason);
        }
        return {
          limited: true,
          action: rule.action,
          reason,
          ruleId: rule.id,
          todayTokens: usage.tokens,
          todayRequests: usage.requests,
        };
      }
    }

    return { limited: false, todayTokens: usage.tokens, todayRequests: usage.requests };
  }
}
