import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ProxyAgentFactory, EgressProxyUnreachableError } from '../../src/core/egress/proxy-agent-factory.js';
import { AccountTransport } from '../../src/core/egress/account-transport.js';

function createSelfSignedCert(): { key: Buffer; cert: Buffer; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-h2-test-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-days', '1',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' });
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  return {
    key,
    cert,
    cleanup: () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

function startLocalSocks5Server(): Promise<{
  port: number;
  getConnectCount: () => number;
  close: () => Promise<void>;
}> {
  let connectCount = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = '';
        let portOffset = 0;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOffset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
          portOffset = 5 + len;
        } else {
          client.destroy();
          return;
        }
        const port = buf.readUInt16BE(portOffset);
        const rest = buf.subarray(portOffset + 2);
        buf = Buffer.alloc(0);
        stage = 2;
        client.off('data', onData);
        connectCount++;
        const upstream = net.connect({ host, port }, () => {
          sockets.add(upstream);
          upstream.on('close', () => sockets.delete(upstream));
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => {
          try { client.destroy(); } catch {}
        });
        client.on('error', () => {
          try { upstream.destroy(); } catch {}
        });
      }
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        getConnectCount: () => connectCount,
        close: () => new Promise<void>((res) => {
          for (const s of sockets) {
            try { s.destroy(); } catch {}
          }
          server.close(() => res());
        }),
      });
    });
  });
}

