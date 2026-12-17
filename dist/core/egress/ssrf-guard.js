import dns from 'node:dns';
import net from 'node:net';

const CLOUD_METADATA_HOSTS = new Set([
    '169.254.169.254',
    '169.254.170.2',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.azure.internal',
    'metadata.packet.net',
]);

function parseIpv4ToInt(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4)
        return null;
    let out = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p))
            return null;
        const n = Number(p);
        if (n < 0 || n > 255 || (p.length > 1 && p.startsWith('0')))
            return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

function isPrivateIpv4Int(v) {
    // 0.0.0.0/8 (this host), 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback),
    // 169.254.0.0/16 (link-local/metadata), 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24,
    // 192.168.0.0/16, 198.18.0.0/15 (benchmark), 198.51.100.0/24, 203.0.113.0/24, >=224.0.0.0 (multicast/reserved)
    if ((v & 0xff000000) >>> 0 === 0x00000000) return true;
    if ((v & 0xff000000) >>> 0 === 0x0a000000) return true;
    if ((v & 0xffc00000) >>> 0 === 0x64400000) return true;
    if ((v & 0xff000000) >>> 0 === 0x7f000000) return true;
    if ((v & 0xffff0000) >>> 0 === 0xa9fe0000) return true;
    if ((v & 0xfff00000) >>> 0 === 0xac100000) return true;
    if ((v & 0xffffff00) >>> 0 === 0xc0000000) return true;
    if ((v & 0xffffff00) >>> 0 === 0xc0000200) return true;
    if ((v & 0xffff0000) >>> 0 === 0xc0a80000) return true;
    if ((v & 0xfffe0000) >>> 0 === 0xc6120000) return true;
    if ((v & 0xffffff00) >>> 0 === 0xc6336400) return true;
    if ((v & 0xffffff00) >>> 0 === 0xcb007100) return true;
    if ((v >>> 28) >= 14) return true;
    return false;
}

function normalizeIpv6ToWords(raw) {
    let ip = raw.toLowerCase().split('%')[0];
    if (ip.includes('.')) {
        const lastColon = ip.lastIndexOf(':');
        if (lastColon === -1)
            return null;
        const v4Int = parseIpv4ToInt(ip.slice(lastColon + 1));
        if (v4Int === null)
            return null;
        const hi = ((v4Int >>> 16) & 0xffff).toString(16);
        const lo = (v4Int & 0xffff).toString(16);
        ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = ip.split('::');
    if (halves.length > 2)
        return null;
    const left = halves[0] ? halves[0].split(':').filter((x) => x !== '') : [];
    const right = halves[1] ? halves[1].split(':').filter((x) => x !== '') : [];
    if (halves.length === 1 && left.length !== 8)
        return null;
    const missing = 8 - (left.length + right.length);
    if (halves.length === 2 && missing < 1)
        return null;
    const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
    if (full.length !== 8)
        return null;
    const words = [];
    for (const part of full) {
        if (!/^[0-9a-f]{1,4}$/i.test(part))
            return null;
        words.push(parseInt(part, 16));
    }
    return words;
}

export function isPrivateOrReservedIp(rawIp) {
    const clean = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
    if (!clean)
        return false;
    const ver = net.isIP(clean);
    if (ver === 4) {
        const v = parseIpv4ToInt(clean);
        return v === null ? true : isPrivateIpv4Int(v);
    }
    if (ver === 6) {
        const words = normalizeIpv6ToWords(clean);
        if (!words)
            return true;
        const isZero = words.every((w) => w === 0);
        const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
        if (isZero || isLoopback)
            return true;
        // IPv4-mapped ::ffff:a.b.c.d (0:0:0:0:0:ffff:hi:lo), IPv4-translated ::ffff:0:a.b.c.d, or IPv4-compatible ::a.b.c.d
        const prefixZero = words.slice(0, 5).every((w) => w === 0);
        if (prefixZero && (words[5] === 0xffff || words[5] === 0)) {
            const v4Int = ((words[6] << 16) | words[7]) >>> 0;
            return isPrivateIpv4Int(v4Int);
        }
        if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
            const v4Int = ((words[6] << 16) | words[7]) >>> 0;
            return isPrivateIpv4Int(v4Int);
        }
        // NAT64 well-known 64:ff9b::/96 -> inspect embedded IPv4; local-use 64:ff9b:1::/48 -> always reserved
        if (words[0] === 0x0064 && words[1] === 0xff9b) {
            if (words[2] === 0x0001)
                return true;
            if (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
                const v4Int = ((words[6] << 16) | words[7]) >>> 0;
                return isPrivateIpv4Int(v4Int);
            }
        }
        // 6to4 2002::/16 -> inspect embedded IPv4 in words[1..2]
        if (words[0] === 0x2002) {
            const v4Int = ((words[1] << 16) | words[2]) >>> 0;
            return isPrivateIpv4Int(v4Int);
        }
        // Teredo 2001:0000::/32 (can embed XOR-obfuscated IPv4), IETF special 2001::/23, Discard-only 100::/64
        if (words[0] === 0x2001 && words[1] === 0x0000) return true;
        if (words[0] === 0x2001 && (words[1] & 0xfe00) === 0x0000) return true;
        if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;
        // fc00::/7 Unique Local, fe80::/10 Link-Local, fec0::/10 Site-Local (deprecated), ff00::/8 Multicast, 2001:db8::/32 Docs
        if ((words[0] & 0xfe00) === 0xfc00) return true;
        if ((words[0] & 0xffc0) === 0xfe80) return true;
        if ((words[0] & 0xffc0) === 0xfec0) return true;
        if ((words[0] & 0xff00) === 0xff00) return true;
        if (words[0] === 0x2001 && words[1] === 0x0db8) return true;
        return false;
    }
    return false;
}

