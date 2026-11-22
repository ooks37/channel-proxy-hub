import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SqliteDatabase } from '../../db/index.js';

let persistedSalt = crypto.randomBytes(24).toString('hex');
let persistedDb: SqliteDatabase | null = null;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function initAdminAuthSalt(db: SqliteDatabase): void {
  persistedDb = db;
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

function getDbAdminPasswordHash(): string {
  if (!persistedDb) return '';
  try {
    const row = persistedDb
      .prepare("SELECT value FROM app_meta WHERE key = 'admin_password_hash'")
      .get<{ value: string }>();
    return (row?.value || '').trim();
  } catch {
    return '';
  }
}

export function getAdminPasswordConfig(): {
  enabled: boolean;
  source: 'env' | 'db' | 'none';
  secretForToken: string;
} {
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

export function getAdminPassword(): string {
  return getAdminPasswordConfig().secretForToken;
}

export function hashAdminPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyAdminPassword(supplied: string): boolean {
  const cfg = getAdminPasswordConfig();
  if (!cfg.enabled) return true;
  if (cfg.source === 'env') {
    return timingSafeEqualStr(supplied, cfg.secretForToken);
  }
  const parts = cfg.secretForToken.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const derivedHex = crypto.scryptSync(supplied, salt, 32).toString('hex');
  return timingSafeEqualStr(derivedHex, expectedHex);
}

export function createAdminSessionToken(secretOrPassword?: string): string {
  const secret = secretOrPassword ?? getAdminPasswordConfig().secretForToken;
  return crypto
    .createHmac('sha256', `${persistedSalt}:${secret}`)
    .update('channel-proxy-hub-admin-v1')
    .digest('hex');
}

export function verifyAdminRequest(req: FastifyRequest): boolean {
  const cfg = getAdminPasswordConfig();
  if (!cfg.enabled) return true;

  const expectedToken = createAdminSessionToken(cfg.secretForToken);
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
    const cfg = getAdminPasswordConfig();
    return {
      passwordEnabled: cfg.enabled,
      passwordSource: cfg.source,
      authenticated: verifyAdminRequest(req),
    };
  });

  app.post('/api/auth/login', async (req, reply: FastifyReply) => {
    const cfg = getAdminPasswordConfig();
    if (!cfg.enabled) {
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
    if (!verifyAdminPassword(supplied)) {
      const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
      loginAttempts.set(ip, { count: nextCount, resetAt: now + 5 * 60_000 });
      return reply.code(401).send({ error: '管理员密码错误' });
    }
    loginAttempts.delete(ip);
    const token = createAdminSessionToken(cfg.secretForToken);
    reply.header('Set-Cookie', `cph_admin_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return { ok: true, token };
  });

  app.post('/api/auth/password', async (req, reply: FastifyReply) => {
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
    const body = (req.body as Record<string, unknown>) || {};
    const newPassword = String(body.newPassword ?? body.password ?? '').trim();
    if (!newPassword) {
      persistedDb.prepare("DELETE FROM app_meta WHERE key = 'admin_password_hash'").run();
      reply.header('Set-Cookie', 'cph_admin_token=; Path=/; HttpOnly; Max-Age=0');
      return { ok: true, passwordEnabled: false, passwordSource: 'none' };
    }
    if (newPassword.length < 4) {
      return reply.code(400).send({ error: '管理员密码长度至少 4 位' });
    }
    const hashed = hashAdminPasswordScrypt(newPassword);
    persistedDb
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('admin_password_hash', ?)")
      .run(hashed);
    const token = createAdminSessionToken(hashed);
    reply.header('Set-Cookie', `cph_admin_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return {
      ok: true,
      passwordEnabled: true,
      passwordSource: 'db',
      token,
    };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('Set-Cookie', 'cph_admin_token=; Path=/; HttpOnly; Max-Age=0');
    return { ok: true };
  });
}
