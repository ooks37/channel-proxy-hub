import crypto from 'node:crypto';
import type { SqliteDatabase } from '../index.js';
import type { ChannelId, CreateProxyInput, ProxyProtocol, ProxyRecord } from '../../types/channel.js';

const VALID_PROTOCOLS = new Set<ProxyProtocol>(['http', 'https', 'socks4', 'socks5', 'socks5h']);

export function parseProxyUrl(rawUrl: string): {
  protocol: ProxyProtocol;
  url: string;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('代理地址不能为空');
  }
  const normalized = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`代理地址格式无效: ${rawUrl}`);
  }
  const proto = parsed.protocol.replace(/:$/, '').toLowerCase() as ProxyProtocol;
  if (!VALID_PROTOCOLS.has(proto)) {
    throw new Error(`不支持的代理协议 "${proto}"，仅支持 http/https/socks4/socks5/socks5h`);
  }
  const host = parsed.hostname;
  if (!host) {
    throw new Error(`代理地址缺少主机名: ${rawUrl}`);
  }
  const defaultPort = proto === 'https' ? 443 : proto.startsWith('socks') ? 1080 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`代理端口不合法: ${parsed.port}`);
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : null;
  const password = parsed.password ? decodeURIComponent(parsed.password) : null;
  return {
    protocol: proto,
    url: normalized,
    host,
    port,
    username,
    password,
  };
}

function mapRow(row: Record<string, unknown>): ProxyRecord {
  return {
    id: String(row.id),
    channelId: row.channel_id as ChannelId,
    label: String(row.label),
    protocol: row.protocol as ProxyProtocol,
    url: String(row.url),
    host: String(row.host),
    port: Number(row.port),
    username: row.username != null ? String(row.username) : null,
    password: row.password != null ? String(row.password) : null,
    exitIp: row.exit_ip != null ? String(row.exit_ip) : null,
    exitRegion: row.exit_region != null ? String(row.exit_region) : null,
    latencyMs: row.latency_ms != null ? Number(row.latency_ms) : null,
    lastCheckedAt: row.last_checked_at != null ? Number(row.last_checked_at) : null,
    createdAt: Number(row.created_at),
  };
}

export class ProxyRepo {
  constructor(private readonly db: SqliteDatabase) {}

  listByChannel(channelId: ChannelId): ProxyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_proxies WHERE channel_id = ? ORDER BY created_at DESC')
      .all(channelId);
    return rows.map(mapRow);
  }

  getById(channelId: ChannelId, proxyId: string): ProxyRecord | null {
    const row = this.db
      .prepare('SELECT * FROM channel_proxies WHERE channel_id = ? AND id = ?')
      .get(channelId, proxyId);
    return row ? mapRow(row) : null;
  }

  create(channelId: ChannelId, input: CreateProxyInput): ProxyRecord {
    const parsed = parseProxyUrl(input.url);
    const id = `px-${channelId}-${crypto.randomBytes(6).toString('hex')}`;
    const label = (input.label || '').trim() || `${parsed.protocol}://${parsed.host}:${parsed.port}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO channel_proxies
         (id, channel_id, label, protocol, url, host, port, username, password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        channelId,
        label,
        parsed.protocol,
        parsed.url,
        parsed.host,
        parsed.port,
        parsed.username,
        parsed.password,
        now
      );
    return this.getById(channelId, id)!;
  }

  updateCheckResult(
    channelId: ChannelId,
    proxyId: string,
    result: { exitIp: string | null; exitRegion: string | null; latencyMs: number | null }
  ): void {
    this.db
      .prepare(
        `UPDATE channel_proxies
         SET exit_ip = ?, exit_region = ?, latency_ms = ?, last_checked_at = ?
         WHERE channel_id = ? AND id = ?`
      )
      .run(result.exitIp, result.exitRegion, result.latencyMs, Date.now(), channelId, proxyId);
  }

  delete(channelId: ChannelId, proxyId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channel_proxies WHERE channel_id = ? AND id = ?')
      .run(channelId, proxyId);
    return Number(res.changes) > 0;
  }
}
