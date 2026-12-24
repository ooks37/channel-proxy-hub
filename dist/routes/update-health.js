import Fastify from 'fastify';
import { listAssistantModels } from './admin-ai-assistant.js';

const hour = 3600000;
const stateKey = 'update_health_v1';
const path = '/api/system/update-health';

export function metrics(db, now = Date.now()) {
    const rows = db.prepare(`SELECT channel_id channel, model, created_at >= ? recent,
        count(*) calls, sum(status_code BETWEEN 200 AND 299) successes,
        sum(status_code = 429) limited, sum(status_code = 429 AND account_id='router-blocked') localLimited, sum(status_code >= 500) serverErrors,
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

// Local-only comparison. Raw activity details, account IDs and model prompts never enter reports.
export function activityMetrics(db, now = Date.now(), releaseAt = null) {
    const day = 24 * hour;
    const anchor = releaseAt > now - day && releaseAt <= now ? releaseAt : now - day;
    const span = now - anchor;
    const rows = db.prepare(`SELECT l.channel_id channel,l.activity_id activity,l.created_at >= ? recent,
        count(*) calls,sum(l.success=1 OR l.already_completed=1) successes
        FROM channel_activity_logs l JOIN channel_accounts a ON a.id=l.account_id AND a.channel_id=l.channel_id
        WHERE a.enabled=1 AND l.created_at >= ? AND l.created_at < ?
        GROUP BY l.channel_id,l.activity_id,recent`).all(anchor,anchor-span,now);
    const groups = new Map();
    for (const {channel,activity,recent,calls,successes} of rows) {
        const id = `${channel}:${activity}`;
        if (!groups.has(id)) groups.set(id,{channel,activity});
        groups.get(id)[recent ? 'current':'previous'] = {calls,successes};
    }
    return {anchor,span,release:anchor===releaseAt,rows:[...groups.values()].sort((a,b) =>
        ((b.current?.calls || 0)-(b.current?.successes || 0))-((a.current?.calls || 0)-(a.current?.successes || 0)))};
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
    const updateId = u => `${u.key}@${u.to}`;
    const fresh = (updates, config) => {
        const seen = new Set(config.processed || []);
        return updates.filter(u => u?.key && u.to && u.from !== u.to && !seen.has(updateId(u)));
    };
    function status() {
        const config = read();
        const { auto, modelKey, reports } = config;
        const at = Date.now();
        const activities = activityMetrics(db, at, deps.releaseAt?.());
        return { auto, modelKey, reports, running, models: choices(), rows: metrics(db, at), activities, at,
            eligible: fresh(config.detected || [], config).length };
    }
    function compact(x) {
        return x ? [x.calls, x.calls - x.successes, x.limited, x.localLimited, x.serverErrors, x.latency, x.firstToken, x.retries] : null;
    }
    async function analyze(trigger, updates) {
        if (closed) return;
        const config = read();
        updates = fresh(updates, config);
        if (!updates.length || (trigger === 'update' && !config.auto)) return;
        if (running) {
            for (const u of updates) pending.set(u.key, u);
            return;
        }
        const at = Date.now();
        const report = { trigger, at, modelKey: config.modelKey, updates, ok: false, called: false };
        running = true;
        try {
            const groups = metrics(db, at).filter(({current: c, previous: p}) => c && (
                c.calls > c.successes || c.retries > 0 || (p && p.calls >= 3 && c.calls >= 3 && c.latency > p.latency * 1.5 + 500)
            )).sort((a, b) => (b.current.calls - b.current.successes) - (a.current.calls - a.current.successes)).slice(0, 6);
            const choice = groups.length && choices().find(m => m.key === config.modelKey);
            const recent = (config.callTimes || []).filter(ts => ts > at - 86400000);
            if (!groups.length) report.text = '无异常样本，跳过 AI 调用。';
            else if (!choice) report.text = '所选分析模型不可用，请重新选择。';
            else if (recent.length >= 4) report.text = '已达 24 小时 4 批分析上限，未调用模型。';
            else {
                const samples = groups.map(({current, previous}, i) => [i + 1, compact(current), compact(previous)]);
                report.legend = groups.map(({channel, model}) => `${channel} / ${String(model).slice(0, 100)}`);
                // Reserve before dispatch so retries and restarts cannot double spend the same update.
                save({ processed: [...(config.processed || []), ...updates.map(updateId)].slice(-256), callTimes: [...recent, at] });
                report.called = true;
                const res = await runner.inject({ method: 'POST', url: '/api/test-model', payload: {
                    model: choice.model, channelId: choice.channelId || undefined, protocol: 'openai', stream: false, max_tokens: 320,
                    messages: [
                        { role: 'system', content: '按[编号,近1小时,前1小时]分析，指标依次为请求、失败、429、其中本地429、5xx、均延迟ms、首字ms、重试。中文列出主要异常和兼容性测试或退避建议，勿推断因果，不改配置。' },
                        { role: 'user', content: JSON.stringify(samples) },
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
        const config = read();
        const updates = fresh(config.detected || [], config);
        if (!updates.length) return reply.code(409).send({ error: '没有新版本需要分析，无模型消耗' });
        void analyze('manual', updates).catch(() => {});
        return reply.code(202).send({ accepted: true });
    });
    app.addHook('preClose', async () => { closed = true; await runner.close(); });
    return updates => {
        if (closed || !updates.length) return;
        const detected = updates.map(({key, from, to}) => ({key, from, to}));
        save({ detected });
        void analyze('update', detected).catch(() => {});
    };
}
