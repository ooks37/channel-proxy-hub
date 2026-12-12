import { describe, it, expect } from 'vitest';
import {
  ProxyAgentFactory,
  EgressProxyMissingError,
  EgressProxyUnreachableError,
} from '../../src/core/egress/proxy-agent-factory.js';
import { AccountTransport, decodeUtf8Stream } from '../../src/core/egress/account-transport.js';

describe('Task 2: AccountTransport & ProxyAgentFactory (socks5h + Fail-Closed + UTF-8 Stream)', () => {
  it('enforces Fail-Closed when account is bound to a missing or dead proxy', async () => {
    const factory = new ProxyAgentFactory();
    const boundAccountMissingProxy: any = {
      id: 'workbuddy-cn-1',
      channelId: 'workbuddy-cn',
      proxyMode: 'bound',
      proxyId: 'missing-proxy-id',
    };

    expect(() => factory.getAgentForAccount(boundAccountMissingProxy, null)).toThrow(
      EgressProxyMissingError
    );

    const transport = new AccountTransport({
      resolveProxy: () => null,
      agentFactory: factory,
    });

    await expect(
      transport.requestJson(boundAccountMissingProxy, {
        method: 'POST',
        url: 'https://www.codebuddy.cn/v2/billing/meter/daily-checkin',
        headers: {},
      })
    ).rejects.toThrow(EgressProxyMissingError);

    // Dead socks5h proxy on unused local port MUST throw EgressProxyUnreachableError and NEVER fallback to direct
    const deadProxy: any = {
      id: 'dead-px',
      channelId: 'workbuddy-cn',
      label: 'Dead Socks5h',
      protocol: 'socks5h',
      url: 'socks5h://127.0.0.1:1',
      host: '127.0.0.1',
      port: 1,
    };
    const deadTransport = new AccountTransport({
      resolveProxy: () => deadProxy,
      agentFactory: factory,
    });
    await expect(
      deadTransport.requestJson(boundAccountMissingProxy, {
        method: 'GET',
        url: 'https://www.codebuddy.cn/ping',
        headers: {},
        timeoutMs: 2000,
      })
    ).rejects.toThrow(EgressProxyUnreachableError);
  });

  it('creates isolated SocksProxyAgent with socks5h remote DNS and caches per accountId', () => {
    const factory = new ProxyAgentFactory();
    const proxy: any = {
      id: 'p1',
      protocol: 'socks5h',
      url: 'socks5h://u:p@127.0.0.1:10808',
    };
    const acc1: any = { id: 'acc-1', proxyMode: 'bound', proxyId: 'p1' };
    const acc2: any = { id: 'acc-2', proxyMode: 'bound', proxyId: 'p1' };

    const agent1 = factory.getAgentForAccount(acc1, proxy);
    const agent1Again = factory.getAgentForAccount(acc1, proxy);
    const agent2 = factory.getAgentForAccount(acc2, proxy);

    expect(agent1).toBeDefined();
    expect(agent1).toBe(agent1Again);
    // Different accounts sharing the same proxy node MUST NOT share the same Keep-Alive Agent
    expect(agent1).not.toBe(agent2);
    // socks5h MUST disable local DNS lookup (shouldLookup = false, type = 5)
    expect((agent1 as any).shouldLookup).toBe(false);
    expect((agent1 as any).proxy?.type).toBe(5);

    const socks5LocalProxy: any = {
      id: 'p2',
      protocol: 'socks5',
      url: 'socks5://127.0.0.1:10808',
    };
    // Plain socks5:// is automatically upgraded to socks5h:// (remote DNS) to eliminate local DNS leaks
    const agentLocal = factory.getAgentForAccount({ id: 'acc-3', proxyMode: 'bound', proxyId: 'p2' }, socks5LocalProxy);
    expect((agentLocal as any).shouldLookup).toBe(false);

    // Eviction on proxy rebind creates a fresh Agent
    factory.evictAccount('acc-1');
    const agent1AfterEvict = factory.getAgentForAccount(acc1, proxy);
    expect(agent1AfterEvict).not.toBe(agent1);
  });

  it('decodes split UTF-8 multi-byte CJK chunks without U+FFFD corruption', async () => {
    const fullBytes = Buffer.from('data: {"content":"你好世界代理无乱码"}\n\n', 'utf8');
    // Intentionally slice right inside the 3-byte UTF-8 sequence of '好'
    const chunk1 = fullBytes.subarray(0, 21);
    const chunk2 = fullBytes.subarray(21, 29);
    const chunk3 = fullBytes.subarray(29);

    async function* rawChunks() {
      yield chunk1;
      yield chunk2;
      yield chunk3;
    }

    const pieces: string[] = [];
    for await (const text of decodeUtf8Stream(rawChunks())) {
      pieces.push(text);
    }
    expect(pieces.join('')).toBe('data: {"content":"你好世界代理无乱码"}\n\n');
    expect(pieces.join('')).not.toContain('\uFFFD');
  });
});
