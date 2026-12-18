import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { getAdminPasswordConfig } from '../core/auth/admin-auth.js';
import { probeMagpieGateway } from '../channels/magpie/index.js';
import { vendors, subscriptions, plugins, agents } from '../channels/magpie/directory.js';

const controller = '/opt/zyapi-magpie/controller';
const unit = 'zyapi-magpie.service';
const endpoint = 'http://127.0.0.1:3425';
const presets = vendors.filter(row => row[3]).map(row => row[0]);
const providerOps = ['add', 'on', 'off', 'refresh'];
const messages = { install: '安装', update: '更新', start: '启动', stop: '停用', restart: '重启', add: '添加供应商', on: '启用供应商', off: '停用供应商', refresh: '刷新供应商模型' };

function run(file, args, input = '', timeout = 5000) {
    return new Promise((resolve, reject) => {
        const child = execFile(file, args, { cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }, timeout, maxBuffer: 65536 }, (err, stdout) => {
            // Never return CLI stderr or raw account data to the browser/logs.
            if (err) reject(new Error('Magpie 操作失败'));
            else resolve(stdout.trim());
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

export function registerMagpieService(app) {
    let job = null;
    const history = [];
    const permitted = () => process.platform === 'linux' && process.getuid?.() === 0 && getAdminPasswordConfig().enabled && existsSync(controller);
    const installed = () => existsSync('/opt/zyapi-magpie/magpie');
    const active = async () => installed() && await run('/usr/bin/systemctl', ['is-active', unit]).catch(() => '') === 'active';
    app.get('/api/magpie/directory', async () => ({ version: '0.1.6651', vendors, subscriptions, plugins, agents }));
    app.get('/api/magpie/service', async () => {
        const managed = permitted();
        const running = managed && await active();
        const probe = running ? await probeMagpieGateway({ baseUrl: endpoint, appId: 'zyapi', timeoutMs: 1800 }).catch(() => null) : null;
        const events = managed ? await run('/usr/bin/journalctl', ['-u', unit, '_PID=1', '-n', '12', '--no-pager', '-o', 'short-iso']).catch(() => '') : '';
        return {
            managed, installed: managed && installed(), running, endpoint, presets, job, history,
            events: events.split('\n').filter(line => line.includes('zyapi-magpie.service')).map(redact),
            online: Boolean(probe?.online), version: probe?.version || '', usage: probe?.usage || null,
            models: probe?.models || [], accounts: (probe?.accounts || []).map(({ provider, providerName, on, kind, modelsCount }, index) => ({ provider, providerName, on, kind, modelsCount, index })),
        };
    });
    // The web key lives in the start-up link; journal lines are shown to an
    // administrator, so keep the link but never the key behind it.
    const redact = (line) => line.replace(/\?k=[^\s"'&]+/g, '?k=***').replace(/MAGPIE_WEB_KEY=\S+/g, 'MAGPIE_WEB_KEY=***').slice(0, 250);
    app.post('/api/magpie/service', async (req, reply) => {
        if (!permitted()) return reply.code(403).send({ error: '需要启用管理员密码，并由系统管理员安装服务控制器' });
        if (job) return reply.code(409).send({ error: '已有操作进行中' });
        const { action, provider, apiKey } = req.body || {};
        if (typeof action !== 'string' || !Object.hasOwn(messages, action)) return reply.code(400).send({ error: '不支持的服务操作' });
        const args = [action];
        if (providerOps.includes(action)) {
            if (typeof provider !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(provider)) return reply.code(400).send({ error: '供应商标识无效' });
            args.push(provider);
        }
        if (action === 'add' && (!presets.includes(provider) || typeof apiKey !== 'string' || !/^[!-~]{1,4096}$/.test(apiKey))) return reply.code(400).send({ error: '请选择预设并填写单行 API Key' });
        job = { label: messages[action], startedAt: Date.now() };
        // Downloads outlive the reverse proxy request. Only record fixed, non-sensitive messages.
        const finish = (success, detail) => {
            history.unshift({ ...job, success, detail });
            history.splice(12);
            job = null;
        };
        run(controller, args, action === 'add' ? apiKey + '\n' : '', 180000).then(result => {
            finish(true, result === 'current' ? '已是最新版' : '完成');
        }, () => finish(false, '未完成，请检查服务日志、网络与供应商配置'));
        return reply.code(202).send({ accepted: true });
    });
}
