import { assertSafeProxyHost, isAllowLocalProxy, isAllowLocalUpstream, isResolvedIpSafe } from './ssrf-guard.js';
import { Http2SessionPool } from './http2-pool.js';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';

const DNS_CACHE_TTL_MS = 60_000;
const FREE_SOCKET_IDLE_MS = 45_000;
const PROXY_FREE_SOCKET_IDLE_MS = 110_000;
const dnsCache = new Map();

export function invalidateDnsCache(hostname) {
    const clean = String(hostname || '').trim().toLowerCase();
    if (!clean) return;
    for (const k of Array.from(dnsCache.keys())) {
        if (k.startsWith(`${clean}|`)) dnsCache.delete(k);
    }
}

function attachIdleFreeSocketReaper(agent, maxFreeIdleMs = FREE_SOCKET_IDLE_MS) {
    if (!agent || typeof agent.on !== 'function' || agent._cphIdleReaperAttached) return agent;
    agent._cphIdleReaperAttached = true;
    agent.on('free', (socket) => {
        if (!socket || socket.destroyed) return;
        const onIdleTimeout = () => {
            try { socket.destroy(); } catch {}
        };
        socket._cphIdleTimeoutFn = onIdleTimeout;
        try {
            socket.setTimeout(maxFreeIdleMs, onIdleTimeout);
        } catch {}
    });
    return agent;
}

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
    const preferredFamily = opts?.family || 4;
    const key = `${hostname.toLowerCase()}|${preferredFamily}`;
    const now = Date.now();
    const hit = dnsCache.get(key);
    if (hit && hit.expiresAt > now && Array.isArray(hit.records) && hit.records.length > 0) {
        const idx = hit.cursor % hit.records.length;
        hit.cursor = (idx + 1) % hit.records.length;
        if (wantAll) {
            const rotated = idx === 0 ? hit.records : [...hit.records.slice(idx), ...hit.records.slice(0, idx)];
            cb(null, rotated.map((r) => ({ address: r.address, family: r.family })));
        }
        else {
            const pick = hit.records[idx];
            cb(null, pick.address, pick.family);
        }
        return;
    }
    dns.lookup(hostname, { family: preferredFamily, all: true, verbatim: false }, (err, records) => {
        if (!err && Array.isArray(records) && records.length > 0) {
            if (dnsCache.size > 512)
                dnsCache.clear();
            const clean = records.filter((r) => r && r.address).map((r) => ({ address: r.address, family: r.family }));
            if (clean.length > 0) {
                dnsCache.set(key, { records: clean, cursor: 1 % clean.length, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
                if (wantAll)
                    cb(null, clean.map((r) => ({ address: r.address, family: r.family })));
                else
                    cb(null, clean[0].address, clean[0].family);
                return;
            }
        }
        dns.lookup(hostname, opts || {}, cb);
    });
}
import { SocksProxyAgent } from 'socks-proxy-agent';
import { SocksClient } from 'socks';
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

// Low-latency SOCKS5(h) agent with:
// 1. Per-proxy Pre-Authenticated SOCKS5 Standby Pool (reuses TCP SYN + Greeting + Auth across concurrent requests & different target hosts -> cuts 3 RTTs!)
// 2. Real set_tcp_nodelay: true + SO_KEEPALIVE(15s) (fixing socks@2.8.11 ignoring socketOptions.noDelay)
// 3. Per-agent TLS Session Resumption LRU cache (fixing socks-proxy-agent extending http.Agent & ignoring maxCachedSessions)
// 4. Clean handshake error listener detachment so pooled keep-alive sockets never leak/destroy req
const STANDBY_MAX_PER_PROXY = 2;
const STANDBY_TTL_MS = 50_000;
const STANDBY_ACTIVE_WINDOW_MS = 180_000;
const STANDBY_DIAL_TIMEOUT_MS = 6_000;
const socks5StandbyPools = new Map();

function makeSockStreamReader(sock) {
    let buf = Buffer.alloc(0);
    let waiter = null;
    let errState = null;
    const flush = () => {
        if (!waiter) return;
        if (buf.length >= waiter.n) {
            const out = buf.subarray(0, waiter.n);
            buf = buf.subarray(waiter.n);
            const w = waiter;
            waiter = null;
            clearTimeout(w.timer);
            w.resolve(out);
        } else if (errState) {
            const w = waiter;
            waiter = null;
            clearTimeout(w.timer);
            w.reject(errState);
        }
    };
    const onData = (chunk) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        flush();
    };
    const onError = (err) => {
        errState = err || new Error("SOCKS5 socket error");
        flush();
    };
    const onClose = () => {
        if (!errState) errState = new Error("SOCKS5 socket closed prematurely");
        flush();
    };
    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("close", onClose);
    return {
        readExact(n, timeoutMs = 8_000) {
            return new Promise((resolve, reject) => {
                if (buf.length >= n) {
                    const out = buf.subarray(0, n);
                    buf = buf.subarray(n);
                    resolve(out);
                    return;
                }
                if (errState) {
                    reject(errState);
                    return;
                }
                const timer = setTimeout(() => {
                    waiter = null;
                    reject(new Error("SOCKS5 handshake timeout"));
                }, timeoutMs);
                if (typeof timer.unref === "function") timer.unref();
                waiter = { n, resolve, reject, timer };
            });
        },
        detach() {
            sock.off("data", onData);
            sock.off("error", onError);
            sock.off("close", onClose);
            sock.pause();
            if (buf.length > 0) {
                const rest = buf;
                buf = Buffer.alloc(0);
                sock.unshift(rest);
            }
        },
    };
}

