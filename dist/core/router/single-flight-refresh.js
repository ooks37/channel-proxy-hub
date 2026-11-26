/**
 * Prevents thundering-herd concurrent token refreshes for the same accountId.
 * Only 1 upstream refresh request (through the account's bound proxy) runs at a time;
 * concurrent callers await and share the exact same promise result.
 */
export class SingleFlightRefreshMutex {
    inflight = new Map();
    async runExclusive(accountId, fn) {
        const existing = this.inflight.get(accountId);
        if (existing) {
            return existing;
        }
        const promise = (async () => {
            try {
                return await fn();
            }
            finally {
                this.inflight.delete(accountId);
            }
        })();
        this.inflight.set(accountId, promise);
        return promise;
    }
    isRefreshing(accountId) {
        return this.inflight.has(accountId);
    }
}
//# sourceMappingURL=single-flight-refresh.js.map