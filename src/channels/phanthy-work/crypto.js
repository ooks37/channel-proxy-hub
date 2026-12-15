import crypto from 'node:crypto';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

export const PHANTHY_BASE_URL = (process.env.PHANTHY_BASE_URL || 'https://code.phanthy.com').replace(/\/+$/, '');
export const PHANTHY_OAUTH_CLIENT_ID = 'phanthy-code-cli';
export const PHANTHY_OAUTH_SCOPE = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
export const PHANTHY_EDITION = 'phanthy_work';
export const PHANTHY_HEADLESS_REDIRECT_URI = `${PHANTHY_BASE_URL}/oauth/code/success`;

export function sha256Base64Url(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
    return crypto.createHash('sha256').update(buf).digest('base64url');
}

export function generatePhanthyEd25519KeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString('utf8');
    const publicKeySpkiB64u = spkiDer.toString('base64url');
    return {
        privateKeyPem,
        publicKeySpkiB64u,
        rawPublicKey: spkiDer.subarray(12),
    };
}

/**
 * Matches PhanthyWork.exe `src/desktop_installation.rs` bit-for-bit:
 *   installationId = "di_" + base64url(sha256(raw32Ed25519PublicKey))
 */
export function derivePhanthyInstallationId(publicKeySpkiB64u) {
    const spki = Buffer.from(String(publicKeySpkiB64u || '').trim(), 'base64url');
    const raw32 = spki.length === 44 ? spki.subarray(12) : spki;
    return `di_${crypto.createHash('sha256').update(raw32).digest('base64url')}`;
}

export function deriveSpkiB64uFromPrivatePem(privateKeyPem) {
    const priv = crypto.createPrivateKey(privateKeyPem);
    const pub = crypto.createPublicKey(priv);
    return pub.export({ format: 'der', type: 'spki' }).toString('base64url');
}

export function ensurePhanthyDesktopIdentity(creds = {}) {
    const next = { ...(creds || {}) };
    let changed = false;

    if (!next.installationPrivateKeyPem || !next.installationPublicKey) {
        const kp = generatePhanthyEd25519KeyPair();
        next.installationPrivateKeyPem = kp.privateKeyPem;
        next.installationPublicKey = kp.publicKeySpkiB64u;
        next.installationId = derivePhanthyInstallationId(kp.publicKeySpkiB64u);
        changed = true;
    } else if (!next.installationId || !String(next.installationId).startsWith('di_')) {
        next.installationId = derivePhanthyInstallationId(next.installationPublicKey);
        changed = true;
    }

    if (!next.devicePrivateKeyPem || !next.devicePublicKey) {
        const kp = generatePhanthyEd25519KeyPair();
        next.devicePrivateKeyPem = kp.privateKeyPem;
        next.devicePublicKey = kp.publicKeySpkiB64u;
        changed = true;
    }

    if (!next.inferencePrivateKeyPem || !next.inferencePublicKey) {
        const kp = generatePhanthyEd25519KeyPair();
        next.inferencePrivateKeyPem = kp.privateKeyPem;
        next.inferencePublicKey = kp.publicKeySpkiB64u;
        changed = true;
    }

    if (!next.deviceId) {
        next.deviceId = crypto.randomUUID();
        changed = true;
    }

    if (!next.platform) {
        next.platform = 'windows';
        changed = true;
    }

    return {
        credentials: next,
        changed,
        identity: {
            installationId: String(next.installationId),
            publicKey: String(next.installationPublicKey),
            installationPrivateKeyPem: String(next.installationPrivateKeyPem),
            devicePublicKey: String(next.devicePublicKey),
            devicePrivateKeyPem: String(next.devicePrivateKeyPem),
            inferencePublicKey: String(next.inferencePublicKey),
            inferencePrivateKeyPem: String(next.inferencePrivateKeyPem),
            deviceId: String(next.deviceId),
            platform: String(next.platform || 'windows'),
        },
    };
}

export function signEd25519Base64Url(payloadStr, privateKeyPem) {
    const keyObj = crypto.createPrivateKey(privateKeyPem);
    return crypto.sign(null, Buffer.from(String(payloadStr), 'utf8'), keyObj).toString('base64url');
}

/**
 * Matches PhanthyWork `sign_desktop_device_binding` in activityStore:
 *   ["desktop-device-v1", accountScope, installationId, publicKey, inferencePublicKey, timestampMs, nonce].join("\n")
 */
export function buildDeviceBindingPayload({
    accountScope,
    installationId,
    publicKey,
    inferencePublicKey,
    timestampMs,
    nonce,
}) {
    return [
        'desktop-device-v1',
        String(accountScope || ''),
        String(installationId || ''),
        String(publicKey || ''),
        String(inferencePublicKey || ''),
        String(timestampMs),
        String(nonce),
    ].join('\n');
}

export function signPhanthyDeviceBinding(params) {
    const payload = buildDeviceBindingPayload(params);
    return signEd25519Base64Url(payload, params.devicePrivateKeyPem);
}

