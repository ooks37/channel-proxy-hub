import http from 'node:http';
import https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import type { AccountRecord, ProxyRecord } from '../../types/channel.js';

export class EgressProxyMissingError extends Error {
  readonly code = 'EGRESS_PROXY_MISSING';
  constructor(message: string) {
    super(message);
    this.name = 'EgressProxyMissingError';
  }
}

export class EgressProxyUnreachableError extends Error {
  readonly code = 'EGRESS_PROXY_UNREACHABLE';
  constructor(message: string, public readonly causeError?: unknown) {
    super(message);
    this.name = 'EgressProxyUnreachableError';
  }
}

interface CachedEntry {
  cacheKey: string;
  httpsAgent: http.Agent;
  httpAgent: http.Agent;
}

export function redactProxyUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.username || u.password) {
      u.username = '***';
      u.password = '';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return rawUrl.replace(/\/\/[^/@]+@/, '//***@');
  }
}

export function buildAgentForProxyUrl(
  proxyUrl: string,
  targetProtocol: 'http:' | 'https:' = 'https:'
): http.Agent {
  const trimmed = proxyUrl.trim();
  const parsed = new URL(trimmed);
  const proto = parsed.protocol.toLowerCase();

  if (proto === 'socks5h:' || proto === 'socks5:' || proto === 'socks4:' || proto === 'socks4a:' || proto === 'socks:') {
    // Auto-upgrade socks5:// -> socks5h:// so remote DNS is ALWAYS performed on the SOCKS5 server (zero local DNS leaks).
    // IMPORTANT: Do NOT set `timeout` on SocksProxyAgent because socks-proxy-agent leaves socket.setTimeout
    // armed permanently after handshake, which silently destroys long LLM streams (>30s) and pooled sockets.
    const effectiveUrl =
      proto === 'socks5:' || proto === 'socks:'
        ? trimmed.replace(/^socks5?:/i, 'socks5h:')
        : trimmed;
    return new SocksProxyAgent(effectiveUrl, {
      keepAlive: true,
    });
  }

  if (proto === 'http:' || proto === 'https:') {
    if (targetProtocol === 'http:') {
      return new HttpProxyAgent(trimmed, { keepAlive: true });
    }
    return new HttpsProxyAgent(trimmed, { keepAlive: true });
  }

  throw new Error(`不支持的代理协议: ${proto}`);
}

export class ProxyAgentFactory {
  private readonly accountPool = new Map<string, CachedEntry>();

  getAgentForAccount(
    account: Pick<AccountRecord, 'id' | 'proxyMode' | 'proxyId'>,
    proxy: ProxyRecord | null,
    targetProtocol: 'http:' | 'https:' = 'https:'
  ): http.Agent | undefined {
    if (account.proxyMode === 'bound') {
      if (!account.proxyId || !proxy) {
        throw new EgressProxyMissingError(
          `账号 [${account.id}] 已设为绑定代理模式，但未找到对应代理节点 (${account.proxyId ?? 'null'})，已触发 Fail-Closed 阻断，禁止回退直连`
        );
      }
      const cacheKey = `${proxy.id}|${proxy.url}`;
      const existing = this.accountPool.get(account.id);
      if (existing && existing.cacheKey === cacheKey) {
        return targetProtocol === 'http:' ? existing.httpAgent : existing.httpsAgent;
      }
      if (existing) {
        this.destroyEntry(existing);
      }
      const httpsAgent = buildAgentForProxyUrl(proxy.url, 'https:');
      const httpAgent =
        proxy.protocol === 'http' || proxy.protocol === 'https'
          ? buildAgentForProxyUrl(proxy.url, 'http:')
          : httpsAgent;
      this.accountPool.set(account.id, { cacheKey, httpsAgent, httpAgent });
      return targetProtocol === 'http:' ? httpAgent : httpsAgent;
    }

    // Explicit direct mode: still isolate Keep-Alive pool per accountId
    const cacheKey = 'direct';
    const existing = this.accountPool.get(account.id);
    if (existing && existing.cacheKey === cacheKey) {
      return targetProtocol === 'http:' ? existing.httpAgent : existing.httpsAgent;
    }
    if (existing) {
      this.destroyEntry(existing);
    }
    const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
    const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    this.accountPool.set(account.id, { cacheKey, httpsAgent, httpAgent });
    return targetProtocol === 'http:' ? httpAgent : httpsAgent;
  }

  evictAccount(accountId: string): void {
    const existing = this.accountPool.get(accountId);
    if (existing) {
      this.destroyEntry(existing);
      this.accountPool.delete(accountId);
    }
  }

  evictAll(): void {
    for (const entry of this.accountPool.values()) {
      this.destroyEntry(entry);
    }
    this.accountPool.clear();
  }

  private destroyEntry(entry: CachedEntry): void {
    try {
      entry.httpsAgent.destroy();
    } catch {
      // ignore
    }
    if (entry.httpAgent !== entry.httpsAgent) {
      try {
        entry.httpAgent.destroy();
      } catch {
        // ignore
      }
    }
  }
}
