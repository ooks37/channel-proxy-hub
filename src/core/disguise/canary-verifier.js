// Active post-deploy canary verifier for autonomous client upgrades.
// Runs non-destructive, read-only upstream probes (quota / balance / model sync) on enabled accounts
// right after a hot-deploy so compatibility regressions are caught in seconds instead of waiting hours.

import { BUILTIN_CLIENT_CATALOG, applyRuntimeProtocolOverrides } from './protocol-sync-manager.js';
import { getDynamicClientVersion } from './version-sync.js';
import { classifyActivityFailure } from './protocol-watch-manager.js';

const HEADER_CTRL_RE = /[\x00-\x1f\x7f]/;
const INCONCLUSIVE_RE = /(?:proxy|etimedout|econnrefused|econnreset|enotfound|fetch failed|timed out|timeout|fail-closed|429|rate.?limit|限流|401|unauthor|token.*expired|登录态已失效|请先登录|cookie.*失效|iam authentication)/i;
const REGRESSION_RE = /(?:version.*(?:outdated|too old|upgrade|invalid|unsupported)|版本.*(?:过低|落后|不支持|无效)|400\b|404\b|410\b|426\b|signature|签名|校验失败|schema|json.*parse|cannot read|undefined is not|invalid response format)/i;

function withTimeout(promise, ms) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`金丝雀探活超时 (${ms}ms)`)), ms);
            timer.unref?.();
        }),
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

function resolveChannelIdsForClient(key) {
    const entry = BUILTIN_CLIENT_CATALOG.find((c) => c.key === key);
    if (!entry) return [];
    const raw = Array.isArray(entry.channelIds) && entry.channelIds.length > 0
        ? entry.channelIds
        : [entry.channelId];
    return [...new Set(raw.filter((id) => id && id !== '*'))];
}

function pickReadOnlyQuotaActivity(pod) {
    const list = Array.isArray(pod?.meta?.activities) ? pod.meta.activities : [];
    const preferred = ['get_balance', 'get_user_resource_summary', 'get_quota', 'quota'];
    for (const id of preferred) {
        if (list.some((a) => a?.id === id)) return id;
    }
    const quota = list.find((a) => a?.category === 'quota' && a?.id);
    return quota?.id || null;
}

function classifyCanaryError(msg) {
    const text = String(msg || '').trim();
    if (!text) return 'inconclusive';
    if (REGRESSION_RE.test(text)) return 'failed';
    if (INCONCLUSIVE_RE.test(text)) return 'inconclusive';
    const cat = classifyActivityFailure(text);
    if (cat === 'auth_expired' || cat === 'rate_limited' || cat === 'upstream_down') return 'inconclusive';
    if (cat === 'version_lag' || cat === 'signature_changed' || cat === 'structure_changed' || cat === 'endpoint_gone') return 'failed';
    return 'inconclusive';
}

/**
 * Actively verify a newly deployed client version/override against mapped channel adapters and live accounts.
 * Returns { status: 'passed' | 'offline_verified' | 'inconclusive' | 'failed', summary, channels, at, durationMs }.
 */
