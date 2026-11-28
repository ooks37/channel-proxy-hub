import { assertSafeProxyHost } from '../../core/egress/ssrf-guard.js';
import crypto from 'node:crypto';
const VALID_PROTOCOLS = new Set(['http', 'https', 'socks4', 'socks5', 'socks5h']);
function safeDecodeComponent(str) {
    try {
        return decodeURIComponent(str);
    }
    catch {
        return str;
    }
}
export function parseProxyUrl(rawUrl) {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new Error('代理地址不能为空');
    }
    const normalized = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    let parsed;
    try {
        parsed = new URL(normalized);
    }
    catch {
        throw new Error(`代理地址格式无效: ${rawUrl}`);
    }
    const proto = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!VALID_PROTOCOLS.has(proto)) {
        throw new Error(`不支持的代理协议 "${proto}"，仅支持 http/https/socks4/socks5/socks5h`);
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host) {
        throw new Error(`代理地址缺少主机名: ${rawUrl}`);
    }
    assertSafeProxyHost(host);
    const defaultPort = proto === 'https' ? 443 : proto.startsWith('socks') ? 1080 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`代理端口不合法: ${parsed.port}`);
    }
    const username = parsed.username ? safeDecodeComponent(parsed.username) : null;
    const password = parsed.password ? safeDecodeComponent(parsed.password) : null;
    const canonicalUrl = buildProxyUrlFromParts({ protocol: proto, host, port, username, password });
    return {
        protocol: proto,
        url: canonicalUrl,
        host,
        port,
        username,
        password,
    };
}
export function buildProxyUrlFromParts(parts) {
    const rawHost = parts.host.trim();
    const formattedHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
    const auth = parts.username && parts.username.trim()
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
export function normalizeFlexibleProxyLine(rawInput, defaultProtocol = 'socks5h') {
    const s = rawInput.trim();
    if (!s)
        throw new Error('代理地址不能为空');
    const buildWithLastAt = (proto, rest) => {
        const atIdx = rest.lastIndexOf('@');
        if (atIdx <= 0)
            return `${proto}://${rest}`;
        const creds = rest.slice(0, atIdx);
        const hostPart = rest.slice(atIdx + 1);
        const colonIdx = creds.indexOf(':');
        const safeDecode = (v) => {
            try { return decodeURIComponent(v); } catch { return v; }
        };
        const encodedCreds = colonIdx >= 0
            ? `${encodeURIComponent(safeDecode(creds.slice(0, colonIdx)))}:${encodeURIComponent(safeDecode(creds.slice(colonIdx + 1)))}`
            : encodeURIComponent(safeDecode(creds));
        return `${proto}://${encodedCreds}@${hostPart}`;
    };
    if (s.includes('://')) {
        const schemeIdx = s.indexOf('://');
        const proto = s.slice(0, schemeIdx).trim().toLowerCase();
        const rest = s.slice(schemeIdx + 3);
        const slashIdx = rest.indexOf('/');
        const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
        const suffix = slashIdx >= 0 ? rest.slice(slashIdx) : '';
        if (authority.includes('@')) {
            return `${buildWithLastAt(proto, authority)}${suffix}`;
        }
        return s;
    }
    // user:pass@host:port (use lastIndexOf('@') so passwords containing '@' parse cleanly)
    if (s.includes('@')) {
        return buildWithLastAt(defaultProtocol, s);
    }
    // Bracketed IPv6 literal (e.g. [::1]:8080) should go directly to URL parser
    if (s.startsWith('[')) {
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
function mapRow(row) {
    const username = row.username != null ? String(row.username) : null;
    const password = row.password != null ? String(row.password) : null;
    const probeOk = row.probe_ok !== undefined && row.probe_ok !== null
        ? Number(row.probe_ok) === 1
        : row.exit_ip != null
            ? true
            : null;
    return {
        id: String(row.id),
        channelId: row.channel_id || 'global',
        label: String(row.label),
        groupTag: row.group_tag != null ? String(row.group_tag) : '',
        protocol: row.protocol,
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
    db;
    constructor(db) {
        this.db = db;
    }
    listAll() {
        const rows = this.db
            .prepare('SELECT * FROM channel_proxies ORDER BY created_at DESC')
            .all();
        return rows.map(mapRow);
    }
    listByChannel(_channelId) {
        return this.listAll();
    }
    getById(proxyId) {
        const row = this.db
            .prepare('SELECT * FROM channel_proxies WHERE id = ?')
            .get(proxyId);
        return row ? mapRow(row) : null;
    }
    findByUrl(rawUrl) {
        const parsed = parseProxyUrl(rawUrl);
        const row = this.db
            .prepare('SELECT * FROM channel_proxies WHERE url = ? LIMIT 1')
            .get(parsed.url);
        return row ? mapRow(row) : null;
    }
    createOrReuse(input, scope = 'global') {
        const parsed = parseProxyUrl(input.url);
        const existing = this.db
            .prepare('SELECT * FROM channel_proxies WHERE url = ? OR (protocol = ? AND LOWER(host) = LOWER(?) AND port = ? AND COALESCE(username, \'\') = COALESCE(?, \'\') AND COALESCE(password, \'\') = COALESCE(?, \'\')) LIMIT 1')
            .get(parsed.url, parsed.protocol, parsed.host, parsed.port, parsed.username, parsed.password);
        if (existing) {
            const existingRec = mapRow(existing);
            const customLabel = (input.label || '').trim();
            const isExplicitLabel = Boolean(customLabel && !/^节点-\d+$/.test(customLabel));
            const customGroup = (input.groupTag || '').trim();
            const shouldUpdateLabel = isExplicitLabel && customLabel !== existingRec.label;
            const shouldUpdateGroup = Boolean(customGroup && customGroup !== existingRec.groupTag);
            if (shouldUpdateLabel || shouldUpdateGroup) {
                this.db
                    .prepare('UPDATE channel_proxies SET label = ?, group_tag = ? WHERE id = ?')
                    .run(shouldUpdateLabel ? customLabel : existingRec.label, shouldUpdateGroup ? customGroup : existingRec.groupTag || '', existingRec.id);
                return { proxy: this.getById(existingRec.id), reused: true };
            }
            return { proxy: existingRec, reused: true };
        }
        const id = `px-${crypto.randomBytes(6).toString('hex')}`;
        const label = (input.label || '').trim() || `${parsed.protocol}://${parsed.host}:${parsed.port}`;
        const groupTag = (input.groupTag || '').trim();
        const now = Date.now();
        this.db
            .prepare(`INSERT INTO channel_proxies
         (id, channel_id, label, group_tag, protocol, url, host, port, username, password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, scope, label, groupTag, parsed.protocol, parsed.url, parsed.host, parsed.port, parsed.username, parsed.password, now);
        return { proxy: this.getById(id), reused: false };
    }
    create(inputOrChannel, maybeInput) {
        if (typeof inputOrChannel === 'string') {
            return this.createOrReuse(maybeInput, inputOrChannel).proxy;
        }
        return this.createOrReuse(inputOrChannel, 'global').proxy;
    }
    /** Online edit proxy without detaching any bound accounts */
    update(proxyId, patch) {
        const existing = this.getById(proxyId);
        if (!existing)
            return null;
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
        }
        else if (patch.protocol !== undefined ||
            patch.host !== undefined ||
            patch.port !== undefined ||
            patch.username !== undefined ||
            patch.password !== undefined) {
            const nextUrl = buildProxyUrlFromParts({
                protocol: (patch.protocol ?? existing.protocol),
                host: patch.host ?? existing.host,
                port: Number(patch.port ?? existing.port),
                username: patch.username !== undefined ? patch.username : existing.username,
                password: patch.password !== undefined ? patch.password : existing.password,
            });
            parsed = parseProxyUrl(nextUrl);
        }
        const endpointChanged = parsed.url !== existing.url ||
            parsed.protocol !== existing.protocol ||
            parsed.host !== existing.host ||
            parsed.port !== existing.port ||
            parsed.username !== existing.username ||
            parsed.password !== existing.password;
        if (endpointChanged) {
            this.db
                .prepare(`UPDATE channel_proxies
         SET label = ?, group_tag = ?, protocol = ?, url = ?, host = ?, port = ?, username = ?, password = ?,
             exit_ip = NULL, exit_region = NULL, latency_ms = NULL, probe_ok = NULL, last_error = NULL, last_checked_at = NULL
         WHERE id = ?`)
                .run(typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim() : existing.label, patch.groupTag !== undefined ? String(patch.groupTag).trim() : existing.groupTag || '', parsed.protocol, parsed.url, parsed.host, parsed.port, parsed.username, parsed.password, proxyId);
        }
        else {
            this.db
                .prepare(`UPDATE channel_proxies
         SET label = ?, group_tag = ?
         WHERE id = ?`)
                .run(typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim() : existing.label, patch.groupTag !== undefined ? String(patch.groupTag).trim() : existing.groupTag || '', proxyId);
        }
        return this.getById(proxyId);
    }
    updateCheckResult(proxyId, result) {
        const ok = result.probeOk !== undefined ? (result.probeOk ? 1 : 0) : result.exitIp ? 1 : 0;
        this.db
            .prepare(`UPDATE channel_proxies
         SET exit_ip = ?, exit_region = ?, latency_ms = ?, probe_ok = ?, last_error = ?, last_checked_at = ?
         WHERE id = ?`)
            .run(ok ? result.exitIp : null, ok ? result.exitRegion : null, ok ? result.latencyMs : null, ok, ok ? null : result.lastError ?? '连接失败', Date.now(), proxyId);
    }
    delete(proxyId) {
        const res = this.db
            .prepare('DELETE FROM channel_proxies WHERE id = ?')
            .run(proxyId);
        return Number(res.changes) > 0;
    }
}
//# sourceMappingURL=proxy-repo.js.map