async function dialPreAuthedSocks5(proxy, socketOptions) {
    const connectOpts = {
        host: proxy.host,
        port: proxy.port,
        noDelay: true,
    };
    if (socketOptions?.lookup) connectOpts.lookup = socketOptions.lookup;
    const sock = net.connect(connectOpts);
    const reader = makeSockStreamReader(sock);
    try {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("SOCKS5 proxy TCP connect timeout")), STANDBY_DIAL_TIMEOUT_MS);
            if (typeof t.unref === "function") t.unref();
            const onConn = () => { clearTimeout(t); sock.off("error", onErr); resolve(); };
            const onErr = (e) => { clearTimeout(t); sock.off("connect", onConn); reject(e); };
            sock.once("connect", onConn);
            sock.once("error", onErr);
        });
        try {
            sock.setNoDelay(true);
            sock.setKeepAlive(true, 15_000);
        } catch {}
        const user = proxy.userId != null ? String(proxy.userId) : "";
        const pass = proxy.password != null ? String(proxy.password) : "";
        const hasAuth = user.length > 0 || pass.length > 0;
        if (hasAuth) {
            sock.write(Buffer.from([0x05, 0x01, 0x02]));
            const g = await reader.readExact(2, STANDBY_DIAL_TIMEOUT_MS);
            if (g[0] !== 0x05 || g[1] !== 0x02) throw new Error(`SOCKS5 auth method rejected (${g[1]})`);
            const ub = Buffer.from(user, "utf8");
            const pb = Buffer.from(pass, "utf8");
            if (ub.length > 255 || pb.length > 255) throw new Error("SOCKS5 credentials too long");
            sock.write(Buffer.concat([Buffer.from([0x01, ub.length]), ub, Buffer.from([pb.length]), pb]));
            const a = await reader.readExact(2, STANDBY_DIAL_TIMEOUT_MS);
            if (a[1] !== 0x00) throw new Error(`SOCKS5 auth failed (${a[1]})`);
        } else {
            sock.write(Buffer.from([0x05, 0x01, 0x00]));
            const g = await reader.readExact(2, STANDBY_DIAL_TIMEOUT_MS);
            if (g[0] !== 0x05 || g[1] !== 0x00) throw new Error(`SOCKS5 no-auth rejected (${g[1]})`);
        }
        reader.detach();
        return sock;
    } catch (err) {
        try { reader.detach(); } catch {}
        try { sock.destroy(); } catch {}
        throw err;
    }
}

