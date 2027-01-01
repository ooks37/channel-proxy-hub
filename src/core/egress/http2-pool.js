import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { assertSafeOutboundUrl } from './ssrf-guard.js';

const {
    HTTP2_HEADER_METHOD,
    HTTP2_HEADER_PATH,
    HTTP2_HEADER_SCHEME,
    HTTP2_HEADER_AUTHORITY,
    HTTP2_HEADER_STATUS,
    NGHTTP2_CANCEL,
    NGHTTP2_REFUSED_STREAM,
} = http2.constants;

// RFC 7540 / RFC 9113 forbids connection-specific headers in HTTP/2 requests.
const FORBIDDEN_H2_REQ_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
    'host',
]);

const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_PING_TIMEOUT_MS = 8_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_REWARM_WINDOW_MS = 3 * 60_000;
const DEFAULT_H1_ONLY_TTL_MS = 10 * 60_000;
const DEFAULT_DIAL_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_SESSIONS_PER_KEY = 4;
const DEFAULT_MAX_POOL_KEYS = 256;
const DEFAULT_MAX_TLS_SESSIONS = 64;

function makeAbortError(signal) {
    if (signal?.reason instanceof Error) {
        return signal.reason;
    }
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
}

function serializeRequestBody(body, headers) {
    if (body === undefined || body === null)
        return undefined;
    if (Buffer.isBuffer(body))
        return body;
    if (typeof body === 'string')
        return Buffer.from(body, 'utf-8');
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (!hasContentType) {
        headers['Content-Type'] = 'application/json';
    }
    return Buffer.from(JSON.stringify(body), 'utf-8');
}

function buildH2RequestHeaders(parsed, method, rawHeaders, isStream, payload) {
    const out = {
        [HTTP2_HEADER_METHOD]: String(method || 'GET').toUpperCase(),
        [HTTP2_HEADER_PATH]: `${parsed.pathname || '/'}${parsed.search || ''}`,
        [HTTP2_HEADER_SCHEME]: 'https',
        [HTTP2_HEADER_AUTHORITY]: parsed.host,
    };
    let hasAcceptEncoding = false;
    let hasContentLength = false;
    for (const [rawKey, rawVal] of Object.entries(rawHeaders || {})) {
        if (rawVal === undefined || rawVal === null)
            continue;
        const key = String(rawKey).trim().toLowerCase();
        if (!key || key.startsWith(':') || FORBIDDEN_H2_REQ_HEADERS.has(key))
            continue;
        if (key === 'te') {
            if (String(rawVal).trim().toLowerCase() !== 'trailers')
                continue;
        }
        if (key === 'accept-encoding')
            hasAcceptEncoding = true;
        if (key === 'content-length')
            hasContentLength = true;
        out[key] = Array.isArray(rawVal) ? rawVal.map((v) => String(v)) : String(rawVal);
    }
    if (!hasAcceptEncoding) {
        out['accept-encoding'] = isStream ? 'identity' : 'gzip, deflate, br';
    }
    if (payload && !hasContentLength) {
        out['content-length'] = String(payload.byteLength);
    }
    return out;
}

function normalizeH2ResponseHeaders(rawHeaders) {
    const normalized = {};
    for (const [k, v] of Object.entries(rawHeaders || {})) {
        if (k.startsWith(':'))
            continue;
        normalized[k.toLowerCase()] = v;
    }
    return normalized;
}

function waitForSignalOrTimeout(promise, { signal, timeoutMs, timeoutMessage }) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(makeAbortError(signal));
            return;
        }
        let settled = false;
        let timer = null;
        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };
        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(makeAbortError(signal));
        };
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                const err = new Error(timeoutMessage || `HTTP/2 连接超时 (${timeoutMs}ms)`);
                err.code = 'ETIMEDOUT';
                err._neverConnected = true;
                reject(err);
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
        }
        promise.then(
            (val) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(val);
            },
            (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            },
        );
    });
}

function waitForTlsSecureConnect(tlsSock, timeoutMs) {
    return new Promise((resolve, reject) => {
        if (tlsSock.destroyed) {
            const err = new Error('TLS socket closed before handshake');
            err._neverConnected = true;
            reject(err);
            return;
        }
        if (tlsSock._secureEstablished) {
            resolve(tlsSock);
            return;
        }
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            tlsSock.off('secureConnect', onSecure);
            tlsSock.off('error', onErr);
            tlsSock.off('close', onClose);
        };
        const onSecure = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(tlsSock);
        };
        const onErr = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err && typeof err === 'object') err._neverConnected = true;
            reject(err);
        };
        const onClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
            const err = new Error('TLS handshake closed prematurely');
            err._neverConnected = true;
            reject(err);
        };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            try { tlsSock.destroy(); } catch {}
            const err = new Error(`TLS 握手超时 (${timeoutMs}ms)`);
            err.code = 'ETIMEDOUT';
            err._neverConnected = true;
            reject(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        tlsSock.once('secureConnect', onSecure);
        tlsSock.once('error', onErr);
        tlsSock.once('close', onClose);
    });
}

