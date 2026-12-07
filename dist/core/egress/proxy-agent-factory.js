import { assertSafeProxyHost, isAllowLocalProxy, isAllowLocalUpstream, isResolvedIpSafe } from './ssrf-guard.js';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const DNS_CACHE_TTL_MS = 60_000;
const dnsCache = new Map();

export function createSafeDnsLookup(allowLocal = isAllowLocalUpstream()) {
    return function safeDnsLookup(hostname, options, callback) {
        let cb = callback;
        let opts = options;
        if (typeof options === 'function') {
            cb = options;
            opts = {};
        }
        cachedDnsLookup(hostname, opts, (err, address, family) => {
            if (err) {
                cb(err);
                return;
            }
            const list = Array.isArray(address) ? address : [{ address, family }];
            for (const item of list) {
                if (!isResolvedIpSafe(item?.address, allowLocal)) {
                    cb(new Error(`安全拦截：域名 ${hostname} 解析到禁止访问的内网/保留 IP (${item?.address})`));
                    return;
                }
            }
            if (Array.isArray(address)) {
                cb(null, address);
            }
            else {
                cb(null, address, family);
            }
        });
    };
}
export function cachedDnsLookup(hostname, options, callback) {
    let cb = callback;
    let opts = options;
    if (typeof options === 'function') {
        cb = options;
        opts = {};
    }
    if (net.isIP(hostname)) {
        const fam = net.isIP(hostname);
        if (opts?.all) {
            cb(null, [{ address: hostname, family: fam }]);
        }
        else {
            cb(null, hostname, fam);
        }
        return;
    }
    const wantAll = Boolean(opts?.all);
    const key = `${hostname.toLowerCase()}|${opts?.family || 4}`;
    const now = Date.now();
    const hit = dnsCache.get(key);
    if (hit && hit.expiresAt > now) {
        if (wantAll) {
            cb(null, [{ address: hit.address, family: hit.family }]);
        }
        else {
            cb(null, hit.address, hit.family);
        }
        return;
    }
    const preferredFamily = opts?.family || 4;
    dns.lookup(hostname, { family: preferredFamily, verbatim: false }, (err, address, family) => {
        if (!err && address) {
            if (dnsCache.size > 512)
                dnsCache.clear();
            dnsCache.set(key, { address, family, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
            if (wantAll)
                cb(null, [{ address, family }]);
            else
                cb(null, address, family);
            return;
        }
        dns.lookup(hostname, opts || {}, cb);
    });
}
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
export class EgressProxyMissingError extends Error {
    code = 'EGRESS_PROXY_MISSING';
    constructor(message) {
        super(message);
        this.name = 'EgressProxyMissingError';
    }
}
export class EgressProxyUnreachableError extends Error {
    causeError;
    code = 'EGRESS_PROXY_UNREACHABLE';
    constructor(message, causeError) {
        super(message);
        this.causeError = causeError;
        this.name = 'EgressProxyUnreachableError';
    }
}
export function redactProxyUrl(rawUrl) {
    if (!rawUrl || !rawUrl.trim())
        return null;
    try {
        const u = new URL(rawUrl.trim());
        if (u.username || u.password) {
            u.username = '***';
            u.password = '';
        }
        return u.toString().replace(/\/$/, '');
    }
    catch {
        return rawUrl.replace(/\/\/[^/@]+@/, '//***@');
    }
}
export function buildAgentForProxyUrl(proxyUrl, targetProtocol = 'https:') {
    const trimmed = proxyUrl.trim();
    const parsed = new URL(trimmed);
    assertSafeProxyHost(parsed.hostname);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'socks5h:' || proto === 'socks5:' || proto === 'socks4:' || proto === 'socks4a:' || proto === 'socks:') {
        // Auto-upgrade socks5:// -> socks5h:// and socks4:// -> socks4a:// so remote DNS is ALWAYS performed on the SOCKS proxy (zero local DNS leaks).
        // IMPORTANT: Do NOT set `timeout` on SocksProxyAgent because socks-proxy-agent leaves socket.setTimeout
        // armed permanently after handshake, which silently destroys long LLM streams (>30s) and pooled sockets.
        const effectiveUrl = proto === 'socks5:' || proto === 'socks:'
            ? trimmed.replace(/^socks5?:/i, 'socks5h:')
            : proto === 'socks4:'
                ? trimmed.replace(/^socks4:/i, 'socks4a:')
                : trimmed;
        return new SocksProxyAgent(effectiveUrl, {
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            socketOptions: {
                lookup: createSafeDnsLookup(isAllowLocalProxy()),
            },
        });
    }
    if (proto === 'http:' || proto === 'https:') {
        const poolOpts = {
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            lookup: createSafeDnsLookup(isAllowLocalProxy()),
        };
        if (targetProtocol === 'http:') {
            return new HttpProxyAgent(trimmed, poolOpts);
        }
        return new HttpsProxyAgent(trimmed, { ...poolOpts, maxCachedSessions: 48 });
    }
    throw new Error(`不支持的代理协议: ${proto}`);
}
export class ProxyAgentFactory {
    accountPool = new Map();
    getAgentForAccount(account, proxy, targetProtocol = 'https:') {
        const now = Date.now();
        if (account.proxyMode === 'bound') {
            if (!account.proxyId || !proxy) {
                throw new EgressProxyMissingError(`账号 [${account.id}] 已设为绑定代理模式，但未找到对应代理节点 (${account.proxyId ?? 'null'})，已触发 Fail-Closed 阻断，禁止回退直连`);
            }
            const cacheKey = `${proxy.id}|${proxy.url}`;
            const existing = this.accountPool.get(account.id);
            if (existing && existing.cacheKey === cacheKey) {
                existing.lastUsedAt = now;
                return targetProtocol === 'http:' ? existing.httpAgent : existing.httpsAgent;
            }
            if (existing) {
                this.destroyEntry(existing);
            }
            const httpsAgent = buildAgentForProxyUrl(proxy.url, 'https:');
            const httpAgent = proxy.protocol === 'http' || proxy.protocol === 'https'
                ? buildAgentForProxyUrl(proxy.url, 'http:')
                : httpsAgent;
            this.accountPool.set(account.id, { cacheKey, httpsAgent, httpAgent, lastUsedAt: now });
            return targetProtocol === 'http:' ? httpAgent : httpsAgent;
        }
        // Explicit direct mode: still isolate Keep-Alive pool per accountId
        const cacheKey = 'direct';
        const existing = this.accountPool.get(account.id);
        if (existing && existing.cacheKey === cacheKey) {
            existing.lastUsedAt = now;
            return targetProtocol === 'http:' ? existing.httpAgent : existing.httpsAgent;
        }
        if (existing) {
            this.destroyEntry(existing);
        }
        const httpsAgent = new https.Agent({
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            maxCachedSessions: 48,
            lookup: createSafeDnsLookup(),
        });
        const httpAgent = new http.Agent({
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            lookup: createSafeDnsLookup(),
        });
        this.accountPool.set(account.id, { cacheKey, httpsAgent, httpAgent, lastUsedAt: now });
        return targetProtocol === 'http:' ? httpAgent : httpsAgent;
    }
    hasActiveSockets(agent) {
        if (!agent || typeof agent !== 'object')
            return false;
        const sockets = agent.sockets;
        if (sockets && typeof sockets === 'object') {
            for (const list of Object.values(sockets)) {
                if (Array.isArray(list) && list.length > 0)
                    return true;
            }
        }
        return false;
    }
    pruneIdle(maxIdleMs = 30 * 60_000, now = Date.now()) {
        const threshold = Math.max(1_000, Number(maxIdleMs || 30 * 60_000));
        let evicted = 0;
        for (const [k, entry] of Array.from(this.accountPool.entries())) {
            const idleMs = now - Number(entry.lastUsedAt || 0);
            if (idleMs < threshold)
                continue;
            if (this.hasActiveSockets(entry.httpsAgent) || (entry.httpAgent !== entry.httpsAgent && this.hasActiveSockets(entry.httpAgent))) {
                entry.lastUsedAt = now;
                continue;
            }
            this.destroyEntry(entry);
            this.accountPool.delete(k);
            evicted++;
        }
        return { evicted, remaining: this.accountPool.size };
    }
    getPoolStats() {
        let activeSocketEntries = 0;
        for (const entry of this.accountPool.values()) {
            if (this.hasActiveSockets(entry.httpsAgent) || (entry.httpAgent !== entry.httpsAgent && this.hasActiveSockets(entry.httpAgent))) {
                activeSocketEntries++;
            }
        }
        return { totalEntries: this.accountPool.size, activeSocketEntries };
    }
    evictAccount(accountId) {
        const prefix = `${accountId}::key:`;
        for (const [k, entry] of Array.from(this.accountPool.entries())) {
            if (k === accountId || k.startsWith(prefix)) {
                this.destroyEntry(entry);
                this.accountPool.delete(k);
            }
        }
    }
    evictAll() {
        for (const entry of this.accountPool.values()) {
            this.destroyEntry(entry);
        }
        this.accountPool.clear();
    }
    destroyEntry(entry) {
        try {
            entry.httpsAgent.destroy();
        }
        catch {
            // ignore
        }
        if (entry.httpAgent !== entry.httpsAgent) {
            try {
                entry.httpAgent.destroy();
            }
            catch {
                // ignore
            }
        }
    }
}
//# sourceMappingURL=proxy-agent-factory.js.map