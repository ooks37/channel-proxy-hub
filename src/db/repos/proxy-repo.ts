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

export function buildProxyUrlFromParts(parts: {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
}): string {
  const rawHost = parts.host.trim();
  const formattedHost =
    rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const auth =
    parts.username && parts.username.trim()
      ? `${encodeURIComponent(parts.username.trim())}${parts.password ? ':' + encodeURIComponent(parts.password) : ''}@`
      : '';
  return `${parts.protocol}://${auth}${formattedHost}:${parts.port}`;
}

/**
 * Parses flexible shorthand proxy strings:
 * - proto://[user:pass@]host:port
 * - user:pass@host:port
 * - host:port:user:pass
 * - host:port
 */
export function normalizeFlexibleProxyLine(
  rawInput: string,
  defaultProtocol: ProxyProtocol = 'socks5h'
): string {
  const s = rawInput.trim();
  if (!s) throw new Error('代理地址不能为空');
  if (s.includes('://')) return s;

  // user:pass@host:port
  if (s.includes('@')) {
    return `${defaultProtocol}://${s}`;
  }

  // host:port:user:pass (4+ colon-separated parts, where part[1] is a valid port number)
  const colonParts = s.split(':');
  if (colonParts.length >= 4 && /^\d{1,5}$/.test(colonParts[1])) {
    const host = colonParts[0].trim();
    const port = Number(colonParts[1]);
    const username = colonParts[2].trim();
    const password = colonParts.slice(3).join(':');
    return buildProxyUrlFromParts({
      protocol: defaultProtocol,
      host,
      port,
      username: username || null,
      password: password || null,
    });
  }

  // host:port
  if (colonParts.length === 2 && /^\d{1,5}$/.test(colonParts[1])) {
    return buildProxyUrlFromParts({
      protocol: defaultProtocol,
      host: colonParts[0].trim(),
      port: Number(colonParts[1]),
    });
  }

  return `${defaultProtocol}://${s}`;
}

function mapRow(row: Record<string, unknown>): ProxyRecord {
  const username = row.username != null ? String(row.username) : null;
  const password = row.password != null ? String(row.password) : null;
  const probeOk =
    row.probe_ok !== undefined && row.probe_ok !== null
      ? Number(row.probe_ok) === 1
      : row.exit_ip != null
      ? true
      : null;
  return {
    id: String(row.id),
    channelId: (row.channel_id as ChannelId | 'global') || 'global',
    label: String(row.label),
    groupTag: row.group_tag != null ? String(row.group_tag) : '',
    protocol: row.protocol as ProxyProtocol,
    url: String(row.url),
    host: String(row.host),
    port: Number(row.port),
    username,
    password,
    hasAuth: Boolean(username),
    exitIp: row.exit_ip != null ? String(row.exit_ip) : null,
    exitRegion: row.exit_region != null ? String(row.exit_region) : null,
    latencyMs: row.latency_ms != null ? Number(row.latency_ms) : null,
    probeOk,
    lastError: row.last_error != null ? String(row.last_error) : null,
    lastCheckedAt: row.last_checked_at != null ? Number(row.last_checked_at) : null,
    createdAt: Number(row.created_at),
  };
}

export class ProxyRepo {
  constructor(private readonly db: SqliteDatabase) {}