/**
 * Per-account, Fail-Closed HTTP/2 multiplexed upstream session pool.
 *
 * Benefits:
 * - Single TLS + SOCKS5/HTTP proxy tunnel serves all concurrent requests to the same origin (0 extra handshakes).
 * - Periodic 9-byte HTTP/2 PING frames keep Cloudflare / residential SOCKS5 NAT tunnels warm across long pauses.
 * - Single-flight dial deduplication: N concurrent cold requests share 1 handshake instead of N.
 * - Automatic ALPN fallback: HTTP/1.1-only upstreams are cached in h1OnlyMap and transparently fall back to HTTP/1.1.
 * - Strict per-(accountId, proxyCacheKey, origin) isolation: zero cross-account connection sharing.
 */
export class Http2SessionPool {
    constructor(opts = {}) {
        this.pingIntervalMs = Math.max(50, Number(opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS));
        this.pingTimeoutMs = Math.max(50, Number(opts.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS));
        this.idleTtlMs = Math.max(200, Number(opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
        this.rewarmWindowMs = Math.max(0, Number(opts.rewarmWindowMs ?? DEFAULT_REWARM_WINDOW_MS));
        this.h1OnlyTtlMs = Math.max(1_000, Number(opts.h1OnlyTtlMs ?? DEFAULT_H1_ONLY_TTL_MS));
        this.dialTimeoutMs = Math.max(500, Number(opts.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS));
        this.maxSessionsPerKey = Math.max(1, Number(opts.maxSessionsPerKey ?? DEFAULT_MAX_SESSIONS_PER_KEY));
        this.maxPoolKeys = Math.max(8, Number(opts.maxPoolKeys ?? DEFAULT_MAX_POOL_KEYS));
        this.tlsOptions = opts.tlsOptions ? { ...opts.tlsOptions } : null;
        this.lookupFactory = opts.lookupFactory || null;
        this.onInvalidateDns = opts.onInvalidateDns || null;
        this.proxyErrorCtor = opts.proxyErrorCtor || null;

        // poolKey -> { accountId, proxyCacheKey, origin, sessions: SessionEntry[], lastRequestAt, rewarmBackoffUntil, dialContext }
        this.buckets = new Map();
        // poolKey -> Promise<SessionEntry | { alpnH2: false }>
        this.connecting = new Map();
        // poolKey -> expiresAt (ms)
        this.h1Only = new Map();
        // origin -> Buffer (TLS session ticket for fast direct reconnects)
        this.directTlsSessions = new Map();

        // Counters for observability & verification
        this.metrics = {
            sessionsCreated: 0,
            streamsOpened: 0,
            streamsReused: 0,
            pingsSent: 0,
            pingsFailed: 0,
            h1Fallbacks: 0,
            rewarmsTriggered: 0,
        };
    }

    isEnabled() {
        return String(process.env.CPH_DISABLE_HTTP2 || '').trim().toLowerCase() !== 'true';
    }

    makePoolKey(accountId, proxyCacheKey, origin) {
        return `${String(accountId || 'anon')}|${String(proxyCacheKey || 'direct')}|${String(origin || '')}`;
    }

    isMarkedH1Only(poolKey, now = Date.now()) {
        const exp = this.h1Only.get(poolKey);
        if (!exp) return false;
        if (exp <= now) {
            this.h1Only.delete(poolKey);
            return false;
        }
        return true;
    }

    markH1Only(poolKey) {
        if (this.h1Only.size > this.maxPoolKeys * 2) {
            const oldest = this.h1Only.keys().next().value;
            if (oldest !== undefined) this.h1Only.delete(oldest);
        }
        this.h1Only.set(poolKey, Date.now() + this.h1OnlyTtlMs);
        this.metrics.h1Fallbacks++;
    }

    shouldTryH2(accountId, proxyCacheKey, parsedUrl, options = {}) {
        if (!this.isEnabled()) return false;
        if (options.forceHttp1) return false;
        if (!parsedUrl || parsedUrl.protocol !== 'https:') return false;
        const poolKey = this.makePoolKey(accountId, proxyCacheKey, parsedUrl.origin);
        return !this.isMarkedH1Only(poolKey);
    }

    getOrCreateBucket(poolKey, accountId, proxyCacheKey, origin, dialContext) {
        let bucket = this.buckets.get(poolKey);
        if (!bucket) {
            if (this.buckets.size >= this.maxPoolKeys) {
                this.evictStalestIdleBucket();
            }
            bucket = {
                poolKey,
                accountId: String(accountId || 'anon'),
                proxyCacheKey: String(proxyCacheKey || 'direct'),
                origin,
                sessions: [],
                lastRequestAt: Date.now(),
                rewarmBackoffUntil: 0,
                dialContext: dialContext || null,
            };
            this.buckets.set(poolKey, bucket);
        } else if (dialContext) {
            bucket.dialContext = dialContext;
        }
        return bucket;
    }

    evictStalestIdleBucket() {
        let targetKey = null;
        let oldestAt = Infinity;
        for (const [k, b] of this.buckets.entries()) {
            const hasActive = b.sessions.some((s) => s.activeStreams > 0);
            if (hasActive) continue;
            if (b.lastRequestAt < oldestAt) {
                oldestAt = b.lastRequestAt;
                targetKey = k;
            }
        }
        if (targetKey) {
            const b = this.buckets.get(targetKey);
            if (b) {
                for (const entry of [...b.sessions]) {
                    this.teardownEntry(b, entry, true);
                }
            }
            this.buckets.delete(targetKey);
        }
    }

    pickReadySession(bucket) {
        let best = null;
        for (const entry of bucket.sessions) {
            if (entry.draining || entry.closed || entry.session.closed || entry.session.destroyed) {
                continue;
            }
            if (entry.activeStreams >= entry.maxConcurrentStreams) {
                continue;
            }
            if (!best || entry.activeStreams < best.activeStreams) {
                best = entry;
            }
        }
        return best;
    }

    wrapProxyError(err, isBoundProxy, proxyLabel) {
        if (!isBoundProxy) return err;
        if (this.proxyErrorCtor && err instanceof this.proxyErrorCtor) return err;
        if (err?.code === 'EGRESS_PROXY_UNREACHABLE' || err?.code === 'EGRESS_PROXY_MISSING') return err;
        const msg = `绑定代理 [${proxyLabel}] 出站失败（Fail-Closed 已阻断，严禁回退直连）: ${err?.message || String(err)}`;
        const wrapped = this.proxyErrorCtor ? new this.proxyErrorCtor(msg, err) : new Error(msg);
        if (!this.proxyErrorCtor) {
            wrapped.code = 'EGRESS_PROXY_UNREACHABLE';
            wrapped.causeError = err;
        }
        if (err?._reusedSocket) wrapped._reusedSocket = true;
        if (err?._neverConnected) wrapped._neverConnected = true;
        if (err?._h2RefusedStream) wrapped._h2RefusedStream = true;
        return wrapped;
    }

    async dialTlsSocket(agent, parsed, isBoundProxy, proxyLabel, timeoutMs) {
        const host = parsed.hostname;
        const port = parsed.port ? Number(parsed.port) : 443;
        const servername = net.isIP(host) ? undefined : host;
        const extraTls = this.tlsOptions || {};

        // Path 1: Proxy agent (FastSocks5Agent / HttpsProxyAgent) with custom connect()
        if (agent && typeof agent.connect === 'function') {
            const dummyReq = new EventEmitter();
            dummyReq.destroy = () => {};
            let proxyConnectStatus = 0;
            dummyReq.once('proxyConnect', (connectInfo) => {
                proxyConnectStatus = Number(connectInfo?.statusCode || 0);
            });
            let sock;
            try {
                sock = await agent.connect(dummyReq, {
                    host,
                    port,
                    servername,
                    secureEndpoint: true,
                    ALPNProtocols: ['h2', 'http/1.1'],
                    ...extraTls,
                });
            } catch (err) {
                if (err && typeof err === 'object') err._neverConnected = true;
                throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
            }
            if (isBoundProxy && proxyConnectStatus === 407) {
                try { sock?.destroy?.(); } catch {}
                const msg = `绑定代理 [${proxyLabel}] 返回 407 Proxy Authentication Required，请检查代理账号密码（已阻断）`;
                const err = this.proxyErrorCtor ? new this.proxyErrorCtor(msg) : new Error(msg);
                throw err;
            }
            if (proxyConnectStatus && proxyConnectStatus !== 200) {
                try { sock?.destroy?.(); } catch {}
                const err = new Error(`代理隧道 CONNECT 返回 HTTP ${proxyConnectStatus}`);
                err._neverConnected = true;
                throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
            }
            // Required by https-proxy-agent which pauses the socket until 'socket' is emitted on req
            try { dummyReq.emit('socket', sock); } catch {}
            try {
                await waitForTlsSecureConnect(sock, timeoutMs);
            } catch (err) {
                try { sock?.destroy?.(); } catch {}
                throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
            }
            return sock;
        }

        // Path 2: Direct HTTPS (using SSRF-safe DNS lookup + TLS session resumption cache)
        const connectOpts = { host, port, noDelay: true };
        if (typeof this.lookupFactory === 'function') {
            connectOpts.lookup = this.lookupFactory();
        }
        const rawSock = net.connect(connectOpts);
        try {
            await new Promise((resolve, reject) => {
                let settled = false;
                const cleanup = () => {
                    clearTimeout(t);
                    rawSock.off('connect', onConn);
                    rawSock.off('error', onErr);
                };
                const onConn = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                };
                const onErr = (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (err && typeof err === 'object') err._neverConnected = true;
                    reject(err);
                };
                const t = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    try { rawSock.destroy(); } catch {}
                    const err = new Error(`TCP 连接超时 (${timeoutMs}ms)`);
                    err.code = 'ETIMEDOUT';
                    err._neverConnected = true;
                    reject(err);
                }, timeoutMs);
                if (typeof t.unref === 'function') t.unref();
                rawSock.once('connect', onConn);
                rawSock.once('error', onErr);
            });
        } catch (err) {
            if (!isBoundProxy && typeof this.onInvalidateDns === 'function') {
                this.onInvalidateDns(parsed.hostname);
            }
            try { rawSock.destroy(); } catch {}
            throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
        }
        try {
            rawSock.setNoDelay(true);
            rawSock.setKeepAlive(true, 15_000);
        } catch {}

