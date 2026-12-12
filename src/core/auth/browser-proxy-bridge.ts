import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { SocksClient } from 'socks';
import type { ProxyRecord } from '../../types/channel.js';
import { buildAgentForProxyUrl } from '../egress/proxy-agent-factory.js';

export interface StartedProxyBridge {
  port: number;
  proxyUrl: string;
  close: () => Promise<void>;
}

interface UpstreamTunnelResult {
  socket: net.Socket;
  leftover: Buffer;
}

function connectViaHttpProxy(
  proxy: ProxyRecord,
  targetHost: string,
  targetPort: number,
  timeoutMs = 15_000
): Promise<UpstreamTunnelResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, res?: UpstreamTunnelResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(res!);
      }
    };

    const socket: net.Socket =
      proxy.protocol === 'https'
        ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
        : net.connect({ host: proxy.host, port: proxy.port });

    const timer = setTimeout(() => {
      finish(new Error(`上游代理 ${proxy.host}:${proxy.port} 握手超时`));
    }, timeoutMs);

    socket.once('error', (err) => finish(err));

    const connectEvent = proxy.protocol === 'https' ? 'secureConnect' : 'connect';
    socket.once(connectEvent, () => {
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: keep-alive',
      ];
      if (proxy.username) {
        const creds = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf-8').toString('base64');
        headers.push(`Proxy-Authorization: Basic ${creds}`);
      }
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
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

async function openUpstreamTunnel(
  proxy: ProxyRecord,
  targetHost: string,
  targetPort: number
): Promise<UpstreamTunnelResult> {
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
    timeout: 15_000,
  });
  return { socket: info.socket, leftover: Buffer.alloc(0) };
}

/**
 * Per-login-session local HTTP/CONNECT proxy bridge bound strictly to 127.0.0.1.
 * Allows Chromium (which cannot natively accept socks5://user:pass@... or authenticated
 * proxies via --proxy-server) to tunnel 100% of HTTP & HTTPS traffic through the EXACT same
 * ProxyRecord (socks5h/socks5/socks4/http/https with auth & remote DNS), Fail-Closed.
 */
export async function startBrowserProxyBridge(proxy: ProxyRecord): Promise<StartedProxyBridge> {
  const activeSockets = new Set<Duplex>();
  const httpAgent = buildAgentForProxyUrl(proxy.url, 'http:');

  const server = http.createServer((clientReq, clientRes) => {
    const rawUrl = clientReq.url || '';
    if (!/^https?:\/\//i.test(rawUrl)) {
      clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
      clientRes.end('Bad proxy request');
      return;
    }
    const headers: Record<string, string | string[] | undefined> = { ...clientReq.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    const upReq = http.request(
      rawUrl,
      {
        method: clientReq.method,
        headers,
        agent: httpAgent,
        timeout: 20_000,
      },
      (upRes) => {
        clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(clientRes);
      }
    );
    upReq.on('timeout', () => upReq.destroy(new Error('proxy http timeout')));
    upReq.on('error', () => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      clientRes.end('Upstream proxy failed (Fail-Closed)');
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

    const authority = String(req.url || '').trim();
    const lastColon = authority.lastIndexOf(':');
    const host = (lastColon > 0 ? authority.slice(0, lastColon) : authority).replace(/^\[|\]$/g, '');
    const port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) || 443 : 443;

    if (!host || port < 1 || port > 65535) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    // Fail-Closed: NEVER fall back to direct local network!
    void openUpstreamTunnel(proxy, host, port)
      .then(({ socket: upstreamSocket, leftover }) => {
        activeSockets.add(upstreamSocket);
        upstreamSocket.once('close', () => activeSockets.delete(upstreamSocket));

        if (clientSocket.destroyed) {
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
          clientSocket.end();
        } else {
          upstreamSocket.pipe(clientSocket);
          upstreamSocket.resume();
        }
        clientSocket.pipe(upstreamSocket);

        const cleanup = () => {
          if (!clientSocket.destroyed) clientSocket.destroy();
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        };
        upstreamSocket.once('error', cleanup);
        clientSocket.once('error', cleanup);
      })
      .catch(() => {
        if (!clientSocket.destroyed) {
          try {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          } catch {
            // ignore
          }
          clientSocket.destroy();
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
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
    close: async () => {
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      try {
        httpAgent.destroy();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
