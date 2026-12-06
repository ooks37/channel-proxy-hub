import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { SocksClient } from 'socks';
import { buildAgentForProxyUrl, createSafeDnsLookup } from '../egress/proxy-agent-factory.js';
import { assertSafeProxyHost, isAllowLocalProxy } from '../egress/ssrf-guard.js';
const BLOCKED_BROWSER_TELEMETRY_EXACT = new Set([
    'clients1.google.com',
    'clients2.google.com',
    'clients3.google.com',
    'clients4.google.com',
    'clients5.google.com',
    'clients6.google.com',
    'update.googleapis.com',
    'clientservices.googleapis.com',
    'safebrowsing.googleapis.com',
    'safebrowsing.google.com',
    'sb-ssl.google.com',
    'optimizationguide-pa.googleapis.com',
    'content-autofill.googleapis.com',
    'chromefeedcontentsuggestions-pa.googleapis.com',
    'chromewebstore.googleapis.com',
    'chrome.cloudflare-dns.com',
    'dns.google',
    'mtalk.google.com',
    'android.clients.google.com',
    'www.googletagmanager.com',
    'googletagmanager.com',
    'www.google-analytics.com',
    'google-analytics.com',
    'ssl.google-analytics.com',
    'analytics.google.com',
    'doubleclick.net',
    'googlesyndication.com',
    'googleadservices.com',
]);
const BLOCKED_BROWSER_TELEMETRY_SUFFIXES = [
    '.gvt1.com',
    '.gvt2.com',
    '.doubleclick.net',
    '.googlesyndication.com',
    '.googleadservices.com',
    '.clients6.google.com',
];
// Chromium 156+ unconditionally probes accounts.google.com at startup even on about:blank.
// On unencrypted overseas SOCKS5 proxies from China, cleartext SNI accounts.google.com triggers immediate proxy blackhole.
// Block GAIA/Google-auth hosts unless the login session explicitly requires Google OAuth.
export const GOOGLE_OAUTH_HOSTS = new Set([
    'accounts.google.com',
    'oauth2.googleapis.com',
    'accounts.youtube.com',
    'play.google.com',
    'apis.google.com',
    'lh3.googleusercontent.com',
    'gds.google.com',
    'myaccount.google.com',
    'ogs.google.com',
    'consent.google.com',
    'identitytoolkit.googleapis.com',
    'securetoken.googleapis.com',
    'waa-pa.clients6.google.com',
    'signaler-pa.clients6.google.com',
    'people-pa.clients6.google.com',
]);
const BLOCKED_NON_GOOGLE_OAUTH_EXACT = GOOGLE_OAUTH_HOSTS;
export function isGoogleOAuthHost(rawHost) {
    const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return Boolean(host && GOOGLE_OAUTH_HOSTS.has(host));
}
export function isBlockedBrowserTelemetryHost(rawHost, options = {}) {
    const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host)
        return false;
    if (GOOGLE_OAUTH_HOSTS.has(host))
        return !options?.allowGoogleOAuth;
    if (BLOCKED_BROWSER_TELEMETRY_EXACT.has(host))
        return true;
    if (host === 'gvt1.com' || host === 'gvt2.com')
        return true;
    for (const suf of BLOCKED_BROWSER_TELEMETRY_SUFFIXES) {
        if (host.endsWith(suf))
            return true;
    }
    return false;
}
function formatAuthorityHost(host) {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}
function connectViaHttpProxy(proxy, targetHost, targetPort, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const onHandshakeErr = (err) => finish(err);
        const onHandshakeClose = () => finish(new Error(`上游代理 ${proxy.host}:${proxy.port} 在握手期间关闭连接`));
        const onHandshakeEnd = () => finish(new Error(`上游代理 ${proxy.host}:${proxy.port} 在握手期间断开连接`));
        const finish = (err, res) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            socket.off('error', onHandshakeErr);
            socket.off('close', onHandshakeClose);
            socket.off('end', onHandshakeEnd);
            if (err) {
                try {
                    socket.destroy();
                }
                catch {
                    // ignore
                }
                reject(err);
            }
            else {
                resolve(res);
            }
        };
        const cleanProxyHost = String(proxy.host || '').replace(/^\[|\]$/g, '');
        try {
            assertSafeProxyHost(cleanProxyHost);
        }
        catch (err) {
            reject(err);
            return;
        }
        const safeLookup = createSafeDnsLookup(isAllowLocalProxy());
        const socket = proxy.protocol === 'https'
            ? tls.connect({
                host: cleanProxyHost,
                port: proxy.port,
                lookup: safeLookup,
                ...(net.isIP(cleanProxyHost) ? {} : { servername: cleanProxyHost }),
            })
            : net.connect({ host: cleanProxyHost, port: proxy.port, lookup: safeLookup });
        const timer = setTimeout(() => {
            finish(new Error(`上游代理 ${proxy.host}:${proxy.port} 握手超时`));
        }, timeoutMs);
        socket.once('error', onHandshakeErr);
        socket.once('close', onHandshakeClose);
        socket.once('end', onHandshakeEnd);
        const connectEvent = proxy.protocol === 'https' ? 'secureConnect' : 'connect';
        socket.once(connectEvent, () => {
            const formattedTarget = `${formatAuthorityHost(targetHost)}:${targetPort}`;
            const headers = [
                `CONNECT ${formattedTarget} HTTP/1.1`,
                `Host: ${formattedTarget}`,
                'Proxy-Connection: keep-alive',
            ];
            if (proxy.username) {
                const creds = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf-8').toString('base64');
                headers.push(`Proxy-Authorization: Basic ${creds}`);
            }
            socket.write(`${headers.join('\r\n')}\r\n\r\n`);
        });
        let buf = Buffer.alloc(0);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const sepIdx = buf.indexOf('\r\n\r\n');
            if (sepIdx === -1) {
                if (buf.length > 16384) {
                    socket.off('data', onData);
                    finish(new Error('上游代理 CONNECT 响应头过长'));
                }
                return;
            }
            socket.pause();
            socket.off('data', onData);
            const headerText = buf.subarray(0, sepIdx).toString('latin1');
            const statusLine = headerText.split('\r\n')[0] || '';
            const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
            const code = match ? Number(match[1]) : 0;
            if (code !== 200) {
                finish(new Error(`上游代理拒绝 CONNECT (${statusLine || 'unknown'})`));
                return;
            }
            const leftover = Buffer.from(buf.subarray(sepIdx + 4));
            finish(null, { socket, leftover });
        };
        socket.on('data', onData);
    });
}
async function openUpstreamTunnel(proxy, targetHost, targetPort) {
    assertSafeProxyHost(proxy.host);
    if (proxy.protocol === 'http' || proxy.protocol === 'https') {
        return connectViaHttpProxy(proxy, targetHost, targetPort);
    }
    const type = proxy.protocol === 'socks4' ? 4 : 5;
    // Pass hostname string directly to SocksClient (SOCKS5 ATYP=DOMAINNAME => remote DNS, zero local DNS leak)
    const info = await SocksClient.createConnection({
        proxy: {
            host: proxy.host,
            port: proxy.port,
            type,
            userId: proxy.username ?? undefined,
            password: proxy.password ?? undefined,
        },
        command: 'connect',
        destination: {
            host: targetHost,
            port: targetPort,
        },
        socket_options: {
            lookup: createSafeDnsLookup(isAllowLocalProxy()),
        },
        timeout: 15_000,
    });
    info.socket.setTimeout(0);
    return { socket: info.socket, leftover: Buffer.alloc(0) };
}
/**
 * Per-login-session local HTTP/CONNECT proxy bridge bound strictly to 127.0.0.1.
 * Allows Chromium (which cannot natively accept socks5://user:pass@... or authenticated
 * proxies via --proxy-server) to tunnel 100% of HTTP & HTTPS traffic through the EXACT same
 * ProxyRecord (socks5h/socks5/socks4/http/https with auth & remote DNS), Fail-Closed.
 */
