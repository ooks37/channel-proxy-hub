import crypto from 'node:crypto';

export const HUAWEI_SDK_SIGNING_ALGORITHM = 'SDK-HMAC-SHA256';

const UPPER_HEX = '0123456789ABCDEF';

/**
 * RFC 3986 unreserved URL encoding matching `@huaweicloud/huaweicloud-sdk-core` JS signer:
 * preserves only A-Za-z0-9-._~, encodes all other UTF-8 bytes as uppercase %XX.
 */
export function jsUrlEncode(input) {
    const buf = Buffer.from(String(input ?? ''), 'utf-8');
    let out = '';
    for (let i = 0; i < buf.length; i++) {
        const c = buf[i];
        if ((c >= 0x41 && c <= 0x5a) || // A-Z
            (c >= 0x61 && c <= 0x7a) || // a-z
            (c >= 0x30 && c <= 0x39) || // 0-9
            c === 0x2d || // -
            c === 0x2e || // .
            c === 0x5f || // _
            c === 0x7e) { // ~
            out += String.fromCharCode(c);
        }
        else {
            out += `%${UPPER_HEX[c >> 4]}${UPPER_HEX[c & 0x0f]}`;
        }
    }
    return out;
}

export function sha256Hex(data) {
    const buf = Buffer.isBuffer(data)
        ? data
        : typeof data === 'string'
            ? Buffer.from(data, 'utf-8')
            : data instanceof Uint8Array
                ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                : Buffer.alloc(0);
    return crypto.createHash('sha256').update(buf).digest('hex');
}

export function hmacSha256Hex(secretKey, data) {
    return crypto
        .createHmac('sha256', Buffer.from(String(secretKey), 'utf-8'))
        .update(Buffer.from(String(data), 'utf-8'))
        .digest('hex');
}

