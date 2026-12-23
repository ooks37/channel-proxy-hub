import crypto from 'node:crypto';
import net from 'node:net';
let persistedSalt = crypto.randomBytes(24).toString('hex');
let persistedEpoch = '1';
let persistedDb = null;
const loginAttempts = new Map();
const sseTickets = new Map();
const SSE_TICKET_TTL_MS = 60_000;
function issueSseTicket() {
    const now = Date.now();
    if (sseTickets.size >= 256) {
        for (const [k, exp] of sseTickets.entries()) {
            if (exp <= now)
                sseTickets.delete(k);
        }
        if (sseTickets.size >= 256) {
            const first = sseTickets.keys().next().value;
            if (first)
                sseTickets.delete(first);
        }
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    sseTickets.set(ticket, now + SSE_TICKET_TTL_MS);
    return ticket;
}
function consumeSseTicket(ticket) {
    const t = String(ticket || '').trim();
    if (!t)
        return false;
    const now = Date.now();
    const exp = sseTickets.get(t);
    if (!exp || exp <= now) {
        sseTickets.delete(t);
        return false;
    }
    // Keep at least 30s remaining TTL on active stream reconnects without leaving long-lived URLs
    sseTickets.set(t, Math.min(exp, now + 30_000));
    return true;
}
export function initAdminAuthSalt(db) {
    persistedDb = db;
    const existing = db
        .prepare("SELECT value FROM app_meta WHERE key = 'admin_session_salt'")
        .get();
    if (existing?.value) {
        persistedSalt = existing.value;
    }
    else {
        const fresh = crypto.randomBytes(24).toString('hex');
        db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_session_salt', ?)").run(fresh);
        persistedSalt = fresh;
    }
    const existingEpoch = db
        .prepare("SELECT value FROM app_meta WHERE key = 'admin_session_epoch'")
        .get();
    if (existingEpoch?.value) {
        persistedEpoch = existingEpoch.value;
    }
    else {
        persistedEpoch = '1';
        db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_session_epoch', ?)").run(persistedEpoch);
    }
}
export function rotateAdminSessionEpoch() {
    persistedEpoch = crypto.randomBytes(8).toString('hex');
    if (persistedDb) {
        try {
            persistedDb
                .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_session_epoch', ?)")
                .run(persistedEpoch);
        }
        catch {
            // ignore if db is already closed
        }
    }
    return persistedEpoch;
}
function extractClientIp(req) {
    const rawIp = String(req.socket?.remoteAddress || req.ip || 'unknown');
    const trustProxy = process.env.TRUST_PROXY !== 'false';
    if (trustProxy && (rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1')) {
        const xRealIp = String(req.headers['x-real-ip'] || '').trim();
        if (xRealIp && net.isIP(xRealIp))
            return xRealIp;
        const xffList = String(req.headers['x-forwarded-for'] || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        // Rightmost non-loopback valid IP from XFF (prevents spoofing leftmost header when proxy appends client IP)
        for (let i = xffList.length - 1; i >= 0; i--) {
            const cand = xffList[i];
            if (net.isIP(cand) && cand !== '127.0.0.1' && cand !== '::1' && cand !== '::ffff:127.0.0.1') {
                return cand;
            }
        }
        if (xffList.length > 0 && net.isIP(xffList[0]))
            return xffList[0];
    }
    return rawIp;
}
function isHttpsRequest(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
    return req.protocol === 'https' || proto === 'https';
}
function buildAdminCookieHeader(req, value, maxAgeSec) {
    const securePart = isHttpsRequest(req) ? '; Secure' : '';
    return `cph_admin_token=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${securePart}`;
}
export function timingSafeEqualStr(a, b) {
    const bufA = Buffer.from(a, 'utf-8');
    const bufB = Buffer.from(b, 'utf-8');
    if (bufA.length !== bufB.length) {
        // Compare against dummy buffer of same length to avoid timing leak
        crypto.timingSafeEqual(bufA, bufA);
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}
function getDbAdminPasswordHash() {
    if (!persistedDb)
        return '';
    try {
        const row = persistedDb
            .prepare("SELECT value FROM app_meta WHERE key = 'admin_password_hash'")
            .get();
        return (row?.value || '').trim();
    }
    catch {
        return '';
    }
}
export function getAdminPasswordConfig() {
    const envPwd = (process.env.ADMIN_PASSWORD || '').trim();
    if (envPwd) {
        return { enabled: true, source: 'env', secretForToken: envPwd };
    }
    const dbHash = getDbAdminPasswordHash();
    if (dbHash) {
        return { enabled: true, source: 'db', secretForToken: dbHash };
    }
    return { enabled: false, source: 'none', secretForToken: '' };
}
export function getAdminPassword() {
    return getAdminPasswordConfig().secretForToken;
}
export function hashAdminPasswordScrypt(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 32).toString('hex');
    return `scrypt:${salt}:${derived}`;
}
export function verifyAdminPassword(supplied) {
    const cfg = getAdminPasswordConfig();
    if (!cfg.enabled)
        return true;
    if (cfg.source === 'env') {
        return timingSafeEqualStr(supplied, cfg.secretForToken);
    }
    const parts = cfg.secretForToken.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt')
        return false;
    const [, salt, expectedHex] = parts;
    const derivedHex = crypto.scryptSync(supplied, salt, 32).toString('hex');
    return timingSafeEqualStr(derivedHex, expectedHex);
}
export const ADMIN_SESSION_TTL_SEC = 7 * 86400; // 7 days server-side TTL matching cookie Max-Age

export function createAdminSessionToken(secretOrPassword, issuedAtSec = Math.floor(Date.now() / 1000)) {
    const secret = secretOrPassword ?? getAdminPasswordConfig().secretForToken;
    const iat = Math.floor(Number(issuedAtSec));
    const sig = crypto
        .createHmac('sha256', `${persistedSalt}:${persistedEpoch}:${secret}`)
        .update(`zyapi-admin-v2:${iat}`)
        .digest('hex');
    return `v2.${iat}.${sig}`;
}

export function verifyAdminSessionToken(token, secretOrPassword, nowSec = Math.floor(Date.now() / 1000)) {
    const raw = String(token || '').trim();
    if (!raw.startsWith('v2.'))
        return false;
    const parts = raw.split('.');
    if (parts.length !== 3)
        return false;
    const iat = Number(parts[1]);
    if (!Number.isSafeInteger(iat) || iat <= 0)
        return false;
    if (iat > nowSec + 60 || nowSec - iat > ADMIN_SESSION_TTL_SEC)
        return false;
    const expected = createAdminSessionToken(secretOrPassword, iat);
    return timingSafeEqualStr(raw, expected);
}

export function verifyAdminRequest(req) {
    const cfg = getAdminPasswordConfig();
    if (!cfg.enabled)
        return true;
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerMatch = authHeader.match(/^bearer\s+(.+)$/i);
    if (bearerMatch) {
        const token = bearerMatch[1].trim();
        if (verifyAdminSessionToken(token, cfg.secretForToken))
            return true;
    }
    const cookieHeader = String(req.headers.cookie || '');
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0)
            continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k === 'cph_admin_token' && verifyAdminSessionToken(v, cfg.secretForToken))
            return true;
    }
    // Allow single-use short-lived ?ticket= strictly on exact SSE browser stream pathname (never leak long-lived session token in URL!)
    const rawPath = (req.url || '').split('?')[0];
    let pathname = rawPath;
    try {
        pathname = decodeURIComponent(rawPath);
    }
    catch {
        // keep rawPath
    }
    pathname = pathname.replace(/\/{2,}/g, '/');
    if (/^\/api\/channels\/[a-z0-9-]+\/login\/[a-zA-Z0-9_-]+\/browser\/stream$/.test(pathname)) {
        const q = req.query || {};
        const qTicket = String(q.ticket || '').trim();
        if (qTicket && consumeSseTicket(qTicket))
            return true;
    }
    return false;
}
export function registerAdminAuthRoutes(app) {
    app.get('/api/auth/status', async (req) => {
        const cfg = getAdminPasswordConfig();
        return {
            passwordEnabled: cfg.enabled,
            passwordSource: cfg.source,
            authenticated: verifyAdminRequest(req),
        };
    });
    app.post('/api/auth/login', async (req, reply) => {
        const cfg = getAdminPasswordConfig();
        if (!cfg.enabled) {
            return { ok: true, token: 'open-mode' };
        }
        const ip = extractClientIp(req);
        const now = Date.now();
        if (loginAttempts.size > 512) {
            for (const [k, v] of loginAttempts.entries()) {
                if (v.resetAt <= now)
                    loginAttempts.delete(k);
            }
            if (loginAttempts.size >= 1024) {
                for (const k of Array.from(loginAttempts.keys()).slice(0, 256)) {
                    loginAttempts.delete(k);
                }
            }
        }
        const rec = loginAttempts.get(ip);
        if (rec && rec.resetAt > now && rec.count >= 10) {
            return reply.code(429).send({ error: '密码尝试次数过多，请 5 分钟后再试' });
        }
        const body = req.body || {};
        const supplied = String(body.password || '');
        if (!verifyAdminPassword(supplied)) {
            const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
            loginAttempts.set(ip, { count: nextCount, resetAt: now + 5 * 60_000 });
            return reply.code(401).send({ error: '管理员密码错误' });
        }
        loginAttempts.delete(ip);
        const token = createAdminSessionToken(cfg.secretForToken);
        reply.header('Set-Cookie', buildAdminCookieHeader(req, token, 604800));
        return { ok: true, token };
    });
    app.post('/api/auth/password', async (req, reply) => {
        if (!verifyAdminRequest(req)) {
            return reply.code(401).send({ error: '请先登录管理后台再修改控制台密码' });
        }
        const cfg = getAdminPasswordConfig();
        if (cfg.source === 'env') {
            return reply
                .code(400)
                .send({ error: '当前由环境变量 ADMIN_PASSWORD 强制接管，请在服务器环境变量中修改' });
        }
        if (!persistedDb) {
            return reply.code(500).send({ error: '数据库未就绪' });
        }
        const body = req.body || {};
        if (cfg.enabled && body.currentPassword !== undefined) {
            if (!verifyAdminPassword(String(body.currentPassword || ''))) {
                return reply.code(403).send({ error: '当前管理员密码校验失败' });
            }
        }
        const newPassword = String(body.newPassword ?? body.password ?? '').trim();
        if (!newPassword) {
            persistedDb.prepare("DELETE FROM app_meta WHERE key = 'admin_password_hash'").run();
            rotateAdminSessionEpoch();
            reply.header('Set-Cookie', buildAdminCookieHeader(req, '', 0));
            return { ok: true, passwordEnabled: false, passwordSource: 'none' };
        }
        if (newPassword.length < 8) {
            return reply.code(400).send({ error: '管理员密码长度至少 8 位' });
        }
        const hashed = hashAdminPasswordScrypt(newPassword);
        persistedDb
            .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_password_hash', ?)")
            .run(hashed);
        rotateAdminSessionEpoch();
        const token = createAdminSessionToken(hashed);
        reply.header('Set-Cookie', buildAdminCookieHeader(req, token, 604800));
        return {
            ok: true,
            passwordEnabled: true,
            passwordSource: 'db',
            token,
        };
    });
    app.post('/api/auth/sse-ticket', async (req, reply) => {
        if (!verifyAdminRequest(req)) {
            return reply.code(401).send({ error: '请先登录管理后台' });
        }
        return { ok: true, ticket: issueSseTicket(), expiresInMs: SSE_TICKET_TTL_MS };
    });
    app.post('/api/auth/logout', async (req, reply) => {
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return reply.code(403).send({ error: '已拒绝跨站登出请求' });
        }
        if (verifyAdminRequest(req)) {
            rotateAdminSessionEpoch();
        }
        reply.header('Set-Cookie', buildAdminCookieHeader(req, '', 0));
        return { ok: true };
    });
}