async function sendSocks5ConnectOnPreAuthed(sock, host, port, timeoutMs = 15_000) {
    const reader = makeSockStreamReader(sock);
    sock.resume();
    try {
        let reqBuf;
        if (net.isIPv4(host)) {
            const parts = host.split(".").map((x) => Number(x));
            reqBuf = Buffer.alloc(10);
            reqBuf[0] = 0x05; reqBuf[1] = 0x01; reqBuf[2] = 0x00; reqBuf[3] = 0x01;
            reqBuf[4] = parts[0]; reqBuf[5] = parts[1]; reqBuf[6] = parts[2]; reqBuf[7] = parts[3];
            reqBuf.writeUInt16BE(port, 8);
        } else {
            const hb = Buffer.from(host, "utf8");
            if (hb.length > 255) throw new Error("SOCKS5 hostname too long");
            reqBuf = Buffer.alloc(4 + 1 + hb.length + 2);
            reqBuf[0] = 0x05; reqBuf[1] = 0x01; reqBuf[2] = 0x00; reqBuf[3] = 0x03;
            reqBuf[4] = hb.length;
            hb.copy(reqBuf, 5);
            reqBuf.writeUInt16BE(port, 5 + hb.length);
        }
        sock.write(reqBuf);
        const h4 = await reader.readExact(4, timeoutMs);
        if (h4[0] !== 0x05) throw new Error(`Invalid SOCKS5 reply version (${h4[0]})`);
        if (h4[1] !== 0x00) {
            const err = new Error(`SOCKS5 CONNECT rejected (code=${h4[1]})`);
            err.isSocksReplyError = true;
            throw err;
        }
        const atyp = h4[3];
        if (atyp === 0x01) {
            await reader.readExact(6, timeoutMs);
        } else if (atyp === 0x04) {
            await reader.readExact(18, timeoutMs);
        } else if (atyp === 0x03) {
            const lb = await reader.readExact(1, timeoutMs);
            await reader.readExact(lb[0] + 2, timeoutMs);
        } else {
            throw new Error(`Unknown SOCKS5 reply ATYP (${atyp})`);
        }
        reader.detach();
        return sock;
    } catch (err) {
        try { reader.detach(); } catch {}
        try { sock.destroy(); } catch {}
        throw err;
    }
}

function getOrCreateStandbyPool(poolKey, proxy, socketOptions) {
    let pool = socks5StandbyPools.get(poolKey);
    if (!pool) {
        if (socks5StandbyPools.size > 64) {
            // Evict stalest pool
            let stalestKey = null;
            let stalestAt = Infinity;
            for (const [k, v] of socks5StandbyPools.entries()) {
                if (v.lastUsedAt < stalestAt) { stalestAt = v.lastUsedAt; stalestKey = k; }
            }
            if (stalestKey) {
                const old = socks5StandbyPools.get(stalestKey);
                if (old) {
                    for (const e of old.ready) { clearTimeout(e.timer); try { e.sock.destroy(); } catch {} }
                    old.ready.length = 0;
                }
                socks5StandbyPools.delete(stalestKey);
            }
        }
        pool = { proxy, socketOptions, ready: [], inFlight: 0, lastUsedAt: Date.now(), backoffUntil: 0 };
        socks5StandbyPools.set(poolKey, pool);
    }
    pool.lastUsedAt = Date.now();
    return pool;
}

function removeStandbyEntry(pool, entry, destroySock = true) {
    clearTimeout(entry.timer);
    entry.sock.off("error", entry.onDead);
    entry.sock.off("close", entry.onDead);
    entry.sock.off("end", entry.onDead);
    entry.sock.off("data", entry.onUnexpected);
    const idx = pool.ready.indexOf(entry);
    if (idx !== -1) pool.ready.splice(idx, 1);
    if (destroySock) {
        try { entry.sock.destroy(); } catch {}
    }
}

function replenishStandbyPool(poolKey, proxy, socketOptions) {
    const pool = getOrCreateStandbyPool(poolKey, proxy, socketOptions);
    const now = Date.now();
    if (now < pool.backoffUntil) return;
    if (now - pool.lastUsedAt > STANDBY_ACTIVE_WINDOW_MS) return;
    const needed = STANDBY_MAX_PER_PROXY - (pool.ready.length + pool.inFlight);
    if (needed <= 0) return;
    for (let i = 0; i < needed; i++) {
        pool.inFlight++;
        dialPreAuthedSocks5(proxy, socketOptions).then((sock) => {
            pool.inFlight = Math.max(0, pool.inFlight - 1);
            if (sock.destroyed || !sock.writable || pool.ready.length >= STANDBY_MAX_PER_PROXY || (Date.now() - pool.lastUsedAt > STANDBY_ACTIVE_WINDOW_MS)) {
                try { sock.destroy(); } catch {}
                return;
            }
            const entry = { sock, createdAt: Date.now(), timer: null, onDead: null, onUnexpected: null };
            entry.onDead = () => removeStandbyEntry(pool, entry, true);
            entry.onUnexpected = () => removeStandbyEntry(pool, entry, true);
            sock.once("error", entry.onDead);
            sock.once("close", entry.onDead);
            sock.once("end", entry.onDead);
            sock.once("data", entry.onUnexpected);
            sock.unref();
            entry.timer = setTimeout(() => {
                removeStandbyEntry(pool, entry, true);
                if (Date.now() - pool.lastUsedAt <= STANDBY_ACTIVE_WINDOW_MS) {
                    replenishStandbyPool(poolKey, proxy, socketOptions);
                }
            }, STANDBY_TTL_MS);
            if (typeof entry.timer.unref === "function") entry.timer.unref();
            pool.ready.push(entry);
        }).catch(() => {
            pool.inFlight = Math.max(0, pool.inFlight - 1);
            pool.backoffUntil = Date.now() + 10_000;
        });
    }
}