function isMetadataIpv4Int(v4Int) {
    // 169.254.0.0/16 (AWS/GCP/Azure IMDS) or 100.100.100.200 (Alibaba Cloud IMDS)
    return ((v4Int & 0xffff0000) >>> 0) === 0xa9fe0000 || v4Int === 0x646464c8;
}

export function isMetadataHost(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0].replace(/\.$/, '');
    if (!host)
        return false;
    if (CLOUD_METADATA_HOSTS.has(host))
        return true;
    const ver = net.isIP(host);
    if (ver === 4) {
        const v4Int = parseIpv4ToInt(host);
        if (v4Int !== null && isMetadataIpv4Int(v4Int))
            return true;
    }
    if (ver === 6) {
        const words = normalizeIpv6ToWords(host);
        if (!words)
            return false;
        // AWS IPv6 IMDS fd00:ec2::254
        if (words[0] === 0xfd00 && words[1] === 0x0ec2 &&
            words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0 && words[6] === 0 &&
            words[7] === 0x0254) {
            return true;
        }
        // IPv4-mapped ::ffff:a.b.c.d, IPv4-compatible ::a.b.c.d, IPv4-translated ::ffff:0:a.b.c.d, NAT64 64:ff9b::a.b.c.d
        const prefixZero = words.slice(0, 5).every((w) => w === 0);
        const isV4Tail = (prefixZero && (words[5] === 0xffff || words[5] === 0)) ||
            (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) ||
            (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0);
        if (isV4Tail) {
            const v4Int = ((words[6] << 16) | words[7]) >>> 0;
            if (isMetadataIpv4Int(v4Int))
                return true;
        }
        // 6to4 2002:a9fe:... / 2002:6464:64c8:...
        if (words[0] === 0x2002) {
            const v4Int = ((words[1] << 16) | words[2]) >>> 0;
            if (isMetadataIpv4Int(v4Int))
                return true;
        }
    }
    return false;
}

function isLocalHostname(host) {
    return host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === 'localdomain' ||
        host.endsWith('.localdomain');
}

