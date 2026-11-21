import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SqliteDatabase } from '../../db/index.js';

let persistedSalt = crypto.randomBytes(24).toString('hex');
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function initAdminAuthSalt(db: SqliteDatabase): void {
  const existing = db
    .prepare("SELECT value FROM app_meta WHERE key = 'admin_session_salt'")
    .get<{ value: string }>();
  if (existing?.value) {
    persistedSalt = existing.value;
    return;
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  db.prepare(
    "INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_session_salt', ?)"
  ).run(fresh);
  persistedSalt = fresh;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) {
    // Compare against dummy buffer of same length to avoid timing leak
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD || '').trim();
}

export function createAdminSessionToken(password: string): string {
  return crypto
    .createHmac('sha256', `${persistedSalt}:${password}`)
    .update('channel-proxy-hub-admin-v1')
    .digest('hex');
}

export function verifyAdminRequest(req: FastifyRequest): boolean {
  const password = getAdminPassword();
  if (!password) return true;

  const expectedToken = createAdminSessionToken(password);
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeEqualStr(token, expectedToken)) return true;
  }
  const cookieHeader = String(req.headers.cookie || '');
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 'cph_admin_token' && timingSafeEqualStr(v, expectedToken)) return true;
  }
  return false;
}

export function registerAdminAuthRoutes(app: FastifyInstance): void {
  app.get('/api/auth/status', async (req) => {
    const passwordEnabled = Boolean(getAdminPassword());
    return {
      passwordEnabled,
      authenticated: verifyAdminRequest(req),
    };
  });

  app.post('/api/auth/login', async (req, reply: FastifyReply) => {
    const password = getAdminPassword();
    if (!password) {
      return { ok: true, token: 'open-mode' };
    }
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (rec && rec.resetAt > now && rec.count >= 10) {
      return reply.code(429).send({ error: '密码尝试次数过多，请 5 分钟后再试' });
    }

    const body = (req.body as Record<string, unknown>) || {};
    const supplied = String(body.password || '');
    if (!timingSafeEqualStr(supplied, password)) {
      const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
      loginAttempts.set(ip, { count: nextCount, resetAt: now + 5 * 60_000 });
      return reply.code(401).send({ error: '管理员密码错误' });
    }
    loginAttempts.delete(ip);
    const token = createAdminSessionToken(password);
    reply.header('Set-Cookie', `cph_admin_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return { ok: true, token };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('Set-Cookie', 'cph_admin_token=; Path=/; HttpOnly; Max-Age=0');
    return { ok: true };
  });
}