describe('HTTP/2 Multiplexed Egress Session Pool', () => {
  let certBundle: { key: Buffer; cert: Buffer; cleanup: () => void };
  let h2Server: http2.Http2SecureServer;
  let h2Port = 0;
  let h2TlsConnections = 0;
  let h2Sessions: http2.ServerHttp2Session[] = [];
  let h1Server: https.Server;
  let h1Port = 0;
  let h1Requests = 0;

  beforeAll(async () => {
    certBundle = createSelfSignedCert();

    h2Server = http2.createSecureServer({
      key: certBundle.key,
      cert: certBundle.cert,
      allowHTTP1: false,
    });
    h2Server.on('secureConnection', () => {
      h2TlsConnections++;
    });
    h2Server.on('session', (sess) => {
      h2Sessions.push(sess);
      sess.on('close', () => {
        h2Sessions = h2Sessions.filter((s) => s !== sess);
      });
    });
    h2Server.on('stream', (stream, headers) => {
      const reqPath = String(headers[':path'] || '/');
      if (reqPath.startsWith('/echo')) {
        const chunks: Buffer[] = [];
        stream.on('data', (c) => chunks.push(Buffer.from(c)));
        stream.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          const out = JSON.stringify({
            ok: true,
            path: reqPath,
            method: headers[':method'],
            customHeader: headers['x-test-hdr'] || null,
            hasConnectionHeader: Boolean(headers['connection']),
            body: bodyText ? JSON.parse(bodyText) : null,
          });
          setTimeout(() => {
            if (stream.closed || stream.destroyed) return;
            stream.respond({ ':status': 200, 'content-type': 'application/json' });
            stream.end(out);
          }, 25);
        });
        return;
      }
      if (reqPath === '/gzip') {
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ compressed: '你好HTTP2' }), 'utf8'));
        stream.respond({
          ':status': 200,
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        });
        stream.end(gz);
        return;
      }
      if (reqPath === '/sse') {
        stream.respond({
          ':status': 200,
          'content-type': 'text/event-stream',
          'x-codex-turn-state': 'turn-state-h2-ok',
        });
        stream.write('data: {"delta":"第一段"}\n\n');
        setTimeout(() => {
          if (stream.closed || stream.destroyed) return;
          stream.write('data: {"delta":"第二段"}\n\n');
          stream.end('data: [DONE]\n\n');
        }, 20);
        return;
      }
      if (reqPath === '/slow') {
        const timer = setTimeout(() => {
          if (stream.closed || stream.destroyed) return;
          stream.respond({ ':status': 200, 'content-type': 'application/json' });
          stream.end('{"slow":true}');
        }, 5000);
        stream.on('close', () => clearTimeout(timer));
        return;
      }
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end('{"ok":true}');
    });

    await new Promise<void>((resolve, reject) => {
      h2Server.once('error', reject);
      h2Server.listen(0, '127.0.0.1', () => {
        h2Port = (h2Server.address() as net.AddressInfo).port;
        resolve();
      });
    });

    h1Server = https.createServer({
      key: certBundle.key,
      cert: certBundle.cert,
      ALPNProtocols: ['http/1.1'],
    }, (req, res) => {
      h1Requests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proto: 'http/1.1', path: req.url }));
    });

    await new Promise<void>((resolve, reject) => {
      h1Server.once('error', reject);
      h1Server.listen(0, '127.0.0.1', () => {
        h1Port = (h1Server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    for (const s of [...h2Sessions]) {
      try { s.destroy(); } catch {}
    }
    await Promise.all([
      new Promise<void>((res) => h2Server.close(() => res())),
      new Promise<void>((res) => h1Server.close(() => res())),
    ]);
    certBundle.cleanup();
  });

  it('multiplexes concurrent cold requests over ONE single TLS connection (single-flight dedup) and isolates accounts', async () => {
    const startConns = h2TlsConnections;
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 5_000,
      },
    });
    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });
    const accA: any = { id: 'h2-acc-a', proxyMode: 'direct' };
    const accB: any = { id: 'h2-acc-b', proxyMode: 'direct' };

    try {
      // 4 concurrent requests on cold accA -> MUST open only 1 TLS socket!
      const results = await Promise.all([1, 2, 3, 4].map((i) => transport.requestJson(accA, {
        method: 'POST',
        url: `https://127.0.0.1:${h2Port}/echo?n=${i}`,
        headers: {
          'X-Test-Hdr': `v-${i}`,
          Connection: 'keep-alive',
          'Keep-Alive': 'timeout=5',
          Host: 'should-be-stripped.example',
        },
        body: { seq: i },
      })));

      for (let i = 0; i < 4; i++) {
        expect(results[i].status).toBe(200);
        expect(results[i].data?.body?.seq).toBe(i + 1);
        expect(results[i].data?.customHeader).toBe(`v-${i + 1}`);
        expect(results[i].data?.hasConnectionHeader).toBe(false);
      }
      expect(h2TlsConnections - startConns).toBe(1);
      const stats1 = factory.getPoolStats();
      expect(stats1.h2?.sessionsCreated).toBe(1);
      expect(stats1.h2?.streamsOpened).toBe(4);
      expect(stats1.h2?.streamsReused).toBeGreaterThanOrEqual(3);

      // Different account accB MUST NOT share accA's H2 connection
      const resB = await transport.requestJson(accB, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(resB.status).toBe(200);
      expect(h2TlsConnections - startConns).toBe(2);
      expect(factory.getPoolStats().h2?.sessions).toBe(2);
    } finally {
      factory.evictAll();
    }
  });

  it('handles gzip compression, SSE streaming headers, and AbortSignal cancellation cleanly', async () => {
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 5_000,
      },
    });
    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });
    const acc: any = { id: 'h2-stream-acc', proxyMode: 'direct' };

    try {
      const gz = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/gzip`,
        headers: {},
      });
      expect(gz.status).toBe(200);
      expect(gz.data).toEqual({ compressed: '你好HTTP2' });

      const sse = await transport.requestStream(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/sse`,
        headers: {},
      });
      expect(sse.status).toBe(200);
      expect(sse.headers['x-codex-turn-state']).toBe('turn-state-h2-ok');
      let full = '';
      for await (const chunk of sse.stream) {
        full += chunk;
      }
      expect(full).toContain('第一段');
      expect(full).toContain('第二段');
      expect(full).toContain('[DONE]');

      // Abort slow stream -> rejects with AbortError, releases activeStreams, keeps session healthy
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 40);
      await expect(transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/slow`,
        headers: {},
        signal: ac.signal,
      })).rejects.toMatchObject({ name: 'AbortError' });

      await new Promise((r) => setTimeout(r, 30));
      expect(factory.getPoolStats().h2?.activeStreams).toBe(0);

      // Session still reusable right after cancelled stream
      const afterAbort = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(afterAbort.status).toBe(200);
      expect(factory.getPoolStats().h2?.sessionsCreated).toBe(1);
    } finally {
      factory.evictAll();
    }
  });

  it('sends periodic PING keepalive frames and reaps idle sessions after idleTtlMs', async () => {
    const startConns = h2TlsConnections;
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 70,
        pingTimeoutMs: 500,
        idleTtlMs: 320,
        rewarmWindowMs: 0,
      },
    });
    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });
    const acc: any = { id: 'h2-ping-acc', proxyMode: 'direct' };

    try {
      const r1 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(r1.status).toBe(200);
      // Wait for at least 2 PING ticks while still inside idleTtlMs
      await new Promise((r) => setTimeout(r, 180));
      const midStats = factory.getPoolStats().h2!;
      expect(midStats.pingsSent).toBeGreaterThanOrEqual(2);
      expect(midStats.pingsFailed).toBe(0);
      expect(midStats.sessions).toBe(1);

      // Second request still hits the exact same warm session (0 reconnects)
      const r2 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(r2.status).toBe(200);
      expect(h2TlsConnections - startConns).toBe(1);

      // Wait past idleTtlMs -> session gracefully closed
      await new Promise((r) => setTimeout(r, 450));
      expect(factory.getPoolStats().h2?.sessions).toBe(0);
    } finally {
      factory.evictAll();
    }
  });

  it('transparently falls back to HTTP/1.1 when ALPN negotiates http/1.1 and caches negative H2 entry', async () => {
    const prevNodeTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const startH1 = h1Requests;
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
      },
    });
    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });
    const acc: any = { id: 'h1-only-acc', proxyMode: 'direct' };

    try {
      const r1 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h1Port}/first`,
        headers: {},
      });
      expect(r1.status).toBe(200);
      expect(r1.data?.proto).toBe('http/1.1');
      expect(factory.getPoolStats().h2?.h1OnlyCached).toBe(1);
      expect(factory.getPoolStats().h2?.h1Fallbacks).toBe(1);

      // Second request skips H2 probe completely (h1Fallbacks stays 1)
      const r2 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h1Port}/second`,
        headers: {},
      });
      expect(r2.status).toBe(200);
      expect(factory.getPoolStats().h2?.h1Fallbacks).toBe(1);
      expect(h1Requests - startH1).toBe(2);
    } finally {
      factory.evictAll();
      if (prevNodeTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevNodeTls;
    }
  });

  it('retries once cleanly when server closes an existing H2 session (stale session / GOAWAY recovery)', async () => {
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 5_000,
        rewarmWindowMs: 0,
      },
    });
    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });
    const acc: any = { id: 'h2-goaway-acc', proxyMode: 'direct' };

    try {
      const r1 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(r1.status).toBe(200);

      // Simulate upstream abruptly sending GOAWAY & closing all server sessions
      for (const s of [...h2Sessions]) {
        s.goaway(0);
      }
      await new Promise((r) => setTimeout(r, 40));

      const r2 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(r2.status).toBe(200);
      expect(factory.getPoolStats().h2?.sessionsCreated).toBe(2);
    } finally {
      factory.evictAll();
    }
  });

  it('multiplexes bound socks5h proxy requests over ONE SOCKS5 tunnel and closes cleanly on evictAccount', async () => {
    const socks = await startLocalSocks5Server();
    const startConns = h2TlsConnections;
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 5_000,
      },
    });
    const proxy: any = {
      id: 'local-socks-h2',
      label: 'Local SOCKS5 H2',
      protocol: 'socks5h',
      url: `socks5h://127.0.0.1:${socks.port}`,
      host: '127.0.0.1',
      port: socks.port,
    };
    const transport = new AccountTransport({
      resolveProxy: () => proxy,
      agentFactory: factory,
    });
    const acc: any = { id: 'h2-socks-acc', proxyMode: 'bound', proxyId: proxy.id };

    try {
      const results = await Promise.all([1, 2, 3].map((i) => transport.requestJson(acc, {
        method: 'POST',
        url: `https://127.0.0.1:${h2Port}/echo?socks=${i}`,
        headers: {},
        body: { i },
      })));
      for (let i = 0; i < 3; i++) {
        expect(results[i].status).toBe(200);
        expect(results[i].data?.body?.i).toBe(i + 1);
      }
      // 3 concurrent requests over bound socks5h -> ONLY 1 SOCKS5 CONNECT + 1 TLS handshake!
      expect(socks.getConnectCount()).toBe(1);
      expect(h2TlsConnections - startConns).toBe(1);
      expect(factory.getPoolStats().h2?.sessions).toBe(1);

      // Evicting account immediately closes its H2 session
      factory.evictAccount(acc.id);
      expect(factory.getPoolStats().h2?.sessions).toBe(0);

      // Subsequent request opens a brand-new SOCKS5 tunnel
      const r4 = await transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      });
      expect(r4.status).toBe(200);
      expect(socks.getConnectCount()).toBe(2);
    } finally {
      factory.evictAll();
      await socks.close();
    }
  });

  it('multiplexes HTTP CONNECT proxy over ONE tunnel and blocks 407 Fail-Closed', async () => {
    let connectCalls = 0;
    let rejectWith407 = false;
    const sockets = new Set<net.Socket>();
    const proxyServer = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      let raw = '';
      const onData = (chunk: Buffer) => {
        raw += chunk.toString('latin1');
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        client.off('data', onData);
        const head = raw.slice(0, idx);
        const rest = Buffer.from(raw.slice(idx + 4), 'latin1');
        if (rejectWith407) {
          client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const m = /^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.[01]/i.exec(head);
        if (!m) {
          client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }
        connectCalls++;
        const upstream = net.connect({ host: m[1], port: Number(m[2]) }, () => {
          sockets.add(upstream);
          upstream.on('close', () => sockets.delete(upstream));
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => { try { client.destroy(); } catch {} });
        client.on('error', () => { try { upstream.destroy(); } catch {} });
      };
      client.on('data', onData);
      client.on('error', () => {});
    });
    await new Promise<void>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    const factory = new ProxyAgentFactory({
      http2PoolOptions: {
        tlsOptions: { rejectUnauthorized: false },
        pingIntervalMs: 5_000,
      },
    });
    const proxy: any = {
      id: 'local-http-connect-h2',
      label: 'Local HTTP Proxy H2',
      protocol: 'http',
      url: `http://127.0.0.1:${proxyPort}`,
      host: '127.0.0.1',
      port: proxyPort,
    };
    const transport = new AccountTransport({
      resolveProxy: () => proxy,
      agentFactory: factory,
    });
    const acc: any = { id: 'h2-http-proxy-acc', proxyMode: 'bound', proxyId: proxy.id };

    try {
      const results = await Promise.all([1, 2, 3].map((i) => transport.requestJson(acc, {
        method: 'POST',
        url: `https://127.0.0.1:${h2Port}/echo?hp=${i}`,
        headers: {},
        body: { hp: i },
      })));
      for (let i = 0; i < 3; i++) {
        expect(results[i].status).toBe(200);
        expect(results[i].data?.body?.hp).toBe(i + 1);
      }
      expect(connectCalls).toBe(1);

      // Simulate 407 on fresh dial -> MUST throw EgressProxyUnreachableError
      factory.evictAccount(acc.id);
      rejectWith407 = true;
      await expect(transport.requestJson(acc, {
        method: 'GET',
        url: `https://127.0.0.1:${h2Port}/echo`,
        headers: {},
      })).rejects.toThrow(EgressProxyUnreachableError);
    } finally {
      factory.evictAll();
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise<void>((res) => proxyServer.close(() => res()));
    }
  });
});