function isOpenCodeEngineTarget(parsed) {
    // Narrow allowlist for the loopback opencode2api engine: exactly the
    // engine port on loopback. Everything else keeps the fail-closed policy.
    const enginePort = String(process.env.OPENCODE2API_ENGINE_PORT || '18080').trim();
    if (!enginePort)
        return false;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (String(port) !== enginePort)
        return false;
    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function isMagpieGatewayTarget(parsed) {
    // Narrow allowlist for the local Magpie gateway: exactly the configured
    // magpie port on loopback (the hub's built-in Magpie plugin channel).
    const portEnv = String(process.env.MAGPIE_GATEWAY_PORT || '').trim();
    const magpiePort = /^\d{1,5}$/.test(portEnv) && Number(portEnv) >= 1 && Number(portEnv) <= 65535 ? portEnv : '3425';
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (String(port) !== magpiePort)
        return false;
    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

export function isAllowLocalUpstream() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.ALLOW_LOCAL_UPSTREAM === 'true');
}

export function isAllowLocalProxy() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.ALLOW_LOCAL_PROXY === 'true');
}

export function assertSafeOutboundUrl(parsed, opts = {}) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`禁止非 HTTP/HTTPS 出站协议: ${parsed.protocol}`);
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) {
        throw new Error('安全拦截：出站目标缺少主机名');
    }
    if (isMetadataHost(host) && !process.env.VITEST) {
        throw new Error(`安全拦截：禁止出站请求云元数据地址 (${host})`);
    }
    const allowLocal = opts.allowLocal ?? isAllowLocalUpstream();
    if (!allowLocal && !isOpenCodeEngineTarget(parsed) && !isMagpieGatewayTarget(parsed)) {
        if (isLocalHostname(host)) {
            throw new Error(`安全拦截：禁止出站请求本机/内网域名 (${host})`);
        }
        if (net.isIP(host.split('%')[0]) && isPrivateOrReservedIp(host)) {
            throw new Error(`安全拦截：禁止出站请求内网或保留 IP (${host})`);
        }
    }
}

export function assertSafeProxyHost(rawHost, opts = {}) {
    const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) {
        throw new Error('代理地址缺少主机名');
    }
    if (isMetadataHost(host) && !process.env.VITEST) {
        throw new Error(`安全拦截：禁止代理指向云元数据地址 (${host})`);
    }
    const allowLocal = opts.allowLocal ?? isAllowLocalProxy();
    if (!allowLocal) {
        if (isLocalHostname(host)) {
            throw new Error(`安全拦截：禁止代理指向本机/内网域名 (${host})；如确需本地代理请设置 ALLOW_LOCAL_PROXY=true`);
        }
        if (net.isIP(host.split('%')[0]) && isPrivateOrReservedIp(host)) {
            throw new Error(`安全拦截：禁止代理指向内网或保留 IP (${host})；如确需本地代理请设置 ALLOW_LOCAL_PROXY=true`);
        }
    }
}

export function isResolvedIpSafe(address, allowLocal = false) {
    if (!address)
        return false;
    if (isMetadataHost(address) && !process.env.VITEST)
        return false;
    if (allowLocal)
        return true;
    return !isPrivateOrReservedIp(address);
}

export async function assertSafeResolvedHost(rawHost, opts = {}) {
    const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) {
        throw new Error('安全拦截：目标缺少主机名');
    }
    if (isMetadataHost(host) && !process.env.VITEST) {
        throw new Error(`安全拦截：禁止访问云元数据地址 (${host})`);
    }
    const allowLocal = opts.allowLocal ?? isAllowLocalUpstream();
    if (allowLocal)
        return;
    if (isLocalHostname(host)) {
        throw new Error(`安全拦截：禁止访问本机/内网域名 (${host})`);
    }
    if (net.isIP(host.split('%')[0])) {
        if (!isResolvedIpSafe(host, false)) {
            throw new Error(`安全拦截：禁止访问内网或保留 IP (${host})`);
        }
        return;
    }
    const records = await dns.promises.lookup(host, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
        throw new Error(`DNS 解析失败: ${host}`);
    }
    for (const rec of records) {
        if (!isResolvedIpSafe(rec.address, false)) {
            throw new Error(`安全拦截：域名 ${host} 解析到内网或保留地址 (${rec.address})`);
        }
    }
}