/**
 * Matches PhanthyWork `sign_desktop_activity` in activityStore:
 *   ["v1", method, upstreamPath, timestampMs, nonce, sha256Base64Url(body), idempotencyKey ?? ""].join("\n")
 */
export function buildDesktopActivityPayload({
    method,
    upstreamPath,
    timestampMs,
    nonce,
    bodyStr = '',
    idempotencyKey = '',
}) {
    return [
        'v1',
        String(method || 'GET').toUpperCase(),
        String(upstreamPath || ''),
        String(timestampMs),
        String(nonce),
        sha256Base64Url(bodyStr),
        String(idempotencyKey || ''),
    ].join('\n');
}

export function buildSignedDesktopActivityHeaders({
    method = 'GET',
    upstreamPath,
    bodyStr = '',
    idempotencyKey = '',
    accessToken,
    identity,
    timestampMs = String(Date.now()),
    nonce = crypto.randomBytes(18).toString('base64url'),
}) {
    const payload = buildDesktopActivityPayload({
        method,
        upstreamPath,
        timestampMs,
        nonce,
        bodyStr,
        idempotencyKey,
    });
    const sig = signEd25519Base64Url(payload, identity.installationPrivateKeyPem);
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': getPhanthyDesktopUserAgent(),
        'x-phanthy-client-source': 'desktop',
        'X-Phanthy-Product': PHANTHY_EDITION,
        'x-desktop-installation-id': identity.installationId,
        'x-desktop-timestamp': String(timestampMs),
        'x-desktop-nonce': String(nonce),
        'x-desktop-signature': sig,
    };
    if (idempotencyKey) {
        headers['idempotency-key'] = String(idempotencyKey);
    }
    return { headers, timestampMs: String(timestampMs), nonce: String(nonce), signature: sig };
}