export async function startBrowserProxyBridge(proxy, options = {}) {
    const filterOpts = { allowGoogleOAuth: Boolean(options?.allowGoogleOAuth) || proxy.protocol === 'https' };
    const onGoogleEvent = typeof options?.onGoogleEvent === 'function' ? options.onGoogleEvent : null;
    const activeSockets = new Set();
    const httpAgent = buildAgentForProxyUrl(proxy.url, 'http:');
    const httpsAgent = buildAgentForProxyUrl(proxy.url, 'https:');
    const server = http.createServer((clientReq, clientRes) => {
        const rawUrl = clientReq.url || '';
        if (!/^https?:\/\//i.test(rawUrl)) {
            clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
            clientRes.end('Bad proxy request');
            return;
        }
        let targetHttpHost = '';
        try {
            targetHttpHost = new URL(rawUrl).hostname;
        }
        catch {
            clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
            clientRes.end('Invalid proxy target URL');
            return;
        }
        if (isBlockedBrowserTelemetryHost(targetHttpHost, filterOpts)) {
            clientRes.writeHead(204, { Connection: 'close' });
            clientRes.end();
            return;
        }
        const headers = { ...clientReq.headers };
        delete headers['proxy-connection'];
        delete headers['proxy-authorization'];
        const isHttps = /^https:\/\//i.test(rawUrl);
        let upReq;
        try {
            upReq = (isHttps ? https : http).request(rawUrl, {
                method: clientReq.method,
                headers,
                agent: isHttps ? httpsAgent : httpAgent,
                timeout: 20_000,
            }, (upRes) => {
                upRes.on('error', () => {
                    if (!clientRes.destroyed)
                        clientRes.destroy();
                });
                clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
                upRes.pipe(clientRes);
            });
        }
        catch {
            if (!clientRes.headersSent) {
                clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
            }
            clientRes.end('Invalid proxy target URL');
            return;
        }
        upReq.on('timeout', () => upReq.destroy(new Error('proxy http timeout')));
        upReq.on('error', () => {
            if (!clientRes.headersSent) {
                clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                clientRes.end('Upstream proxy failed (Fail-Closed)');
            }
            else if (!clientRes.destroyed) {
                clientRes.destroy();
            }
        });
        const abortUp = () => {
            if (!upReq.destroyed)
                upReq.destroy();
        };
        clientReq.once('aborted', abortUp);
        clientReq.once('error', abortUp);
        clientRes.once('close', () => {
            if (!clientRes.writableEnded)
                abortUp();
        });
        clientReq.pipe(upReq);
    });
    server.on('connection', (sock) => {
        activeSockets.add(sock);
        sock.once('close', () => activeSockets.delete(sock));
    });
    server.on('connect', (req, clientSocket, head) => {
        activeSockets.add(clientSocket);
        clientSocket.once('close', () => activeSockets.delete(clientSocket));
        clientSocket.on('error', () => {
            if (!clientSocket.destroyed)
                clientSocket.destroy();
        });
        const authority = String(req.url || '').trim();
        let host = '';
        let port = 443;
        if (authority.startsWith('[')) {
            const closeIdx = authority.indexOf(']');
            if (closeIdx > 1) {
                host = authority.slice(1, closeIdx);
                if (authority[closeIdx + 1] === ':') {
                    port = Number(authority.slice(closeIdx + 2)) || 443;
                }
            }
        }
        else {
            const lastColon = authority.lastIndexOf(':');
            host = (lastColon > 0 ? authority.slice(0, lastColon) : authority).replace(/^\[|\]$/g, '');
            port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) || 443 : 443;
        }
        if (!host || port < 1 || port > 65535) {
            clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
            clientSocket.destroy();
            return;
        }
        if (isBlockedBrowserTelemetryHost(host, filterOpts)) {
            if (!filterOpts.allowGoogleOAuth && isGoogleOAuthHost(host)) {
                try {
                    onGoogleEvent?.({
                        type: 'blocked_local',
                        host,
                        proxyProtocol: proxy.protocol,
                        message: `当前会话默认拦截了 ${host}（防止国内明文 SOCKS5 启动探针断流）。如需使用 Google 登录，请点击上方「放行 Google 登录」按钮，或改用外部本地浏览器完成授权。`,
                        ts: Date.now(),
                    });
                }
                catch {
                    // ignore
                }
            }
            clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            clientSocket.destroy();
            return;
        }
        // Fail-Closed: NEVER fall back to direct local network!
        void openUpstreamTunnel(proxy, host, port)
            .then(({ socket: upstreamSocket, leftover }) => {
            activeSockets.add(upstreamSocket);
            upstreamSocket.once('close', () => activeSockets.delete(upstreamSocket));
            let upstreamBytes = leftover ? leftover.length : 0;
            let tlsDiagEmitted = false;
            const isGoogleTarget = isGoogleOAuthHost(host);
            const emitTlsBlackhole = (reason) => {
                if (!isGoogleTarget || tlsDiagEmitted || upstreamBytes > 0)
                    return;
                tlsDiagEmitted = true;
                try {
                    onGoogleEvent?.({
                        type: 'upstream_failed',
                        host,
                        proxyProtocol: proxy.protocol,
                        message: proxy.protocol !== 'https'
                            ? `通过明文 ${proxy.protocol.toUpperCase()} 代理连接 ${host} 时在 TLS 握手阶段无响应/被中断（${reason}）。国内机房明文 SOCKS5/HTTP 代理发出的 Google SNI 会被阻断，请直接点击下方「在本地浏览器打开授权页」完成登录，或在全局代理池换用加密 https:// 代理。`
                            : `通过代理连接 ${host} TLS 握手失败（${reason}），请检查代理节点状态或改用本地浏览器授权。`,
                        ts: Date.now(),
                    });
                }
                catch {
                    // ignore
                }
            };
            let tlsWatchdog = null;
            const clearWatchdog = () => {
                if (tlsWatchdog) {
                    clearTimeout(tlsWatchdog);
                    tlsWatchdog = null;
                }
            };
            if (isGoogleTarget && upstreamBytes === 0) {
                const watchdogMs = Number(options?.googleTlsWatchdogMs) > 0 ? Number(options.googleTlsWatchdogMs) : 5500;
                tlsWatchdog = setTimeout(() => {
                    tlsWatchdog = null;
                    if (upstreamBytes === 0 && !upstreamSocket.destroyed) {
                        emitTlsBlackhole('TLS 握手超时无回包');
                    }
                }, watchdogMs);
                tlsWatchdog.unref?.();
                upstreamSocket.on('data', (chunk) => {
                    if (chunk && chunk.length > 0) {
                        upstreamBytes += chunk.length;
                        clearWatchdog();
                    }
                });
            }
            const cleanup = (err) => {
                clearWatchdog();
                if (upstreamBytes === 0) {
                    emitTlsBlackhole(err?.message || '上游连接在 TLS 首包前断开');
                }
                if (!clientSocket.destroyed)
                    clientSocket.destroy();
                if (!upstreamSocket.destroyed)
                    upstreamSocket.destroy();
            };
            upstreamSocket.on('error', cleanup);
            if (clientSocket.destroyed) {
                clearWatchdog();
                upstreamSocket.destroy();
                return;
            }
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (leftover && leftover.length > 0) {
                clientSocket.write(leftover);
            }
            if (head && head.length > 0) {
                upstreamSocket.write(head);
            }
            if (upstreamSocket.readableEnded) {
                clearWatchdog();
                if (upstreamBytes === 0) {
                    emitTlsBlackhole('上游连接立即关闭');
                }
                clientSocket.end();
            }
            else {
                upstreamSocket.pipe(clientSocket);
                upstreamSocket.resume();
            }
            clientSocket.pipe(upstreamSocket);
            upstreamSocket.once('close', () => cleanup());
            clientSocket.once('close', () => {
                clearWatchdog();
                if (!upstreamSocket.destroyed)
                    upstreamSocket.destroy();
            });
        })
            .catch((err) => {
            console.warn(`[browser-proxy-bridge] CONNECT ${host}:${port} via ${proxy.host}:${proxy.port} failed: ${err?.message || err}`);
            if (isGoogleOAuthHost(host)) {
                try {
                    onGoogleEvent?.({
                        type: 'upstream_failed',
                        host,
                        proxyProtocol: proxy.protocol,
                        message: proxy.protocol !== 'https'
                            ? `通过明文 ${proxy.protocol.toUpperCase()} 代理连接 ${host} 失败（${err?.message || '连接重置'}）。国内机房明文 SOCKS5/HTTP 代理常在 Google SNI 握手时被阻断，建议切换为加密 https:// 代理，或点击「外部链接兜底」在本地浏览器完成 Google 授权。`
                            : `通过代理连接 ${host} 失败：${err?.message || '连接异常'}，请检查代理节点状态或改用外部本地浏览器授权。`,
                        ts: Date.now(),
                    });
                }
                catch {
                    // ignore
                }
            }
            if (!clientSocket.destroyed) {
                try {
                    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
                }
                catch {
                    // ignore
                }
                clientSocket.destroy();
            }
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return {
        port,
        proxyUrl: `http://127.0.0.1:${port}`,
        getAllowGoogleOAuth: () => filterOpts.allowGoogleOAuth,
        setAllowGoogleOAuth: (allow) => {
            filterOpts.allowGoogleOAuth = Boolean(allow);
        },
        close: async () => {
            for (const s of activeSockets) {
                try {
                    s.destroy();
                }
                catch {
                    // ignore
                }
            }
            activeSockets.clear();
            try {
                httpAgent.destroy();
            }
            catch {
                // ignore
            }
            try {
                httpsAgent.destroy();
            }
            catch {
                // ignore
            }
            await new Promise((resolve) => server.close(() => resolve()));
        },
    };
}
//# sourceMappingURL=browser-proxy-bridge.js.map