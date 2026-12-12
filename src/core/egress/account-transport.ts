import http from 'node:http';
import https from 'node:https';
import type { AccountRecord, ProxyMode, ProxyRecord } from '../../types/channel.js';
import {
  buildAgentForProxyUrl,
  EgressProxyMissingError,
  EgressProxyUnreachableError,
  ProxyAgentFactory,
} from './proxy-agent-factory.js';

export interface TransportRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TransportJsonResponse<T = unknown> {
  status: number;
  headers: http.IncomingHttpHeaders;
  data: T | null;
  rawText: string;
}

export interface TransportStreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: AsyncIterable<string>;
  rawErrorText?: string;
}

export interface AccountTransportDeps {
  resolveProxy: (account: Pick<AccountRecord, 'id' | 'channelId' | 'proxyMode' | 'proxyId'>) => ProxyRecord | null;
  agentFactory?: ProxyAgentFactory;
}

export async function* decodeUtf8Stream(
  source: AsyncIterable<Buffer | Uint8Array | string>
): AsyncIterable<string> {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for await (const chunk of source) {
    if (typeof chunk === 'string') {
      if (chunk.length > 0) yield chunk;
      continue;
    }
    const text = decoder.decode(chunk, { stream: true });
    if (text.length > 0) yield text;
  }
  const tail = decoder.decode();
  if (tail.length > 0) yield tail;
}

function serializeBody(body: unknown, headers: Record<string, string>): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf-8');
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  if (!hasContentType) {
    headers['Content-Type'] = 'application/json';
  }
  return Buffer.from(JSON.stringify(body), 'utf-8');
}

function sendRawHttp(
  urlStr: string,
  options: TransportRequestOptions,
  agent: http.Agent | undefined,
  isBoundProxy: boolean,
  proxyLabel: string
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const payload = serializeBody(options.body, headers);
    if (payload && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(payload.byteLength);
    }

    const req = mod.request(
      parsed,
      {
        method: options.method,
        headers,
        agent,
        timeout: options.timeoutMs ?? 60_000,
        signal: options.signal,
      },
      (res) => {
        if (isBoundProxy && res.statusCode === 407) {
          res.resume();
          reject(
            new EgressProxyUnreachableError(
              `绑定代理 [${proxyLabel}] 返回 407 Proxy Authentication Required，请检查代理账号密码（已阻断）`
            )
          );
          return;
        }
        resolve(res);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${options.timeoutMs ?? 60_000}ms)`));
    });

    req.on('error', (err) => {
      if (err.name === 'AbortError' || options.signal?.aborted) {
        reject(err);
        return;
      }
      if (isBoundProxy) {
        reject(
          new EgressProxyUnreachableError(
            `绑定代理 [${proxyLabel}] 出站失败（Fail-Closed 已阻断，严禁回退直连）: ${err.message}`,
            err
          )
        );
      } else {
        reject(err);
      }
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function readAllUtf8(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export class AccountTransport {
  readonly agentFactory: ProxyAgentFactory;
  private readonly resolveProxy: AccountTransportDeps['resolveProxy'];

  constructor(deps: AccountTransportDeps) {
    this.resolveProxy = deps.resolveProxy;
    this.agentFactory = deps.agentFactory ?? new ProxyAgentFactory();
  }

  private resolveAgentForAccount(
    account: Pick<AccountRecord, 'id' | 'channelId' | 'proxyMode' | 'proxyId'>,
    targetUrl: string
  ): { agent: http.Agent | undefined; isBound: boolean; proxyLabel: string } {
    const parsed = new URL(targetUrl);
    const targetProto = parsed.protocol === 'http:' ? 'http:' : 'https:';
    const proxy = account.proxyMode === 'bound' ? this.resolveProxy(account) : null;
    const agent = this.agentFactory.getAgentForAccount(account, proxy, targetProto);
    return {
      agent,
      isBound: account.proxyMode === 'bound',
      proxyLabel: proxy ? `${proxy.label} (${proxy.protocol}://${proxy.host}:${proxy.port})` : 'direct',
    };
  }

  async requestJson<T = unknown>(
    account: Pick<AccountRecord, 'id' | 'channelId' | 'proxyMode' | 'proxyId'>,
    options: TransportRequestOptions
  ): Promise<TransportJsonResponse<T>> {
    const { agent, isBound, proxyLabel } = this.resolveAgentForAccount(account, options.url);
    const res = await sendRawHttp(options.url, options, agent, isBound, proxyLabel);
    const rawText = await readAllUtf8(res);
    let data: T | null = null;
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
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

  async requestStream(
    account: Pick<AccountRecord, 'id' | 'channelId' | 'proxyMode' | 'proxyId'>,
    options: TransportRequestOptions
  ): Promise<TransportStreamResponse> {
    const { agent, isBound, proxyLabel } = this.resolveAgentForAccount(account, options.url);
    const res = await sendRawHttp(
      options.url,
      { ...options, timeoutMs: options.timeoutMs ?? 300_000 },
      agent,
      isBound,
      proxyLabel
    );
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
      stream: decodeUtf8Stream(res),
    };
  }

  /**
   * Used during remote pre-login / proxy connectivity check BEFORE an account record exists.
   * Strictly enforces Fail-Closed when proxyMode === 'bound'.
   */
  async requestWithExplicitProxy<T = unknown>(
    proxyMode: ProxyMode,
    proxy: ProxyRecord | null,
    options: TransportRequestOptions
  ): Promise<TransportJsonResponse<T>> {
    if (proxyMode === 'bound' && !proxy) {
      throw new EgressProxyMissingError('远程登录已指定走代理模式，但所选代理节点不存在，已阻断裸连');
    }
    const parsed = new URL(options.url);
    const targetProto = parsed.protocol === 'http:' ? 'http:' : 'https:';
    const agent = proxyMode === 'bound' && proxy ? buildAgentForProxyUrl(proxy.url, targetProto) : undefined;
    try {
      const res = await sendRawHttp(
        options.url,
        options,
        agent,
        proxyMode === 'bound',
        proxy ? `${proxy.label} (${proxy.protocol})` : 'direct'
      );
      const rawText = await readAllUtf8(res);
      let data: T | null = null;
      if (rawText.trim()) {
        try {
          data = JSON.parse(rawText) as T;
        } catch {
          data = null;
        }
      }
      return { status: res.statusCode ?? 0, headers: res.headers, data, rawText };
    } finally {
      if (agent) {
        try {
          agent.destroy();
        } catch {
          // ignore
        }
      }
    }
  }
}