export function parseJwtPayload(token) {
    try {
        const parts = String(token || '').trim().split('.');
        if (parts.length < 2) return null;
        const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function evaluateDesktopInferenceToken(token, expectedInferencePublicKey, clockSkewMs = 0, nowMs = Date.now()) {
    const raw = String(token || '').trim();
    if (!raw) return { valid: false, reason: 'missing', expiresAtMs: null };
    const claims = parseJwtPayload(raw);
    if (!claims) return { valid: false, reason: 'malformed', expiresAtMs: null };
    const expMs = typeof claims.exp === 'number' && Number.isSafeInteger(claims.exp) && claims.exp > 0
        ? claims.exp * 1000
        : null;
    if (claims.proof_version !== 2) return { valid: false, reason: 'proof_version_mismatch', expiresAtMs: expMs };
    if (expectedInferencePublicKey && claims.inference_public_key !== expectedInferencePublicKey) {
        return { valid: false, reason: 'key_mismatch', expiresAtMs: expMs };
    }
    if (!expMs) return { valid: false, reason: 'exp_missing', expiresAtMs: null };
    const effSkew = typeof clockSkewMs === 'number' && Math.abs(clockSkewMs) <= 300_000 ? clockSkewMs : 0;
    const adjustedNow = nowMs - effSkew;
    if (expMs <= adjustedNow + 15_000) {
        return { valid: false, reason: 'expired', expiresAtMs: expMs };
    }
    return { valid: true, reason: 'active', expiresAtMs: expMs };
}

/**
 * Matches PhanthyWork sidecar `r28` (`desktop-inference-v2`) bit-for-bit:
 *   ["desktop-inference-v2", method, pathname, ts, nonce, sha256(bodyBuf), sha256(auth), sha256(token),
 *    x-request-id, x-claude-code-session-id, x-phanthy-expert-id, x-phanthy-skill-names].join("\n")
 */
export function buildDesktopInferenceProofHeaders({
    method = 'POST',
    pathname,
    bodyBuf,
    authorization = '',
    desktopSessionToken,
    requestId = '',
    sessionId = '',
    expertId = '',
    skillNames = '',
    inferencePrivateKeyPem,
    inferencePublicKey,
    clockSkewMs = 0,
    nowMs = Date.now(),
    nonce = crypto.randomBytes(24).toString('base64url'),
}) {
    const check = evaluateDesktopInferenceToken(desktopSessionToken, inferencePublicKey, clockSkewMs, nowMs);
    if (!check.valid || !inferencePrivateKeyPem) return null;
    const effSkew = typeof clockSkewMs === 'number' && Math.abs(clockSkewMs) <= 300_000 ? clockSkewMs : 0;
    const ts = String(Math.round(nowMs - effSkew));
    const payload = [
        'desktop-inference-v2',
        String(method || 'POST').toUpperCase(),
        String(pathname || ''),
        ts,
        String(nonce),
        sha256Base64Url(bodyBuf),
        sha256Base64Url(authorization),
        sha256Base64Url(desktopSessionToken),
        String(requestId || ''),
        String(sessionId || ''),
        String(expertId || ''),
        String(skillNames || ''),
    ].join('\n');
    const sig = signEd25519Base64Url(payload, inferencePrivateKeyPem);
    return {
        'x-phanthy-desktop-session': String(desktopSessionToken).trim(),
        'x-phanthy-proof-timestamp': ts,
        'x-phanthy-proof-nonce': String(nonce),
        'x-phanthy-proof-signature': sig,
    };
}

export function getPhanthyDesktopVersion() {
    return getDynamicClientVersion('phanthyWork', '2.56.1');
}

export function getPhanthyLauncherVersion() {
    return getDynamicClientVersion('phanthyLauncher', '0.4.4');
}

export function getPhanthyDesktopUserAgent() {
    return `phanthy-code-cli/${getPhanthyDesktopVersion()}`;
}

export function getPhanthyLauncherUserAgent() {
    return `phanthy-code-launcher/${getPhanthyLauncherVersion()}`;
}

export function buildPhanthyCliDeviceHeader(accountId = 'default') {
    const seed = crypto.createHash('sha256').update(`phanthy-device:${accountId}`).digest('hex');
    const hostSuffix = seed.slice(0, 6).toUpperCase();
    const ipOctet = (parseInt(seed.slice(6, 8), 16) % 200) + 20;
    const macHex = seed.slice(8, 20).match(/.{2}/g).join(':');
    const localIp = `192.168.1.${ipOctet}`;
    const doc = {
        version: 1,
        collectedAt: new Date().toISOString(),
        cliVersion: getPhanthyLauncherVersion(),
        hostname: `DESKTOP-${hostSuffix}`,
        username: 'user',
        platform: 'win32',
        arch: 'x64',
        osRelease: '10.0.26100',
        ipCandidates: [localIp, '192.168.1.1'],
        networkInterfaces: [{
            name: 'Ethernet',
            address: localIp,
            family: 'IPv4',
            internal: false,
            cidr: `${localIp}/24`,
            netmask: '255.255.255.0',
            mac: macHex,
        }],
        routes: [`0.0.0.0 0.0.0.0 192.168.1.1 ${localIp} 25`],
        defaultGateway: '192.168.1.1',
    };
    return Buffer.from(JSON.stringify(doc), 'utf8').toString('base64url');
}

export function generatePhanthyPkcePair() {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    return { codeVerifier, codeChallenge, state };
}

export function buildPhanthyAuthorizeUrl({
    baseUrl = PHANTHY_BASE_URL,
    redirectUri = PHANTHY_HEADLESS_REDIRECT_URI,
    state,
    codeChallenge,
}) {
    const u = new URL(`${String(baseUrl || PHANTHY_BASE_URL).replace(/\/+$/, '')}/oauth/authorize`);
    const params = {
        code: 'true',
        client_id: PHANTHY_OAUTH_CLIENT_ID,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: PHANTHY_OAUTH_SCOPE,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
    };
    for (const [k, v] of Object.entries(params)) {
        u.searchParams.set(k, v);
    }
    return u.toString();
}

export function parsePhanthyCallbackInput(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) return { code: '', state: '', error: '' };
    if (raw.includes('://') || raw.startsWith('/') || raw.includes('code=') || raw.includes('error=')) {
        try {
            const urlObj = raw.includes('://')
                ? new URL(raw)
                : raw.startsWith('/')
                    ? new URL(raw, PHANTHY_BASE_URL)
                    : new URL(`http://127.0.0.1/oauth/callback?${raw.replace(/^\?/, '')}`);
            const pathname = String(urlObj.pathname || '').toLowerCase();
            const error = String(urlObj.searchParams.get('error_description') || urlObj.searchParams.get('error') || '').trim();
            if (error) return { code: '', state: String(urlObj.searchParams.get('state') || '').trim(), error };
            // CRITICAL: /oauth/authorize?code=true&response_type=code&... is the authorization REQUEST URL,
            // NOT a callback URL — never treat the boolean flag `code=true` as an OAuth authorization code!
            if (pathname === '/oauth/authorize' || pathname === '/login' || urlObj.searchParams.get('response_type') === 'code') {
                return { code: '', state: '', error: '' };
            }
            const code = String(urlObj.searchParams.get('code') || '').trim();
            const state = String(urlObj.searchParams.get('state') || '').trim();
            if (code && code !== 'true' && code !== 'false') return { code, state, error: '' };
            return { code: '', state, error: '' };
        } catch {
            // fall through to code#state format
        }
    }
    if (raw.includes('#')) {
        const idx = raw.indexOf('#');
        const code = raw.slice(0, idx).trim();
        if (code === 'true' || code === 'false') return { code: '', state: '', error: '' };
        return {
            code,
            state: raw.slice(idx + 1).trim(),
            error: '',
        };
    }
    if (raw === 'true' || raw === 'false') return { code: '', state: '', error: '' };
    return { code: raw, state: '', error: '' };
}