        const cachedSession = this.directTlsSessions.get(parsed.origin);
        const tlsSock = tls.connect({
            socket: rawSock,
            servername,
            ALPNProtocols: ['h2', 'http/1.1'],
            ...(cachedSession ? { session: cachedSession } : {}),
            ...extraTls,
        });
        try { tlsSock.setNoDelay(true); } catch {}
        tlsSock.on('session', (sess) => {
            if (!sess) return;
            if (this.directTlsSessions.size >= DEFAULT_MAX_TLS_SESSIONS) {
                const oldest = this.directTlsSessions.keys().next().value;
                if (oldest !== undefined) this.directTlsSessions.delete(oldest);
            }
            this.directTlsSessions.set(parsed.origin, sess);
        });
        try {
            await waitForTlsSecureConnect(tlsSock, timeoutMs);
        } catch (err) {
            if (!isBoundProxy && typeof this.onInvalidateDns === 'function') {
                this.onInvalidateDns(parsed.hostname);
            }
            try { tlsSock.destroy(); } catch {}
            throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
        }
        return tlsSock;
    }

    async dialSessionEntry(bucket, parsed, agent, isBoundProxy, proxyLabel, maxHeaderSize) {
        const tlsSock = await this.dialTlsSocket(agent, parsed, isBoundProxy, proxyLabel, this.dialTimeoutMs);
        if (tlsSock.alpnProtocol !== 'h2') {
            try { tlsSock.destroy(); } catch {}
            this.markH1Only(bucket.poolKey);
            return { alpnH2: false, alpnProtocol: tlsSock.alpnProtocol || 'http/1.1' };
        }
        try {
            tlsSock.setTimeout(0);
            tlsSock.setNoDelay(true);
            tlsSock.setKeepAlive(true, 15_000);
        } catch {}
        // Prevent any unhandled socket error after HTTP/2 takes ownership
        tlsSock.on('error', () => {});

        const h2Opts = {
            createConnection: () => tlsSock,
            peerMaxConcurrentStreams: 100,
        };
        if (Number(maxHeaderSize) > 0) {
            h2Opts.settings = {
                maxHeaderListSize: Math.min(Math.max(Number(maxHeaderSize), 8192), 1024 * 1024),
            };
        }
        const session = http2.connect(parsed.origin, h2Opts);

        const entry = {
            session,
            socket: tlsSock,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            activeStreams: 0,
            totalStreams: 0,
            maxConcurrentStreams: 100,
            draining: false,
            closed: false,
            pingTimer: null,
            pingInFlight: false,
        };

        try {
            await new Promise((resolve, reject) => {
                let settled = false;
                const cleanup = () => {
                    clearTimeout(t);
                    session.off('connect', onConn);
                    session.off('error', onErr);
                    session.off('close', onClose);
                };
                const onConn = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                };
                const onErr = (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (err && typeof err === 'object') err._neverConnected = true;
                    reject(err);
                };
                const onClose = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    const err = new Error('HTTP/2 session closed before connect');
                    err._neverConnected = true;
                    reject(err);
                };
                const t = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    try { session.destroy(); } catch {}
                    const err = new Error(`HTTP/2 SETTINGS 握手超时 (${this.dialTimeoutMs}ms)`);
                    err.code = 'ETIMEDOUT';
                    err._neverConnected = true;
                    reject(err);
                }, this.dialTimeoutMs);
                if (typeof t.unref === 'function') t.unref();
                session.once('connect', onConn);
                session.once('error', onErr);
                session.once('close', onClose);
            });
        } catch (err) {
            try { session.destroy(); } catch {}
            throw this.wrapProxyError(err, isBoundProxy, proxyLabel);
        }

        const initialMax = Number(session.remoteSettings?.maxConcurrentStreams || 100);
        if (Number.isFinite(initialMax) && initialMax > 0) {
            entry.maxConcurrentStreams = Math.min(Math.max(1, initialMax), 256);
        }

        this.attachSessionLifecycle(bucket, entry);
        bucket.sessions.push(entry);
        this.metrics.sessionsCreated++;
        return entry;
    }

    attachSessionLifecycle(bucket, entry) {
        const { session } = entry;
        session.on('remoteSettings', (settings) => {
            const max = Number(settings?.maxConcurrentStreams);
            if (Number.isFinite(max) && max > 0) {
                entry.maxConcurrentStreams = Math.min(Math.max(1, max), 256);
            }
        });
        session.on('goaway', () => {
            entry.draining = true;
            if (entry.activeStreams === 0) {
                this.teardownEntry(bucket, entry, false);
            }
            this.maybeProactiveRewarm(bucket);
        });
        session.on('error', () => {
            const wasActiveWindow = (Date.now() - bucket.lastRequestAt) < this.rewarmWindowMs;
            this.teardownEntry(bucket, entry, true);
            if (wasActiveWindow) {
                this.maybeProactiveRewarm(bucket);
            }
        });
        session.on('close', () => {
            const hadPingFailure = entry._pingFailed;
            this.teardownEntry(bucket, entry, false);
            if (hadPingFailure) {
                this.maybeProactiveRewarm(bucket);
            }
        });
        // Keep session unref'd while idle so Node / test runners exit cleanly
        if (entry.activeStreams === 0) {
            try { session.unref(); } catch {}
        }
        entry.pingTimer = setInterval(() => {
            this.runKeepAliveTick(bucket, entry);
        }, this.pingIntervalMs);
        if (typeof entry.pingTimer.unref === 'function') {
            entry.pingTimer.unref();
        }
    }

    runKeepAliveTick(bucket, entry) {
        if (entry.closed || entry.session.closed || entry.session.destroyed) {
            this.teardownEntry(bucket, entry, false);
            return;
        }
        const now = Date.now();
        if (entry.activeStreams === 0 && (now - entry.lastActivityAt) >= this.idleTtlMs) {
            // Idle past TTL: gracefully close without re-warming
            this.teardownEntry(bucket, entry, false);
            if (bucket.sessions.length === 0) {
                this.buckets.delete(bucket.poolKey);
            }
            return;
        }
        if (entry.draining || entry.pingInFlight) {
            return;
        }
        entry.pingInFlight = true;
        this.metrics.pingsSent++;
        let finished = false;
        const pingTimer = setTimeout(() => {
            if (finished) return;
            finished = true;
            entry.pingInFlight = false;
            entry._pingFailed = true;
            this.metrics.pingsFailed++;
            this.teardownEntry(bucket, entry, true);
            this.maybeProactiveRewarm(bucket);
        }, this.pingTimeoutMs);
        if (typeof pingTimer.unref === 'function') pingTimer.unref();
        try {
            entry.session.ping((err) => {
                if (finished) return;
                finished = true;
                clearTimeout(pingTimer);
                entry.pingInFlight = false;
                if (err) {
                    entry._pingFailed = true;
                    this.metrics.pingsFailed++;
                    this.teardownEntry(bucket, entry, true);
                    this.maybeProactiveRewarm(bucket);
                }
            });
        } catch {
            if (!finished) {
                finished = true;
                clearTimeout(pingTimer);
                entry.pingInFlight = false;
                entry._pingFailed = true;
                this.metrics.pingsFailed++;
                this.teardownEntry(bucket, entry, true);
                this.maybeProactiveRewarm(bucket);
            }
        }
    }

    maybeProactiveRewarm(bucket) {
        if (this.rewarmWindowMs <= 0) return;
        if (!this.buckets.has(bucket.poolKey)) return;
        if (!bucket.dialContext) return;
        if (this.isMarkedH1Only(bucket.poolKey)) return;
        const now = Date.now();
        if ((now - bucket.lastRequestAt) >= this.rewarmWindowMs) return;
        if (now < bucket.rewarmBackoffUntil) return;
        if (this.connecting.has(bucket.poolKey)) return;
        const healthy = bucket.sessions.some((s) => !s.draining && !s.closed && !s.session.closed && !s.session.destroyed);
        if (healthy) return;

        const ctx = bucket.dialContext;
        this.metrics.rewarmsTriggered++;
        const p = this.dialSessionEntry(bucket, ctx.parsed, ctx.agent, ctx.isBoundProxy, ctx.proxyLabel, ctx.maxHeaderSize)
            .catch(() => {
                bucket.rewarmBackoffUntil = Date.now() + 15_000;
                return null;
            })
            .finally(() => {
                if (this.connecting.get(bucket.poolKey) === p) {
                    this.connecting.delete(bucket.poolKey);
                }
            });
        this.connecting.set(bucket.poolKey, p);
    }

    teardownEntry(bucket, entry, forceDestroy = false) {
        if (entry.closed) return;
        entry.closed = true;
        if (entry.pingTimer) {
            clearInterval(entry.pingTimer);
            entry.pingTimer = null;
        }
        const idx = bucket.sessions.indexOf(entry);
        if (idx !== -1) {
            bucket.sessions.splice(idx, 1);
        }
        try {
            if (forceDestroy) {
                if (!entry.session.destroyed) entry.session.destroy();
            } else if (!entry.session.closed && !entry.session.destroyed) {
                entry.session.close();
            }
        } catch {}
    }

    async acquireSession(accountId, proxyCacheKey, parsed, agent, isBoundProxy, proxyLabel, options) {
        if (options.signal?.aborted) {
            throw makeAbortError(options.signal);
        }
        const poolKey = this.makePoolKey(accountId, proxyCacheKey, parsed.origin);
        if (this.isMarkedH1Only(poolKey)) {
            return { alpnH2: false };
        }
        const dialContext = {
            parsed,
            agent,
            isBoundProxy,
            proxyLabel,
            maxHeaderSize: options.maxHeaderSize,
        };
        const bucket = this.getOrCreateBucket(poolKey, accountId, proxyCacheKey, parsed.origin, dialContext);
        bucket.lastRequestAt = Date.now();

        const existing = this.pickReadySession(bucket);
        if (existing) {
            return { entry: existing, bucket, reusedSession: true };
        }

        // Single-flight dial dedup: concurrent cold requests share ONE SOCKS5 + TLS + H2 handshake
        let dialPromise = this.connecting.get(poolKey);
        const isInitiator = !dialPromise;
        if (!dialPromise) {
            if (bucket.sessions.length >= this.maxSessionsPerKey) {
                // Pool saturated (e.g. >400 simultaneous streams): fallback gracefully to HTTP/1.1
                return { alpnH2: false, saturated: true };
            }
            dialPromise = this.dialSessionEntry(bucket, parsed, agent, isBoundProxy, proxyLabel, options.maxHeaderSize)
                .finally(() => {
                    if (this.connecting.get(poolKey) === dialPromise) {
                        this.connecting.delete(poolKey);
                    }
                });
            // Prevent UnhandledRejection if all awaiting callers abort/timeout before shared dial settles
            dialPromise.catch(() => {});
            this.connecting.set(poolKey, dialPromise);
        }

        const headerTimeoutMs = options.isStream
            ? (options.headerTimeoutMs ?? 25_000)
            : (options.timeoutMs ?? 60_000);
        const result = await waitForSignalOrTimeout(dialPromise, {
            signal: options.signal,
            timeoutMs: headerTimeoutMs,
            timeoutMessage: `请求超时 (${headerTimeoutMs}ms)`,
        });
        if (!result || result.alpnH2 === false) {
            return { alpnH2: false };
        }
        // Verify entry is still alive and below concurrency cap; otherwise try picking another
        if (result.closed || result.session.closed || result.session.destroyed || result.activeStreams >= result.maxConcurrentStreams) {
            const alt = this.pickReadySession(bucket);
            if (alt) return { entry: alt, bucket, reusedSession: true };
            return { alpnH2: false };
        }
        return { entry: result, bucket, reusedSession: !isInitiator || result.totalStreams > 0 };
    }

    async request(accountId, proxyCacheKey, options, agent, isBoundProxy, proxyLabel) {
        const parsed = new URL(options.url);
        assertSafeOutboundUrl(parsed);
        if (parsed.protocol !== 'https:') {
            return { fallbackHttp1: true };
        }

        const acquired = await this.acquireSession(accountId, proxyCacheKey, parsed, agent, isBoundProxy, proxyLabel, options);
        if (acquired.alpnH2 === false) {
            return { fallbackHttp1: true };
        }
        const { entry, bucket, reusedSession } = acquired;
        const { session } = entry;

        const headersCopy = { ...(options.headers ?? {}) };
        const payload = serializeRequestBody(options.body, headersCopy);
        const h2Headers = buildH2RequestHeaders(parsed, options.method, headersCopy, options.isStream, payload);
        const headerTimeoutMs = options.isStream
            ? (options.headerTimeoutMs ?? 25_000)
            : (options.timeoutMs ?? 60_000);

        return await new Promise((resolve, reject) => {
            if (options.signal?.aborted) {
                reject(makeAbortError(options.signal));
                return;
            }
            if (entry.closed || session.closed || session.destroyed) {
                const err = new Error('HTTP/2 session closed before stream creation');
                err._reusedSocket = reusedSession;
                reject(this.wrapProxyError(err, isBoundProxy, proxyLabel));
                return;
            }

            let h2Req;
            try {
                entry.activeStreams++;
                entry.totalStreams++;
                entry.lastActivityAt = Date.now();
                this.metrics.streamsOpened++;
                if (reusedSession) this.metrics.streamsReused++;
                try { session.ref(); } catch {}
                h2Req = session.request(h2Headers, { endStream: !payload });
            } catch (err) {
                entry.activeStreams = Math.max(0, entry.activeStreams - 1);
                if (entry.activeStreams === 0) {
                    try { session.unref(); } catch {}
                }
                if (err && typeof err === 'object') err._reusedSocket = reusedSession;
                reject(this.wrapProxyError(err, isBoundProxy, proxyLabel));
                return;
            }

            let settled = false;
            let streamReleased = false;
            const releaseStream = () => {
                if (streamReleased) return;
                streamReleased = true;
                entry.activeStreams = Math.max(0, entry.activeStreams - 1);
                entry.lastActivityAt = Date.now();
                if (entry.activeStreams === 0) {
                    try { session.unref(); } catch {}
                    if (entry.draining) {
                        this.teardownEntry(bucket, entry, false);
                    }
                }
            };

            let hdrTimer = null;
            const clearHdrTimer = () => {
                if (hdrTimer) {
                    clearTimeout(hdrTimer);
                    hdrTimer = null;
                }
            };

            const onAbort = () => {
                clearHdrTimer();
                const abortErr = makeAbortError(options.signal);
                try { h2Req.close(NGHTTP2_CANCEL); } catch {}
                try { h2Req.destroy(abortErr); } catch {}
                if (!settled) {
                    settled = true;
                    reject(abortErr);
                }
            };
            if (options.signal) {
                options.signal.addEventListener('abort', onAbort, { once: true });
            }

            hdrTimer = setTimeout(() => {
                const err = new Error(`请求超时 (${headerTimeoutMs}ms)`);
                err.code = 'ETIMEDOUT';
                try { h2Req.close(NGHTTP2_CANCEL); } catch {}
                try { h2Req.destroy(err); } catch {}
                if (!settled) {
                    settled = true;
                    reject(this.wrapProxyError(err, isBoundProxy, proxyLabel));
                }
            }, headerTimeoutMs);
            if (typeof hdrTimer.unref === 'function') hdrTimer.unref();

            h2Req.complete = false;
            h2Req.httpVersion = '2.0';
            h2Req.once('end', () => {
                h2Req.complete = true;
            });
            h2Req.once('close', () => {
                clearHdrTimer();
                if (options.signal) {
                    options.signal.removeEventListener('abort', onAbort);
                }
                releaseStream();
                if (!settled) {
                    settled = true;
                    const rstCode = h2Req.rstCode;
                    const err = new Error(rstCode ? `HTTP/2 stream closed before headers (rstCode=${rstCode})` : 'HTTP/2 stream closed before headers');
                    err._reusedSocket = reusedSession;
                    if (rstCode === NGHTTP2_REFUSED_STREAM) {
                        err._h2RefusedStream = true;
                    }
                    if (session.closed || session.destroyed) {
                        this.teardownEntry(bucket, entry, true);
                    }
                    reject(this.wrapProxyError(err, isBoundProxy, proxyLabel));
                }
            });

            h2Req.on('response', (respHeaders) => {
                if (settled) return;
                settled = true;
                clearHdrTimer();
                const statusCode = Number(respHeaders?.[HTTP2_HEADER_STATUS] || 0);
                const normalizedHeaders = normalizeH2ResponseHeaders(respHeaders);
                h2Req.statusCode = statusCode;
                h2Req.headers = normalizedHeaders;
                if (options.isStream) {
                    try { h2Req.setTimeout(0); } catch {}
                }
                if (isBoundProxy && statusCode === 407) {
                    try { h2Req.close(NGHTTP2_CANCEL); } catch {}
                    const msg = `绑定代理 [${proxyLabel}] 返回 407 Proxy Authentication Required，请检查代理账号密码（已阻断）`;
                    const err = this.proxyErrorCtor ? new this.proxyErrorCtor(msg) : new Error(msg);
                    reject(err);
                    return;
                }
                resolve({ fallbackHttp1: false, res: h2Req });
            });

            h2Req.on('error', (err) => {
                clearHdrTimer();
                if (settled) return;
                settled = true;
                if (err?.name === 'AbortError' || options.signal?.aborted) {
                    reject(makeAbortError(options.signal));
                    return;
                }
                const rstCode = h2Req.rstCode;
                if (err && typeof err === 'object') {
                    err._reusedSocket = reusedSession;
                    if (rstCode === NGHTTP2_REFUSED_STREAM) {
                        err._h2RefusedStream = true;
                    }
                }
                if (session.closed || session.destroyed || err?.code === 'ERR_HTTP2_SESSION_ERROR' || err?.code === 'ERR_HTTP2_GOAWAY_SESSION') {
                    this.teardownEntry(bucket, entry, true);
                }
                reject(this.wrapProxyError(err, isBoundProxy, proxyLabel));
            });

            if (payload) {
                h2Req.end(payload);
            }
        });
    }

    evictBucketSessions(accountId, proxyCacheKey, origin) {
        const poolKey = this.makePoolKey(accountId, proxyCacheKey, origin);
        const bucket = this.buckets.get(poolKey);
        if (!bucket) return;
        for (const entry of [...bucket.sessions]) {
            // Only destroy idle or broken sessions; drain active ones so in-flight streams finish cleanly
            if (entry.activeStreams === 0 || entry.session.closed || entry.session.destroyed) {
                this.teardownEntry(bucket, entry, true);
            } else {
                entry.draining = true;
            }
        }
        if (bucket.sessions.length === 0) {
            this.buckets.delete(poolKey);
        }
    }

    evictAccount(accountId) {
        const prefix = `${String(accountId || '')}|`;
        const keyPrefix = `${String(accountId || '')}::key:`;
        for (const [k, bucket] of Array.from(this.buckets.entries())) {
            if (k.startsWith(prefix) || k.startsWith(keyPrefix)) {
                for (const entry of [...bucket.sessions]) {
                    this.teardownEntry(bucket, entry, true);
                }
                this.buckets.delete(k);
            }
        }
        for (const k of Array.from(this.h1Only.keys())) {
            if (k.startsWith(prefix) || k.startsWith(keyPrefix)) {
                this.h1Only.delete(k);
            }
        }
    }

    evictAll() {
        for (const bucket of this.buckets.values()) {
            for (const entry of [...bucket.sessions]) {
                this.teardownEntry(bucket, entry, true);
            }
        }
        this.buckets.clear();
        this.h1Only.clear();
        this.directTlsSessions.clear();
    }

    pruneIdle(maxIdleMs = this.idleTtlMs, now = Date.now()) {
        const threshold = Math.max(1_000, Number(maxIdleMs || this.idleTtlMs));
        let evicted = 0;
        for (const [k, bucket] of Array.from(this.buckets.entries())) {
            for (const entry of [...bucket.sessions]) {
                if (entry.activeStreams > 0) continue;
                if ((now - entry.lastActivityAt) >= threshold || entry.session.closed || entry.session.destroyed) {
                    this.teardownEntry(bucket, entry, false);
                    evicted++;
                }
            }
            if (bucket.sessions.length === 0) {
                this.buckets.delete(k);
            }
        }
        for (const [k, exp] of Array.from(this.h1Only.entries())) {
            if (exp <= now) this.h1Only.delete(k);
        }
        return { evicted, remainingBuckets: this.buckets.size };
    }

    getStats() {
        let sessions = 0;
        let activeStreams = 0;
        for (const bucket of this.buckets.values()) {
            for (const entry of bucket.sessions) {
                if (!entry.closed && !entry.session.closed && !entry.session.destroyed) {
                    sessions++;
                    activeStreams += entry.activeStreams;
                }
            }
        }
        return {
            buckets: this.buckets.size,
            sessions,
            activeStreams,
            connecting: this.connecting.size,
            h1OnlyCached: this.h1Only.size,
            ...this.metrics,
        };
    }
}
