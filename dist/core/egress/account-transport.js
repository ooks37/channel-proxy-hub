import { assertSafeOutboundUrl, assertSafeProxyHost, isAllowLocalProxy } from './ssrf-guard.js';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
export function tcpPingHost(host, port, timeoutMs = 3500) {
    const t0 = Date.now();
    return new Promise((resolve) => {
        let settled = false;
        let sock = null;
        const done = (res) => {
            if (settled)
                return;
            settled = true;
            try {
                sock?.destroy();
            }
            catch {
                // ignore
            }
            resolve(res);
        };
        const cleanHost = String(host || '').replace(/^\[|\]$/g, '');
        try {
            assertSafeProxyHost(cleanHost);
        }
        catch (err) {
            resolve({ ok: false, latencyMs: 0, error: err?.message || '代理地址不安全' });
            return;
        }
        const ipVer = net.isIP(cleanHost);
        sock = net.connect(ipVer
            ? { host: cleanHost, port, family: ipVer }
            : { host: cleanHost, port, lookup: createSafeDnsLookup(isAllowLocalProxy()) });
        sock.setNoDelay(true);
        const timer = setTimeout(() => done({ ok: false, latencyMs: Date.now() - t0, error: `TCP 连接超时 (${timeoutMs}ms)` }), timeoutMs);
        sock.once('connect', () => {
            clearTimeout(timer);
            done({ ok: true, latencyMs: Math.max(1, Date.now() - t0) });
        });
        sock.once('error', (err) => {
            clearTimeout(timer);
            done({ ok: false, latencyMs: Date.now() - t0, error: err?.message || 'TCP 连接失败' });
        });
    });
}
import { buildAgentForProxyUrl, createSafeDnsLookup, EgressProxyMissingError, EgressProxyUnreachableError, invalidateDnsCache, ProxyAgentFactory, } from './proxy-agent-factory.js';
import { applyRuntimeProtocolOverrides } from '../disguise/protocol-sync-manager.js';
import { rewriteChannelEndpointUrl } from '../disguise/activity-endpoints.js';
export async function* decodeUtf8Stream(source) {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    for await (const chunk of source) {
        if (typeof chunk === 'string') {
            if (chunk.length > 0)
                yield chunk;
            continue;
        }
        const text = decoder.decode(chunk, { stream: true });
        if (text.length > 0)
            yield text;
    }
    const tail = decoder.decode();
    if (tail.length > 0)
        yield tail;
}
function serializeBody(body, headers) {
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
// SSRF validation delegated to ssrf-guard.js
function sendRawHttp(urlStr, options, agent, isBoundProxy, proxyLabel) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(urlStr);
        try {
            assertSafeOutboundUrl(parsed);
        }
        catch (err) {
            reject(err);
            return;
        }
        const isHttps = parsed.protocol === 'https:';
        const mod = isHttps ? https : http;
        const headers = { ...(options.headers ?? {}) };
        const hasAcceptEnc = Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding');
        if (!hasAcceptEnc) {
            headers['Accept-Encoding'] = options.isStream ? 'identity' : 'gzip, deflate, br';
        }
        const payload = serializeBody(options.body, headers);
        if (payload && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
            headers['Content-Length'] = String(payload.byteLength);
        }
        const headerTimeoutMs = options.isStream
            ? (options.headerTimeoutMs ?? 25_000)
            : (options.timeoutMs ?? 60_000);
        let settled = false;
        let socketConnected = false;
        const req = mod.request(parsed, {
            method: options.method,
            headers,
            agent,
            ...(!agent && !isBoundProxy ? { lookup: createSafeDnsLookup() } : {}),
            timeout: headerTimeoutMs,
            signal: options.signal,
            ...(Number(options.maxHeaderSize) > 0 ? { maxHeaderSize: Math.min(Math.max(Number(options.maxHeaderSize), 8192), 1024 * 1024) } : {}),
        }, (res) => {
            settled = true;
            if (options.isStream) {
                try {
                    req.setTimeout(0);
                    res.socket?.setTimeout?.(0);
                }
                catch {
                    // ignore
                }
            }
            if (isBoundProxy && res.statusCode === 407) {
                res.resume();
                reject(new EgressProxyUnreachableError(`绑定代理 [${proxyLabel}] 返回 407 Proxy Authentication Required，请检查代理账号密码（已阻断）`));
                return;
            }
            resolve(res);
        });
        req.on('socket', (sock) => {
            try {
                // Disarm any idle free-socket reaper before reusing this socket
                if (sock._cphIdleTimeoutFn) {
                    sock.removeListener('timeout', sock._cphIdleTimeoutFn);
                    delete sock._cphIdleTimeoutFn;
                    sock.setTimeout(0);
                }
                if (sock.connecting) {
                    sock.once('connect', () => { socketConnected = true; });
                }
                else {
                    socketConnected = true;
                }
                sock.setNoDelay(true);
                sock.setKeepAlive(true, 15_000);
            }
            catch {
                // ignore
            }
        });
        req.on('timeout', () => {
            req.destroy(new Error(`请求超时 (${headerTimeoutMs}ms)`));
        });
        req.on('error', (err) => {
            if (settled) return;
            settled = true;
            if (err.name === 'AbortError' || options.signal?.aborted) {
                reject(err);
                return;
            }
            const reusedSocket = Boolean(req.reusedSocket);
            const neverConnected = !reusedSocket && !socketConnected;
            if (!isBoundProxy) {
                invalidateDnsCache(parsed.hostname);
            }
            if (isBoundProxy) {
                const wrapped = new EgressProxyUnreachableError(`绑定代理 [${proxyLabel}] 出站失败（Fail-Closed 已阻断，严禁回退直连）: ${err.message}`, err);
                wrapped._reusedSocket = reusedSocket;
                wrapped._neverConnected = neverConnected;
                reject(wrapped);
            }
            else {
                err._reusedSocket = reusedSocket;
                err._neverConnected = neverConnected;
                reject(err);
            }
        });
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}
function unwrapCompressedStream(res) {
    const enc = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
    if (!enc || enc === 'identity')
        return res;
    let decoder = null;
    if (enc === 'gzip' || enc === 'x-gzip') {
        decoder = zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH });
    }
    else if (enc === 'deflate') {
        decoder = zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH });
    }
    else if (enc === 'br') {
        decoder = zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH });
    }
    if (!decoder)
        return res;
    res.on('error', (err) => {
        if (!decoder.destroyed)
            decoder.destroy(err);
    });
    res.on('close', () => {
        if (!res.complete && !decoder.destroyed && !decoder.writableEnded) {
            decoder.destroy(new Error('Upstream compressed stream closed prematurely'));
        }
    });
    decoder.on('close', () => {
        if (!res.destroyed)
            res.destroy();
    });
    return res.pipe(decoder);
}
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export async function readAllBuffer(stream, maxBytes = 64 * 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (maxBytes > 0 && total > maxBytes) {
            try {
                stream.destroy?.();
            }
            catch {
                // ignore
            }
            throw new Error(`上游响应体超过上限 (${Math.round(maxBytes / (1024 * 1024))}MB)`);
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}
async function readAllUtf8(res, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
    const stream = unwrapCompressedStream(res);
    try {
        return (await readAllBuffer(stream, maxBytes)).toString('utf-8');
    }
    catch (err) {
        try {
            res.destroy?.();
        }
        catch {
            // ignore
        }
        throw err;
    }
}
const STALE_SOCKET_ERR_RE = /socket hang up|econnreset|epipe|econnaborted|unexpected eof|ssl routines|goaway|err_http2|nghttp2|stream closed before headers|session closed/i;
const PRE_CONNECT_RETRY_RE = /econnreset|etimedout|eai_again|enetunreach|ehostunreach|epipe|socket hang up|ssl routines/i;
const H2_PROTOCOL_FALLBACK_RE = /err_http2_session_error|err_http2_stream_error|protocol_error|enhance_your_calm|http_1_1_required|rstcode=13|rstcode=1\b/i;
function isRetryableStaleKeepAliveError(err, signal) {
    if (!err || signal?.aborted || err.name === 'AbortError')
        return false;
    if (err._h2RefusedStream)
        return true;
    const rawMsg = `${String(err.message || '')} ${String(err.causeError?.message || '')} ${String(err.code || '')} ${String(err.causeError?.code || '')}`;
    if (err._reusedSocket) {
        return STALE_SOCKET_ERR_RE.test(rawMsg);
    }
    // Safe 1-shot retry when TCP/TLS/SOCKS handshake failed BEFORE the socket ever connected (zero request bytes sent).
    if (err._neverConnected) {
        return PRE_CONNECT_RETRY_RE.test(rawMsg);
    }
    return false;
}
function isH2ProtocolFallbackError(err, signal) {
    if (!err || signal?.aborted || err.name === 'AbortError')
        return false;
    const rawMsg = `${String(err.message || '')} ${String(err.causeError?.message || '')} ${String(err.code || '')} ${String(err.causeError?.code || '')}`;
    return H2_PROTOCOL_FALLBACK_RE.test(rawMsg);
}
export class AccountTransport {
    agentFactory;
    resolveProxy;
    constructor(deps) {
        this.resolveProxy = deps.resolveProxy;
        this.agentFactory = deps.agentFactory ?? new ProxyAgentFactory();
    }
    resolveAgentForAccount(account, targetUrl) {
        const parsed = new URL(targetUrl);
        const targetProto = parsed.protocol === 'http:' ? 'http:' : 'https:';
        const proxy = account.proxyMode === 'bound' ? this.resolveProxy(account) : null;
        const agent = this.agentFactory.getAgentForAccount(account, proxy, targetProto);
        const proxyCacheKey = typeof this.agentFactory.getAccountCacheKey === 'function'
            ? this.agentFactory.getAccountCacheKey(account, proxy)
            : (proxy ? `${proxy.id}|${proxy.url}` : 'direct');
        return {
            agent,
            isBound: account.proxyMode === 'bound',
            proxyLabel: proxy ? `${proxy.label} (${proxy.protocol}://${proxy.host}:${proxy.port})` : 'direct',
            proxyCacheKey,
            parsed,
        };
    }
    async sendWithStaleSocketRetry(account, options) {
        const channelId = options.channelId || account?.channelId;
        let effectiveOptions = options;
        if (channelId && !options.skipProtocolOverrides) {
            const rewrittenUrl = rewriteChannelEndpointUrl(channelId, effectiveOptions.url);
            if (rewrittenUrl !== effectiveOptions.url) {
                effectiveOptions = { ...effectiveOptions, url: rewrittenUrl };
            }
            const probe = {
                url: effectiveOptions.url,
                headers: effectiveOptions.headers || {},
                body: effectiveOptions.body,
            };
            applyRuntimeProtocolOverrides(channelId, probe);
            if (probe.headers !== effectiveOptions.headers || probe.url !== effectiveOptions.url || probe.body !== effectiveOptions.body) {
                effectiveOptions = {
                    ...effectiveOptions,
                    url: probe.url,
                    headers: probe.headers,
                    body: probe.body,
                };
            }
        }
        const { agent, isBound, proxyLabel, proxyCacheKey, parsed } = this.resolveAgentForAccount(account, effectiveOptions.url);
        const h2Pool = this.agentFactory?.http2Pool;
        if (h2Pool && h2Pool.shouldTryH2(account?.id, proxyCacheKey, parsed, effectiveOptions)) {
            try {
                const h2Out = await h2Pool.request(account?.id, proxyCacheKey, effectiveOptions, agent, isBound, proxyLabel);
                if (!h2Out.fallbackHttp1 && h2Out.res) {
                    return h2Out.res;
                }
            }
            catch (err) {
                if (isH2ProtocolFallbackError(err, effectiveOptions.signal)) {
                    h2Pool.markH1Only(h2Pool.makePoolKey(account?.id, proxyCacheKey, parsed.origin));
                    h2Pool.evictBucketSessions(account?.id, proxyCacheKey, parsed.origin);
                    // Fall through to HTTP/1.1 keep-alive below
                }
                else if (isRetryableStaleKeepAliveError(err, effectiveOptions.signal)) {
                    h2Pool.evictBucketSessions(account?.id, proxyCacheKey, parsed.origin);
                    try {
                        const retryOut = await h2Pool.request(account?.id, proxyCacheKey, effectiveOptions, agent, isBound, proxyLabel);
                        if (!retryOut.fallbackHttp1 && retryOut.res) {
                            return retryOut.res;
                        }
                    }
                    catch (retryErr) {
                        if (isH2ProtocolFallbackError(retryErr, effectiveOptions.signal)) {
                            h2Pool.markH1Only(h2Pool.makePoolKey(account?.id, proxyCacheKey, parsed.origin));
                            h2Pool.evictBucketSessions(account?.id, proxyCacheKey, parsed.origin);
                            // Fall through to HTTP/1.1 keep-alive below
                        }
                        else {
                            throw retryErr;
                        }
                    }
                }
                else {
                    throw err;
                }
            }
        }
        try {
            return await sendRawHttp(effectiveOptions.url, effectiveOptions, agent, isBound, proxyLabel);
        }
        catch (err) {
            if (!isRetryableStaleKeepAliveError(err, effectiveOptions.signal)) {
                throw err;
            }
            // Flush only idle freeSockets on this account's agent (never touches active streams)
            // so the retry opens a fresh TCP+TLS connection through the exact same Fail-Closed egress.
            if (agent && agent.freeSockets && typeof agent.freeSockets === 'object') {
                for (const sockList of Object.values(agent.freeSockets)) {
                    if (Array.isArray(sockList)) {
                        for (const s of [...sockList]) {
                            try { s.destroy(); } catch {}
                        }
                    }
                }
            }
            return await sendRawHttp(effectiveOptions.url, effectiveOptions, agent, isBound, proxyLabel);
        }
    }
    async requestJson(account, options) {
        const res = await this.sendWithStaleSocketRetry(account, options);
        const rawText = await readAllUtf8(res, options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
        let data = null;
        if (rawText.trim()) {
            try {
                data = JSON.parse(rawText);
            }
            catch {
                data = null;
            }
        }
        return {
            status: res.statusCode ?? 0,
            headers: res.headers,
            data,
            rawText,
        };
    }
    async requestRaw(account, options) {
        const res = await this.sendWithStaleSocketRetry(account, {
            ...options,
            isStream: true,
            headerTimeoutMs: options.headerTimeoutMs ?? options.timeoutMs ?? 60_000,
            timeoutMs: options.timeoutMs ?? 300_000,
        });
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
            const rawErrorText = await readAllUtf8(res, 2 * 1024 * 1024);
            return { status, headers: res.headers, stream: null, rawRes: res, rawErrorText };
        }
        return {
            status,
            headers: res.headers,
            stream: unwrapCompressedStream(res),
            rawRes: res,
            rawErrorText: '',
        };
    }
    async requestStream(account, options) {
        const res = await this.sendWithStaleSocketRetry(account, { ...options, isStream: true, headerTimeoutMs: options.headerTimeoutMs ?? 60_000, timeoutMs: options.timeoutMs ?? 300_000 });
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
            const rawErrorText = await readAllUtf8(res);
            async function* empty() {
                // no stream output on error status
            }
            return { status, headers: res.headers, stream: empty(), rawErrorText };
        }
        return {
            status,
            headers: res.headers,
            stream: decodeUtf8Stream(unwrapCompressedStream(res)),
        };
    }
    /**
     * Used during remote pre-login / proxy connectivity check BEFORE an account record exists.
     * Strictly enforces Fail-Closed when proxyMode === 'bound'.
     */
    async requestWithExplicitProxy(proxyMode, proxy, options) {
        if (proxyMode === 'bound' && !proxy) {
            throw new EgressProxyMissingError('远程登录已指定走代理模式，但所选代理节点不存在，已阻断裸连');
        }
        const parsed = new URL(options.url);
        const targetProto = parsed.protocol === 'http:' ? 'http:' : 'https:';
        const ownsAgent = !options.reuseAgent;
        const agent = options.reuseAgent ?? (proxyMode === 'bound' && proxy ? buildAgentForProxyUrl(proxy.url, targetProto) : undefined);
        try {
            const res = await sendRawHttp(options.url, options, agent, proxyMode === 'bound', proxy ? `${proxy.label} (${proxy.protocol})` : 'direct');
            const rawText = await readAllUtf8(res);
            let data = null;
            if (rawText.trim()) {
                try {
                    data = JSON.parse(rawText);
                }
                catch {
                    data = null;
                }
            }
            return { status: res.statusCode ?? 0, headers: res.headers, data, rawText };
        }
        finally {
            if (agent && ownsAgent) {
                try {
                    agent.destroy();
                }
                catch {
                    // ignore
                }
            }
        }
    }
}
