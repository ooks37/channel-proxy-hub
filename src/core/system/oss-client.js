/**
 * Zero-dependency universal Object Storage (OSS / S3-compatible) client for Channel Proxy Hub.
 * Supports:
 * - Aliyun OSS (native HMAC-SHA1 v1 signing, virtual-hosted & path-style)
 * - Tencent COS, Cloudflare R2, MinIO / RustFS, Qiniu Kodo S3, AWS S3, generic S3 (AWS Signature V4 HMAC-SHA256)
 * - Optional global egress proxy binding (http/https/socks4/socks5/socks5h) via buildAgentForProxyUrl
 * Uses only Node.js built-ins (`node:crypto`, `node:http`, `node:https`).
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { buildAgentForProxyUrl } from '../egress/proxy-agent-factory.js';

export const OSS_PROVIDERS = new Set(['aliyun', 'cos', 'r2', 'minio', 'qiniu', 'aws', 's3']);
export const MAX_OSS_RESPONSE_BYTES = 260 * 1024 * 1024;

const BLOCKED_METADATA_HOSTS = new Set([
    '169.254.169.254',
    '169.254.170.2',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.goog',
    'metadata.azure.internal',
    'metadata.packet.net',
    'fd00:ec2::254',
    '::ffff:169.254.169.254',
    '::ffff:169.254.170.2',
    '::ffff:100.100.100.200',
]);

export function isBlockedMetadataIp(rawIp) {
    const clean = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
    if (!clean) return false;
    if (BLOCKED_METADATA_HOSTS.has(clean)) return true;
    const v4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
    // Block entire link-local 169.254.0.0/16 metadata range & Alibaba Cloud 100.100.100.200
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(v4)) return true;
    if (v4 === '100.100.100.200') return true;
    if (clean.startsWith('fd00:ec2:')) return true;
    return false;
}

function createOssMetadataSafeLookup() {
    return function ossSafeLookup(hostname, options, callback) {
        let cb = callback;
        let opts = options;
        if (typeof options === 'function') {
            cb = options;
            opts = {};
        }
        dns.lookup(hostname, opts, (err, address, family) => {
            if (err) {
                cb(err);
                return;
            }
            if (Array.isArray(address)) {
                for (const item of address) {
                    if (isBlockedMetadataIp(item?.address)) {
                        cb(new Error('安全拦截：OSS 目标域名解析指向云元数据地址'));
                        return;
                    }
                }
                cb(null, address);
                return;
            }
            if (isBlockedMetadataIp(address)) {
                cb(new Error('安全拦截：OSS 目标域名解析指向云元数据地址'));
                return;
            }
            cb(null, address, family);
        });
    };
}

function encodeRfc3986(str) {
    return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeObjectKeyPath(key) {
    return String(key || '')
        .replace(/^\/+/, '')
        .split('/')
        .filter((s) => s.length > 0)
        .map(encodeRfc3986)
        .join('/');
}

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data, encoding) {
    const h = crypto.createHmac('sha256', key).update(data);
    return encoding ? h.digest(encoding) : h.digest();
}

export function normalizeOssPrefix(raw) {
    let s = String(raw ?? '').trim().replace(/\\/g, '/');
    s = s.replace(/^\/+/, '').replace(/\/+/g, '/');
    if (s.includes('..')) {
        throw new Error('路径前缀不能包含 ..');
    }
    if (s && !s.endsWith('/')) {
        s += '/';
    }
    return s;
}

export function validateOssConfig(cfg, requireSecret = true) {
    if (!cfg || typeof cfg !== 'object') {
        throw new Error('无效的 OSS 配置');
    }
    const provider = OSS_PROVIDERS.has(cfg.provider) ? cfg.provider : 's3';
    const endpointRaw = String(cfg.endpoint || '').trim().replace(/\/+$/, '');
    if (!endpointRaw) {
        throw new Error('请填写 Endpoint 接口地址');
    }
    let u;
    try {
        u = new URL(endpointRaw);
    }
    catch {
        throw new Error('Endpoint 地址格式无效，需以 http:// 或 https:// 开头');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error('Endpoint 仅支持 http:// 或 https:// 协议');
    }
    const hostLower = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (BLOCKED_METADATA_HOSTS.has(hostLower) || isBlockedMetadataIp(hostLower)) {
        throw new Error('安全拦截：不允许访问云元数据地址');
    }
    const bucket = String(cfg.bucket || '').trim();
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
        throw new Error('Bucket 名称不合法（仅允许小写字母、数字、连字符和点，长度 3-63）');
    }
    const accessKeyId = String(cfg.accessKeyId || '').trim();
    const accessKeySecret = String(cfg.accessKeySecret || '').trim();
    if (!accessKeyId) {
        throw new Error('请填写 AccessKey ID');
    }
    if (requireSecret && !accessKeySecret) {
        throw new Error('请填写 AccessKey Secret');
    }
    const defaultRegion = provider === 'r2' ? 'auto' : provider === 'aliyun' ? 'cn-hangzhou' : 'us-east-1';
    const region = String(cfg.region || defaultRegion).trim() || defaultRegion;
    const prefix = normalizeOssPrefix(cfg.prefix !== undefined ? cfg.prefix : 'cph-backups/');
    const isIpHost = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostLower) || hostLower === 'localhost' || hostLower.includes(':');
    const forcePathStyle = isIpHost ? true : Boolean(cfg.forcePathStyle);

    return {
        provider,
        endpoint: `${u.protocol}//${u.host}`,
        protocol: u.protocol,
        host: u.host,
        hostname: u.hostname,
        port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
        region,
        bucket,
        accessKeyId,
        accessKeySecret,
        prefix,
        forcePathStyle,
        proxyUrl: cfg.proxyUrl ? String(cfg.proxyUrl).trim() : null,
    };
}

function buildTarget(norm, key, queryObj = {}) {
    const cleanKey = String(key || '').replace(/^\/+/, '');
    const encKey = encodeObjectKeyPath(cleanKey);
    const usePathStyle = norm.forcePathStyle;

    let reqHost;
    let reqHostname;
    let canonicalPath;
    if (usePathStyle) {
        reqHost = norm.host;
        reqHostname = norm.hostname;
        canonicalPath = encKey ? `/${encodeRfc3986(norm.bucket)}/${encKey}` : `/${encodeRfc3986(norm.bucket)}`;
    }
    else {
        const lowerHost = norm.host.toLowerCase();
        const lowerBucket = norm.bucket.toLowerCase();
        if (lowerHost.startsWith(`${lowerBucket}.`)) {
            reqHost = norm.host;
            reqHostname = norm.hostname;
        }
        else {
            reqHost = `${norm.bucket}.${norm.host}`;
            reqHostname = `${norm.bucket}.${norm.hostname}`;
        }
        canonicalPath = encKey ? `/${encKey}` : '/';
    }

    const pairs = Object.entries(queryObj)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
        .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
    const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join('&');
    const pathWithQuery = `${canonicalPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    const url = `${norm.protocol}//${reqHost}${pathWithQuery}`;
    return { reqHost, reqHostname, canonicalPath, canonicalQuery, pathWithQuery, url, cleanKey };
}

function signAliyunV1(norm, method, cleanKey, bodyBuf, contentType) {
    const dateStr = new Date().toUTCString();
    const contentMd5 = bodyBuf && bodyBuf.length ? crypto.createHash('md5').update(bodyBuf).digest('base64') : '';
    const ct = contentType || '';
    const resource = cleanKey ? `/${norm.bucket}/${cleanKey}` : `/${norm.bucket}/`;
    const stringToSign = `${method}\n${contentMd5}\n${ct}\n${dateStr}\n${resource}`;
    const sig = crypto.createHmac('sha1', norm.accessKeySecret).update(stringToSign).digest('base64');
    const headers = {
        Date: dateStr,
        Authorization: `OSS ${norm.accessKeyId}:${sig}`,
    };
    if (contentMd5) headers['Content-MD5'] = contentMd5;
    if (ct) headers['Content-Type'] = ct;
    return headers;
}

function signAwsV4(norm, method, reqHost, canonicalPath, canonicalQuery, bodyBuf, contentType) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(bodyBuf || Buffer.alloc(0));
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders = `host:${reqHost}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const canonicalRequest = [method, canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${norm.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kDate = hmacSha256('AWS4' + norm.accessKeySecret, dateStamp);
    const kRegion = hmacSha256(kDate, norm.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign, 'hex');
    const headers = {
        'x-amz-date': amzDate,
        'x-amz-content-sha256': payloadHash,
        Authorization: `AWS4-HMAC-SHA256 Credential=${norm.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) headers['Content-Type'] = contentType;
    return headers;
}

function redactOssError(msg, norm) {
    let s = String(msg || 'OSS 请求失败');
    if (norm?.accessKeySecret) {
        s = s.split(norm.accessKeySecret).join('***');
    }
    s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
    return s;
}

async function ossRequest(cfg, { method, key = '', query = {}, body = null, contentType = '', timeoutMs = 45000, maxResponseBytes = MAX_OSS_RESPONSE_BYTES }) {
    const norm = validateOssConfig(cfg, true);
    const bodyBuf = body === null || body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const { reqHost, reqHostname, canonicalPath, canonicalQuery, pathWithQuery, url, cleanKey } = buildTarget(norm, key, query);
    const headers = norm.provider === 'aliyun'
        ? signAliyunV1(norm, method, cleanKey, bodyBuf, contentType)
        : signAwsV4(norm, method, reqHost, canonicalPath, canonicalQuery, bodyBuf, contentType);
    headers.Host = reqHost;
    headers['User-Agent'] = 'cph-oss-client/1.0';
    if (bodyBuf) {
        headers['Content-Length'] = String(bodyBuf.length);
    }

    const isHttps = norm.protocol === 'https:';
    const transportMod = isHttps ? https : http;
    let proxyAgent = null;
    if (norm.proxyUrl) {
        proxyAgent = buildAgentForProxyUrl(norm.proxyUrl, norm.protocol);
    }

    try {
        const res = await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err, val) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) reject(err);
                else resolve(val);
            };
            const req = transportMod.request({
                protocol: norm.protocol,
                hostname: reqHostname.replace(/^\[|\]$/g, ''),
                port: norm.port,
                path: pathWithQuery,
                method,
                headers,
                ...(proxyAgent ? { agent: proxyAgent } : { lookup: createOssMetadataSafeLookup() }),
            }, (response) => {
                const declaredLen = Number(response.headers?.['content-length'] || 0);
                if (maxResponseBytes > 0 && Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
                    const err = new Error(`OSS 响应体超过安全上限 (${Math.round(maxResponseBytes / 1048576)}MB)`);
                    response.destroy();
                    req.destroy(err);
                    done(err);
                    return;
                }
                const chunks = [];
                let totalBytes = 0;
                response.on('data', (c) => {
                    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
                    totalBytes += buf.length;
                    if (maxResponseBytes > 0 && totalBytes > maxResponseBytes) {
                        const err = new Error(`OSS 响应体超过安全上限 (${Math.round(maxResponseBytes / 1048576)}MB)`);
                        response.destroy();
                        req.destroy(err);
                        done(err);
                        return;
                    }
                    chunks.push(buf);
                });
                response.on('end', () => {
                    done(null, {
                        status: Number(response.statusCode || 0),
                        statusText: String(response.statusMessage || ''),
                        headers: response.headers || {},
                        buffer: Buffer.concat(chunks),
                    });
                });
                response.on('error', (err) => done(err));
            });
            const timer = setTimeout(() => {
                req.destroy(new Error(`OSS 请求超时 (${timeoutMs}ms)`));
            }, timeoutMs);
            timer.unref?.();
            req.on('error', (err) => done(err));
            if (bodyBuf && bodyBuf.length > 0) {
                req.write(bodyBuf);
            }
            req.end();
        });
        return { res, url, key: cleanKey, norm };
    }
    catch (err) {
        throw new Error(redactOssError(err?.message || String(err), norm));
    }
    finally {
        if (proxyAgent) {
            try { proxyAgent.destroy(); } catch {}
        }
    }
}

function decodeXmlEntities(s) {
    return String(s || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function extractXmlErr(xml) {
    const code = /<Code>([^<]+)<\/Code>/i.exec(xml)?.[1] || '';
    const msg = /<Message>([^<]+)<\/Message>/i.exec(xml)?.[1] || '';
    if (code || msg) return `${code}${code && msg ? ': ' : ''}${decodeXmlEntities(msg)}`;
    return String(xml || '').slice(0, 220).trim();
}

export async function ossPutObject(cfg, key, data, contentType = 'application/octet-stream', timeoutMs = 120000) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const { res, norm } = await ossRequest(cfg, { method: 'PUT', key, body: buf, contentType, timeoutMs });
    if (res.status < 200 || res.status >= 300) {
        const errTxt = res.buffer.toString('utf8');
        throw new Error(redactOssError(`OSS 上传失败 (${res.status}): ${extractXmlErr(errTxt) || res.statusText}`, norm));
    }
    return {
        ok: true,
        key: String(key || '').replace(/^\/+/, ''),
        size: buf.length,
        etag: String(res.headers.etag || '').replace(/"/g, ''),
    };
}

export async function ossGetObject(cfg, key, timeoutMs = 90000) {
    const { res, norm } = await ossRequest(cfg, { method: 'GET', key, timeoutMs });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
        const errTxt = res.buffer.toString('utf8');
        throw new Error(redactOssError(`OSS 读取失败 (${res.status}): ${extractXmlErr(errTxt) || res.statusText}`, norm));
    }
    return {
        buffer: res.buffer,
        contentType: String(res.headers['content-type'] || 'application/octet-stream'),
        contentLength: Number(res.headers['content-length'] || res.buffer.length),
        etag: String(res.headers.etag || '').replace(/"/g, ''),
        lastModified: String(res.headers['last-modified'] || ''),
    };
}

export async function ossHeadObject(cfg, key, timeoutMs = 20000) {
    const { res } = await ossRequest(cfg, { method: 'HEAD', key, timeoutMs });
    if (res.status === 404) return { exists: false };
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`OSS HEAD 失败 (${res.status})`);
    }
    return {
        exists: true,
        contentLength: Number(res.headers['content-length'] || 0),
        contentType: String(res.headers['content-type'] || ''),
        lastModified: String(res.headers['last-modified'] || ''),
    };
}

export async function ossDeleteObject(cfg, key, timeoutMs = 30000) {
    const { res, norm } = await ossRequest(cfg, { method: 'DELETE', key, timeoutMs });
    if ((res.status < 200 || res.status >= 300) && res.status !== 404) {
        const errTxt = res.buffer.toString('utf8');
        throw new Error(redactOssError(`OSS 删除失败 (${res.status}): ${extractXmlErr(errTxt) || res.statusText}`, norm));
    }
    return { ok: true };
}

export async function ossListObjects(cfg, prefix = '', maxKeys = 200, timeoutMs = 30000) {
    const { res, norm } = await ossRequest(cfg, {
        method: 'GET',
        key: '',
        query: {
            'list-type': '2',
            prefix: String(prefix || ''),
            'max-keys': String(Math.min(1000, Math.max(1, Number(maxKeys) || 200))),
        },
        timeoutMs,
    });
    const xml = res.buffer.toString('utf8');
    if (res.status < 200 || res.status >= 300) {
        throw new Error(redactOssError(`OSS 列举失败 (${res.status}): ${extractXmlErr(xml) || res.statusText}`, norm));
    }
    const items = [];
    const blockRe = /<Contents>([\s\S]*?)<\/Contents>/gi;
    let m;
    while ((m = blockRe.exec(xml)) !== null) {
        const b = m[1];
        const key = decodeXmlEntities(/<Key>([\s\S]*?)<\/Key>/i.exec(b)?.[1] || '');
        const size = Number(/<Size>(\d+)<\/Size>/i.exec(b)?.[1] || 0);
        const lastModified = /<LastModified>([^<]+)<\/LastModified>/i.exec(b)?.[1] || '';
        const etag = decodeXmlEntities(/<ETag>([^<]+)<\/ETag>/i.exec(b)?.[1] || '').replace(/"/g, '');
        if (key) {
            items.push({ key, size, lastModified, etag });
        }
    }
    return items;
}

export async function testOssConnection(cfg) {
    const norm = validateOssConfig(cfg, true);
    const t0 = Date.now();
    const probeKey = `${norm.prefix}.cph-oss-probe-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`;
    const payload = `channel-proxy-hub oss probe ok @ ${new Date().toISOString()}`;

    await ossListObjects(cfg, norm.prefix, 1, 20000);
    await ossPutObject(cfg, probeKey, Buffer.from(payload, 'utf8'), 'text/plain; charset=utf-8', 20000);
    const got = await ossGetObject(cfg, probeKey, 20000);
    if (!got || got.buffer.toString('utf8') !== payload) {
        throw new Error('OSS 写入后读回内容校验不一致');
    }
    await ossDeleteObject(cfg, probeKey, 20000);
    return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - t0),
        provider: norm.provider,
        bucket: norm.bucket,
        endpoint: norm.endpoint,
        prefix: norm.prefix,
        usedProxy: Boolean(norm.proxyUrl),
    };
}
