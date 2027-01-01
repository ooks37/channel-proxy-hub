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

// Re-read after upstream I/O: an administrator may have replaced credentials,
// disabled the account or deleted it while the shared refresh was running.
export async function refreshCurrentAccount(deps, channelId, account, refresh, requireEnabled = true) {
    const read = () => deps.accountRepo.getById(channelId, account.id);
    const unavailable = a => !a || (requireEnabled && !a.enabled);
    const rotated = a => ({ account: a, credentials: a.credentials, alreadyRotated: true });
    const fresh = read();
    if (unavailable(fresh)) return { skippedDisabled: true };
    const snapshot = JSON.stringify(fresh.credentials);
    if (snapshot !== JSON.stringify(account.credentials)) return rotated(fresh);
    let result, failure;
    try {
        result = await refresh(structuredClone(fresh));
    } catch (err) {
        failure = err;
    }
    const current = read();
    if (unavailable(current) || (fresh.enabled && !current.enabled)) return { skippedDisabled: true };
    if (snapshot !== JSON.stringify(current.credentials)) return rotated(current);
    if (failure) throw failure;
    if (!result?.credentials) return null;
    const nowMs = Date.now();
    const rawRef = Number(result.credentials.refreshedAt ?? 0);
    const stampedCreds = {
        ...result.credentials,
        refreshedAt: Number.isFinite(rawRef) && rawRef > 0 ? rawRef : nowMs,
    };
    const updated = deps.accountRepo.update(channelId, account.id, {
        credentials: stampedCreds, cooldownUntil: null, lastError: null,
    });
    if (!updated) return { skippedDisabled: true };
    const cooldowns = deps.cooldownRepo;
    (cooldowns?.clearAuthCooldowns ?? cooldowns?.clearAccountCooldowns)?.call(cooldowns, account.id);
    return { account: updated, credentials: updated.credentials, alreadyRotated: false };
}
