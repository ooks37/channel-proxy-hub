import Fastify from 'fastify';
import { listAssistantModels } from './admin-ai-assistant.js';

const hour = 3600000;
const stateKey = 'update_health_v1';
const path = '/api/system/update-health';

export function metrics(db, now = Date.now()) {
    const rows = db.prepare(`SELECT channel_id channel, model, created_at >= ? recent,
        count(*) calls, sum(status_code BETWEEN 200 AND 299) successes,
        sum(status_code = 429) limited, sum(status_code >= 500) serverErrors,
        round(avg(latency_ms)) latency, round(avg(ttft_ms)) firstToken,
        sum(input_tokens + output_tokens) tokens, sum(attempts_count > 1) retries,
        sum(proxy_id IS NOT NULL) proxied
        FROM channel_request_logs WHERE created_at >= ? AND created_at < ? AND is_test=0
        GROUP BY channel_id, model, recent ORDER BY calls DESC`).all(now - hour, now - 2 * hour, now);
    const groups = new Map();
    for (const { channel, model, recent, ...stats } of rows) {
        const id = JSON.stringify([channel, model]);
        if (!groups.has(id)) groups.set(id, { channel, model });
        groups.get(id)[recent ? 'current' : 'previous'] = stats;
    }
    return [...groups.values()].sort((a, b) => (b.current?.calls || 0) - (a.current?.calls || 0)).slice(0, 40);
}

export function registerUpdateHealth(app, deps, testModel) {
    // Private, never listening. No admin session, browser headers or stored API key needed.
    const runner = Fastify({ logger: false });
    runner.post('/api/test-model', testModel);
    let running = false, closed = false;
    const pending = new Map();
    const { db } = deps;
    const get = db.prepare('SELECT value FROM app_meta WHERE key=?');
    const set = db.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)');
    function read() {
        return JSON.parse(get.get(stateKey)?.value || '{"auto":false,"modelKey":"","reports":[]}');
    }
    function save(patch) { set.run(stateKey, JSON.stringify({ ...read(), ...patch })); }
    const choices = () => listAssistantModels(deps).map(({ key, channelId, model, label }) => ({ key, channelId, model, label }));
    function status() {
        const { auto, modelKey, reports } = read();
        return { auto, modelKey, reports, running, models: choices(), rows: metrics(db), at: Date.now() };
    }
    async function analyze(trigger, updates) {
        if (closed) return;
        if (running) {
            if (trigger === 'update' && read().auto) for (const u of updates) pending.set(u.key, u);
            return;
        }
        const config = read();
        if (trigger === 'update' && !config.auto) return;
        const at = Date.now();
        const report = { trigger, at, modelKey: config.modelKey, updates, ok: false };
        running = true;
        try {
            const choice = choices().find(m => m.key === config.modelKey);
            const groups = metrics(db, at);
            if (!choice) report.text = '所选分析模型当前不可用，请重新选择。';
            else if (!groups.length) report.text = '最近两小时没有生产调用，不发起模型请求。';
            else {
                // Only aggregate numbers and opaque IDs leave the process. Names stay in the local report.
                const samples = groups.map(({current, previous}, i) => ({ id: i + 1, current, previous }));
                report.legend = groups.map(({channel, model}) => `${channel} / ${String(model).slice(0, 100)}`);
                const res = await runner.inject({ method: 'POST', url: '/api/test-model', payload: {
                    model: choice.model, channelId: choice.channelId || undefined, protocol: 'openai', stream: false, max_tokens: 1200,
                    messages: [
                        { role: 'system', content: '你是可靠性工程师。用中文简要比较两小时内各编号模型的错误率、429、5xx、重试、首字及平均延迟（毫秒）。按影响排序，引用编号和样本数。标记小样本与缺失数据，版本发现不代表已部署，不得推断因果。只给出兼容性回归测试、容量、退避和回滚建议，不提供身份伪装、认证绕过或规避限制方案。不要请求凭据、生成命令或调用工具。' },
                        { role: 'user', content: JSON.stringify({ detectedUpdates: updates.length, current: '近一小时', previous: '之前一小时', samples }) },
                    ],
                }});
                const content = res.statusCode === 200 ? res.json()?.choices?.[0]?.message?.content : null;
                report.ok = typeof content === 'string' && Boolean(content.trim());
                report.text = report.ok ? content.slice(0, 5000) : `模型调用未返回有效分析（HTTP ${res.statusCode}），请检查路由或额度。`;
            }
        } catch { report.text = '分析失败，请检查模型可用性及调用日志。'; }
        finally {
            running = false;
            if (!closed) save({ reports: [report, ...read().reports].slice(0, 10) });
            if (!closed && pending.size) {
                const batch = [...pending.values()];
                pending.clear();
                void analyze('update', batch).catch(() => {});
            }
        }
    }
    app.get(path, async () => status());
    app.patch(path, async (req, reply) => {
        const { auto, modelKey } = req.body || {};
        if (typeof auto !== 'boolean' || typeof modelKey !== 'string' || (modelKey && !choices().some(m => m.key === modelKey) && (auto || modelKey !== read().modelKey)) || (auto && !modelKey))
            return reply.code(400).send({ error: '请选择当前可用的分析模型' });
        save({ auto, modelKey });
        return status();
    });
    app.post(path, async (_req, reply) => {
        if (running) return reply.code(409).send({ error: '正在分析，请稍后查看' });
        if (!read().modelKey) return reply.code(400).send({ error: '请先保存分析模型' });
        void analyze('manual', []).catch(() => {});
        return reply.code(202).send({ accepted: true });
    });
    app.addHook('preClose', async () => { closed = true; await runner.close(); });
    return updates => {
        if (!closed && updates.length) void analyze('update', updates.map(({key, from, to}) => ({key, from, to}))).catch(() => {});
    };
}
