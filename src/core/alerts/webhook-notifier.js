import http from 'node:http';
import https from 'node:https';
import { assertSafeOutboundUrl, assertSafeResolvedHost, isAllowLocalUpstream } from '../egress/ssrf-guard.js';
import { createSafeDnsLookup } from '../egress/proxy-agent-factory.js';

function postJsonSafeDns(parsedUrl, bodyStr, allowLocal, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const isHttps = parsedUrl.protocol === 'https:';
        const mod = isHttps ? https : http;
        const bodyBuf = Buffer.from(bodyStr, 'utf-8');
        let settled = false;
        const finish = (err, val) => {
            if (settled)
                return;
            settled = true;
            if (err)
                reject(err);
            else
                resolve(val);
        };
        const req = mod.request(parsedUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': String(bodyBuf.length),
                'User-Agent': 'ZYAPI-Alert/1.0',
            },
            lookup: createSafeDnsLookup(allowLocal),
            timeout: timeoutMs,
        }, (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
                res.resume();
                finish(new Error(`安全拦截：Webhook 不允许重定向 (HTTP ${status})`));
                return;
            }
            const chunks = [];
            let total = 0;
            res.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (total < 16384) {
                    chunks.push(buf.subarray(0, 16384 - total));
                    total += buf.length;
                }
            });
            res.on('end', () => {
                finish(null, { status, text: Buffer.concat(chunks).toString('utf-8') });
            });
            res.on('error', (err) => finish(err));
        });
        req.on('timeout', () => {
            req.destroy(new Error(`Webhook 请求超时 (${timeoutMs}ms)`));
        });
        req.on('error', (err) => finish(err));
        req.end(bodyBuf);
    });
}

function detectWebhookType(urlStr, explicitType) {
    const t = String(explicitType || 'auto').trim().toLowerCase();
    if (t && t !== 'auto')
        return t;
    const u = urlStr.toLowerCase();
    if (u.includes('open.feishu.cn') || u.includes('open.larksuite.com'))
        return 'feishu';
    if (u.includes('oapi.dingtalk.com'))
        return 'dingtalk';
    if (u.includes('api.telegram.org'))
        return 'telegram';
    if (u.includes('hooks.slack.com'))
        return 'slack';
    if (u.includes('discord.com/api/webhooks') || u.includes('discordapp.com/api/webhooks'))
        return 'discord';
    return 'generic';
}

function buildPayload(type, alert, settings) {
    const levelEmoji = alert.level === 'critical' ? '🚨' : alert.level === 'warn' ? '⚠️' : 'ℹ️';
    const fullText = `${levelEmoji} [ZYAPI] ${alert.title}\n${alert.message}${alert.timeStr ? '\n时间: ' + alert.timeStr : ''}`;
    if (type === 'feishu') {
        return { msg_type: 'text', content: { text: fullText } };
    }
    if (type === 'dingtalk') {
        return { msgtype: 'text', text: { content: fullText } };
    }
    if (type === 'telegram') {
        const body = { text: fullText, disable_web_page_preview: true };
        if (settings?.alertTelegramChatId && String(settings.alertTelegramChatId).trim()) {
            body.chat_id = String(settings.alertTelegramChatId).trim();
        }
        return body;
    }
    if (type === 'discord') {
        return { content: fullText.slice(0, 1900) };
    }
    if (type === 'slack') {
        return { text: fullText };
    }
    return {
        source: 'zyapi',
        event: alert.event,
        level: alert.level || 'warn',
        title: alert.title,
        message: alert.message,
        details: alert.details ?? null,
        timestamp: alert.timestamp,
    };
}

export class WebhookNotifier {
    getSettings;
    lastSentAt = new Map();
    defaultDedupeMs = 30 * 60_000;
    constructor(deps) {
        this.getSettings = deps.getSettings;
    }
    async notify(alert, opts = {}) {
        const gs = this.getSettings?.() || {};
        const urlStr = String(opts.url ?? gs.alertWebhookUrl ?? '').trim();
        const enabled = opts.force ? Boolean(urlStr) : Boolean(gs.alertWebhookEnabled && urlStr);
        if (!enabled)
            return { sent: false, skipped: 'disabled' };
        const dedupeKey = String(opts.dedupeKey || `${alert.event}:${alert.targetId || 'global'}`);
        const dedupeMs = opts.force ? 0 : (opts.dedupeMs ?? this.defaultDedupeMs);
        const now = Date.now();
        if (dedupeMs > 0) {
            const prev = this.lastSentAt.get(dedupeKey) ?? 0;
            if (now - prev < dedupeMs) {
                return { sent: false, skipped: 'throttled' };
            }
        }
        if (this.lastSentAt.size > 512) {
            for (const [k, ts] of this.lastSentAt.entries()) {
                if (now - ts > this.defaultDedupeMs)
                    this.lastSentAt.delete(k);
            }
            if (this.lastSentAt.size > 512)
                this.lastSentAt.clear();
        }
        let parsed;
        const allowLocalWebhook = process.env.ALLOW_LOCAL_WEBHOOK === 'true' || isAllowLocalUpstream();
        try {
            parsed = new URL(urlStr);
            assertSafeOutboundUrl(parsed, { allowLocal: allowLocalWebhook });
            await assertSafeResolvedHost(parsed.hostname, { allowLocal: allowLocalWebhook });
        }
        catch (err) {
            return { sent: false, error: err?.message || 'Webhook URL 非法或不安全' };
        }
        const type = detectWebhookType(urlStr, opts.type ?? gs.alertWebhookType);
        const timeStr = new Date(now + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) + ' (CST)';
        const payload = buildPayload(type, { ...alert, timestamp: now, timeStr }, opts.settingsOverride ?? gs);
        try {
            const res = await postJsonSafeDns(parsed, JSON.stringify(payload), allowLocalWebhook, 8000);
            if (res.status < 200 || res.status >= 300) {
                return { sent: false, status: res.status, error: `HTTP ${res.status}: ${String(res.text || '').slice(0, 200)}` };
            }
            if (dedupeMs > 0) {
                this.lastSentAt.set(dedupeKey, now);
            }
            return { sent: true, status: res.status, type };
        }
        catch (err) {
            return { sent: false, error: err?.message || String(err) };
        }
    }
}