export async function verifyDeployedClient({ key, version, registry, accountRepo, timeoutMs = 20_000 } = {}) {
    const started = Date.now();
    const at = new Date().toISOString();
    const liveVersion = getDynamicClientVersion(key);
    if (!liveVersion || (version && liveVersion !== version)) {
        return {
            status: 'failed',
            summary: `运行时版本未收敛：期望 v${version}，实际 v${liveVersion || 'empty'}`,
            channels: [],
            at,
            durationMs: Date.now() - started,
        };
    }

    const channelIds = resolveChannelIdsForClient(key);
    // 1. Offline header, URL rewrite & body default hygiene verification for every mapped channel
    for (const cid of channelIds) {
        const probe = applyRuntimeProtocolOverrides(cid, {
            url: 'https://canary.invalid/v1/chat/completions',
            headers: { 'User-Agent': 'canary/1.0' },
            body: { model: 'canary', messages: [] },
        });
        for (const [hk, hv] of Object.entries(probe.headers || {})) {
            if (HEADER_CTRL_RE.test(String(hk)) || HEADER_CTRL_RE.test(String(hv))) {
                return {
                    status: 'failed',
                    summary: `离线校验失败：渠道 ${cid} 覆写头 ${hk} 包含非法控制字符`,
                    channels: [{ id: cid, status: 'failed', probe: 'offline-headers', detail: '非法控制字符' }],
                    at,
                    durationMs: Date.now() - started,
                };
            }
        }
        try {
            const parsedUrl = new URL(probe.url);
            if (parsedUrl.origin !== 'https://canary.invalid') {
                return {
                    status: 'failed',
                    summary: `离线校验失败：渠道 ${cid} 路径重写越界修改了目标域名`,
                    channels: [{ id: cid, status: 'failed', probe: 'offline-url', detail: '跨源重写被阻断' }],
                    at,
                    durationMs: Date.now() - started,
                };
            }
        }
        catch {
            return {
                status: 'failed',
                summary: `离线校验失败：渠道 ${cid} URL 重写结果无效`,
                channels: [{ id: cid, status: 'failed', probe: 'offline-url', detail: 'URL 无效' }],
                at,
                durationMs: Date.now() - started,
            };
        }
    }

    if (channelIds.length === 0 || !registry || !accountRepo) {
        return {
            status: 'offline_verified',
            summary: `已完成离线版本与请求头校验（v${liveVersion}）`,
            channels: [],
            at,
            durationMs: Date.now() - started,
        };
    }

    const channels = [];
    for (const cid of channelIds) {
        const pod = registry[cid];
        if (!pod) {
            channels.push({ id: cid, status: 'no_enabled_accounts', probe: 'offline', detail: '通道未注册' });
            continue;
        }
        const nowMs = Date.now();
        const accounts = (accountRepo.listByChannel?.(cid) || [])
            .filter((a) => a && a.enabled)
            .sort((a, b) => {
                // Prefer non-cooled-down accounts without recent 401/auth errors, then higher credits/priority
                const aCool = Number(a.cooldownUntil || 0) > nowMs ? 1 : 0;
                const bCool = Number(b.cooldownUntil || 0) > nowMs ? 1 : 0;
                if (aCool !== bCool) return aCool - bCool;
                const aAuthErr = /401|unauthor|登录.*过期|登录态已失效|iam authentication/i.test(String(a.lastError || '')) ? 1 : 0;
                const bAuthErr = /401|unauthor|登录.*过期|登录态已失效|iam authentication/i.test(String(b.lastError || '')) ? 1 : 0;
                if (aAuthErr !== bAuthErr) return aAuthErr - bAuthErr;
                const aCred = Number(a.remainCredits || 0);
                const bCred = Number(b.remainCredits || 0);
                if (aCred !== bCred) return bCred - aCred;
                return (Number(b.priority || 0) - Number(a.priority || 0));
            });
        if (accounts.length === 0) {
            channels.push({ id: cid, status: 'no_enabled_accounts', probe: 'offline', detail: '无启用账号，已完成离线校验' });
            continue;
        }

        const quotaAct = pickReadOnlyQuotaActivity(pod);
        const canSync = typeof pod.syncModels === 'function';
        if (!quotaAct && !canSync) {
            channels.push({ id: cid, status: 'offline_verified', probe: 'offline', detail: '通道无只读探活接口，已完成离线校验' });
            continue;
        }

        let channelResult = null;
        // Try up to 6 enabled accounts so expired/401 accounts do not mask healthy accounts on the same channel
        const candidates = accounts.slice(0, 6);
        for (const acc of candidates) {
            try {
                if (quotaAct && typeof pod.executeActivity === 'function') {
                    const res = await withTimeout(pod.executeActivity(quotaAct, acc), timeoutMs);
                    if (res?.success || res?.alreadyCompleted) {
                        channelResult = { id: cid, status: 'passed', probe: quotaAct, account: acc.name || acc.id, detail: String(res.message || 'ok').slice(0, 140) };
                        // Also run read-only previewActivities (marketing/gift/checkin status) when supported so activity/gift endpoint regressions are caught immediately instead of passing silently.
                        if (typeof pod.previewActivities === 'function') {
                            try {
                                const prev = await withTimeout(pod.previewActivities(acc), timeoutMs);
                                const prevErr = prev && prev.ok === false ? String(prev.error || prev.message || '') : '';
                                if (prevErr && classifyCanaryError(prevErr) === 'failed') {
                                    channelResult = { id: cid, status: 'failed', probe: `${quotaAct}+previewActivities`, account: acc.name || acc.id, detail: `活动/礼包探测接口退化: ${prevErr.slice(0, 160)}` };
                                }
                            }
                            catch (prevEx) {
                                const prevMsg = String(prevEx?.message || prevEx).slice(0, 200);
                                if (classifyCanaryError(prevMsg) === 'failed') {
                                    channelResult = { id: cid, status: 'failed', probe: `${quotaAct}+previewActivities`, account: acc.name || acc.id, detail: `活动/礼包探测接口退化: ${prevMsg.slice(0, 160)}` };
                                }
                            }
                        }
                        break;
                    }
                    const msg = String(res?.message || 'activity failed').slice(0, 200);
                    const verdict = classifyCanaryError(msg);
                    channelResult = { id: cid, status: verdict, probe: quotaAct, account: acc.name || acc.id, detail: msg };
                    if (verdict === 'failed') break;
                }
                else if (canSync) {
                    const models = await withTimeout(pod.syncModels(acc), timeoutMs);
                    if (Array.isArray(models) && models.length > 0) {
                        channelResult = { id: cid, status: 'passed', probe: 'syncModels', account: acc.name || acc.id, detail: `同步到 ${models.length} 个模型` };
                        break;
                    }
                    channelResult = { id: cid, status: 'inconclusive', probe: 'syncModels', account: acc.name || acc.id, detail: '未返回模型列表' };
                }
            }
            catch (err) {
                const msg = String(err?.message || err).slice(0, 200);
                const verdict = classifyCanaryError(msg);
                channelResult = { id: cid, status: verdict, probe: quotaAct || 'syncModels', account: acc.name || acc.id, detail: msg };
                if (verdict === 'failed') break;
            }
        }
        // Secondary read-only probe: if quota activity was inconclusive (e.g. quota endpoint auth expired while inference/models work), try syncModels
        if (channelResult?.status === 'inconclusive' && quotaAct && canSync) {
            for (const acc of candidates.slice(0, 2)) {
                try {
                    const models = await withTimeout(pod.syncModels(acc), timeoutMs);
                    if (Array.isArray(models) && models.length > 0) {
                        channelResult = { id: cid, status: 'passed', probe: 'syncModels', account: acc.name || acc.id, detail: `同步到 ${models.length} 个模型` };
                        break;
                    }
                }
                catch (err) {
                    const msg = String(err?.message || err).slice(0, 200);
                    if (classifyCanaryError(msg) === 'failed') {
                        channelResult = { id: cid, status: 'failed', probe: 'syncModels', account: acc.name || acc.id, detail: msg };
                        break;
                    }
                }
            }
        }
        channels.push(channelResult || { id: cid, status: 'inconclusive', probe: quotaAct || 'syncModels', detail: '未获得有效探活结果' });
    }

    const failed = channels.filter((c) => c.status === 'failed');
    const passed = channels.filter((c) => c.status === 'passed');
    const offlineOnly = channels.every((c) => c.status === 'no_enabled_accounts' || c.status === 'offline_verified');

    if (failed.length > 0) {
        return {
            status: 'failed',
            summary: `金丝雀验证失败（${failed.map((c) => `${c.id}: ${c.detail}`).join('；').slice(0, 220)}）`,
            channels,
            at,
            durationMs: Date.now() - started,
        };
    }
    if (passed.length > 0 && channels.every(c => c.status === 'passed' || c.status === 'no_enabled_accounts')) {
        return {
            status: 'passed',
            summary: `实网金丝雀探活通过（${passed.map((c) => `${c.id}/${c.probe}`).join('、')}）`,
            channels,
            at,
            durationMs: Date.now() - started,
        };
    }
    if (offlineOnly) {
        const noEnabledAccounts = channels.length > 0 && channels.every((c) => c.status === 'no_enabled_accounts');
        return {
            status: 'offline_verified',
            noEnabledAccounts,
            summary: noEnabledAccounts
                ? '已完成离线配置与请求头校验（映射渠道暂无启用账号）'
                : '已完成离线配置与请求头校验',
            channels,
            at,
            durationMs: Date.now() - started,
        };
    }
    return {
        status: 'inconclusive',
        summary: `探活暂未定论（账号鉴权或网络波动：${channels.map((c) => `${c.id}: ${c.detail}`).join('；').slice(0, 180)}），继续由实时流量观察`,
        channels,
        at,
        durationMs: Date.now() - started,
    };
}
