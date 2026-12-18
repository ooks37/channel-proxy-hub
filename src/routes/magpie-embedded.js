import { Readable } from 'node:stream';
import { getAdminPasswordConfig } from '../core/auth/admin-auth.js';

const mount = '/api/magpie/web/';

// A separate Fastify scope preserves binary uploads and empty POSTs. Each
// resource is authenticated by the parent /api hook, not just the entry page.
export function registerEmbeddedMagpie(app, webConfig, isPermitted) {
    app.register(async (scope) => {
        scope.removeAllContentTypeParsers();
        scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
        scope.route({
            method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
            url: mount + '*',
            async handler(req, reply) {
                const fail = (status, msg) => reply.code(status).type('text/plain; charset=utf-8').send(msg);
                if (!getAdminPasswordConfig().enabled || !isPermitted())
                    return fail(403, '请先启用管理密码和 Magpie 服务。');
                const site = req.headers['sec-fetch-site'];
                if (site && !['same-origin', 'none'].includes(site)) return fail(403, '仅允许本站管理页面访问。');
                if (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.headers.host}`)
                    return fail(403, '请求来源不匹配。');
                const raw = req.raw.url;
                if (!raw.startsWith(mount)) return fail(400, '无效路径');
                const suffix = raw.slice(mount.length);
                const path = suffix.split('?')[0];
                if (/^\/|\\|(?:^|\/)\.{1,2}(?:\/|$)|%(?:2e|2f|5c|00)/i.test(path)) return fail(400, '无效路径');
                const api = path.startsWith('api/');
                if (!api && !['GET', 'HEAD'].includes(req.method)) return fail(405, '仅允许向管理接口提交数据');
                if (/^(?:v1|signin|signout|passkeys)(?:\/|$)/.test(path)) return fail(404, '无此管理页面');
                let cfg;
                try { cfg = webConfig(); } catch { return fail(503, '请检查本机 Magpie Web 配置。'); }
                if (!cfg.key) return fail(503, '尚未启动 Magpie Web，请在服务管理中检查服务。');
                const target = new URL(cfg.origin + '/' + suffix);
                if (target.origin !== cfg.origin || target.searchParams.has('k')) return fail(400, '无效地址');
                const headers = { cookie: `magpie_web_${cfg.port}=${cfg.key}` };
                for (const name of ['accept', 'accept-language', 'content-type', 'range', 'last-event-id']) {
                    if (req.headers[name]) headers[name] = req.headers[name];
                }
                if (req.headers.origin) headers.origin = cfg.origin;
                const controller = new AbortController();
                reply.raw.once('close', () => controller.abort());
                const timer = setTimeout(() => controller.abort(), 90000);
                let res;
                try {
                    res = await fetch(target, { method: req.method, headers, body: req.body, redirect: 'manual', signal: controller.signal });
                } catch {
                    return fail(503, 'Magpie Web 暂时不可用。请检查服务状态后刷新。');
                } finally { clearTimeout(timer); }
                if (res.status >= 300 && res.status < 400) {
                    await res.body?.cancel();
                    return fail(502, 'Magpie 返回了重定向，请检查 Web 服务配置。');
                }
                // Never forward upstream cookies, redirects or the client admin token.
                for (const name of ['content-type', 'content-disposition', 'content-range', 'accept-ranges']) {
                    const value = res.headers.get(name);
                    if (value) reply.header(name, value);
                }
                reply.header('X-Frame-Options', 'SAMEORIGIN');
                reply.header('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'");
                if (res.headers.get('content-type')?.includes('text/event-stream')) reply.header('X-Accel-Buffering', 'no');
                reply.code(res.status);
                return res.body ? reply.send(Readable.fromWeb(res.body)) : reply.send();
            },
        });
    });
}
