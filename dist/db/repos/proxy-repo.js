import { assertSafeProxyHost } from '../../core/egress/ssrf-guard.js';
import crypto from 'node:crypto';
const VALID_PROTOCOLS = new Set(['http', 'https', 'socks4', 'socks5', 'socks5h']);
const PROXY_RR_META_KEY = 'proxy_rr_cursors_v1';

export function isCnProxy(p) {
    if (!p) return false;
    const text = `${p.exitRegion || ''} ${p.label || ''} ${p.groupTag || ''}`;
    return /(^|[\s·,;(/])(CN|中国|国内|大陆)|北京|上海|广州|深圳|杭州|宁波|十堰|成都|武汉|南京|苏州|西安|重庆|阿里云|腾讯云|华为云|玖云/i.test(text);
}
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
    _readRrCursors() {
        try {
            const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(PROXY_RR_META_KEY);
            if (!row?.value) return {};
            const parsed = JSON.parse(String(row.value));
            return parsed && typeof parsed === 'object' ? parsed : {};
        }
        catch {
            return {};
        }
    }
    _writeRrCursors(map) {
        try {
            this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(
                PROXY_RR_META_KEY,
                JSON.stringify(map || {}),
            );
        }
        catch {
            // ignore cursor persistence failure
        }
    }
    _getRoundRobinPool(region = null) {
        const rows = this.db
            .prepare('SELECT * FROM channel_proxies ORDER BY created_at ASC, id ASC')
            .all();
        const all = rows.map(mapRow);
        if (all.length === 0) {
            return { pool: [], eligibleCount: 0, totalCount: 0, regionMatched: false, poolKey: 'all' };
        }
        const healthy = all.filter((p) => p.probeOk === true);
        const nonFailed = all.filter((p) => p.probeOk !== false);
        const eligible = healthy.length > 0 ? healthy : nonFailed;
        if (eligible.length === 0) {
            return { pool: [], eligibleCount: 0, totalCount: all.length, regionMatched: false, poolKey: 'all', allFailed: true };
        }
        const wantRegion = region === 'cn' || region === 'intl' ? region : null;
        if (wantRegion === 'cn') {
            const matched = eligible.filter((p) => isCnProxy(p));
            if (matched.length > 0) {
                return { pool: matched, eligibleCount: eligible.length, totalCount: all.length, regionMatched: true, poolKey: 'cn' };
            }
        }
        else if (wantRegion === 'intl') {
            const matched = eligible.filter((p) => !isCnProxy(p));
            if (matched.length > 0) {
                return { pool: matched, eligibleCount: eligible.length, totalCount: all.length, regionMatched: true, poolKey: 'intl' };
            }
        }
        return { pool: eligible, eligibleCount: eligible.length, totalCount: all.length, regionMatched: false, poolKey: 'all' };
    }
    /**
     * Picks the next proxy in deterministic round-robin order for account onboarding.
     * - Prefers healthy proxies (or untested when none have been probed yet).
     * - Prefers region-matched proxies for cn/intl channels, gracefully falling back to the global pool.
     * - Initializes on the least-bound proxy when no cursor exists yet, then advances strictly round-robin.
     */
    pickNextRoundRobinProxy({ channelId = null, region = null, advance = true } = {}) {
        const { pool, eligibleCount, totalCount, regionMatched, poolKey, allFailed } = this._getRoundRobinPool(region);
        if (pool.length === 0) {
            return { proxy: null, poolSize: 0, eligibleCount, totalCount, index: -1, regionMatched, poolKey, allFailed: Boolean(allFailed) };
        }
        const cursors = this._readRrCursors();
        const entry = cursors[poolKey];
        let nextIdx = -1;
        if (entry && typeof entry.lastProxyId === 'string') {
            const lastIdx = pool.findIndex((p) => p.id === entry.lastProxyId);
            if (lastIdx >= 0) {
                nextIdx = (lastIdx + 1) % pool.length;
            }
            else if (Number.isInteger(entry.index)) {
                nextIdx = ((entry.index + 1) % pool.length + pool.length) % pool.length;
            }
        }
        if (nextIdx < 0) {
            // First allocation for this pool: start from the proxy with the fewest bound accounts
            const chCounts = new Map();
            const globalCounts = new Map();
            try {
                const rows = this.db
                    .prepare("SELECT channel_id, proxy_id, COUNT(*) as cnt FROM channel_accounts WHERE proxy_mode = 'bound' AND proxy_id IS NOT NULL GROUP BY channel_id, proxy_id")
                    .all();
                for (const r of rows) {
                    const pid = String(r.proxy_id);
                    const cnt = Number(r.cnt || 0);
                    globalCounts.set(pid, (globalCounts.get(pid) || 0) + cnt);
                    if (channelId && String(r.channel_id) === String(channelId)) {
                        chCounts.set(pid, (chCounts.get(pid) || 0) + cnt);
                    }
                }
            }
            catch {
                // fallback to index 0
            }
            let bestIdx = 0;
            let bestChCnt = Number.POSITIVE_INFINITY;
            let bestGlobCnt = Number.POSITIVE_INFINITY;
            for (let i = 0; i < pool.length; i++) {
                const pid = pool[i].id;
                const cc = chCounts.get(pid) || 0;
                const gc = globalCounts.get(pid) || 0;
                if (cc < bestChCnt || (cc === bestChCnt && gc < bestGlobCnt)) {
                    bestIdx = i;
                    bestChCnt = cc;
                    bestGlobCnt = gc;
                }
            }
            nextIdx = bestIdx;
        }
        const chosen = pool[nextIdx];
        if (advance && chosen) {
            cursors[poolKey] = { lastProxyId: chosen.id, index: nextIdx, updatedAt: Date.now() };
            this._writeRrCursors(cursors);
        }
        return {
            proxy: chosen,
            poolSize: pool.length,
            eligibleCount,
            totalCount,
            index: nextIdx,
            regionMatched,
            poolKey,
        };
    }
    /** Persist the chosen proxy as the latest round-robin cursor position after creation/login succeeds */
    commitRoundRobinProxy(proxyId, { region = null } = {}) {
        if (!proxyId) return false;
        const { pool, poolKey } = this._getRoundRobinPool(region);
        const idx = pool.findIndex((p) => p.id === proxyId);
        if (idx < 0) return false;
        const cursors = this._readRrCursors();
        cursors[poolKey] = { lastProxyId: proxyId, index: idx, updatedAt: Date.now() };
        this._writeRrCursors(cursors);
        return true;
    }
}