  listAll(): ProxyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_proxies ORDER BY created_at DESC')
      .all();
    return rows.map(mapRow);
  }

  listByChannel(_channelId?: ChannelId): ProxyRecord[] {
    return this.listAll();
  }

  getById(proxyId: string): ProxyRecord | null {
    const row = this.db
      .prepare('SELECT * FROM channel_proxies WHERE id = ?')
      .get(proxyId);
    return row ? mapRow(row) : null;
  }

  findByUrl(rawUrl: string): ProxyRecord | null {
    const parsed = parseProxyUrl(rawUrl);
    const row = this.db
      .prepare('SELECT * FROM channel_proxies WHERE url = ? LIMIT 1')
      .get(parsed.url);
    return row ? mapRow(row) : null;
  }

  createOrReuse(input: CreateProxyInput, scope: ChannelId | 'global' = 'global'): {
    proxy: ProxyRecord;
    reused: boolean;
  } {
    const parsed = parseProxyUrl(input.url);
    const existing = this.db
      .prepare('SELECT * FROM channel_proxies WHERE url = ? LIMIT 1')
      .get(parsed.url);
    if (existing) {
      const existingRec = mapRow(existing);
      const customLabel = (input.label || '').trim();
      const customGroup = (input.groupTag || '').trim();
      if (
        (customLabel && customLabel !== existingRec.label && !/^节点-\d+$/.test(customLabel)) ||
        (customGroup && customGroup !== existingRec.groupTag)
      ) {
        this.db
          .prepare('UPDATE channel_proxies SET label = ?, group_tag = ? WHERE id = ?')
          .run(
            customLabel || existingRec.label,
            customGroup || existingRec.groupTag || '',
            existingRec.id
          );
        return { proxy: this.getById(existingRec.id)!, reused: true };
      }
      return { proxy: existingRec, reused: true };
    }

    const id = `px-${crypto.randomBytes(6).toString('hex')}`;
    const label = (input.label || '').trim() || `${parsed.protocol}://${parsed.host}:${parsed.port}`;
    const groupTag = (input.groupTag || '').trim();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO channel_proxies
         (id, channel_id, label, group_tag, protocol, url, host, port, username, password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        scope,
        label,
        groupTag,
        parsed.protocol,
        parsed.url,
        parsed.host,
        parsed.port,
        parsed.username,
        parsed.password,
        now
      );
    return { proxy: this.getById(id)!, reused: false };
  }

  create(inputOrChannel: CreateProxyInput | ChannelId, maybeInput?: CreateProxyInput): ProxyRecord {
    if (typeof inputOrChannel === 'string') {
      return this.createOrReuse(maybeInput!, inputOrChannel).proxy;
    }
    return this.createOrReuse(inputOrChannel, 'global').proxy;
  }

  /** Online edit proxy without detaching any bound accounts */
  update(
    proxyId: string,
    patch: Partial<{
      label: string;
      groupTag: string;
      url: string;
      protocol: ProxyProtocol;
      host: string;
      port: number;
      username: string | null;
      password: string | null;
    }>
  ): ProxyRecord | null {
    const existing = this.getById(proxyId);
    if (!existing) return null;

    let parsed = {
      protocol: existing.protocol,
      url: existing.url,
      host: existing.host,
      port: existing.port,
      username: existing.username,
      password: existing.password,
    };

    if (typeof patch.url === 'string' && patch.url.trim()) {
      parsed = parseProxyUrl(patch.url);
    } else if (
      patch.protocol !== undefined ||
      patch.host !== undefined ||
      patch.port !== undefined ||
      patch.username !== undefined ||
      patch.password !== undefined
    ) {
      const nextUrl = buildProxyUrlFromParts({
        protocol: (patch.protocol ?? existing.protocol) as ProxyProtocol,
        host: patch.host ?? existing.host,
        port: Number(patch.port ?? existing.port),
        username: patch.username !== undefined ? patch.username : existing.username,
        password: patch.password !== undefined ? patch.password : existing.password,
      });
      parsed = parseProxyUrl(nextUrl);
    }

    this.db
      .prepare(
        `UPDATE channel_proxies
         SET label = ?, group_tag = ?, protocol = ?, url = ?, host = ?, port = ?, username = ?, password = ?
         WHERE id = ?`
      )
      .run(
        typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim() : existing.label,
        patch.groupTag !== undefined ? String(patch.groupTag).trim() : existing.groupTag || '',
        parsed.protocol,
        parsed.url,
        parsed.host,
        parsed.port,
        parsed.username,
        parsed.password,
        proxyId
      );
    return this.getById(proxyId);
  }

  updateCheckResult(
    proxyId: string,
    result: {
      probeOk?: boolean;
      exitIp: string | null;
      exitRegion: string | null;
      latencyMs: number | null;
      lastError?: string | null;
    }
  ): void {
    const ok = result.probeOk !== undefined ? (result.probeOk ? 1 : 0) : result.exitIp ? 1 : 0;
    this.db
      .prepare(
        `UPDATE channel_proxies
         SET exit_ip = ?, exit_region = ?, latency_ms = ?, probe_ok = ?, last_error = ?, last_checked_at = ?
         WHERE id = ?`
      )
      .run(
        ok ? result.exitIp : null,
        ok ? result.exitRegion : null,
        ok ? result.latencyMs : null,
        ok,
        ok ? null : result.lastError ?? '连接失败',
        Date.now(),
        proxyId
      );
  }

  delete(proxyId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channel_proxies WHERE id = ?')
      .run(proxyId);
    return Number(res.changes) > 0;
  }
}
