import type { AccountRecord } from '../../types/channel.js';

export type AccountSortStrategy = 'expiry-first' | 'balance-first' | 'round-robin' | 'priority';

export function isAccountEligible(
  account: AccountRecord,
  inFlightCount: number,
  now: number,
  excludedIds?: Set<string>
): boolean {
  if (!account.enabled) return false;
  if (excludedIds?.has(account.id)) return false;
  if (account.cooldownUntil && account.cooldownUntil > now) return false;
  if (account.remainCredits !== null && account.remainCredits <= 0) return false;
  const maxConc = Math.max(1, account.maxConcurrency || 2);
  if (inFlightCount >= maxConc) return false;
  return true;
}

/**
 * Sorts eligible accounts according to strategy:
 * - expiry-first (FEFO): accounts with nearestExpiryAt > now come first (earliest expiry first);
 *   ties broken by higher remaining balance, then lower inFlight ratio, then priority.
 */
export function sortEligibleAccounts(
  accounts: AccountRecord[],
  strategy: AccountSortStrategy,
  inFlightMap: Map<string, number>,
  rrCursor: number,
  now: number
): AccountRecord[] {
  const list = [...accounts];

  if (strategy === 'round-robin' && list.length > 1) {
    const offset = rrCursor % list.length;
    return [...list.slice(offset), ...list.slice(0, offset)];
  }

  // Build rotated index map so equal-rank accounts distribute evenly instead of hammering account #0
  const rrOrder = new Map<string, number>();
  const len = Math.max(1, list.length);
  const offset = rrCursor % len;
  for (let i = 0; i < list.length; i++) {
    rrOrder.set(list[i].id, (i - offset + len) % len);
  }

  list.sort((a, b) => {
    if (strategy === 'expiry-first') {
      const aExp = a.nearestExpiryAt && a.nearestExpiryAt > now ? a.nearestExpiryAt : Number.MAX_SAFE_INTEGER;
      const bExp = b.nearestExpiryAt && b.nearestExpiryAt > now ? b.nearestExpiryAt : Number.MAX_SAFE_INTEGER;
      if (aExp !== bExp) return aExp - bExp;
      // Treat unknown/unlimited (null) as high capacity rather than 0
      const aBal = a.remainCredits ?? Number.MAX_SAFE_INTEGER;
      const bBal = b.remainCredits ?? Number.MAX_SAFE_INTEGER;
      if (aBal !== bBal) return bBal - aBal;
    } else if (strategy === 'balance-first') {
      const aBal = a.remainCredits ?? Number.MAX_SAFE_INTEGER;
      const bBal = b.remainCredits ?? Number.MAX_SAFE_INTEGER;
      if (aBal !== bBal) return bBal - aBal;
    }

    if (a.priority !== b.priority) return a.priority - b.priority;
    const aLoad = (inFlightMap.get(a.id) ?? 0) / Math.max(1, a.maxConcurrency || 2);
    const bLoad = (inFlightMap.get(b.id) ?? 0) / Math.max(1, b.maxConcurrency || 2);
    if (aLoad !== bLoad) return aLoad - bLoad;
    return (rrOrder.get(a.id) ?? 0) - (rrOrder.get(b.id) ?? 0);
  });

  return list;
}
