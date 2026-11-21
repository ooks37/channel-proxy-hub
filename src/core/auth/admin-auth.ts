import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const SECRET_SALT = crypto.randomBytes(24).toString('hex');

export function getAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD || '').trim();
}

export function createAdminSessionToken(password: string): string {
  return crypto
    .createHmac('sha256', `${SECRET_SALT}:${password}`)
    .update('channel-proxy-hub-admin-v1')
    .digest('hex');
}

export function verifyAdminRequest(req: FastifyRequest): boolean {
  const password = getAdminPassword();
  if (!password) return true; // No password set -> open mode (for local dev / trusted LAN)

  const expectedToken = createAdminSessionToken(password);
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token === expectedToken || token === password) return true;
  }
  const cookieHeader = String(req.headers.cookie || '');
  for (const part of cookieHeader.split(';')) {
    const [k, v] = part.trim().split('=');
    if (k === 'cph_admin_token' && v === expectedToken) return true;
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
    const body = (req.body as Record<string, unknown>) || {};
    const supplied = String(body.password || '');
    if (supplied !== password) {
      return reply.code(401).send({ error: '管理员密码错误' });
    }
    const token = createAdminSessionToken(password);
    reply.header('Set-Cookie', `cph_admin_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return { ok: true, token };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('Set-Cookie', 'cph_admin_token=; Path=/; HttpOnly; Max-Age=0');
    return { ok: true };
  });
}