function takeStandbySocket(poolKey) {
    const pool = socks5StandbyPools.get(poolKey);
    if (!pool) return null;
    pool.lastUsedAt = Date.now();
    while (pool.ready.length > 0) {
        const entry = pool.ready.shift();
        removeStandbyEntry(pool, entry, false);
        if (!entry.sock.destroyed && entry.sock.writable && (Date.now() - entry.createdAt) < STANDBY_TTL_MS) {
            entry.sock.ref();
            return entry.sock;
        }
        try { entry.sock.destroy(); } catch {}
    }
    return null;
}

export function getSocks5StandbyStats() {
    let ready = 0;
    let inFlight = 0;
    for (const pool of socks5StandbyPools.values()) {
        ready += pool.ready.length;
        inFlight += pool.inFlight;
    }
    return { pools: socks5StandbyPools.size, ready, inFlight };
}

class FastSocks5Agent extends SocksProxyAgent {
    constructor(uri, opts = {}) {
        super(uri, opts);
        this._proxyPoolKey = String(uri);
        this._tlsSessionCache = new Map();
        this._maxCachedSessions = Math.max(8, Number(opts.maxCachedSessions || 64));
    }
    async connect(req, opts) {
        const { shouldLookup, proxy, timeout } = this;
        if (!opts.host) {
            throw new Error("No `host` defined!");
        }
        let { host } = opts;
        const { port, lookup: lookupFn = dns.lookup } = opts;
        if (shouldLookup) {
            host = await new Promise((resolve, reject) => {
                lookupFn(host, {}, (err, res) => (err ? reject(err) : resolve(res)));
            });
        }
        const destPort = typeof port === "number" ? port : parseInt(port, 10);
        const socksOpts = {
            proxy,
            destination: { host, port: destPort },
            command: "connect",
            timeout: timeout ?? undefined,
            set_tcp_nodelay: true,
            socket_options: this.socketOptions ?? undefined,
        };
        let socket = null;
        const canUseStandby = proxy.type === 5 && !net.isIPv6(host);
        if (canUseStandby) {
            const standbySock = takeStandbySocket(this._proxyPoolKey);
            // Warm up / replenish standby pool in background for next concurrent or cross-host request
            replenishStandbyPool(this._proxyPoolKey, proxy, this.socketOptions);
            if (standbySock) {
                try {
                    socket = await sendSocks5ConnectOnPreAuthed(standbySock, host, destPort, timeout ?? 15_000);
                } catch (err) {
                    if (err?.isSocksReplyError) throw err;
                    // Standby socket expired or reset mid-flight: transparently fall back to fresh full handshake
                    socket = null;
                }
            }
        }
        if (!socket) {
            const res = await SocksClient.createConnection(socksOpts);
            socket = res.socket;
        }
        try {
            socket.setNoDelay(true);
            socket.setKeepAlive(true, 15_000);
        } catch {}
        if (timeout !== null) {
            socket.setTimeout(timeout, () => {
                try { req.destroy(); } catch {}
                try { socket.destroy(); } catch {}
            });
        }
        if (opts.secureEndpoint) {
            const servername = opts.servername !== undefined
                ? opts.servername
                : (host && !net.isIP(host) ? host : undefined);
            const alpnKey = Array.isArray(opts.ALPNProtocols) ? opts.ALPNProtocols.join(',') : 'h1';
            const sessionKey = `${servername || host}:${destPort}:${alpnKey}`;
            const cachedSession = this._tlsSessionCache.get(sessionKey);
            const tlsOpts = { ...opts, socket };
            delete tlsOpts.host;
            delete tlsOpts.path;
            delete tlsOpts.port;
            if (servername !== undefined) tlsOpts.servername = servername;
            if (cachedSession) tlsOpts.session = cachedSession;
            const tlsSocket = tls.connect(tlsOpts);
            try { tlsSocket.setNoDelay(true); } catch {}
            tlsSocket.on("session", (session) => {
                if (!session) return;
                if (this._tlsSessionCache.size >= this._maxCachedSessions) {
                    const oldest = this._tlsSessionCache.keys().next().value;
                    if (oldest !== undefined) this._tlsSessionCache.delete(oldest);
                }
                this._tlsSessionCache.set(sessionKey, session);
            });
            const onHandshakeError = () => {
                try { req.destroy(); } catch {}
                try { socket.destroy(); } catch {}
                try { tlsSocket.destroy(); } catch {}
            };
            tlsSocket.once("error", onHandshakeError);
            tlsSocket.once("secureConnect", () => {
                tlsSocket.off("error", onHandshakeError);
            });
            return tlsSocket;
        }
        return socket;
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
        return attachIdleFreeSocketReaper(new FastSocks5Agent(effectiveUrl, {
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 12,
            scheduling: 'lifo',
            noDelay: true,
            maxCachedSessions: 64,
            socketOptions: {
                noDelay: true,
                lookup: createSafeDnsLookup(isAllowLocalProxy()),
            },
        }), PROXY_FREE_SOCKET_IDLE_MS);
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
            return attachIdleFreeSocketReaper(new HttpProxyAgent(trimmed, { ...poolOpts, noDelay: true }), PROXY_FREE_SOCKET_IDLE_MS);
        }
        return attachIdleFreeSocketReaper(new HttpsProxyAgent(trimmed, { ...poolOpts, noDelay: true, maxCachedSessions: 64 }), PROXY_FREE_SOCKET_IDLE_MS);
    }
    throw new Error(`不支持的代理协议: ${proto}`);
}
export class ProxyAgentFactory {
    accountPool = new Map();
    http2Pool;
    constructor(opts = {}) {
        this.http2Pool = opts.http2Pool ?? new Http2SessionPool({
            lookupFactory: () => createSafeDnsLookup(),
            onInvalidateDns: (hostname) => invalidateDnsCache(hostname),
            proxyErrorCtor: EgressProxyUnreachableError,
            ...(opts.http2PoolOptions || {}),
        });
    }
    getAccountCacheKey(account, proxy) {
        if (account?.proxyMode === 'bound') {
            return proxy ? `${proxy.id}|${proxy.url}` : `bound|${account.proxyId ?? 'missing'}`;
        }
        return 'direct';
    }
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
                this.http2Pool?.evictAccount?.(account.id);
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
        const httpsAgent = attachIdleFreeSocketReaper(new https.Agent({
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            maxCachedSessions: 48,
            lookup: createSafeDnsLookup(),
        }));
        const httpAgent = attachIdleFreeSocketReaper(new http.Agent({
            keepAlive: true,
            keepAliveMsecs: 15_000,
            maxSockets: 32,
            maxFreeSockets: 10,
            scheduling: 'lifo',
            lookup: createSafeDnsLookup(),
        }));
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
        const h2Pruned = this.http2Pool?.pruneIdle?.(undefined, now);
        return { evicted, remaining: this.accountPool.size, h2Evicted: h2Pruned?.evicted ?? 0 };
    }
    getPoolStats() {
        let activeSocketEntries = 0;
        for (const entry of this.accountPool.values()) {
            if (this.hasActiveSockets(entry.httpsAgent) || (entry.httpAgent !== entry.httpsAgent && this.hasActiveSockets(entry.httpAgent))) {
                activeSocketEntries++;
            }
        }
        return {
            totalEntries: this.accountPool.size,
            activeSocketEntries,
            h2: this.http2Pool?.getStats?.() ?? null,
        };
    }
    evictAccount(accountId) {
        this.http2Pool?.evictAccount?.(accountId);
        const prefix = `${accountId}::key:`;
        for (const [k, entry] of Array.from(this.accountPool.entries())) {
            if (k === accountId || k.startsWith(prefix)) {
                this.destroyEntry(entry);
                this.accountPool.delete(k);
            }
        }
    }
    evictAll() {
        this.http2Pool?.evictAll?.();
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
