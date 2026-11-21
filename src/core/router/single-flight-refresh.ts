/**
 * Prevents thundering-herd concurrent token refreshes for the same accountId.
 * Only 1 upstream refresh request (through the account's bound proxy) runs at a time;
 * concurrent callers await and share the exact same promise result.
 */
export class SingleFlightRefreshMutex {
  private readonly inflight = new Map<string, Promise<unknown>>();

  async runExclusive<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(accountId);
    if (existing) {
      return existing as Promise<T>;
    }
    const promise = (async () => {
      try {
        return await fn();
      } finally {
        this.inflight.delete(accountId);
      }
    })();
    this.inflight.set(accountId, promise);
    return promise;
  }

  isRefreshing(accountId: string): boolean {
    return this.inflight.has(accountId);
  }
}