export function formatHuaweiSdkDate(date = new Date()) {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * CanonicalURI matching Huawei JS SDK signer:
 * each path segment is decoded and re-encoded with jsUrlEncode, and a trailing '/' is always enforced.
 */
export function buildCanonicalUri(urlObj) {
    const rawPath = urlObj.pathname || '/';
    const segments = rawPath.split('/');
    const encoded = segments.map((seg) => {
        if (!seg)
            return '';
        try {
            return jsUrlEncode(decodeURIComponent(seg));
        }
        catch {
            return jsUrlEncode(seg);
        }
    });
    let out = encoded.join('/');
    if (!out.endsWith('/')) {
        out += '/';
    }
    return out;
}

/**
 * CanonicalQuery matching Huawei JS SDK signer:
 * parses query params, sorts keys lexicographically, sorts values per key, encodes both via jsUrlEncode.
 */
export function buildCanonicalQuery(urlObj) {
    const rawQuery = urlObj.search ? urlObj.search.slice(1) : '';
    if (!rawQuery)
        return '';
    const map = new Map();
    for (const part of rawQuery.split('&')) {
        if (!part)
            continue;
        const eqIdx = part.indexOf('=');
        const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
        const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
        const decodeForm = (s) => {
            const plusAsSpace = s.replace(/\+/g, ' ');
            try {
                return decodeURIComponent(plusAsSpace);
            }
            catch {
                return plusAsSpace;
            }
        };
        const k = decodeForm(rawKey);
        const v = decodeForm(rawVal);
        let arr = map.get(k);
        if (!arr) {
            arr = [];
            map.set(k, arr);
        }
        arr.push(v);
    }
    const keys = Array.from(map.keys()).sort();
    const parts = [];
    for (const k of keys) {
        const vals = map.get(k).slice().sort();
        const ek = jsUrlEncode(k);
        for (const v of vals) {
            parts.push(`${ek}=${jsUrlEncode(v)}`);
        }
    }
    return parts.join('&');
}

/**
 * Sign a Huawei Cloud HTTP request using SDK-HMAC-SHA256.
 * Mirrors `@huaweicloud/huaweicloud-sdk-core` JS signer byte-for-byte.
 * Does NOT mutate the caller's `headers` object.
 */
export function signHuaweiRequest({ ak, sk, securityToken = '', method, url, body = null, headers = {}, dateStamp }) {
    const parsed = url instanceof URL ? url : new URL(String(url));
    const upperMethod = String(method || 'GET').toUpperCase();
    const out = {};
    if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) {
            if (v === undefined || v === null)
                continue;
            const lowerKey = k.toLowerCase();
            if (lowerKey === 'authorization')
                continue;
            out[lowerKey] = String(v);
        }
    }
    out.host = parsed.host;
    if (dateStamp) {
        out['x-sdk-date'] = String(dateStamp);
    }
    else if (!out['x-sdk-date']) {
        out['x-sdk-date'] = formatHuaweiSdkDate();
    }
    const cleanSts = String(securityToken || '').trim();
    if (cleanSts) {
        out['x-security-token'] = cleanSts;
    }
    else {
        delete out['x-security-token'];
    }

    // Only PUT/PATCH/POST sign the payload; all other methods sign empty body
    let payloadBuf = Buffer.alloc(0);
    if (upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH') {
        if (Buffer.isBuffer(body)) {
            payloadBuf = body;
        }
        else if (typeof body === 'string') {
            payloadBuf = Buffer.from(body, 'utf-8');
        }
        else if (body instanceof Uint8Array) {
            payloadBuf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        }
        else if (body !== null && body !== undefined) {
            payloadBuf = Buffer.from(JSON.stringify(body), 'utf-8');
        }
    }

    const sortedNames = Object.keys(out).sort();
    let canonicalHeaders = '';
    for (const k of sortedNames) {
        canonicalHeaders += `${k}:${String(out[k]).trim()}\n`;
    }
    const signedHeaders = sortedNames.join(';');
    const payloadHash = sha256Hex(payloadBuf);
    // Note: canonicalHeaders already ends with '\n', so joining with '\n' adds the required blank line before signedHeaders
    const canonicalRequest = [
        upperMethod,
        buildCanonicalUri(parsed),
        buildCanonicalQuery(parsed),
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join('\n');

    const stringToSign = [
        HUAWEI_SDK_SIGNING_ALGORITHM,
        out['x-sdk-date'],
        sha256Hex(canonicalRequest),
    ].join('\n');

    const signature = hmacSha256Hex(sk, stringToSign);
    const authorization = `${HUAWEI_SDK_SIGNING_ALGORITHM} Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    out.Authorization = authorization;

    return {
        headers: out,
        authorization,
        signedHeaders,
        dateStamp: out['x-sdk-date'],
        host: parsed.host,
    };
}

/**
 * Strip `host` before passing signed headers into Node's `http/https.request`,
 * since Node derives the wire `Host` header automatically from the parsed URL.
 */
export function toOutboundHuaweiHeaders(signedHeadersObj) {
    const out = {};
    for (const [k, v] of Object.entries(signedHeadersObj || {})) {
        if (k.toLowerCase() === 'host')
            continue;
        out[k] = v;
    }
    return out;
}

/** Generate PKCE pair (64-hex verifier + S256 base64url challenge) matching CodeArts Agent IDE. */
export function generateCodeArtsPkcePair() {
    const codeVerifier = crypto.randomBytes(32).toString('hex');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return {
        codeVerifier,
        codeChallenge,
        codeChallengeMethod: 'SHA-256',
    };
}

/** Generate an ES256 (P-256) DPoP keypair in JWK format using Node built-in crypto. */
export function generateCodeArtsDpopKeyPair() {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const exported = privateKey.export({ format: 'jwk' });
    const privateKeyJwk = {
        kty: 'EC',
        crv: 'P-256',
        x: exported.x,
        y: exported.y,
        d: exported.d,
    };
    const publicKeyJwk = {
        kty: 'EC',
        crv: 'P-256',
        x: exported.x,
        y: exported.y,
    };
    return { privateKeyJwk, publicKeyJwk };
}

export function parseJwkObject(raw) {
    if (!raw)
        return null;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s)
            return null;
        try {
            const parsed = JSON.parse(s);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        }
        catch {
            return null;
        }
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
    }
    return null;
}

/** Derive clean public EC JWK (never exposing `d`) from explicit publicJwk or privateJwk. */
export function derivePublicJwk(privateJwkInput, publicJwkInput) {
    const pub = parseJwkObject(publicJwkInput);
    if (pub && pub.x && pub.y) {
        const copy = { ...pub };
        delete copy.d;
        return {
            kty: copy.kty || 'EC',
            crv: copy.crv || 'P-256',
            x: copy.x,
            y: copy.y,
        };
    }
    const priv = parseJwkObject(privateJwkInput);
    if (!priv || !priv.x || !priv.y) {
        throw new Error('DPoP 公钥缺失，且无法从私钥派生');
    }
    return {
        kty: priv.kty || 'EC',
        crv: priv.crv || 'P-256',
        x: priv.x,
        y: priv.y,
    };
}

/** Compute RFC 7638 JWK thumbprint (matches refresh_token cnf.jkt). */
export function computeJwkThumbprint(jwkInput) {
    const j = parseJwkObject(jwkInput);
    if (!j || !j.crv || !j.kty || !j.x || !j.y) {
        throw new Error('无效的 EC JWK，无法计算指纹');
    }
    const canonical = JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y });
    return crypto.createHash('sha256').update(canonical).digest('base64url');
}

/** Sign an RFC 9449 DPoP proof (compact ES256 JWS with typ=dpop+jwt). */
export function signCodeArtsDpopProof(privateJwkInput, publicJwkInput, htm, htu) {
    const privObj = parseJwkObject(privateJwkInput);
    if (!privObj) {
        throw new Error('DPoP 私钥缺失');
    }
    if (privObj.kty !== 'EC' || privObj.crv !== 'P-256' || !privObj.d || !privObj.x || !privObj.y) {
        throw new Error(`DPoP 私钥格式不支持: kty=${privObj.kty || ''} crv=${privObj.crv || ''}`);
    }
    const pubObj = derivePublicJwk(privObj, publicJwkInput);
    const keyObj = crypto.createPrivateKey({ key: privObj, format: 'jwk' });
    const header = {
        alg: 'ES256',
        typ: 'dpop+jwt',
        jwk: pubObj,
    };
    const payload = {
        htm: String(htm || 'POST').toUpperCase(),
        htu: String(htu),
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomBytes(32).toString('hex'),
    };
    const b64Header = Buffer.from(JSON.stringify(header), 'utf-8').toString('base64url');
    const b64Payload = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
    const signingInput = `${b64Header}.${b64Payload}`;
    const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf-8'), {
        key: keyObj,
        dsaEncoding: 'ieee-p1363',
    });
    return `${signingInput}.${sig.toString('base64url')}`;
}
