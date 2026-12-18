import fs from 'node:fs';
import path from 'node:path';
import { OPENCODE_DEFAULT_BASE_URL, OPENCODE_ENGINE_DEFAULT_BASE_URL, isOpenCodeEngineAccount, assertValidOpenCodeApiKey, normalizeOpenCodeBaseUrl, assertValidOpenCodeEngineKey, normalizeOpenCodeEngineBaseUrl } from '../channels/opencode/index.js';
import { readOpenCodeProxyPoolState, mutateOpenCodeProxyPool, probeOpenCodeProxyExits } from '../channels/opencode/proxy-pool.js';
import { classifyActivity, isValidWindowBoundaryInput } from '../core/scheduler/activity-catalog.js';
import { isNonFatalActivityMessage } from '../core/scheduler/channel-scheduler.js';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { CHANNEL_IDS, isChannelId, } from '../types/channel.js';
import { importLegacyAccountsForChannel } from '../core/importer/legacy-importer.js';
import { ensureAccountFingerprint, randomDigits } from '../core/disguise/fingerprint-store.js';
import { zcodeCaptchaPool } from '../channels/zcode-shared/captcha-pool.js';
import { redactProxyUrl, buildAgentForProxyUrl } from '../core/egress/proxy-agent-factory.js';
import { normalizeFlexibleProxyLine } from '../db/repos/proxy-repo.js';
import { tcpPingHost } from '../core/egress/account-transport.js';
import { parseCodeArtsSessionInput } from '../channels/codearts/index.js';
import { parseLoomySessionInput } from '../channels/loomy/index.js';
import { parseOfficeAceSessionInput } from '../channels/officeace/index.js';
import { parseDoubaoSessionInput } from '../channels/doubao-shared/index.js';
import { parseStepCodeSessionInput } from '../channels/stepcode/index.js';
import { parseKimiWorkSessionInput } from '../channels/kimi-work/index.js';
import { parseKiroCredentialsInput } from '../channels/kiro/index.js';
import { parseCodexAuthInput } from '../channels/codex/index.js';
import { parseCloudCodeAuthInput } from '../channels/cloudcode-shared/core.js';
import { parseGeminiWebSessionInput } from '../channels/gemini-web-shared/core.js';
import { parseMagpieCredentialsInput, assertSafeMagpieBaseUrl } from '../channels/magpie/index.js';
import { parseAwsQuickCredentialsInput } from '../channels/aws-quick/index.js';
import { parsePhanthyWorkSessionInput } from '../channels/phanthy-work/index.js';
import { parseBohriumSessionInput } from '../channels/bohrium/index.js';
import { CHANNEL_INVITE_SUPPORT } from '../core/auth/remote-login-manager.js';
import { evaluateAccountRenewal } from '../db/repos/account-repo.js';
import {
    parseCustomApiKeys,
    getCustomApiKeyCount,
    getCustomApiWeight,
    getCustomApiLatencyMs,
    getCustomApiLatencySnapshot,
    getCustomApiKeyPoolStatus,
    recordCustomApiKeyResult,
    markCustomApiKeyFailed,
    clearCustomApiKeyCooldowns,
    clearSingleCustomApiKeyCooldown,
    extractCustomApiSeedModels,
    buildCustomApiUrl,
    buildCustomApiHeaders,
    parseCustomHeaders,
    resolveCustomApiMappedModel,
    hashCustomApiKey,
    getCustomApiKeyProfiles,
    normalizeKeyProfile,
    resolveCustomApiTransportAccount,
    parseCustomApiStructuredKeys,
} from '../channels/custom-api/index.js';
const VALID_CHANNEL_STRATEGIES = new Set([
    'expiry-first',
    'balance-first',
    'round-robin',
    'least-used',
    'least-load',
    'priority',
    'priority-failover',
    'weighted-rr',
    'least-latency',
    'random',
]);
function mergeQuotaDetail(prevDetail, quotaUpdate, now = Date.now()) {
    const prev = prevDetail || {};
    return {
        remain: quotaUpdate.remain !== undefined ? quotaUpdate.remain : prev.remain ?? null,
        remainKnown: quotaUpdate.remainKnown !== undefined ? quotaUpdate.remainKnown : prev.remainKnown ?? false,
        unlimited: quotaUpdate.unlimited !== undefined ? quotaUpdate.unlimited : prev.unlimited,
        total: quotaUpdate.total !== undefined ? quotaUpdate.total : prev.total ?? null,
        used: quotaUpdate.used !== undefined ? quotaUpdate.used : prev.used ?? null,
        planName: quotaUpdate.planName !== undefined ? quotaUpdate.planName : prev.planName,
        nearestExpiryAt: quotaUpdate.nearestExpiryAt !== undefined ? quotaUpdate.nearestExpiryAt : prev.nearestExpiryAt ?? null,
        expiringRemain: quotaUpdate.expiringRemain !== undefined ? quotaUpdate.expiringRemain : prev.expiringRemain ?? 0,
        packages: quotaUpdate.packages !== undefined ? quotaUpdate.packages : prev.packages ?? [],
        updatedAt: now,
    };
}
function parseOptionalNumber(val) {
    if (val === undefined || val === null)
        return undefined;
    const s = String(val).trim();
    if (!s)
        return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
}
function assertChannelId(req, reply) {
    const raw = String(req.params.channelId || '');
    if (!isChannelId(raw)) {
        reply.code(404).send({ error: `未知反代专区: ${raw}` });
        return null;
    }
    return raw;
}
export function registerAdminChannelRoutes(app, deps) {
    const resolveRequestedProxy = (channelId, input = {}, opts = {}) => {
        const rawMode = typeof input?.proxyMode === 'string' ? input.proxyMode.trim().toLowerCase() : '';
        const rawId = input?.proxyId != null ? String(input.proxyId).trim() : '';
        const isAuto = rawMode === 'auto' || rawId === '__auto__';
        const podRegion = deps.registry[channelId]?.meta?.region || null;
        const chName = deps.registry[channelId]?.meta?.name || channelId;
        const excludeAccountId = opts.excludeAccountId ? String(opts.excludeAccountId) : null;
        if (isAuto) {
            const rr = deps.proxyRepo.pickNextRoundRobinProxy({
                channelId,
                region: podRegion,
                advance: Boolean(opts.advance),
                excludeAccountId,
                ...(opts.skipCapCheck ? { maxAccountsPerProxy: 0 } : {}),
            });
            if (rr?.capReached && !opts.skipCapCheck) {
                const err = new Error(`当前反代「${chName}」的所有可用代理节点均已达到单 IP 账号上限（每 IP 最多 ${rr.maxAccountsPerProxy} 个，共 ${rr.poolSize} 个可用节点已满）。请新增代理节点、调高单 IP 上限或手动选择直连。`);
                err.statusCode = 409;
                throw err;
            }
            if (rr?.proxy) {
                return {
                    proxyMode: 'bound',
                    proxyId: rr.proxy.id,
                    proxy: rr.proxy,
                    autoAssigned: true,
                    channelId,
                    region: podRegion,
                    rrMeta: rr,
                };
            }
            return {
                proxyMode: 'direct',
                proxyId: null,
                proxy: null,
                autoAssigned: true,
                channelId,
                region: podRegion,
                rrMeta: rr,
            };
        }
        const wantBound = rawMode === 'bound' || (rawMode !== 'direct' && Boolean(rawId));
        if (wantBound) {
            const px = rawId ? deps.proxyRepo.getById(rawId) : null;
            if (!px) {
                const err = new Error('所选代理节点不存在于全局代理池');
                err.statusCode = 400;
                throw err;
            }
            if (!opts.skipCapCheck) {
                const cap = deps.proxyRepo.checkProxyChannelCapacity(px.id, channelId, { excludeAccountId });
                if (!cap.ok) {
                    const err = new Error(`代理节点「${px.label}」在反代「${chName}」已绑定 ${cap.currentCount}/${cap.limit} 个账号，已达单 IP 账号上限。请更换其他代理或调整上限。`);
                    err.statusCode = 409;
                    throw err;
                }
            }
            return {
                proxyMode: 'bound',
                proxyId: px.id,
                proxy: px,
                autoAssigned: false,
                channelId,
                region: podRegion,
            };
        }
        return {
            proxyMode: 'direct',
            proxyId: null,
            proxy: null,
            autoAssigned: false,
            channelId,
            region: podRegion,
        };
    };
    const commitAutoProxyIfNeeded = (resolved) => {
        if (resolved?.autoAssigned && resolved?.proxyId) {
            deps.proxyRepo.commitRoundRobinProxy(resolved.proxyId, {
                channelId: resolved.channelId || null,
                region: resolved.region || null,
            });
        }
    };
    // When an auto-assigned proxy fails with upstream per-IP rate limiting (429) or timeout,
    // advance the per-channel round-robin cursor so the user's next retry lands on a different exit IP
    // instead of getting stuck on the same throttled proxy forever.
    const rotateAutoProxyOnRetryableFailure = (resolved, err) => {
        if (!resolved?.autoAssigned || !resolved?.proxyId)
            return false;
        const msg = String(err?.message || '');
        const retryable = Boolean(err?.rateLimited) || err?.statusCode === 429 || /429|频繁|限流|rate.?limit|超时|timeout/i.test(msg);
        if (!retryable)
            return false;
        deps.proxyRepo.commitRoundRobinProxy(resolved.proxyId, {
            channelId: resolved.channelId || null,
            region: resolved.region || null,
        });
        return true;
    };
    const pendingQuotaProbes = new Set();
    const triggerBestEffortQuotaProbe = (channelId, accountId) => {
        if (process.env.VITEST || process.env.NODE_ENV === 'test')
            return;
        const pod = deps.registry[channelId];
        const quotaAct = pod?.meta?.activities?.find((a) => a.category === 'quota');
        if (!quotaAct)
            return;
        const probeKey = `${channelId}:${accountId}`;
        if (pendingQuotaProbes.has(probeKey))
            return;
        pendingQuotaProbes.add(probeKey);
        const timer = setTimeout(() => {
            void (async () => {
                try {
                    let account = deps.accountRepo.getById(channelId, accountId);
                    if (!account || !account.enabled)
                        return;
                    if ((channelId === 'qoder-cn' || channelId === 'qoder-intl') && pod.refreshCredentials) {
                        const rawAcc = String(account.credentials?.accessToken || '').trim();
                        const rawPat = String(account.credentials?.personalToken || '').trim();
                        if (/^pt-/i.test(rawAcc) || (/^pt-/i.test(rawPat) && !rawAcc)) {
                            const exRes = await refreshAccountLocked(channelId, pod, account, { requireEnabled: true }).catch(() => null);
                            if (exRes?.account) {
                                account = exRes.account;
                            }
                        }
                    }
                    const res = await pod.executeActivity(quotaAct.id, account, {});
                    if (res.updatedCredentials && typeof res.updatedCredentials === 'object') {
                        deps.accountRepo.update(channelId, account.id, { credentials: res.updatedCredentials });
                    }
                    if (res.quotaUpdate) {
                        const nextRemain = res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : account.remainCredits;
                        const nextDetail = mergeQuotaDetail(account.quotaDetail, res.quotaUpdate);
                        deps.accountRepo.update(channelId, account.id, {
                            remainCredits: nextRemain,
                            nearestExpiryAt: res.quotaUpdate.nearestExpiryAt !== undefined
                                ? res.quotaUpdate.nearestExpiryAt
                                : account.nearestExpiryAt,
                            quotaDetail: nextDetail,
                            lastError: res.success ? null : account.lastError,
                        });
                        deps.statsRepo?.recordCreditSnapshot?.({
                            channelId,
                            accountId: account.id,
                            remainCredits: nextRemain,
                            usedCredits: res.quotaUpdate.used ?? nextDetail?.used ?? null,
                        });
                    }
                }
                catch {
                    // best-effort background probe never surfaces noise
                }
                finally {
                    pendingQuotaProbes.delete(probeKey);
                }
            })();
        }, 300);
        timer.unref?.();
    };
    const getAccountTokenFingerprint = (acc) => String(acc?.credentials?.accessToken || acc?.credentials?.access_token || acc?.credentials?.jwt || acc?.credentials?.securityToken || acc?.credentials?.accessKey || '');
    const refreshAccountLocked = async (channelId, pod, acc, opts) => {
        if (!pod?.refreshCredentials)
            return null;
        const requireEnabled = Boolean(opts?.requireEnabled);
        const staleTok = getAccountTokenFingerprint(acc);
        const run = async () => {
            const fresh = deps.accountRepo.getById(channelId, acc.id);
            if (!fresh || (requireEnabled && !fresh.enabled))
                return null;
            const freshTok = getAccountTokenFingerprint(fresh);
            if (freshTok && freshTok !== staleTok) {
                return { account: fresh, credentials: fresh.credentials, alreadyRotated: true };
            }
            const r = await pod.refreshCredentials(fresh);
            if (r?.credentials) {
                const updated = deps.accountRepo.update(channelId, acc.id, {
                    credentials: r.credentials,
                    cooldownUntil: null,
                    lastError: null,
                }) || { ...fresh, credentials: r.credentials };
                (deps.cooldownRepo?.clearAuthCooldowns ?? deps.cooldownRepo?.clearAccountCooldowns)?.call(deps.cooldownRepo, acc.id);
                return { account: updated, credentials: updated.credentials, alreadyRotated: false };
            }
            return null;
        };
        const res = deps.refreshMutex ? await deps.refreshMutex.runExclusive(acc.id, run) : await run();
        if (res && typeof res === 'object')
            return res;
        if (res === true) {
            const latest = deps.accountRepo.getById(channelId, acc.id);
            if (latest)
                return { account: latest, credentials: latest.credentials, alreadyRotated: true };
        }
        return null;
    };
    const syncChannelRemoteModels = async (channelId, requestedAccountId) => {
        const pod = deps.registry[channelId];
        if (!pod.syncModels) {
            throw new Error(`专区 ${pod.meta.name} 暂不支持远端模型同步`);
        }
        const accounts = deps.accountRepo.listByChannel(channelId);
        const candidates = requestedAccountId
            ? [accounts.find((a) => a.id === requestedAccountId)].filter(Boolean)
            : [...accounts.filter((a) => a.enabled), ...accounts.filter((a) => !a.enabled)];
        if (candidates.length === 0) {
            throw new Error(`请先在 ${pod.meta.name} 中添加至少一个账号后再获取上游模型目录`);
        }
        let chosen = candidates[0];
        let remoteModels = null;
        let lastSyncErr = null;
        let hasFailedTargets = false;
        // Channels whose upstream catalog depends on the account (tier/plan) merge every enabled account's list.
        if ((channelId === 'custom-api' || pod.meta.unionModelSync === true) && !requestedAccountId) {
            const enabledOnes = candidates.filter((a) => a.enabled);
            const syncTargets = enabledOnes.length > 0 ? enabledOnes : candidates;
            const merged = new Map();
            const okAccounts = [];
            for (const cand of syncTargets) {
                try {
                    const list = await pod.syncModels(cand);
                    okAccounts.push(cand);
                    try {
                        const disc = list.map((m) => String(m.modelId || '').trim()).filter(Boolean).slice(0, 500);
                        deps.accountRepo.update('custom-api', cand.id, {
                            credentials: { ...(cand.credentials || {}), _discoveredModels: disc },
                        });
                    } catch {}
                    for (const rm of list) {
                        const k = String(rm.modelId || '').toLowerCase();
                        if (k && !merged.has(k)) {
                            merged.set(k, rm);
                        }
                    }
                }
                catch (err) {
                    hasFailedTargets = true;
                    lastSyncErr = err;
                }
            }
            if (okAccounts.length > 0) {
                chosen = okAccounts.length > 1
                    ? { id: okAccounts[0].id, name: `${okAccounts.length} 个${channelId === 'custom-api' ? '端点' : '账号'}聚合` }
                    : okAccounts[0];
                remoteModels = Array.from(merged.values());
            }
        }
        else
        for (const cand of candidates) {
            try {
                chosen = cand;
                remoteModels = await pod.syncModels(cand);
                if (channelId === 'custom-api') {
                    try {
                        const disc = remoteModels.map((m) => String(m.modelId || '').trim()).filter(Boolean).slice(0, 500);
                        deps.accountRepo.update('custom-api', cand.id, {
                            credentials: { ...(cand.credentials || {}), _discoveredModels: disc },
                        });
                    } catch {}
                }
                break;
            }
            catch (err) {
                lastSyncErr = err;
                const msg = String(err?.message || err);
                if (/\b401\b|\b403\b|unauthorized|expired/i.test(msg) && pod.refreshCredentials) {
                    try {
                        const refreshedRes = await refreshAccountLocked(channelId, pod, cand);
                        if (refreshedRes?.account) {
                            chosen = refreshedRes.account;
                            remoteModels = await pod.syncModels(refreshedRes.account);
                            break;
                        }
                    }
                    catch {
                        // fall through to next candidate
                    }
                }
            }
        }
        if (!remoteModels) {
            throw lastSyncErr || new Error('同步上游模型目录失败');
        }
        const existing = deps.modelRepo.listByChannel(channelId);
        const existingMap = new Map(existing.map((m) => [m.modelId.toLowerCase(), m]));
        const remoteIdSet = new Set(remoteModels.map((m) => m.modelId.toLowerCase()));
        let addedCount = 0;
        let updatedCount = 0;
        let prunedCount = 0;
        for (const rm of remoteModels) {
            const key = rm.modelId.toLowerCase();
            const prev = existingMap.get(key);
            if (prev) {
                const mergedAliases = Array.from(new Set([...(prev.aliases || []), ...(rm.aliases || [])]));
                const prevCaps = prev.capabilities || {};
                const keepCustomCredits = Boolean(prevCaps.customCredits && prevCaps.credits);
                const keepCustomCaps = Boolean(prevCaps.customCapabilities);
                const prevReasoningEffort = typeof prevCaps.reasoningEffort === 'string' && prevCaps.reasoningEffort.trim()
                    ? prevCaps.reasoningEffort.trim()
                    : undefined;
                const prevReasoningPolicy = typeof prevCaps.reasoningPolicy === 'string' && prevCaps.reasoningPolicy.trim()
                    ? prevCaps.reasoningPolicy.trim()
                    : undefined;
                const mergedCaps = {
                    ...prevCaps,
                    ...(rm.capabilities || {}),
                };
                if (keepCustomCredits) {
                    mergedCaps.credits = prevCaps.credits;
                    mergedCaps.customCredits = true;
                }
                if (keepCustomCaps) {
                    for (const k of ['chat', 'reasoning', 'vision', 'tools', 'image', 'imageGeneration', 'imageEditing', 'canDisableThinking']) {
                        if (prevCaps[k] !== undefined) {
                            mergedCaps[k] = prevCaps[k];
                        }
                    }
                    mergedCaps.customCapabilities = true;
                }
                if (prevCaps.customLimits) {
                    if (prevCaps.maxInputTokens !== undefined)
                        mergedCaps.maxInputTokens = prevCaps.maxInputTokens;
                    if (prevCaps.maxOutputTokens !== undefined)
                        mergedCaps.maxOutputTokens = prevCaps.maxOutputTokens;
                    mergedCaps.customLimits = true;
                }
                if (prevCaps.customDescription && prevCaps.description !== undefined) {
                    mergedCaps.description = prevCaps.description;
                    mergedCaps.customDescription = true;
                }
                if (prevReasoningEffort) {
                    mergedCaps.reasoningEffort = prevReasoningEffort;
                }
                else {
                    delete mergedCaps.reasoningEffort;
                }
                if (prevReasoningPolicy) {
                    mergedCaps.reasoningPolicy = prevReasoningPolicy;
                }
                else {
                    delete mergedCaps.reasoningPolicy;
                }
                deps.modelRepo.upsert(channelId, {
                    modelId: prev.modelId,
                    upstreamId: rm.upstreamId || prev.upstreamId,
                    displayName: keepCustomCaps && prev.displayName ? prev.displayName : (rm.displayName || prev.displayName),
                    aliases: mergedAliases,
                    enabled: prev.enabled,
                    capabilities: mergedCaps,
                }, undefined, { replaceCapabilities: true });
                updatedCount++;
            }
            else {
                deps.modelRepo.upsert(channelId, {
                    modelId: rm.modelId,
                    upstreamId: rm.upstreamId,
                    displayName: rm.displayName,
                    aliases: rm.aliases || [],
                    enabled: true,
                    capabilities: rm.capabilities || { chat: true },
                });
                addedCount++;
            }
        }
        // Prune legacy / retired upstream models that are no longer in the active catalog (keep user-manual entries)
        // For custom-api, only prune when syncing ALL endpoints with 0 endpoint failures so partial sync never drops sibling models!
        const safeToPrune = remoteModels.length > 0 && !(channelId === 'custom-api' && (requestedAccountId || hasFailedTargets));
        if (safeToPrune) {
            for (const prev of existing) {
                if (!remoteIdSet.has(prev.modelId.toLowerCase()) && !prev.capabilities?.manual) {
                    if (deps.modelRepo.delete(channelId, prev.modelId)) {
                        prunedCount++;
                    }
                }
            }
        }
        return {
            channelId,
            accountId: chosen.id,
            accountName: chosen.name,
            fetchedCount: remoteModels.length,
            addedCount,
            updatedCount,
            prunedCount,
            models: deps.modelRepo.listByChannel(channelId),
        };
    };
    // Top-level list of all isolated pods (pure navigation metadata + per-pod summary badges)
    app.get('/api/channels', async () => {
        const now = Date.now();
        const globalProxyCount = deps.proxyRepo.listAll().length;
        const todayActs = deps.statsRepo?.getTodayActivitySummaryByChannel?.(now) || {};
        const activeModelCooldowns = deps.cooldownRepo?.listAllActive?.(now) || {};
        const channels = CHANNEL_IDS.map((cid) => {
            const pod = deps.registry[cid];
            const accounts = deps.accountRepo.listByChannel(cid);
            const models = deps.modelRepo.listByChannel(cid);
            const config = deps.configRepo.getOrCreate(cid, {
                checkinCron: pod.meta.defaultCheckinCron,
                claimCron: pod.meta.defaultClaimCron,
                defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
            });
            const probedAccounts = accounts.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
            const totalRemainCredits = probedAccounts.length > 0
                ? Math.round(probedAccounts.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
                : null;
            return {
                meta: pod.meta,
                stats: {
                    accountCount: accounts.length,
                    enabledAccountCount: accounts.filter((a) => a.enabled).length,
                    boundProxyCount: accounts.filter((a) => a.proxyMode === 'bound').length,
                    proxyCount: globalProxyCount,
                    modelCount: models.filter((m) => m.enabled).length,
                    totalModelCount: models.length,
                    probedAccountCount: probedAccounts.length,
                    totalRemainCredits,
                    supportsModelSync: Boolean(pod.syncModels),
                    supportsAutoRefresh: Boolean(pod.refreshCredentials),
                    renewableAccountCount: accounts.filter((a) => evaluateAccountRenewal(a).renewable).length,
                    hasCheckinActivity: Boolean(pod.meta.activities?.some((a) => classifyActivity(cid, a).scheduleKind === 'daily_checkin')),
                    todayCheckinOk: todayActs[cid]?.checkinOk ?? 0,
                    todayCheckinFail: todayActs[cid]?.checkinFail ?? 0,
                    activeCooldownCount: accounts.reduce((sum, a) => {
                        const mc = activeModelCooldowns[a.id]?.length ?? 0;
                        return sum + (mc > 0 ? mc : (a.cooldownUntil && a.cooldownUntil > now ? 1 : 0));
                    }, 0),
                },
                config,
            };
        });
        return { channels, globalProxyCount };
    });
    // Single channel overview + config
    app.get('/api/channels/:channelId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const pod = deps.registry[channelId];
        const config = deps.configRepo.getOrCreate(channelId, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const accounts = deps.accountRepo.listByChannel(channelId);
        return {
            meta: pod.meta,
            config,
            stats: {
                supportsModelSync: Boolean(pod.syncModels),
                supportsAutoRefresh: Boolean(pod.refreshCredentials),
                renewableAccountCount: accounts.filter((a) => evaluateAccountRenewal(a).renewable).length,
            },
        };
    });
    app.patch('/api/channels/:channelId/config', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        if (typeof body.checkinCron === 'string' && !cron.validate(body.checkinCron.trim())) {
            return reply.code(400).send({ error: `无效的签到 Cron 表达式: ${body.checkinCron}` });
        }
        if (typeof body.claimCron === 'string' && !cron.validate(body.claimCron.trim())) {
            return reply.code(400).send({ error: `无效的领取 Cron 表达式: ${body.claimCron}` });
        }
        let extraSchedules;
        if (Array.isArray(body.extraSchedules)) {
            extraSchedules = [];
            for (const item of body.extraSchedules) {
                if (!item || typeof item.activityId !== 'string' || typeof item.cron !== 'string')
                    continue;
                const c = item.cron.trim();
                if (!cron.validate(c)) {
                    return reply.code(400).send({ error: `无效的扩展任务 Cron 表达式 (${item.activityId}): ${c}` });
                }
                const windowStart = typeof item.windowStart === 'string' ? item.windowStart.trim() : '';
                const windowEnd = typeof item.windowEnd === 'string' ? item.windowEnd.trim() : '';
                if (!isValidWindowBoundaryInput(windowStart)) {
                    return reply.code(400).send({ error: `无效的生效开始时间 (${item.activityId}): ${windowStart}（格式 YYYY-MM-DD 或 YYYY-MM-DD HH:mm）` });
                }
                if (!isValidWindowBoundaryInput(windowEnd)) {
                    return reply.code(400).send({ error: `无效的生效结束时间 (${item.activityId}): ${windowEnd}（格式 YYYY-MM-DD 或 YYYY-MM-DD HH:mm）` });
                }
                extraSchedules.push({
                    activityId: item.activityId.trim(),
                    cron: c,
                    enabled: item.enabled !== false,
                    ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim().slice(0, 60) } : {}),
                    ...(windowStart ? { windowStart } : {}),
                    ...(windowEnd ? { windowEnd } : {}),
                });
            }
        }
        if (body.loadBalanceStrategy !== undefined && !VALID_CHANNEL_STRATEGIES.has(String(body.loadBalanceStrategy))) {
            return reply.code(400).send({ error: `无效的负载均衡策略: ${body.loadBalanceStrategy}` });
        }
        const config = deps.configRepo.update(channelId, {
            apiKey: typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined,
            autoCheckinEnabled: typeof body.autoCheckinEnabled === 'boolean' ? body.autoCheckinEnabled : undefined,
            checkinCron: typeof body.checkinCron === 'string' ? body.checkinCron.trim() : undefined,
            autoClaimEnabled: typeof body.autoClaimEnabled === 'boolean' ? body.autoClaimEnabled : undefined,
            claimCron: typeof body.claimCron === 'string' ? body.claimCron.trim() : undefined,
            defaultMaxConcurrency: body.defaultMaxConcurrency != null && String(body.defaultMaxConcurrency).trim() !== '' && Number.isFinite(Number(body.defaultMaxConcurrency)) ? Math.min(50, Math.max(1, Math.round(Number(body.defaultMaxConcurrency)))) : undefined,
            loadBalanceStrategy: body.loadBalanceStrategy !== undefined ? String(body.loadBalanceStrategy) : undefined,
            sessionAffinityTtlSec: body.sessionAffinityTtlSec != null && String(body.sessionAffinityTtlSec).trim() !== '' && Number.isFinite(Number(body.sessionAffinityTtlSec)) ? Math.min(86400, Math.max(0, Math.round(Number(body.sessionAffinityTtlSec)))) : undefined,
            maxRetries: body.maxRetries === undefined ? undefined : (body.maxRetries === null || String(body.maxRetries).trim() === '' ? null : Number.isFinite(Number(body.maxRetries)) ? Math.min(15, Math.max(0, Math.round(Number(body.maxRetries)))) : undefined),
            maxAccountsPerProxy: body.maxAccountsPerProxy === undefined ? undefined : (body.maxAccountsPerProxy === null || String(body.maxAccountsPerProxy).trim() === '' ? null : Number.isFinite(Number(body.maxAccountsPerProxy)) ? Math.min(1000, Math.max(0, Math.round(Number(body.maxAccountsPerProxy)))) : undefined),
            extraSchedules,
        });
        deps.scheduler.reloadChannel(channelId);
        return { config };
    });
    // ── Accounts (strictly isolated by :channelId) ──────────────────────
    app.get('/api/channels/:channelId/accounts', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const now = Date.now();
        const accounts = deps.accountRepo.listByChannel(channelId).map((acc) => ({
            ...deps.accountRepo.toPublicAccount(acc),
            inFlight: deps.router.getInFlightCount(acc.id),
            effectiveMaxConcurrency: deps.router.getEffectiveMaxConcurrency?.(acc, now) ?? acc.maxConcurrency,
            health: deps.router.getAccountHealth?.(acc.id, now) ?? null,
            modelCooldowns: deps.cooldownRepo?.listActiveForAccount(acc.id, now) ?? [],
            modelLimitStatuses: deps.accountLimiter?.listModelLimits?.(acc, now) ?? [],
            limitStatus: deps.accountLimiter?.evaluate(acc, false, now) ?? {
                limited: false,
                todayTokens: 0,
                todayRequests: 0,
            },
            ...(channelId === 'phanthy-work' || channelId === 'bohrium' ? {
                referral: {
                    inviteCode: String(acc.credentials?.inviteCode || '').trim(),
                    shareUrl: String(acc.credentials?.referralShareUrl || '').trim(),
                    codes: Array.isArray(acc.credentials?.referralCodes) ? acc.credentials.referralCodes : (acc.credentials?.inviteCode ? [String(acc.credentials.inviteCode).trim()] : []),
                    rewardedCount: Number(acc.credentials?.referralRewardedCount || 0),
                    earnedPoints: Number(acc.credentials?.referralEarnedPoints || 0),
                    updatedAt: acc.credentials?.referralUpdatedAt || null,
                },
            } : {}),
            ...(channelId === 'custom-api' ? (() => {
                const pxMap = new Map((deps.proxyRepo?.listAll?.() || []).map((p) => [p.id, p]));
                const keyStatuses = getCustomApiKeyPoolStatus(acc, pxMap);
                return {
                    latencyMs: getCustomApiLatencyMs(acc.id),
                    latencyInfo: getCustomApiLatencySnapshot(acc.id),
                    keyCount: keyStatuses.length,
                    healthyKeys: keyStatuses.filter((k) => k.healthy).length,
                    cooledKeys: keyStatuses.filter((k) => k.inCooldown).length,
                    keyStatuses,
                    weight: getCustomApiWeight(acc),
                };
            })() : {}),
        }));
        return { channelId, accounts };
    });
    app.post('/api/channels/:channelId/accounts/:accountId/clear-cooldown', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const accountId = String(req.params.accountId);
        const existing = deps.accountRepo.getById(channelId, accountId);
        if (!existing)
            return reply.code(404).send({ error: '账号不存在' });
        const body = req.body || {};
        const targetModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const cleared = deps.cooldownRepo?.clearAccountCooldowns(accountId, targetModel) ?? 0;
        if ((!targetModel || targetModel === '*') && (existing.cooldownUntil || existing.lastError)) {
            deps.accountRepo.update(channelId, accountId, { cooldownUntil: null, lastError: null });
        }
        if (channelId === 'custom-api') {
            clearCustomApiKeyCooldowns(accountId);
        }
        return { ok: true, accountId, clearedModelCooldowns: cleared };
    });
    // ── Custom API Power-User Endpoints (Batch Import / Concurrent Probe / Pool Runtime) ──
    app.get('/api/channels/custom-api/runtime', async () => {
        const pod = deps.registry['custom-api'];
        const config = deps.configRepo.getOrCreate('custom-api', {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
            loadBalanceStrategy: 'round-robin',
            sessionAffinityTtlSec: 0,
        });
        const accounts = deps.accountRepo.listByChannel('custom-api');
        const bj = new Date(Date.now() + 8 * 3600_000);
        const todayStartMs = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 0, 0, 0) - 8 * 3600_000;
        const accStatsRows = deps.statsRepo?.db
            ? deps.statsRepo.db.prepare(`SELECT account_id,
                COUNT(*) as all_req,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as all_ok,
                COALESCE(SUM(input_tokens + output_tokens), 0) as all_tok,
                SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as today_req,
                SUM(CASE WHEN created_at >= ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as today_ok,
                COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens + output_tokens ELSE 0 END), 0) as today_tok,
                COALESCE(AVG(CASE WHEN created_at >= ? THEN latency_ms END), 0) as today_lat
              FROM channel_request_logs WHERE channel_id = 'custom-api' AND is_test = 0 GROUP BY account_id`).all(todayStartMs, todayStartMs, todayStartMs, todayStartMs)
            : [];
        const accStatMap = new Map();
        for (const r of accStatsRows) accStatMap.set(String(r.account_id), r);

        const proxyMap = new Map((deps.proxyRepo?.listAll?.() || []).map((p) => [p.id, p]));
        const linkedGlobalRoutes = (deps.routerRepo?.listAll?.() || [])
            .filter((r) => Array.isArray(r.targets) && r.targets.some((t) => t.channelId === 'custom-api'))
            .map((r) => ({
                id: r.id,
                unifiedModel: r.unifiedModel,
                displayName: r.displayName,
                enabled: r.enabled,
                strategy: r.strategy,
                targets: r.targets,
            }));
        let totalKeys = 0;
        let healthyKeysTotal = 0;
        let cooledKeysTotal = 0;
        let todayRequestsTotal = 0;
        let todayOkTotal = 0;
        let todayTokensTotal = 0;
        const latencies = [];
        const endpoints = accounts.map((acc) => {
            const pubAcc = deps.accountRepo.toPublicAccount(acc);
            const pxObj = acc.proxyMode === 'bound' && acc.proxyId ? proxyMap.get(acc.proxyId) : null;
            const discModels = Array.isArray(acc.credentials?._discoveredModels) ? acc.credentials._discoveredModels : [];
            const discSet = new Set(discModels.map((m) => String(m || '').toLowerCase()));
            const routeCount = linkedGlobalRoutes.filter((r) => (r.targets || []).some((t) =>
                t.channelId === 'custom-api' && (t.accountId ? t.accountId === acc.id : discSet.has(String(t.upstreamModel || '').toLowerCase()))
            )).length;
            const keyStatuses = getCustomApiKeyPoolStatus(acc, proxyMap);
            const keyCount = keyStatuses.length;
            const enabledKeys = keyStatuses.filter((k) => k.enabled).length;
            const dedicatedProxyKeys = keyStatuses.filter((k) => k.proxyMode === 'bound' || k.proxyMode === 'direct').length;
            const healthyKeys = keyStatuses.filter((k) => k.healthy).length;
            const cooledKeys = keyStatuses.filter((k) => k.inCooldown).length;
            const latencyMs = getCustomApiLatencyMs(acc.id);
            const latencyInfo = getCustomApiLatencySnapshot(acc.id);
            const weight = getCustomApiWeight(acc);
            const st = accStatMap.get(acc.id);
            const todayRequests = Number(st?.today_req ?? 0);
            const todayOk = Number(st?.today_ok ?? 0);
            const todayTokens = Number(st?.today_tok ?? 0);
            todayRequestsTotal += todayRequests;
            todayOkTotal += todayOk;
            todayTokensTotal += todayTokens;
            totalKeys += Math.max(0, keyCount);
            healthyKeysTotal += healthyKeys;
            cooledKeysTotal += cooledKeys;
            if (latencyMs != null)
                latencies.push(latencyMs);
            return {
                id: acc.id,
                name: acc.name,
                enabled: acc.enabled,
                priority: acc.priority,
                weight,
                keyCount,
                enabledKeys,
                dedicatedProxyKeys,
                healthyKeys,
                cooledKeys,
                keyStatuses,
                keyStrategy: String(acc.credentials?.keyStrategy || 'round-robin'),
                stripFields: String(acc.credentials?.stripFields || ''),
                extraBodyMode: String(acc.credentials?.extraBodyMode || 'default'),
                inFlight: deps.router.getInFlightCount(acc.id),
                maxConcurrency: acc.maxConcurrency,
                latencyMs,
                latencyInfo,
                remainCredits: acc.remainCredits,
                quotaDetail: acc.quotaDetail || null,
                baseUrl: String(acc.credentials?.baseUrl || ''),
                upstreamProtocol: String(acc.credentials?.upstreamProtocol || 'openai-chat'),
                authStyle: String(acc.credentials?.authStyle || 'auto'),
                supportedModels: String(acc.credentials?.supportedModels || ''),
                modelMapping: String(acc.credentials?.modelMapping || ''),
                balanceEndpoint: String(acc.credentials?.balanceEndpoint || ''),
                timeoutMs: acc.credentials?.timeoutMs ? Number(acc.credentials.timeoutMs) : null,
                customHeaders: String(pubAcc.credentialsSummary?.customHeaders || ''),
                extraBodyJson: String(pubAcc.credentialsSummary?.extraBodyJson || ''),
                credentialsSummary: pubAcc.credentialsSummary || {},
                proxyMode: acc.proxyMode,
                proxyId: acc.proxyId,
                proxyLabel: pxObj ? pxObj.label : (acc.proxyMode === 'bound' ? '已删代理' : '直连'),
                routeCount,
                lastError: acc.lastError,
                cooldownUntil: acc.cooldownUntil,
                todayRequests,
                todaySuccessRate: todayRequests > 0 ? todayOk / todayRequests : 1,
                todayTokens,
                todayAvgLatencyMs: Math.round(Number(st?.today_lat ?? 0)),
                allRequests: Number(st?.all_req ?? 0),
                allTokens: Number(st?.all_tok ?? 0),
                discoveredModels: discModels,
            };
        });
        const avgLatencyMs = latencies.length > 0
            ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
            : null;
        return {
            config,
            totalEndpoints: accounts.length,
            enabledEndpoints: accounts.filter((a) => a.enabled).length,
            totalKeys,
            healthyKeys: healthyKeysTotal,
            cooledKeys: cooledKeysTotal,
            todayRequests: todayRequestsTotal,
            todaySuccessRate: todayRequestsTotal > 0 ? todayOkTotal / todayRequestsTotal : 1,
            todayTokens: todayTokensTotal,
            probedLatencyCount: latencies.length,
            avgLatencyMs,
            endpoints,
            linkedGlobalRoutes,
        };
    });
    const runAccountBatchAction = (channelId, body, reply) => {
        const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map(String) : [];
        const action = String(body.action || '').trim();
        if (accountIds.length === 0) {
            return reply.code(400).send({ error: '请先勾选至少一个账号' });
        }
        const VALID_BATCH_ACTIONS = new Set(['enable', 'disable', 'bind-proxy', 'set-concurrency', 'set-priority', 'set-weight', 'clear-cooldown', 'delete']);
        if (!VALID_BATCH_ACTIONS.has(action)) {
            return reply.code(400).send({ error: `不支持的批量操作: ${action || '(空)'}` });
        }
        if (action === 'bind-proxy') {
            const isAutoBatch = body.proxyMode === 'auto' || String(body.proxyId || '') === '__auto__';
            if (!isAutoBatch && body.proxyMode !== undefined && body.proxyMode !== 'bound' && body.proxyMode !== 'direct') {
                return reply.code(400).send({ error: `无效的代理模式: ${body.proxyMode}` });
            }
            if (!isAutoBatch) {
                const wantBound = body.proxyMode === 'bound' || (body.proxyMode === undefined && Boolean(body.proxyId));
                const pid = wantBound && body.proxyId ? String(body.proxyId) : null;
                if (wantBound && (!pid || !deps.proxyRepo.getById(pid))) {
                    return reply.code(400).send({ error: '已选择代理模式，但所选代理节点不存在或已被删除（拒绝静默降级为直连）' });
                }
                if (wantBound && pid) {
                    const px = deps.proxyRepo.getById(pid);
                    const cap = deps.proxyRepo.checkProxyChannelCapacity(pid, channelId);
                    if (cap.limit != null) {
                        let newlyAdded = 0;
                        for (const id of accountIds) {
                            const acc = deps.accountRepo.getById(channelId, id);
                            if (acc && !(acc.proxyMode === 'bound' && acc.proxyId === pid)) {
                                newlyAdded++;
                            }
                        }
                        if (cap.currentCount + newlyAdded > cap.limit) {
                            return reply.code(409).send({
                                error: `代理节点「${px.label}」在当前反代单 IP 最多绑定 ${cap.limit} 个账号（已绑 ${cap.currentCount} 个，无法再绑入 ${newlyAdded} 个）。请调高上限或改用自动轮询分配。`,
                            });
                        }
                    }
                }
            }
            else {
                const podRegion = deps.registry[channelId]?.meta?.region || null;
                const existingIds = accountIds.filter((id) => Boolean(deps.accountRepo.getById(channelId, id)));
                const plan = deps.proxyRepo.planBatchRoundRobinProxies(existingIds, { channelId, region: podRegion });
                if (plan.poolSize === 0) {
                    return reply.code(400).send({ error: '全局代理池中暂无可用的代理节点，无法自动轮询分配' });
                }
                if (plan.capReached) {
                    return reply.code(409).send({
                        error: `当前反代所有可用代理均已达到单 IP 账号上限（每 IP 最多 ${plan.maxAccountsPerProxy} 个，共 ${plan.poolSize} 个节点已满），无法自动轮询分配`,
                    });
                }
                const applyPlan = () => {
                    for (const item of plan.assignments) {
                        deps.accountRepo.update(channelId, item.accountId, { proxyMode: 'bound', proxyId: item.proxy.id });
                    }
                };
                if (deps.db?.transaction) {
                    deps.db.transaction(applyPlan)();
                }
                else {
                    applyPlan();
                }
                for (const item of plan.assignments) {
                    deps.transport.agentFactory.evictAccount(item.accountId);
                }
                if (plan.lastProxyId) {
                    deps.proxyRepo.commitRoundRobinProxy(plan.lastProxyId, { channelId, region: podRegion });
                }
                const capSkipped = plan.capSkippedIds.length;
                return {
                    ok: true,
                    action,
                    affected: plan.assignments.length,
                    ...(capSkipped > 0 ? { capSkipped, warning: `有 ${capSkipped} 个账号因所有代理已达单 IP 上限而跳过` } : {}),
                };
            }
        }
        if (action === 'set-concurrency' && (body.maxConcurrency == null || String(body.maxConcurrency).trim() === '' || !Number.isFinite(Number(body.maxConcurrency)))) {
            return reply.code(400).send({ error: '并发上限必须为有效数字' });
        }
        if (action === 'set-priority' && (body.priority == null || String(body.priority).trim() === '' || !Number.isFinite(Number(body.priority)))) {
            return reply.code(400).send({ error: '优先级必须为有效数字' });
        }
        if (action === 'set-weight' && (body.weight == null || String(body.weight).trim() === '' || !Number.isFinite(Number(body.weight)))) {
            return reply.code(400).send({ error: '权重必须为 1~100 的有效数字' });
        }
        let affected = 0;
        let capSkipped = 0;
        for (const id of accountIds) {
            const acc = deps.accountRepo.getById(channelId, id);
            if (!acc)
                continue;
            if (action === 'enable' || action === 'disable') {
                deps.accountRepo.update(channelId, id, { enabled: action === 'enable' });
                affected++;
            }
            else if (action === 'bind-proxy') {
                const isAutoBatch = body.proxyMode === 'auto' || String(body.proxyId || '') === '__auto__';
                let proxyMode;
                let proxyId;
                if (isAutoBatch) {
                    const podRegion = deps.registry[channelId]?.meta?.region || null;
                    const rr = deps.proxyRepo.pickNextRoundRobinProxy({ channelId, region: podRegion, advance: true, excludeAccountId: id });
                    if (rr?.capReached || !rr?.proxy) {
                        capSkipped++;
                        continue;
                    }
                    proxyMode = 'bound';
                    proxyId = rr.proxy.id;
                }
                else {
                    const wantBound = body.proxyMode === 'bound' || (body.proxyMode === undefined && Boolean(body.proxyId));
                    proxyMode = wantBound ? 'bound' : 'direct';
                    proxyId = wantBound ? String(body.proxyId) : null;
                }
                deps.accountRepo.update(channelId, id, { proxyMode, proxyId });
                deps.transport.agentFactory.evictAccount(id);
                affected++;
            }
            else if (action === 'set-concurrency') {
                deps.accountRepo.update(channelId, id, { maxConcurrency: Math.min(50, Math.max(1, Math.round(Number(body.maxConcurrency)))) });
                affected++;
            }
            else if (action === 'set-priority') {
                deps.accountRepo.update(channelId, id, { priority: Number(body.priority) });
                affected++;
            }
            else if (action === 'set-weight') {
                const safeW = Math.min(100, Math.max(1, Math.round(Number(body.weight))));
                const patchObj = { weight: safeW };
                if (channelId === 'custom-api') {
                    patchObj.credentials = { ...(acc.credentials || {}), weight: String(safeW) };
                }
                deps.accountRepo.update(channelId, id, patchObj);
                affected++;
            }
            else if (action === 'clear-cooldown') {
                deps.cooldownRepo?.clearAccountCooldowns(id);
                if (channelId === 'custom-api')
                    clearCustomApiKeyCooldowns(id);
                deps.accountRepo.update(channelId, id, { cooldownUntil: null, lastError: null });
                affected++;
            }
            else if (action === 'delete') {
                deps.transport.agentFactory.evictAccount(id);
                deps.cooldownRepo?.clearAccountCooldowns(id);
                if (channelId === 'custom-api')
                    clearCustomApiKeyCooldowns(id, true);
                deps.accountLimiter?.invalidateUsage(id);
                if (deps.accountRepo.delete(channelId, id))
                    affected++;
            }
        }
        if (action === 'bind-proxy' && affected === 0 && capSkipped > 0) {
            return reply.code(409).send({ error: '当前反代所有可用代理均已达单 IP 账号上限，未能完成改绑' });
        }
        return {
            ok: true,
            action,
            affected,
            ...(capSkipped > 0 ? { capSkipped, warning: `有 ${capSkipped} 个账号因所有代理已达单 IP 上限而跳过` } : {}),
        };
    };
    app.post('/api/channels/custom-api/accounts/batch', async (req, reply) => {
        const body = req.body || {};
        // Support generic batch operations (enable/disable/bind-proxy/delete/clear-cooldown) without being shadowed!
        if (Array.isArray(body.accountIds) && typeof body.action === 'string' && body.action.trim()) {
            return runAccountBatchAction('custom-api', body, reply);
        }
        const mode = body.mode === 'merge' || body.mode === 'fleet' ? body.mode : 'split';
        const isAutoBatchCreate = String(body.proxyMode || '').trim().toLowerCase() === 'auto' || String(body.proxyId || '').trim() === '__auto__';
        const fixedProxyMode = !isAutoBatchCreate && (body.proxyMode === 'bound' || body.proxyId) ? 'bound' : 'direct';
        const fixedProxyId = fixedProxyMode === 'bound' ? String(body.proxyId || '') || null : null;
        if (fixedProxyMode === 'bound' && (!fixedProxyId || !deps.proxyRepo.getById(fixedProxyId))) {
            return reply.code(400).send({ error: '所选代理节点不存在于全局代理池' });
        }
        const pickBatchProxy = () => {
            if (!isAutoBatchCreate) {
                if (fixedProxyMode === 'bound' && fixedProxyId) {
                    const cap = deps.proxyRepo.checkProxyChannelCapacity(fixedProxyId, 'custom-api');
                    if (!cap.ok) {
                        const px = deps.proxyRepo.getById(fixedProxyId);
                        return { error: `代理节点「${px?.label || fixedProxyId}」在自定义 API 已达单 IP 上限 (${cap.currentCount}/${cap.limit})` };
                    }
                }
                return { proxyMode: fixedProxyMode, proxyId: fixedProxyId };
            }
            const rr = deps.proxyRepo.pickNextRoundRobinProxy({ channelId: 'custom-api', region: 'global', advance: true });
            if (rr?.capReached) {
                return { error: `自定义 API 所有可用代理均已达单 IP 账号上限（每 IP 最多 ${rr.maxAccountsPerProxy} 个）` };
            }
            return rr?.proxy ? { proxyMode: 'bound', proxyId: rr.proxy.id } : { proxyMode: 'direct', proxyId: null };
        };
        const maxConcurrency = Math.max(1, Number(body.maxConcurrency ?? 10));
        const basePriority = Number(body.priority ?? 100);
        const defaultWeight = String(Math.min(100, Math.max(1, Math.round(Number(body.weight ?? 10) || 10))));
        const created = [];
        const errors = [];
        let skippedCount = 0;
        if (mode === 'fleet') {
            const lines = String(body.fleetText || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
            if (lines.length === 0) {
                return reply.code(400).send({ error: '请至少粘贴一行端点配置（格式：名称 | BaseURL | APIKey | 协议 | 模型 | 权重）' });
            }
            for (let i = 0; i < lines.length; i++) {
                const cols = lines[i].split(/\s*[|\t]\s*/).map((c) => c.trim());
                let name = '';
                let baseUrl = '';
                let apiKey = '';
                let upstreamProtocol = 'openai-chat';
                let supportedModels = '';
                let weight = defaultWeight;
                if (cols.length >= 3 && /^https?:\/\//i.test(cols[1])) {
                    [name, baseUrl, apiKey] = cols;
                    if (cols[3]) upstreamProtocol = cols[3];
                    if (cols[4]) supportedModels = cols[4];
                    if (cols[5] && Number.isFinite(Number(cols[5]))) weight = String(Math.min(100, Math.max(1, Math.round(Number(cols[5])))));
                }
                else if (cols.length >= 2 && /^https?:\/\//i.test(cols[0])) {
                    baseUrl = cols[0];
                    apiKey = cols[1];
                    try { name = new URL(baseUrl.replace(/#$/, '')).hostname; } catch { name = `端点-${i + 1}`; }
                    if (cols[2]) upstreamProtocol = cols[2];
                    if (cols[3]) supportedModels = cols[3];
                    if (cols[4] && Number.isFinite(Number(cols[4]))) weight = String(Math.min(100, Math.max(1, Math.round(Number(cols[4])))));
                }
                else {
                    skippedCount++;
                    errors.push(`第 ${i + 1} 行格式无法识别（需要包含 http(s):// 地址与 API Key）`);
                    continue;
                }
                if (!['openai-chat', 'anthropic-messages', 'openai-responses', 'google-gemini'].includes(upstreamProtocol)) {
                    upstreamProtocol = /anthropic/i.test(upstreamProtocol) ? 'anthropic-messages' : /response/i.test(upstreamProtocol) ? 'openai-responses' : /gemini|google/i.test(upstreamProtocol) ? 'google-gemini' : 'openai-chat';
                }
                const itemPx = pickBatchProxy();
                if (itemPx.error) {
                    skippedCount++;
                    errors.push(`第 ${i + 1} 行 (${name || baseUrl}): ${itemPx.error}`);
                    continue;
                }
                const acc = deps.accountRepo.create('custom-api', {
                    name: name || `自定义端点-${i + 1}`,
                    enabled: true,
                    proxyMode: itemPx.proxyMode,
                    proxyId: itemPx.proxyId,
                    maxConcurrency,
                    priority: basePriority + i,
                    credentials: {
                        baseUrl,
                        apiKey,
                        upstreamProtocol,
                        authStyle: 'auto',
                        supportedModels,
                        modelMapping: '',
                        customHeaders: '',
                        weight,
                        balanceEndpoint: '',
                    },
                });
                created.push(deps.accountRepo.toPublicAccount(acc));
            }
        }
        else {
            const baseUrl = String(body.baseUrl || '').trim();
            if (!baseUrl) {
                return reply.code(400).send({ error: '请填写 Base URL / 接口地址' });
            }
            const keys = parseCustomApiKeys(body.apiKeysText || body.apiKey || '');
            if (keys.length === 0) {
                return reply.code(400).send({ error: '请至少输入一个 API Key' });
            }
            const upstreamProtocol = ['openai-chat', 'anthropic-messages', 'openai-responses', 'google-gemini'].includes(body.upstreamProtocol)
                ? body.upstreamProtocol
                : 'openai-chat';
            const authStyle = ['auto', 'bearer', 'x-api-key', 'x-goog-api-key', 'raw'].includes(body.authStyle) ? body.authStyle : 'auto';
            const supportedModels = String(body.supportedModels || '').trim();
            const modelMapping = String(body.modelMapping || '').trim();
            const customHeaders = String(body.customHeaders || '').trim();
            const balanceEndpoint = String(body.balanceEndpoint || '').trim();
            const prefix = String(body.namePrefix || body.name || '').trim() || '自定义API';
            if (mode === 'merge') {
                const itemPx = pickBatchProxy();
                if (itemPx.error) {
                    return reply.code(409).send({ error: itemPx.error });
                }
                const acc = deps.accountRepo.create('custom-api', {
                    name: `${prefix} (${keys.length} Keys 轮询)`,
                    enabled: true,
                    proxyMode: itemPx.proxyMode,
                    proxyId: itemPx.proxyId,
                    maxConcurrency: Math.max(maxConcurrency, keys.length * 2),
                    priority: basePriority,
                    credentials: {
                        baseUrl,
                        apiKey: keys.join('\n'),
                        upstreamProtocol,
                        authStyle,
                        supportedModels,
                        modelMapping,
                        customHeaders,
                        weight: defaultWeight,
                        balanceEndpoint,
                    },
                });
                created.push(deps.accountRepo.toPublicAccount(acc));
            }
            else {
                for (let i = 0; i < keys.length; i++) {
                    const itemPx = pickBatchProxy();
                    if (itemPx.error) {
                        skippedCount++;
                        errors.push(`Key #${i + 1}: ${itemPx.error}`);
                        continue;
                    }
                    const acc = deps.accountRepo.create('custom-api', {
                        name: keys.length === 1 ? prefix : `${prefix}-#${i + 1}`,
                        enabled: true,
                        proxyMode: itemPx.proxyMode,
                        proxyId: itemPx.proxyId,
                        maxConcurrency,
                        priority: basePriority,
                        credentials: {
                            baseUrl,
                            apiKey: keys[i],
                            upstreamProtocol,
                            authStyle,
                            supportedModels,
                            modelMapping,
                            customHeaders,
                            weight: defaultWeight,
                            balanceEndpoint,
                        },
                    });
                    created.push(deps.accountRepo.toPublicAccount(acc));
                }
            }
        }
        for (const pub of created) {
            const fullAcc = deps.accountRepo.getById('custom-api', pub.id);
            if (fullAcc) {
                materializeCustomApiSeedModels(fullAcc);
                triggerBestEffortCustomApiModelSync(fullAcc.id);
            }
        }
        if (created.length === 0 && errors.length > 0) {
            const isCapErr = errors.some((e) => /上限/.test(String(e)));
            return reply.code(isCapErr ? 409 : 400).send({ error: errors[0], errors });
        }
        return {
            ok: true,
            mode,
            createdCount: created.length,
            skippedCount,
            errors,
            accounts: created,
        };
    });
    app.post('/api/channels/custom-api/probe-all', async (req) => {
        const body = req.body || {};
        const pod = deps.registry['custom-api'];
        const all = deps.accountRepo.listByChannel('custom-api');
        const targets = body.includeDisabled ? all : all.filter((a) => a.enabled);
        const results = [];
        const concurrency = 5;
        let idx = 0;
        const worker = async () => {
            while (idx < targets.length) {
                const acc = targets[idx++];
                try {
                    const res = await pod.executeActivity('probe_balance', acc, {});
                    if (res.quotaUpdate) {
                        const nextRemain = res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : acc.remainCredits;
                        const nextDetail = mergeQuotaDetail(acc.quotaDetail, res.quotaUpdate);
                        deps.accountRepo.update('custom-api', acc.id, {
                            remainCredits: nextRemain,
                            nearestExpiryAt: res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : acc.nearestExpiryAt,
                            quotaDetail: nextDetail,
                            lastError: res.success ? null : res.message,
                        });
                        deps.statsRepo?.recordCreditSnapshot?.({
                            channelId: 'custom-api',
                            accountId: acc.id,
                            remainCredits: nextRemain,
                            usedCredits: res.quotaUpdate.used ?? nextDetail?.used ?? null,
                        });
                    }
                    else {
                        deps.accountRepo.update('custom-api', acc.id, {
                            lastError: res.success ? null : res.message,
                        });
                    }
                    results.push({
                        accountId: acc.id,
                        name: acc.name,
                        success: Boolean(res.success),
                        latencyMs: res.data?.latencyMs ?? getCustomApiLatencyMs(acc.id),
                        modelsCount: res.data?.modelsCount ?? null,
                        remainCredits: res.quotaUpdate?.remainCredits ?? acc.remainCredits,
                        message: res.message,
                    });
                }
                catch (err) {
                    const msg = err?.message || String(err);
                    deps.accountRepo.update('custom-api', acc.id, { lastError: msg });
                    results.push({
                        accountId: acc.id,
                        name: acc.name,
                        success: false,
                        latencyMs: null,
                        modelsCount: null,
                        remainCredits: acc.remainCredits,
                        message: msg,
                    });
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker()));
        const okResults = results.filter((r) => r.success);
        const latList = okResults.map((r) => r.latencyMs).filter((x) => typeof x === 'number' && x > 0);
        const avgLatencyMs = latList.length > 0 ? Math.round(latList.reduce((a, b) => a + b, 0) / latList.length) : null;
        return {
            ok: true,
            total: targets.length,
            okCount: okResults.length,
            failCount: targets.length - okResults.length,
            avgLatencyMs,
            results,
        };
    });
    app.post('/api/channels/custom-api/accounts/:accountId/sync-models', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        try {
            const syncRes = await syncChannelRemoteModels('custom-api', accountId);
            const freshAcc = deps.accountRepo.getById('custom-api', accountId) || acc;
            return {
                ok: true,
                account: deps.accountRepo.toPublicAccount(freshAcc),
                discoveredModels: Array.isArray(freshAcc.credentials?._discoveredModels) ? freshAcc.credentials._discoveredModels : [],
                ...syncRes,
            };
        }
        catch (err) {
            return reply.code(502).send({ error: err?.message || '同步该端点模型失败' });
        }
    });
    app.post('/api/channels/custom-api/detect', async (req, reply) => {
        const body = req.body || {};
        const existingAcc = body.accountId ? deps.accountRepo.getById('custom-api', String(body.accountId).trim()) : null;
        const baseUrl = String(body.baseUrl || existingAcc?.credentials?.baseUrl || '').trim();
        if (!baseUrl) {
            return reply.code(400).send({ error: '请先填写 Base URL / 接口地址' });
        }
        let parsedUrl;
        try {
            parsedUrl = new URL(baseUrl.replace(/#$/, ''));
        } catch {
            return reply.code(400).send({ error: 'Base URL 格式无效，请以 http:// 或 https:// 开头' });
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            return reply.code(400).send({ error: '仅支持 http:// 或 https:// 接口地址' });
        }
        let proxyMode;
        let proxyId;
        if (body.proxyMode === 'auto' || String(body.proxyId || '') === '__auto__') {
            const rr = deps.proxyRepo.pickNextRoundRobinProxy({ channelId: 'custom-api', region: 'global', advance: false, maxAccountsPerProxy: 0 });
            proxyMode = rr?.proxy ? 'bound' : 'direct';
            proxyId = rr?.proxy ? rr.proxy.id : null;
        }
        else {
            proxyMode = body.proxyMode !== undefined
                ? (body.proxyMode === 'bound' || body.proxyId ? 'bound' : 'direct')
                : (existingAcc?.proxyMode === 'bound' ? 'bound' : 'direct');
            proxyId = proxyMode === 'bound'
                ? (String(body.proxyId || existingAcc?.proxyId || '') || null)
                : null;
            if (proxyMode === 'bound' && (!proxyId || !deps.proxyRepo.getById(proxyId))) {
                return reply.code(400).send({ error: '所选代理节点不存在于全局代理池（拒绝静默回退直连）' });
            }
        }
        const pod = deps.registry['custom-api'];
        let keys = parseCustomApiKeys(body.apiKey || body.apiKeysText || '');
        if (keys.length === 0 && existingAcc) {
            keys = parseCustomApiKeys(existingAcc.credentials?.apiKey || existingAcc.credentials?.accessToken || '');
        }
        const reqProto = ['openai-chat', 'anthropic-messages', 'openai-responses', 'google-gemini'].includes(body.upstreamProtocol)
            ? body.upstreamProtocol
            : (/\/messages\b|anthropic/i.test(baseUrl) ? 'anthropic-messages' : /\/responses\b/i.test(baseUrl) ? 'openai-responses' : /generativelanguage\.googleapis\.com|generateContent/i.test(baseUrl) ? 'google-gemini' : 'openai-chat');
        const reqAuth = ['auto', 'bearer', 'x-api-key', 'x-goog-api-key', 'raw'].includes(body.authStyle) ? body.authStyle : 'auto';
        const effectiveHeaders = body.customHeaders !== undefined ? String(body.customHeaders || '') : String(existingAcc?.credentials?.customHeaders || '');
        const virtualAcc = {
            id: '__detect_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            channelId: 'custom-api',
            name: '预检端点',
            enabled: true,
            proxyMode,
            proxyId,
            maxConcurrency: 2,
            priority: 100,
            credentials: {
                baseUrl,
                apiKey: keys.join('\n'),
                upstreamProtocol: reqProto,
                authStyle: reqAuth,
                customHeaders: effectiveHeaders,
                supportedModels: String(body.supportedModels ?? existingAcc?.credentials?.supportedModels ?? ''),
                balanceEndpoint: String(body.balanceEndpoint ?? existingAcc?.credentials?.balanceEndpoint ?? ''),
            },
        };
        const t0 = Date.now();
        try {
            const probeRes = await pod.executeActivity('probe_balance', virtualAcc, {});
            const latencyMs = probeRes.data?.latencyMs || Math.max(1, Date.now() - t0);
            const allModels = Array.isArray(probeRes.data?.allModels) && probeRes.data.allModels.length > 0
                ? probeRes.data.allModels
                : (Array.isArray(probeRes.data?.sampleModels) ? probeRes.data.sampleModels : []);
            const sampleModels = allModels.slice(0, 20);
            const probedAuth = probeRes.data?.detectedAuthStyle || reqAuth;
            let detectedProtocol = reqProto;
            if (/\/messages\b/i.test(baseUrl) || /anthropic\.com/i.test(baseUrl)) {
                detectedProtocol = 'anthropic-messages';
            } else if (/\/responses\b/i.test(baseUrl)) {
                detectedProtocol = 'openai-responses';
            } else if (probedAuth === 'x-api-key' && allModels.length > 0 && allModels.every((m) => /claude/i.test(m))) {
                detectedProtocol = 'anthropic-messages';
            }
            const resolvedUrls = {
                chat: buildCustomApiUrl(baseUrl, detectedProtocol, allModels[0] || 'gemini-2.5-flash', false),
                models: buildCustomApiUrl(detectedProtocol === 'google-gemini' && !/\/v\d/i.test(baseUrl) ? `${baseUrl.replace(/\/+$/, '')}/v1beta` : baseUrl, 'models'),
            };
            return {
                ok: Boolean(probeRes.success),
                latencyMs,
                modelsCount: Number(probeRes.data?.modelsCount ?? allModels.length ?? 0),
                modelsStatus: probeRes.data?.modelsStatus ?? null,
                sampleModels,
                models: allModels,
                detectedProtocol,
                detectedAuthStyle: detectedProtocol === 'anthropic-messages' && /anthropic\.com/i.test(baseUrl) ? 'x-api-key' : probedAuth,
                resolvedUrls,
                balance: probeRes.quotaUpdate ? {
                    remain: probeRes.quotaUpdate.remainCredits ?? probeRes.quotaUpdate.remain,
                    total: probeRes.quotaUpdate.total ?? null,
                    unit: probeRes.quotaUpdate.packages?.[0]?.unit || '',
                } : null,
                message: probeRes.message,
            };
        } catch (err) {
            return {
                ok: false,
                latencyMs: Math.max(1, Date.now() - t0),
                modelsCount: 0,
                sampleModels: [],
                models: [],
                detectedProtocol: reqProto,
                detectedAuthStyle: reqAuth,
                resolvedUrls: null,
                balance: null,
                message: err?.message || String(err),
            };
        } finally {
            deps.transport.agentFactory.evictAccount(virtualAcc.id);
            clearCustomApiKeyCooldowns(virtualAcc.id, true);
        }
    });

    app.post('/api/channels/custom-api/accounts/:accountId/probe-keys', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        const keys = parseCustomApiKeys(acc.credentials?.apiKey || acc.credentials?.accessToken);
        if (keys.length === 0) {
            return reply.code(400).send({ error: '该端点尚未配置任何 API Key' });
        }
        const rawProto = String(acc.credentials?.upstreamProtocol || 'openai-chat').trim();
        const upstreamProto = rawProto === 'anthropic-messages' || rawProto === 'openai-responses' || rawProto === 'google-gemini' ? rawProto : 'openai-chat';
        const baseRaw = String(acc.credentials?.baseUrl || acc.credentials?.endpoint || '').trim();
        const modelsUrl = buildCustomApiUrl(upstreamProto === 'google-gemini' && !/\/v\d/i.test(baseRaw) ? `${baseRaw.replace(/\/+$/, '')}/v1beta` : baseRaw, 'models');
        const proxyMap = new Map((deps.proxyRepo?.listAll?.() || []).map((p) => [p.id, p]));
        const results = new Array(keys.length);
        let cursor = 0;
        const worker = async () => {
            while (cursor < keys.length) {
                const idx = cursor++;
                const rawKey = keys[idx];
                const effAcc = resolveCustomApiTransportAccount(acc, rawKey);
                const effPx = effAcc.proxyMode === 'bound' && effAcc.proxyId ? proxyMap.get(effAcc.proxyId) : null;
                const proxyLabel = effAcc.proxyMode === 'bound' ? (effPx ? `${effPx.label} (${effPx.protocol})` : 'missing-proxy') : 'direct';
                const t0 = Date.now();
                try {
                    const authStyle = String(acc.credentials?.authStyle || 'auto').trim().toLowerCase();
                    let headers = buildCustomApiHeaders(acc, upstreamProto, undefined, rawKey);
                    let res = await deps.transport.requestJson(effAcc, {
                        method: 'GET',
                        url: modelsUrl,
                        headers,
                        timeoutMs: 12_000,
                    });
                    if ((res.status === 401 || res.status === 403) && authStyle === 'auto' && upstreamProto === 'anthropic-messages' && rawKey) {
                        const bearerHeaders = buildCustomApiHeaders({ ...acc, credentials: { ...(acc.credentials || {}), authStyle: 'bearer' } }, 'openai-chat', undefined, rawKey);
                        const retryRes = await deps.transport.requestJson(effAcc, {
                            method: 'GET',
                            url: modelsUrl,
                            headers: bearerHeaders,
                            timeoutMs: 12_000,
                        });
                        if (retryRes.status !== 401 && retryRes.status !== 403) {
                            res = retryRes;
                        }
                    }
                    const lat = Math.max(1, Date.now() - t0);
                    const modelsEndpointUnsupported = res.status === 404 || res.status === 405;
                    const ok = (res.status >= 200 && res.status < 300) || modelsEndpointUnsupported;
                    const errText = ok ? '' : String(res.data?.error?.message || res.data?.message || `HTTP ${res.status}`).slice(0, 140);
                    if (ok) {
                        recordCustomApiKeyResult(acc, rawKey, { ok: true, latencyMs: lat, statusCode: res.status, countUsage: false });
                    } else if (res.status === 401 || res.status === 403 || res.status === 402 || res.status === 429) {
                        markCustomApiKeyFailed(acc, rawKey, res.status === 429 ? 60_000 : 300_000, errText, res.status);
                    } else {
                        recordCustomApiKeyResult(acc, rawKey, { ok: false, latencyMs: lat, statusCode: res.status, errorMsg: errText, countUsage: false });
                    }
                    results[idx] = { index: idx, ok, statusCode: res.status, latencyMs: lat, proxyLabel, modelsEndpointUnsupported, error: errText || null };
                } catch (err) {
                    const lat = Math.max(1, Date.now() - t0);
                    const msg = String(err?.message || err).slice(0, 140);
                    if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                        markCustomApiKeyFailed(acc, rawKey, 90_000, msg, 502);
                    } else {
                        recordCustomApiKeyResult(acc, rawKey, { ok: false, latencyMs: lat, statusCode: 502, errorMsg: msg, countUsage: false });
                    }
                    results[idx] = { index: idx, ok: false, statusCode: 502, latencyMs: lat, proxyLabel, error: msg };
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, keys.length) }, () => worker()));
        const keyStatuses = getCustomApiKeyPoolStatus(acc, proxyMap);
        const healthyKeys = keyStatuses.filter((k) => k.healthy).length;
        return {
            ok: healthyKeys > 0,
            accountId,
            accountName: acc.name,
            totalKeys: keys.length,
            healthyKeys,
            invalidKeys: results.filter((r) => r && (r.statusCode === 401 || r.statusCode === 403)).length,
            results,
            keyStatuses,
        };
    });

    app.post('/api/channels/custom-api/accounts/:accountId/keys', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        const body = req.body || {};
        const action = String(body.action || '').trim();
        const curKeys = parseCustomApiKeys(acc.credentials?.apiKey || acc.credentials?.accessToken || '');
        const allProxies = deps.proxyRepo?.listAll?.() || [];
        const proxyMap = new Map(allProxies.map((p) => [p.id, p]));
        const findProxyBySpec = (spec) => {
            const s = String(spec || '').trim();
            if (!s) return null;
            if (proxyMap.has(s)) return proxyMap.get(s);
            const low = s.toLowerCase();
            return allProxies.find((p) => String(p.label || '').trim().toLowerCase() === low) ||
                allProxies.find((p) => String(p.label || '').trim().toLowerCase().includes(low)) ||
                null;
        };

        if (action === 'append') {
            const parsedEntries = parseCustomApiStructuredKeys(body.apiKeysText || body.apiKey || '');
            if (parsedEntries.length === 0)
                return reply.code(400).send({ error: '请输入至少 1 把要追加的 API Key' });
            const curSet = new Set(curKeys);
            const nextProfiles = { ...getCustomApiKeyProfiles(acc) };
            const added = [];
            for (const entry of parsedEntries) {
                let pMode = 'inherit';
                let pId = null;
                if (entry.proxySpec) {
                    const lowSpec = entry.proxySpec.toLowerCase();
                    if (lowSpec === 'direct' || lowSpec === '直连' || lowSpec === '强制直连') {
                        pMode = 'direct';
                    } else if (lowSpec === 'inherit' || lowSpec === '继承') {
                        pMode = 'inherit';
                    } else {
                        const hitPx = findProxyBySpec(entry.proxySpec);
                        if (!hitPx) {
                            return reply.code(400).send({ error: `找不到指定的代理节点「${entry.proxySpec}」（Fail-Closed 拒绝静默回退直连）` });
                        }
                        pMode = 'bound';
                        pId = hitPx.id;
                    }
                }
                const fp = hashCustomApiKey(entry.key);
                if (!curSet.has(entry.key)) {
                    curSet.add(entry.key);
                    added.push(entry.key);
                }
                if (entry.label || entry.proxySpec || entry.weight != null || entry.dailyReqLimit != null) {
                    const prev = nextProfiles[fp] || normalizeKeyProfile(null);
                    nextProfiles[fp] = normalizeKeyProfile({
                        ...prev,
                        ...(entry.label ? { label: entry.label } : {}),
                        ...(entry.proxySpec ? { proxyMode: pMode, proxyId: pId } : {}),
                        ...(entry.weight != null ? { weight: entry.weight } : {}),
                        ...(entry.dailyReqLimit != null ? { dailyReqLimit: entry.dailyReqLimit } : {}),
                    });
                }
            }
            const nextKeys = [...curKeys, ...added];
            const updated = deps.accountRepo.update('custom-api', accountId, {
                credentials: { ...(acc.credentials || {}), apiKey: nextKeys.join('\n'), _keyProfiles: nextProfiles },
            }) || acc;
            deps.transport.agentFactory.evictAccount(accountId);
            return {
                ok: true,
                action,
                addedCount: added.length,
                duplicateCount: parsedEntries.length - added.length,
                totalKeys: nextKeys.length,
                account: deps.accountRepo.toPublicAccount(updated),
                keyStatuses: getCustomApiKeyPoolStatus(updated, proxyMap),
            };
        }

        if (action === 'update-profile') {
            const statuses = getCustomApiKeyPoolStatus(acc, proxyMap);
            const targetFp = typeof body.fingerprint === 'string' ? body.fingerprint.trim().toLowerCase() : '';
            const targetIdx = Number.isInteger(Number(body.index)) && body.index !== '' && body.index != null ? Number(body.index) : -1;
            const hit = statuses.find((s) => (targetFp && s.fingerprint === targetFp) || (targetIdx >= 0 && s.index === targetIdx));
            if (!hit)
                return reply.code(404).send({ error: '未找到要配置的目标密钥' });
            const nextProfiles = { ...getCustomApiKeyProfiles(acc) };
            const prev = nextProfiles[hit.fingerprint] || normalizeKeyProfile(null);
            const nextMode = body.proxyMode !== undefined ? String(body.proxyMode).trim() : prev.proxyMode;
            if (!['inherit', 'direct', 'bound'].includes(nextMode)) {
                return reply.code(400).send({ error: `无效的单 Key 代理模式: ${nextMode}` });
            }
            const nextProxyId = nextMode === 'bound'
                ? (body.proxyId !== undefined ? (body.proxyId ? String(body.proxyId).trim() : null) : prev.proxyId)
                : null;
            if (nextMode === 'bound' && (!nextProxyId || !proxyMap.has(nextProxyId))) {
                return reply.code(400).send({ error: '该密钥已设为独立强绑代理模式，但所选代理节点不存在（Fail-Closed 已拦截）' });
            }
            nextProfiles[hit.fingerprint] = normalizeKeyProfile({
                label: body.label !== undefined ? body.label : prev.label,
                enabled: body.enabled !== undefined ? Boolean(body.enabled) : prev.enabled,
                proxyMode: nextMode,
                proxyId: nextProxyId,
                weight: body.weight !== undefined ? body.weight : prev.weight,
                dailyReqLimit: body.dailyReqLimit !== undefined ? body.dailyReqLimit : prev.dailyReqLimit,
            });
            const updated = deps.accountRepo.update('custom-api', accountId, {
                credentials: { ...(acc.credentials || {}), _keyProfiles: nextProfiles },
            }) || acc;
            deps.transport.agentFactory.evictAccount(accountId);
            return {
                ok: true,
                action,
                fingerprint: hit.fingerprint,
                account: deps.accountRepo.toPublicAccount(updated),
                keyStatuses: getCustomApiKeyPoolStatus(updated, proxyMap),
            };
        }

        if (action === 'auto-assign-proxies') {
            const mode = ['round-robin', 'only-unassigned', 'clear-all'].includes(body.mode) ? body.mode : 'round-robin';
            const nextProfiles = { ...getCustomApiKeyProfiles(acc) };
            let assignedCount = 0;
            if (mode === 'clear-all') {
                for (const rawKey of curKeys) {
                    const fp = hashCustomApiKey(rawKey);
                    const prev = nextProfiles[fp] || normalizeKeyProfile(null);
                    nextProfiles[fp] = normalizeKeyProfile({ ...prev, proxyMode: 'inherit', proxyId: null });
                    assignedCount++;
                }
            } else {
                const reqIds = Array.isArray(body.proxyIds) && body.proxyIds.length > 0
                    ? body.proxyIds.map(String).filter((id) => proxyMap.has(id))
                    : allProxies
                        .filter((p) => (body.onlyOnline !== false ? p.probeOk !== false : true))
                        .map((p) => p.id);
                if (reqIds.length === 0) {
                    return reply.code(400).send({ error: '全局代理池中暂无可用的在线代理节点，请先在「代理池」添加或测活节点' });
                }
                let pCursor = 0;
                for (const rawKey of curKeys) {
                    const fp = hashCustomApiKey(rawKey);
                    const prev = nextProfiles[fp] || normalizeKeyProfile(null);
                    if (mode === 'only-unassigned' && prev.proxyMode !== 'inherit') continue;
                    const chosenProxyId = reqIds[pCursor % reqIds.length];
                    pCursor++;
                    nextProfiles[fp] = normalizeKeyProfile({ ...prev, proxyMode: 'bound', proxyId: chosenProxyId });
                    assignedCount++;
                }
            }
            const updated = deps.accountRepo.update('custom-api', accountId, {
                credentials: { ...(acc.credentials || {}), _keyProfiles: nextProfiles },
            }) || acc;
            deps.transport.agentFactory.evictAccount(accountId);
            return {
                ok: true,
                action,
                mode,
                assignedCount,
                account: deps.accountRepo.toPublicAccount(updated),
                keyStatuses: getCustomApiKeyPoolStatus(updated, proxyMap),
            };
        }

        if (action === 'remove') {
            const statuses = getCustomApiKeyPoolStatus(acc, proxyMap);
            const targetFp = typeof body.fingerprint === 'string' ? body.fingerprint.trim().toLowerCase() : '';
            const targetIdx = Number.isInteger(Number(body.index)) && body.index !== '' && body.index != null ? Number(body.index) : -1;
            const hit = statuses.find((s) => (targetFp && s.fingerprint === targetFp) || (targetIdx >= 0 && s.index === targetIdx));
            if (!hit)
                return reply.code(404).send({ error: '未找到要移除的目标密钥' });
            if (curKeys.length <= 1)
                return reply.code(400).send({ error: '至少需要保留 1 把密钥；如需废弃该端点请直接停用或删除端点' });
            const remaining = curKeys.filter((_, idx) => idx !== hit.index);
            const nextProfiles = { ...getCustomApiKeyProfiles(acc) };
            delete nextProfiles[hit.fingerprint];
            const updated = deps.accountRepo.update('custom-api', accountId, {
                credentials: { ...(acc.credentials || {}), apiKey: remaining.join('\n'), _keyProfiles: nextProfiles },
            }) || acc;
            clearSingleCustomApiKeyCooldown(accountId, hit.fingerprint);
            deps.transport.agentFactory.evictAccount(accountId);
            return {
                ok: true,
                action,
                removedCount: 1,
                remainingKeys: remaining.length,
                account: deps.accountRepo.toPublicAccount(updated),
                keyStatuses: getCustomApiKeyPoolStatus(updated, proxyMap),
            };
        }

        if (action === 'clear-cooldown') {
            const targetFp = typeof body.fingerprint === 'string' ? body.fingerprint.trim().toLowerCase() : '';
            const targetIdx = Number.isInteger(Number(body.index)) && body.index !== '' && body.index != null ? Number(body.index) : -1;
            if (targetFp) {
                clearSingleCustomApiKeyCooldown(accountId, targetFp);
            } else if (targetIdx >= 0) {
                clearSingleCustomApiKeyCooldown(acc, targetIdx);
            } else {
                clearCustomApiKeyCooldowns(accountId);
            }
            return { ok: true, action, keyStatuses: getCustomApiKeyPoolStatus(acc, proxyMap) };
        }

        if (action === 'probe-one') {
            const statuses = getCustomApiKeyPoolStatus(acc, proxyMap);
            const targetFp = typeof body.fingerprint === 'string' ? body.fingerprint.trim().toLowerCase() : '';
            const targetIdx = Number.isInteger(Number(body.index)) && body.index !== '' && body.index != null ? Number(body.index) : -1;
            const hit = statuses.find((s) => (targetFp && s.fingerprint === targetFp) || (targetIdx >= 0 && s.index === targetIdx));
            if (!hit || !curKeys[hit.index])
                return reply.code(404).send({ error: '未找到要探测的目标密钥' });
            const rawKey = curKeys[hit.index];
            const effAcc = resolveCustomApiTransportAccount(acc, rawKey);
            const effPx = effAcc.proxyMode === 'bound' && effAcc.proxyId ? proxyMap.get(effAcc.proxyId) : null;
            const proxyLabel = effAcc.proxyMode === 'bound' ? (effPx ? `${effPx.label} (${effPx.protocol})` : 'missing-proxy') : 'direct';
            const rawProto = String(acc.credentials?.upstreamProtocol || 'openai-chat').trim();
            const upstreamProto = rawProto === 'anthropic-messages' || rawProto === 'openai-responses' || rawProto === 'google-gemini' ? rawProto : 'openai-chat';
            const authStyle = String(acc.credentials?.authStyle || 'auto').trim().toLowerCase();
            const baseRaw = String(acc.credentials?.baseUrl || acc.credentials?.endpoint || '').trim();
            const modelsUrl = buildCustomApiUrl(upstreamProto === 'google-gemini' && !/\/v\d/i.test(baseRaw) ? `${baseRaw.replace(/\/+$/, '')}/v1beta` : baseRaw, 'models');
            const t0 = Date.now();
            try {
                let res = await deps.transport.requestJson(effAcc, {
                    method: 'GET',
                    url: modelsUrl,
                    headers: buildCustomApiHeaders(acc, upstreamProto, undefined, rawKey),
                    timeoutMs: 12_000,
                });
                if ((res.status === 401 || res.status === 403) && authStyle === 'auto' && upstreamProto === 'anthropic-messages' && rawKey) {
                    const retryRes = await deps.transport.requestJson(effAcc, {
                        method: 'GET',
                        url: modelsUrl,
                        headers: buildCustomApiHeaders({ ...acc, credentials: { ...(acc.credentials || {}), authStyle: 'bearer' } }, 'openai-chat', undefined, rawKey),
                        timeoutMs: 12_000,
                    });
                    if (retryRes.status !== 401 && retryRes.status !== 403) res = retryRes;
                }
                const lat = Math.max(1, Date.now() - t0);
                const modelsEndpointUnsupported = res.status === 404 || res.status === 405;
                const ok = (res.status >= 200 && res.status < 300) || modelsEndpointUnsupported;
                const errText = ok ? '' : String(res.data?.error?.message || res.data?.message || `HTTP ${res.status}`).slice(0, 140);
                if (ok) {
                    recordCustomApiKeyResult(acc, rawKey, { ok: true, latencyMs: lat, statusCode: res.status, countUsage: false });
                } else if (res.status === 401 || res.status === 403 || res.status === 402 || res.status === 429) {
                    markCustomApiKeyFailed(acc, rawKey, res.status === 429 ? 60_000 : 300_000, errText, res.status);
                } else {
                    recordCustomApiKeyResult(acc, rawKey, { ok: false, latencyMs: lat, statusCode: res.status, errorMsg: errText, countUsage: false });
                }
                return { ok, action, index: hit.index, statusCode: res.status, latencyMs: lat, proxyLabel, modelsEndpointUnsupported, error: errText || null, keyStatuses: getCustomApiKeyPoolStatus(acc, proxyMap) };
            } catch (err) {
                const lat = Math.max(1, Date.now() - t0);
                const msg = String(err?.message || err).slice(0, 140);
                if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    markCustomApiKeyFailed(acc, rawKey, 90_000, msg, 502);
                } else {
                    recordCustomApiKeyResult(acc, rawKey, { ok: false, latencyMs: lat, statusCode: 502, errorMsg: msg, countUsage: false });
                }
                return { ok: false, action, index: hit.index, statusCode: 502, latencyMs: lat, proxyLabel, error: msg, keyStatuses: getCustomApiKeyPoolStatus(acc, proxyMap) };
            }
        }
        return reply.code(400).send({ error: `不支持的密钥池操作: ${action || '(空)'}` });
    });

    app.get('/api/channels/custom-api/export', async (req) => {
        const includeSecrets = String(req.query?.includeSecrets || '') === '1' || String(req.query?.includeSecrets || '').toLowerCase() === 'true';
        const allProxies = deps.proxyRepo?.listAll?.() || [];
        const proxyMap = new Map(allProxies.map((p) => [p.id, p]));
        const list = deps.accountRepo.listByChannel('custom-api');
        const endpoints = list.map((acc) => {
            const pub = deps.accountRepo.toPublicAccount(acc);
            const rawKeys = parseCustomApiKeys(acc.credentials?.apiKey || acc.credentials?.accessToken || '');
            const profiles = getCustomApiKeyProfiles(acc);
            const keys = rawKeys.map((k) => {
                const fp = hashCustomApiKey(k);
                const p = profiles[fp] || normalizeKeyProfile(null);
                const pObj = p.proxyMode === 'bound' && p.proxyId ? proxyMap.get(p.proxyId) : null;
                return {
                    key: includeSecrets ? k : (k.length <= 8 ? '***' : `${k.slice(0, 4)}***${k.slice(-4)}`),
                    label: p.label,
                    enabled: p.enabled,
                    proxyMode: p.proxyMode,
                    proxyId: p.proxyId,
                    proxyLabel: pObj ? pObj.label : '',
                    weight: p.weight,
                    dailyReqLimit: p.dailyReqLimit,
                };
            });
            const epPx = acc.proxyMode === 'bound' && acc.proxyId ? proxyMap.get(acc.proxyId) : null;
            return {
                name: acc.name,
                enabled: acc.enabled,
                priority: acc.priority,
                maxConcurrency: acc.maxConcurrency,
                proxyMode: acc.proxyMode,
                proxyId: acc.proxyId,
                proxyLabel: epPx ? epPx.label : '',
                baseUrl: String(acc.credentials?.baseUrl || ''),
                upstreamProtocol: String(acc.credentials?.upstreamProtocol || 'openai-chat'),
                authStyle: String(acc.credentials?.authStyle || 'auto'),
                keyStrategy: String(acc.credentials?.keyStrategy || 'round-robin'),
                supportedModels: String(acc.credentials?.supportedModels || ''),
                modelMapping: String(acc.credentials?.modelMapping || ''),
                customHeaders: includeSecrets ? String(acc.credentials?.customHeaders || '') : String(pub.credentialsSummary?.customHeaders || ''),
                weight: String(acc.credentials?.weight || '10'),
                balanceEndpoint: String(acc.credentials?.balanceEndpoint || ''),
                timeoutMs: String(acc.credentials?.timeoutMs || ''),
                extraBodyJson: String(acc.credentials?.extraBodyJson || ''),
                extraBodyMode: String(acc.credentials?.extraBodyMode || 'default'),
                stripFields: String(acc.credentials?.stripFields || ''),
                keys,
            };
        });
        return {
            format: 'cph-custom-api-bundle-v2',
            exportedAt: new Date().toISOString(),
            includesSecrets: includeSecrets,
            count: endpoints.length,
            endpoints,
        };
    });

    app.post('/api/channels/custom-api/import-json', async (req, reply) => {
        const body = req.body || {};
        const items = Array.isArray(body.endpoints) ? body.endpoints : Array.isArray(body) ? body : [];
        if (items.length === 0) {
            return reply.code(400).send({ error: '导入 JSON 中未包含有效的 endpoints 数组' });
        }
        const allProxies = deps.proxyRepo?.listAll?.() || [];
        const proxyMap = new Map(allProxies.map((p) => [p.id, p]));
        const matchProxy = (id, label) => {
            if (id && proxyMap.has(id)) return proxyMap.get(id);
            if (label) {
                const low = String(label).trim().toLowerCase();
                return allProxies.find((p) => String(p.label || '').trim().toLowerCase() === low) || null;
            }
            return null;
        };
        const created = [];
        const errors = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i] || {};
            const baseUrl = String(it.baseUrl || '').trim();
            if (!baseUrl) { errors.push(`第 ${i + 1} 项缺少 baseUrl`); continue; }
            const rawKeyList = Array.isArray(it.keys)
                ? it.keys.map((k) => (typeof k === 'string' ? { key: k } : k)).filter((k) => k && String(k.key || '').trim() && !String(k.key).includes('***'))
                : parseCustomApiKeys(it.apiKey || '').map((k) => ({ key: k }));
            if (rawKeyList.length === 0) { errors.push(`[${it.name || i + 1}] 缺少有效未脱敏的 API Key（请导出含密钥版本或补充 Key）`); continue; }
            let epProxyMode = 'direct';
            let epProxyId = null;
            if (it.proxyMode === 'bound') {
                const hitPx = matchProxy(it.proxyId, it.proxyLabel);
                if (hitPx) { epProxyMode = 'bound'; epProxyId = hitPx.id; }
            }
            const keyProfiles = {};
            const uniqKeys = [];
            const seen = new Set();
            for (const ke of rawKeyList) {
                const kStr = String(ke.key).trim();
                if (!kStr || seen.has(kStr)) continue;
                seen.add(kStr);
                uniqKeys.push(kStr);
                const fp = hashCustomApiKey(kStr);
                let kpMode = ke.proxyMode === 'direct' ? 'direct' : ke.proxyMode === 'bound' ? 'bound' : 'inherit';
                let kpId = null;
                if (kpMode === 'bound') {
                    const hitKpx = matchProxy(ke.proxyId, ke.proxyLabel);
                    if (hitKpx) kpId = hitKpx.id;
                    else kpMode = 'inherit';
                }
                keyProfiles[fp] = normalizeKeyProfile({
                    label: ke.label || '',
                    enabled: ke.enabled !== false,
                    proxyMode: kpMode,
                    proxyId: kpId,
                    weight: ke.weight ?? 10,
                    dailyReqLimit: ke.dailyReqLimit ?? null,
                });
            }
            const acc = deps.accountRepo.create('custom-api', {
                name: String(it.name || `导入端点-${i + 1}`).trim(),
                enabled: it.enabled !== false,
                proxyMode: epProxyMode,
                proxyId: epProxyId,
                maxConcurrency: Math.max(1, Number(it.maxConcurrency ?? 10)),
                priority: Number(it.priority ?? 100),
                credentials: {
                    baseUrl,
                    apiKey: uniqKeys.join('\n'),
                    _keyProfiles: keyProfiles,
                    upstreamProtocol: ['openai-chat', 'anthropic-messages', 'openai-responses', 'google-gemini'].includes(it.upstreamProtocol) ? it.upstreamProtocol : 'openai-chat',
                    authStyle: ['auto', 'bearer', 'x-api-key', 'x-goog-api-key', 'raw'].includes(it.authStyle) ? it.authStyle : 'auto',
                    keyStrategy: ['round-robin', 'weighted-rr', 'least-latency', 'priority', 'random'].includes(it.keyStrategy) ? it.keyStrategy : 'round-robin',
                    supportedModels: String(it.supportedModels || ''),
                    modelMapping: String(it.modelMapping || ''),
                    customHeaders: String(it.customHeaders || ''),
                    weight: String(it.weight || '10'),
                    balanceEndpoint: String(it.balanceEndpoint || ''),
                    timeoutMs: String(it.timeoutMs || ''),
                    extraBodyJson: String(it.extraBodyJson || ''),
                    extraBodyMode: it.extraBodyMode === 'override' ? 'override' : 'default',
                    stripFields: String(it.stripFields || ''),
                },
            });
            const fp = ensureAccountFingerprint(acc);
            const updated = deps.accountRepo.update('custom-api', acc.id, { fingerprint: fp }) || acc;
            materializeCustomApiSeedModels(updated);
            created.push(deps.accountRepo.toPublicAccount(updated));
        }
        return { ok: created.length > 0, importedCount: created.length, errorCount: errors.length, errors, accounts: created };
    });

    app.post('/api/channels/custom-api/accounts/:accountId/clone', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        const body = req.body || {};
        const cloneName = String(body.name || `${acc.name} (副本)`).trim();
        const clonedCreds = { ...(acc.credentials || {}) };
        const created = deps.accountRepo.create('custom-api', {
            name: cloneName,
            enabled: body.enabled !== undefined ? Boolean(body.enabled) : acc.enabled,
            proxyMode: acc.proxyMode,
            proxyId: acc.proxyId,
            maxConcurrency: acc.maxConcurrency,
            priority: acc.priority,
            credentials: clonedCreds,
            fingerprint: {},
        });
        const fp = ensureAccountFingerprint(created);
        const updated = deps.accountRepo.update('custom-api', created.id, { fingerprint: fp }) || created;
        materializeCustomApiSeedModels(updated);
        return { ok: true, account: deps.accountRepo.toPublicAccount(updated) };
    });

    app.post('/api/channels/custom-api/accounts/:accountId/prune-dead-keys', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        const keys = parseCustomApiKeys(acc.credentials?.apiKey || acc.credentials?.accessToken);
        const statuses = getCustomApiKeyPoolStatus(acc);
        const body = req.body || {};
        const reqFps = Array.isArray(body.fingerprints) && body.fingerprints.length > 0
            ? new Set(body.fingerprints.map(String))
            : null;
        const removeIdxSet = new Set();
        for (const st of statuses) {
            if (reqFps) {
                if (reqFps.has(st.fingerprint)) removeIdxSet.add(st.index);
            } else if (st.lastStatus === 401 || st.lastStatus === 403 || (st.failCount > 0 && st.successCount === 0 && st.inCooldown)) {
                removeIdxSet.add(st.index);
            }
        }
        if (removeIdxSet.size === 0) {
            return { ok: true, removedCount: 0, remainingKeys: keys.length, keyStatuses: statuses, message: '暂无已确认失效的密钥可清理' };
        }
        const remaining = keys.filter((_, idx) => !removeIdxSet.has(idx));
        if (remaining.length === 0) {
            return reply.code(400).send({ error: '所有密钥均已失效，为防止端点变空，建议直接替换新 Key 或删除/停用该端点' });
        }
        const updated = deps.accountRepo.update('custom-api', accountId, {
            credentials: { ...(acc.credentials || {}), apiKey: remaining.join('\n') },
        }) || acc;
        clearCustomApiKeyCooldowns(accountId);
        return {
            ok: true,
            removedCount: removeIdxSet.size,
            remainingKeys: remaining.length,
            account: deps.accountRepo.toPublicAccount(updated),
            keyStatuses: getCustomApiKeyPoolStatus(updated),
        };
    });

    app.post('/api/channels/custom-api/accounts/:accountId/test-chat', async (req, reply) => {
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById('custom-api', accountId);
        if (!acc)
            return reply.code(404).send({ error: '自定义 API 端点不存在' });
        const body = req.body || {};
        const pod = deps.registry['custom-api'];
        const seedModels = extractCustomApiSeedModels(acc);
        const discovered = Array.isArray(acc.credentials?._discoveredModels) ? acc.credentials._discoveredModels : [];
        const chosenModel = String(body.model || '').trim() ||
            seedModels[0]?.modelId ||
            discovered[0] ||
            deps.modelRepo.listByChannel('custom-api').find((m) => m.enabled)?.modelId ||
            'gpt-4o-mini';
        const promptText = String(body.prompt || 'Reply with OK in one word.').trim();
        const maxTok = Math.min(4096, Math.max(8, Math.round(Number(body.maxTokens ?? body.max_tokens ?? 128) || 128)));
        const testProtocol = body.protocol === 'anthropic' || body.protocol === 'responses' ? body.protocol : 'openai';
        const specificKeyIndex = body.keyIndex != null && String(body.keyIndex).trim() !== '' && Number.isInteger(Number(body.keyIndex))
            ? Number(body.keyIndex)
            : null;
        const t0 = Date.now();
        if (specificKeyIndex !== null) {
            try {
                const prep = await pod.prepareChatRequest(acc, {
                    model: chosenModel,
                    upstreamModel: chosenModel,
                    protocol: testProtocol,
                    stream: false,
                    keyIndex: specificKeyIndex,
                    body: { model: chosenModel, messages: [{ role: 'user', content: promptText }], max_tokens: maxTok, stream: false },
                });
                const effAcc = prep.transportAccount || acc;
                const effPx = effAcc.proxyMode === 'bound' && effAcc.proxyId ? deps.proxyRepo.getById(effAcc.proxyId) : null;
                const testProxyLabel = effAcc.proxyMode === 'bound' ? (effPx ? `${effPx.label} (${effPx.protocol})` : 'missing-proxy') : 'direct';
                const upRes = await deps.transport.requestJson(effAcc, {
                    method: prep.method,
                    url: prep.url,
                    headers: prep.headers,
                    body: prep.body,
                    timeoutMs: prep.timeoutMsOverride || 30_000,
                });
                const latencyMs = Math.max(1, Date.now() - t0);
                const ok = upRes.status >= 200 && upRes.status < 300;
                const d = upRes.data && typeof upRes.data === 'object' ? upRes.data : {};
                let replyText = '';
                if (ok) {
                    const anthText = Array.isArray(d.content)
                        ? (d.content.find((b) => b?.type === 'text' && typeof b.text === 'string')?.text ?? d.content[0]?.text)
                        : undefined;
                    const respText = Array.isArray(d.output)
                        ? d.output.find((o) => o?.type === 'message')?.content?.find?.((c) => typeof c?.text === 'string')?.text
                        : undefined;
                    const gemText = Array.isArray(d.candidates)
                        ? d.candidates[0]?.content?.parts?.find?.((p) => typeof p?.text === 'string')?.text
                        : undefined;
                    replyText = String(d.choices?.[0]?.message?.content ?? anthText ?? d.output_text ?? respText ?? gemText ?? upRes.rawText ?? '');
                } else {
                    replyText = String(d.error?.message || d.error || d.message || upRes.rawText || `HTTP ${upRes.status}`);
                }
                recordCustomApiKeyResult(acc, prep.selectedKey ?? specificKeyIndex, { ok, latencyMs, statusCode: upRes.status, errorMsg: ok ? '' : replyText, countUsage: false });
                return {
                    ok,
                    accountId,
                    accountName: acc.name,
                    model: chosenModel,
                    mappedModel: resolveCustomApiMappedModel(acc, chosenModel),
                    resolvedUrl: prep.url,
                    proxyLabel: testProxyLabel,
                    keyLabel: prep.selectedKeyLabel || '',
                    protocol: testProtocol,
                    upstreamProtocol: prep.upstreamProtocol,
                    keyIndex: prep.selectedKeyIndex,
                    statusCode: upRes.status,
                    latencyMs,
                    usage: d.usage || null,
                    replyPreview: replyText.slice(0, 200),
                    fullReply: replyText.slice(0, 2000),
                };
            } catch (err) {
                const latencyMs = Math.max(1, Date.now() - t0);
                recordCustomApiKeyResult(acc, specificKeyIndex, { ok: false, latencyMs, statusCode: 502, errorMsg: String(err?.message || err) });
                return {
                    ok: false,
                    accountId,
                    accountName: acc.name,
                    model: chosenModel,
                    protocol: testProtocol,
                    keyIndex: specificKeyIndex,
                    statusCode: 502,
                    latencyMs,
                    usage: null,
                    replyPreview: String(err?.message || err).slice(0, 200),
                    fullReply: String(err?.message || err).slice(0, 1000),
                };
            }
        }
        const headers = { 'content-type': 'application/json' };
        if (req.headers.authorization) headers.authorization = String(req.headers.authorization);
        if (req.headers.cookie) headers.cookie = String(req.headers.cookie);
        const injectRes = await app.inject({
            method: 'POST',
            url: '/api/test-model',
            headers,
            payload: {
                channelId: 'custom-api',
                accountId,
                model: chosenModel,
                protocol: testProtocol,
                stream: false,
                max_tokens: maxTok,
                messages: [{ role: 'user', content: promptText }],
            },
        });
        const latencyMs = Math.max(1, Date.now() - t0);
        let parsed = null;
        try { parsed = JSON.parse(injectRes.body); } catch { parsed = injectRes.body; }
        const ok = injectRes.statusCode >= 200 && injectRes.statusCode < 300;
        let replyText = '';
        if (ok && parsed && typeof parsed === 'object') {
            replyText = String(parsed.choices?.[0]?.message?.content ?? parsed.content?.[0]?.text ?? parsed.output_text ?? '');
        }
        else if (parsed && typeof parsed === 'object') {
            replyText = String(parsed.error?.message || parsed.error || parsed.message || injectRes.body).slice(0, 800);
        } else if (typeof parsed === 'string') {
            replyText = parsed.slice(0, 800);
        }
        const rawProtoPreview = String(acc.credentials?.upstreamProtocol || 'openai-chat').trim();
        const upProtoPreview = rawProtoPreview === 'anthropic-messages' || rawProtoPreview === 'openai-responses' || rawProtoPreview === 'google-gemini' ? rawProtoPreview : 'openai-chat';
        const mappedPrev = resolveCustomApiMappedModel(acc, chosenModel);
        let resolvedUrlPreview = '';
        try { resolvedUrlPreview = buildCustomApiUrl(acc.credentials?.baseUrl || acc.credentials?.endpoint, upProtoPreview, mappedPrev, false); } catch {}
        const testProxyHeader = injectRes.headers?.['x-cph-proxy'] ? decodeURIComponent(String(injectRes.headers['x-cph-proxy'])) : '';
        return {
            ok,
            accountId,
            accountName: acc.name,
            model: chosenModel,
            mappedModel: mappedPrev,
            resolvedUrl: resolvedUrlPreview,
            proxyLabel: testProxyHeader || undefined,
            upstreamProtocol: upProtoPreview,
            protocol: testProtocol,
            statusCode: injectRes.statusCode,
            latencyMs,
            usage: parsed?.usage || null,
            replyPreview: replyText.slice(0, 200),
            fullReply: replyText.slice(0, 2000),
        };
    });
    app.post('/api/channels/custom-api/publish-to-router', async (req, reply) => {
        if (!deps.routerRepo) {
            return reply.code(500).send({ error: 'Global Router Repo 未初始化' });
        }
        const body = req.body || {};
        const items = Array.isArray(body.models) ? body.models : [];
        if (items.length === 0) {
            return reply.code(400).send({ error: '请先选择至少一个要发布到 /v1 全局路由的模型' });
        }
        const strategy = ['channel-then-expiry', 'expiring-then-channel', 'global-expiry-first', 'balance-first', 'weighted-rr', 'smart-health', 'cost-first'].includes(body.strategy)
            ? body.strategy
            : 'channel-then-expiry';
        const pinAccount = Boolean(body.pinAccount);
        const defaultAccId = body.accountId ? String(body.accountId).trim() : '';
        const mode = body.mode === 'create-only' ? 'create-only' : 'create-or-append';
        const targetWeight = Math.max(1, Math.min(20, Math.round(Number(body.weight || 1) || 1)));
        let createdCount = 0;
        let appendedCount = 0;
        let skippedCount = 0;
        const touched = [];
        for (const rawItem of items) {
            const obj = typeof rawItem === 'string' ? { unifiedModel: rawItem, upstreamModel: rawItem } : (rawItem || {});
            const unifiedModel = String(obj.unifiedModel || obj.modelId || obj.upstreamModel || '').trim();
            const upstreamModel = String(obj.upstreamModel || obj.modelId || unifiedModel).trim();
            if (!unifiedModel || !upstreamModel)
                continue;
            const targetAccId = (obj.accountId ? String(obj.accountId).trim() : (pinAccount ? defaultAccId : '')) || undefined;
            if (!deps.modelRepo.getById('custom-api', upstreamModel)) {
                deps.modelRepo.upsert('custom-api', {
                    modelId: upstreamModel,
                    upstreamId: upstreamModel,
                    displayName: String(obj.displayName || upstreamModel),
                    aliases: [],
                    enabled: true,
                    capabilities: { chat: true, tools: true },
                });
            }
            const existing = deps.routerRepo.findAnyByModelOrAlias
                ? deps.routerRepo.findAnyByModelOrAlias(unifiedModel)
                : deps.routerRepo.findByModelOrAlias(unifiedModel);
            if (existing) {
                if (mode === 'create-only') {
                    skippedCount++;
                    continue;
                }
                const dup = (existing.targets || []).some((t) => t.channelId === 'custom-api' && String(t.upstreamModel).toLowerCase() === upstreamModel.toLowerCase() && (t.accountId || '') === (targetAccId || ''));
                if (dup) {
                    skippedCount++;
                    continue;
                }
                const maxPrio = (existing.targets || []).reduce((mx, t) => Math.max(mx, Number(t.priority || 1)), 0);
                const nextTargets = [
                    ...(existing.targets || []),
                    { channelId: 'custom-api', ...(targetAccId ? { accountId: targetAccId } : {}), upstreamModel, priority: maxPrio + 1, weight: targetWeight, enabled: true },
                ];
                const saved = deps.routerRepo.upsert({ ...existing, targets: nextTargets });
                appendedCount++;
                touched.push(saved);
            }
            else {
                const saved = deps.routerRepo.upsert({
                    unifiedModel,
                    displayName: String(obj.displayName || unifiedModel),
                    aliases: Array.isArray(obj.aliases) ? obj.aliases.map(String).filter(Boolean) : [],
                    strategy,
                    stickyTtlSec: Number.isFinite(Number(body.stickyTtlSec)) ? Number(body.stickyTtlSec) : 0,
                    queueTimeoutMs: Number.isFinite(Number(body.queueTimeoutMs)) ? Number(body.queueTimeoutMs) : 3000,
                    enabled: true,
                    targets: [{ channelId: 'custom-api', ...(targetAccId ? { accountId: targetAccId } : {}), upstreamModel, priority: 1, weight: targetWeight, enabled: true }],
                });
                createdCount++;
                touched.push(saved);
            }
        }
        if (touched.length > 0) {
            deps.responseCache?.clear?.();
            for (const saved of touched)
                deps.router?.clearStickyForRoute?.(saved);
        }
        return {
            ok: true,
            createdCount,
            appendedCount,
            skippedCount,
            routes: deps.routerRepo.listAll(),
            touched,
        };
    });

    // ── Pod Studio Runtime & Generic Publish-to-Router Endpoints ──
    function collectChannelRuntimeSummary(channelId) {
        const accounts = deps.accountRepo.listByChannel(channelId);
        const bj = new Date(Date.now() + 8 * 3600_000);
        const todayStartMs = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 0, 0, 0) - 8 * 3600_000;
        const rows = deps.statsRepo?.db
            ? deps.statsRepo.db.prepare(`SELECT account_id,
                COUNT(*) as all_req,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as all_ok,
                COALESCE(SUM(input_tokens + output_tokens), 0) as all_tok,
                SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as today_req,
                SUM(CASE WHEN created_at >= ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as today_ok,
                COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens + output_tokens ELSE 0 END), 0) as today_tok,
                COALESCE(AVG(CASE WHEN created_at >= ? AND latency_ms > 0 THEN latency_ms END), 0) as today_lat,
                COALESCE(AVG(CASE WHEN created_at >= ? AND ttft_ms > 0 THEN ttft_ms END), 0) as today_ttft
              FROM channel_request_logs WHERE channel_id = ? AND is_test = 0 GROUP BY account_id`).all(todayStartMs, todayStartMs, todayStartMs, todayStartMs, todayStartMs, channelId)
            : [];
        const statMap = new Map(rows.map((r) => [String(r.account_id), r]));
        let todayRequests = 0;
        let todayOk = 0;
        let todayTokens = 0;
        const lats = [];
        const ttfts = [];
        const accountStats = {};
        for (const acc of accounts) {
            const st = statMap.get(acc.id);
            const tReq = Number(st?.today_req || 0);
            const tOk = Number(st?.today_ok || 0);
            const tTok = Number(st?.today_tok || 0);
            const tLat = Number(st?.today_lat || 0);
            const tTtft = Number(st?.today_ttft || 0);
            todayRequests += tReq;
            todayOk += tOk;
            todayTokens += tTok;
            if (tReq > 0 && tLat > 0) lats.push(tLat);
            if (tReq > 0 && tTtft > 0) ttfts.push(tTtft);
            const cds = deps.cooldownRepo?.listActiveForAccount?.(acc.id) || [];
            accountStats[acc.id] = {
                id: acc.id,
                inFlight: deps.router?.getInFlightCount?.(acc.id) || 0,
                maxConcurrency: acc.maxConcurrency,
                todayRequests: tReq,
                todayOk: tOk,
                todaySuccessRate: tReq > 0 ? tOk / tReq : 1,
                todayTokens: tTok,
                avgLatencyMs: tReq > 0 && tLat > 0 ? Math.round(tLat) : null,
                avgTtftMs: tReq > 0 && tTtft > 0 ? Math.round(tTtft) : null,
                allRequests: Number(st?.all_req || 0),
                allTokens: Number(st?.all_tok || 0),
                cooldowns: cds.map((c) => ({ model: c.model, until: c.cooldownUntil, reason: c.reason, failures: c.consecutiveFailures })),
            };
        }
        const linkedGlobalRoutes = (deps.routerRepo?.listAll?.() || [])
            .filter((r) => (r.targets || []).some((t) => t.channelId === channelId))
            .map((r) => ({
                id: r.id,
                unifiedModel: r.unifiedModel,
                displayName: r.displayName,
                enabled: r.enabled,
                strategy: r.strategy,
                targets: (r.targets || []).filter((t) => t.channelId === channelId),
            }));
        return {
            summary: {
                todayRequests,
                todayOk,
                todaySuccessRate: todayRequests > 0 ? todayOk / todayRequests : 1,
                todayTokens,
                avgLatencyMs: lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : null,
                avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
            },
            accountStats,
            linkedGlobalRoutes,
        };
    }

    app.get('/api/channels/magpie/runtime', async () => {
        const pod = deps.registry['magpie'];
        const config = deps.configRepo.getOrCreate('magpie', {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const accounts = deps.accountRepo.listByChannel('magpie');
        const base = collectChannelRuntimeSummary('magpie');
        const publicAccounts = accounts.map((a) => deps.accountRepo.toPublicAccount(a));
        return {
            channelId: 'magpie',
            config,
            accounts: publicAccounts,
            ...base,
            gateway: {
                defaultBaseUrl: pod.meta.defaultEndpoint,
            },
            meta: pod.meta,
        };
    });

    app.get('/api/channels/opencode/runtime', async () => {
        const pod = deps.registry['opencode'];
        const config = deps.configRepo.getOrCreate('opencode', {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
            loadBalanceStrategy: 'round-robin',
            sessionAffinityTtlSec: 300,
        });
        const accounts = deps.accountRepo.listByChannel('opencode');
        const base = collectChannelRuntimeSummary('opencode');

        // Probe local opencode2api engine /healthz (strictly loopback + configured engine port)
        const enginePort = String(process.env.OPENCODE2API_ENGINE_PORT || '18080').trim();
        const engineAcc = accounts.find((a) => a.enabled && isOpenCodeEngineAccount(a)) || accounts.find((a) => isOpenCodeEngineAccount(a));
        let engineOrigin = `http://127.0.0.1:${enginePort}`;
        if (engineAcc) {
            try {
                const u = new URL(normalizeOpenCodeEngineBaseUrl(engineAcc.credentials?.baseUrl || engineAcc.credentials?.engineBaseUrl || OPENCODE_ENGINE_DEFAULT_BASE_URL));
                if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.port || '80') === enginePort) {
                    engineOrigin = `${u.protocol}//${u.host}`;
                }
            } catch {}
        }
        let engine = { online: false, origin: engineOrigin, latencyMs: null, status: 'offline', ready: false, version: null, models: null, keys: null, proxies: null, error: null };
        const t0 = Date.now();
        try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 2500);
            try {
                const res = await fetch(`${engineOrigin}/healthz`, { signal: ac.signal });
                const latencyMs = Math.max(1, Date.now() - t0);
                if (res.ok) {
                    const data = await res.json();
                    engine = {
                        online: true,
                        origin: engineOrigin,
                        latencyMs,
                        status: data?.status || 'ok',
                        ready: Boolean(data?.ready),
                        version: data?.version || null,
                        models: data?.models || null,
                        keys: data?.keys || null,
                        proxies: data?.proxies || null,
                        error: null,
                    };
                } else {
                    engine.latencyMs = latencyMs;
                    engine.error = `HTTP ${res.status}`;
                }
            } finally {
                clearTimeout(timer);
            }
        } catch (err) {
            engine.error = err?.name === 'AbortError' ? '引擎探测超时' : String(err?.message || err);
        }

        // Safely read non-secret engine state files (rotation + availability only; never config.json)
        const stateDir = process.env.OPENCODE2API_STATE_DIR || '/opt/opencode2api/prod';
        let rotation = null;
        let availability = [];
        try {
            const rotPath = path.join(stateDir, 'config.json.rotation.json');
            if (fs.existsSync(rotPath)) {
                const rawRot = JSON.parse(fs.readFileSync(rotPath, 'utf8'));
                rotation = {
                    firstOutputSeconds: Number(rawRot?.first_output_seconds || 30),
                    groups: Array.isArray(rawRot?.groups) ? rawRot.groups.map((g) => ({
                        id: String(g?.id || ''),
                        alias: String(g?.alias || g?.id || ''),
                        order: Array.isArray(g?.order) ? g.order.map(String) : [],
                        current: String(g?.current || ''),
                        generation: Number(g?.generation || 0),
                        paused: g?.paused && typeof g.paused === 'object' ? Object.keys(g.paused) : [],
                    })) : [],
                };
            }
            if (fs.existsSync(stateDir)) {
                const availFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith('.availability.json'));
                const seenAvail = new Map();
                for (const af of availFiles) {
                    try {
                        const rawAv = JSON.parse(fs.readFileSync(path.join(stateDir, af), 'utf8'));
                        if (rawAv && typeof rawAv === 'object') {
                            for (const [mk, mv] of Object.entries(rawAv)) {
                                if (!mv || typeof mv !== 'object') continue;
                                seenAvail.set(mk, {
                                    model: String(mv.model || mk),
                                    disabled: Boolean(mv.disabled),
                                    reason: String(mv.reason || ''),
                                    channel: String(mv.channel || ''),
                                    checkedAt: mv.checked_at || null,
                                    nextCheck: mv.next_check || null,
                                });
                            }
                        }
                    } catch {}
                }
                availability = Array.from(seenAvail.values()).slice(0, 100);
            }
        } catch {}

        const enrichedAccounts = accounts.map((acc) => {
            const pub = deps.accountRepo.toPublicAccount(acc);
            const isEng = isOpenCodeEngineAccount(acc);
            return {
                ...pub,
                mode: isEng ? 'engine' : 'direct',
                baseUrl: isEng
                    ? normalizeOpenCodeEngineBaseUrl(acc.credentials?.baseUrl || acc.credentials?.engineBaseUrl || OPENCODE_ENGINE_DEFAULT_BASE_URL)
                    : normalizeOpenCodeBaseUrl(acc.credentials?.baseUrl || acc.credentials?.endpoint || OPENCODE_DEFAULT_BASE_URL),
                upstreamProtocol: isEng ? 'engine-auto' : String(acc.credentials?.upstreamProtocol || 'auto'),
                orgId: isEng ? '' : String(acc.credentials?.orgId || ''),
                stats: base.accountStats[acc.id] || null,
            };
        });

        const poolState = readOpenCodeProxyPoolState(deps.proxyRepo.listAll());

        return {
            config,
            engine,
            rotation,
            availability,
            proxyPool: poolState.proxyPool,
            engineConfig: poolState.engineConfig,
            summary: {
                ...base.summary,
                engineCount: enrichedAccounts.filter((a) => a.mode === 'engine').length,
                directCount: enrichedAccounts.filter((a) => a.mode === 'direct').length,
                enabledCount: enrichedAccounts.filter((a) => a.enabled).length,
                totalCount: enrichedAccounts.length,
                proxyPoolTotal: poolState.proxyPool?.totalExits || 0,
            },
            accounts: enrichedAccounts,
            linkedGlobalRoutes: base.linkedGlobalRoutes,
        };
    });

    app.post('/api/channels/opencode/proxy-pool/sync', async (req, reply) => {
        const body = req.body || {};
        const action = String(body.action || '').trim();
        if (!action) return reply.code(400).send({ error: '缺少 action 参数' });
        try {
            const enginePort = String(process.env.OPENCODE2API_ENGINE_PORT || '18080').trim();
            const res = await mutateOpenCodeProxyPool(action, body, deps.proxyRepo.listAll(), {
                engineOrigin: `http://127.0.0.1:${enginePort}`,
            });
            return res;
        } catch (err) {
            return reply.code(400).send({ error: err?.message || String(err) });
        }
    });

    app.post('/api/channels/opencode/proxy-pool/probe', async (req, reply) => {
        const body = req.body || {};
        try {
            return await probeOpenCodeProxyExits(deps.transport, body, deps.proxyRepo.listAll());
        } catch (err) {
            return reply.code(400).send({ error: err?.message || String(err) });
        }
    });

    app.post('/api/channels/opencode/test-chat', async (req, reply) => {
        const body = req.body || {};
        const accountId = String(body.accountId || '').trim();
        const accounts = deps.accountRepo.listByChannel('opencode');
        const acc = accountId ? accounts.find((a) => a.id === accountId) : (accounts.find((a) => a.enabled) || accounts[0]);
        if (!acc) return reply.code(404).send({ error: '未找到可用的 OpenCode 通道账号' });
        const chosenModel = String(body.model || '').trim() || deps.modelRepo.listByChannel('opencode').find((m) => m.enabled)?.modelId || 'big-pickle';
        const promptText = String(body.prompt || '请只回复 OK 并说明你当前运行的模型名称。').trim();
        const maxTok = Math.min(2048, Math.max(16, Math.round(Number(body.maxTokens ?? 128) || 128)));
        const testProtocol = body.protocol === 'anthropic' || body.protocol === 'responses' ? body.protocol : 'openai';
        const headers = { 'content-type': 'application/json' };
        if (req.headers.authorization) headers.authorization = String(req.headers.authorization);
        if (req.headers.cookie) headers.cookie = String(req.headers.cookie);
        const t0 = Date.now();
        const injectRes = await app.inject({
            method: 'POST',
            url: '/api/test-model',
            headers,
            payload: {
                channelId: 'opencode',
                accountId: acc.id,
                model: chosenModel,
                protocol: testProtocol,
                stream: false,
                max_tokens: maxTok,
                messages: [{ role: 'user', content: promptText }],
            },
        });
        const latencyMs = Math.max(1, Date.now() - t0);
        let parsed = null;
        try { parsed = JSON.parse(injectRes.body); } catch { parsed = injectRes.body; }
        const ok = injectRes.statusCode >= 200 && injectRes.statusCode < 300;
        let replyText = '';
        if (ok && parsed && typeof parsed === 'object') {
            const anthText = Array.isArray(parsed.content) ? parsed.content.find((b) => b?.type === 'text')?.text : undefined;
            replyText = String(parsed.choices?.[0]?.message?.content ?? anthText ?? parsed.output_text ?? '');
        } else if (parsed && typeof parsed === 'object') {
            replyText = String(parsed.error?.message || parsed.error || parsed.message || injectRes.body).slice(0, 800);
        } else if (typeof parsed === 'string') {
            replyText = parsed.slice(0, 800);
        }
        return {
            ok,
            accountId: acc.id,
            accountName: acc.name,
            mode: isOpenCodeEngineAccount(acc) ? 'engine' : 'direct',
            model: chosenModel,
            protocol: testProtocol,
            statusCode: injectRes.statusCode,
            latencyMs,
            usage: parsed?.usage || null,
            replyPreview: replyText.slice(0, 240),
            fullReply: replyText.slice(0, 2000),
        };
    });

    app.get('/api/channels/:channelId/runtime-summary', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        return collectChannelRuntimeSummary(channelId);
    });

    app.post('/api/channels/:channelId/publish-to-router', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        if (!deps.routerRepo) return reply.code(500).send({ error: 'Global Router Repo 未初始化' });
        const body = req.body || {};
        const items = Array.isArray(body.models) ? body.models : [];
        if (items.length === 0) return reply.code(400).send({ error: '请先选择至少一个要发布到 /v1 全局路由的模型' });
        const strategy = ['channel-then-expiry', 'expiring-then-channel', 'global-expiry-first', 'balance-first', 'weighted-rr', 'smart-health', 'cost-first'].includes(body.strategy)
            ? body.strategy
            : 'channel-then-expiry';
        const pinAccount = Boolean(body.pinAccount);
        const defaultAccId = body.accountId ? String(body.accountId).trim() : '';
        const mode = body.mode === 'create-only' ? 'create-only' : 'create-or-append';
        const targetWeight = Math.max(1, Math.min(20, Math.round(Number(body.weight || 1) || 1)));
        let createdCount = 0;
        let appendedCount = 0;
        let skippedCount = 0;
        const touched = [];
        for (const rawItem of items) {
            const obj = typeof rawItem === 'string' ? { unifiedModel: rawItem, upstreamModel: rawItem } : (rawItem || {});
            const unifiedModel = String(obj.unifiedModel || obj.modelId || obj.upstreamModel || '').trim();
            const upstreamModel = String(obj.upstreamModel || obj.modelId || unifiedModel).trim();
            if (!unifiedModel || !upstreamModel) continue;
            const targetAccId = (obj.accountId ? String(obj.accountId).trim() : (pinAccount ? defaultAccId : '')) || undefined;
            const existing = deps.routerRepo.findAnyByModelOrAlias
                ? deps.routerRepo.findAnyByModelOrAlias(unifiedModel)
                : deps.routerRepo.findByModelOrAlias(unifiedModel);
            if (existing) {
                if (mode === 'create-only') { skippedCount++; continue; }
                const dup = (existing.targets || []).some((t) => t.channelId === channelId && String(t.upstreamModel).toLowerCase() === upstreamModel.toLowerCase() && (t.accountId || '') === (targetAccId || ''));
                if (dup) { skippedCount++; continue; }
                const maxPrio = (existing.targets || []).reduce((mx, t) => Math.max(mx, Number(t.priority || 1)), 0);
                const nextTargets = [
                    ...(existing.targets || []),
                    { channelId, ...(targetAccId ? { accountId: targetAccId } : {}), upstreamModel, priority: maxPrio + 1, weight: targetWeight, enabled: true },
                ];
                touched.push(deps.routerRepo.upsert({ ...existing, targets: nextTargets }));
                appendedCount++;
            } else {
                touched.push(deps.routerRepo.upsert({
                    unifiedModel,
                    displayName: String(obj.displayName || unifiedModel),
                    aliases: Array.isArray(obj.aliases) ? obj.aliases.map(String).filter(Boolean) : [],
                    strategy,
                    stickyTtlSec: Number.isFinite(Number(body.stickyTtlSec)) ? Number(body.stickyTtlSec) : 0,
                    queueTimeoutMs: Number.isFinite(Number(body.queueTimeoutMs)) ? Number(body.queueTimeoutMs) : 3000,
                    enabled: true,
                    targets: [{ channelId, ...(targetAccId ? { accountId: targetAccId } : {}), upstreamModel, priority: 1, weight: targetWeight, enabled: true }],
                }));
                createdCount++;
            }
        }
        if (touched.length > 0) {
            deps.responseCache?.clear?.();
            for (const saved of touched)
                deps.router?.clearStickyForRoute?.(saved);
        }
        return { ok: true, createdCount, appendedCount, skippedCount, routes: deps.routerRepo.listAll(), touched };
    });

    app.get('/api/channels/phanthy-work/referrals', async () => {
        const accounts = deps.accountRepo.listByChannel('phanthy-work');
        const items = accounts.map((acc) => ({
            accountId: acc.id,
            name: acc.name,
            enabled: acc.enabled,
            inviteCode: String(acc.credentials?.inviteCode || '').trim(),
            shareUrl: String(acc.credentials?.referralShareUrl || '').trim(),
            codes: Array.isArray(acc.credentials?.referralCodes) ? acc.credentials.referralCodes : [],
            rewardedCount: Number(acc.credentials?.referralRewardedCount || 0),
            earnedPoints: Number(acc.credentials?.referralEarnedPoints || 0),
            updatedAt: acc.credentials?.referralUpdatedAt || null,
        }));
        return { ok: true, items, totalWithCode: items.filter((it) => Boolean(it.inviteCode)).length };
    });

    app.post('/api/channels/phanthy-work/accounts/:accountId/referral', async (req, reply) => {
        const { accountId } = req.params;
        const acc = deps.accountRepo.getById('phanthy-work', accountId);
        if (!acc || acc.channelId !== 'phanthy-work') {
            return reply.code(404).send({ error: 'PhanthyWork 账号不存在' });
        }
        const pod = deps.registry['phanthy-work'];
        if (typeof pod?.fetchReferralCode !== 'function') {
            return reply.code(400).send({ error: '当前通道不支持获取邀请码' });
        }
        const forceCreate = Boolean(req.body?.forceCreate);
        try {
            const res = await pod.fetchReferralCode(acc, { forceCreate });
            const nextCreds = res.updatedCredentials || res.credentialsUpdate;
            if (nextCreds) {
                deps.accountRepo.update('phanthy-work', acc.id, { credentials: nextCreds });
            }
            return {
                ok: res.ok,
                message: res.message,
                referral: res.referral,
            };
        } catch (err) {
            return reply.code(502).send({ error: err?.message || '获取 PhanthyWork 邀请码失败' });
        }
    });

    app.get('/api/channels/bohrium/referrals', async () => {
        const accounts = deps.accountRepo.listByChannel('bohrium');
        const items = accounts.map((acc) => ({
            accountId: acc.id,
            name: acc.name,
            enabled: acc.enabled,
            inviteCode: String(acc.credentials?.inviteCode || '').trim(),
            shareUrl: String(acc.credentials?.referralShareUrl || '').trim(),
            codes: acc.credentials?.inviteCode ? [String(acc.credentials.inviteCode).trim()] : [],
            rewardedCount: Number(acc.credentials?.referralRewardedCount || 0),
            earnedPoints: Number(acc.credentials?.referralEarnedPoints || 0),
            updatedAt: acc.credentials?.referralUpdatedAt || null,
        }));
        return { ok: true, items, totalWithCode: items.filter((it) => Boolean(it.inviteCode)).length };
    });

    app.post('/api/channels/bohrium/accounts/:accountId/referral', async (req, reply) => {
        const { accountId } = req.params;
        const acc = deps.accountRepo.getById('bohrium', accountId);
        if (!acc || acc.channelId !== 'bohrium') {
            return reply.code(404).send({ error: 'Bohrium 账号不存在' });
        }
        const pod = deps.registry.bohrium;
        if (typeof pod?.fetchReferralCode !== 'function') {
            return reply.code(400).send({ error: '当前通道不支持获取邀请码' });
        }
        try {
            const res = await pod.fetchReferralCode(acc);
            const nextCreds = res.updatedCredentials || res.credentialsUpdate;
            if (nextCreds) {
                deps.accountRepo.update('bohrium', acc.id, { credentials: nextCreds });
            }
            return {
                ok: res.ok,
                message: res.message,
                referral: res.referral,
            };
        } catch (err) {
            return reply.code(502).send({ error: err?.message || '获取 Bohrium 邀请码失败' });
        }
    });

    app.post('/api/channels/:channelId/accounts', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        const pod = deps.registry[channelId];
        let resolvedPx;
        try {
            resolvedPx = resolveRequestedProxy(channelId, body, { advance: false });
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '所选代理节点不存在于全局代理池' });
        }
        const { proxyMode, proxyId } = resolvedPx;
        const parsedMaxConc = parseOptionalNumber(body.maxConcurrency);
        const parsedPrio = parseOptionalNumber(body.priority);
        const parsedWeight = parseOptionalNumber(body.weight);
        const parsedRemain = parseOptionalNumber(body.remainCredits);
        const parsedExpiry = parseOptionalNumber(body.nearestExpiryAt);
        const cleanName = typeof body.name === 'string' && body.name.trim()
            ? body.name.trim()
            : `${pod.meta.shortName}-${Date.now().toString().slice(-4)}`;
        const rawCreds = body.credentials && typeof body.credentials === 'object' ? { ...body.credentials } : {};
        if (typeof rawCreds.accessToken === 'string' && rawCreds.accessToken.trim()) {
            let cleanTok = rawCreds.accessToken.trim().replace(/^Bearer\s+/i, '').replace(/^Cloud-IDE-JWT\s+/i, '').trim();
            rawCreds.accessToken = cleanTok;
            if ((channelId === 'qoder-cn' || channelId === 'qoder-intl') && /^pt-/i.test(cleanTok)) {
                rawCreds.personalToken = cleanTok;
                rawCreds.authKind = 'pat';
            }
            else if (cleanTok.split('.').length >= 2) {
                try {
                    const p = JSON.parse(Buffer.from(cleanTok.split('.')[1], 'base64url').toString('utf-8'));
                    if (!rawCreds.uid && !rawCreds.userId) {
                        const uid = String(p.user_id ?? p.uid ?? p.userId ?? p.sub ?? '').trim();
                        if (uid) {
                            if (channelId === 'workbuddy-cn' || channelId === 'workbuddy-intl' || channelId === 'trae')
                                rawCreds.uid = uid;
                            else
                                rawCreds.userId = uid;
                        }
                    }
                    if (!rawCreds.deviceId && p.device_id && (channelId === 'autoclaw-cn' || channelId === 'autoclaw-intl')) {
                        rawCreds.deviceId = String(p.device_id).trim();
                    }
                    if (!rawCreds.expiresAt && Number(p.exp) > 0) {
                        const exp = Number(p.exp);
                        rawCreds.expiresAt = exp > 1e12 ? Math.trunc(exp) : Math.trunc(exp * 1000);
                    }
                }
                catch {
                    // ignore non-JWT access token
                }
            }
        }
        if (channelId === 'kiro') {
            try {
                const parsedKiro = parseKiroCredentialsInput(rawCreds);
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedKiro.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Kiro 凭据解析失败' });
            }
        }
        if (channelId === 'aws-quick') {
            try {
                const parsedQuick = parseAwsQuickCredentialsInput(rawCreds);
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedQuick.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'AWS Quick 凭据解析失败' });
            }
        }
        if (channelId === 'codex') {
            try {
                const parsedCodex = parseCodexAuthInput(rawCreds);
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedCodex.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Codex 凭据解析失败' });
            }
        }
        if (channelId === 'antigravity') {
            try {
                const parsedCloud = parseCloudCodeAuthInput(rawCreds, channelId);
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedCloud.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Antigravity 凭据解析失败' });
            }
        }
        if (channelId === 'gemini') {
            try {
                const parsedWeb = parseGeminiWebSessionInput(rawCreds);
                if (!parsedWeb.hasSession) {
                    return reply.code(400).send({ error: 'Gemini Web 账号必须提供包含 __Secure-1PSID 的有效 Cookie' });
                }
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedWeb.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Gemini Web 凭据解析失败' });
            }
        }
        if (channelId === 'magpie') {
            try {
                const parsedMagpie = parseMagpieCredentialsInput(rawCreds);
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedMagpie.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Magpie 网关凭据解析失败' });
            }
        }
        if (typeof rawCreds.refreshToken === 'string' && rawCreds.refreshToken.trim()) {
            rawCreds.refreshToken = rawCreds.refreshToken.trim().replace(/^Bearer\s+/i, '').trim();
        }
        if (channelId === 'opencode') {
            try {
                const engineMode = rawCreds.engineMode === 'opencode2api' || rawCreds.transport === 'opencode2api' || rawCreds.useLocalEngine === true;
                if (engineMode) {
                    rawCreds.apiKey = assertValidOpenCodeEngineKey(rawCreds.apiKey || rawCreds.accessToken);
                    delete rawCreds.accessToken;
                    rawCreds.engineMode = 'opencode2api';
                    rawCreds.baseUrl = normalizeOpenCodeEngineBaseUrl(rawCreds.baseUrl || rawCreds.engineBaseUrl || rawCreds.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
                    delete rawCreds.upstreamProtocol;
                    delete rawCreds.orgId;
                }
                else {
                    const validKey = assertValidOpenCodeApiKey(rawCreds.apiKey || rawCreds.accessToken);
                    rawCreds.apiKey = validKey;
                    delete rawCreds.accessToken;
                    rawCreds.baseUrl = normalizeOpenCodeBaseUrl(rawCreds.baseUrl || rawCreds.endpoint || OPENCODE_DEFAULT_BASE_URL);
                    if (!rawCreds.upstreamProtocol)
                        rawCreds.upstreamProtocol = 'auto';
                    if (typeof rawCreds.orgId === 'string') {
                        const cleanOrg = rawCreds.orgId.trim();
                        if (cleanOrg)
                            rawCreds.orgId = cleanOrg;
                        else
                            delete rawCreds.orgId;
                    }
                }
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'OpenCode Zen API Key / 引擎 server_key 校验失败' });
            }
        }
                if (channelId === 'codearts') {
            try {
                const parsedCa = parseCodeArtsSessionInput(rawCreds);
                if (!parsedCa.credentials.accessKey || !parsedCa.credentials.secretKey) {
                    return reply.code(400).send({ error: '华为码道账号必须提供完整的 Session JSON 或 AccessKey (AK) + SecretKey (SK)' });
                }
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedCa.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || '华为码道凭据解析失败' });
            }
        }
        if (channelId === 'officeace') {
            try {
                const parsed = parseOfficeAceSessionInput(rawCreds);
                if (!(parsed.credentials.modelAppKey && parsed.credentials.modelAppSecret) && !(parsed.credentials.accessKey && parsed.credentials.secretKey && parsed.credentials.securityToken)) {
                    return reply.code(400).send({ error: '果办 OfficeAce 账号必须提供完整凭据 JSON 或 MaaS modelAppKey + modelAppSecret' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || '果办凭据解析失败' });
            }
        }
        if (channelId === 'doubao' || channelId === 'doubao-work') {
            try {
                const parsed = parseDoubaoSessionInput(rawCreds, { defaultProfile: channelId === 'doubao-work' ? 'desktop' : 'web' });
                if (!parsed.hasSession) {
                    return reply.code(400).send({ error: '豆包账号必须提供包含 sessionid 的有效 Cookie' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || '豆包凭据解析失败' });
            }
        }
        if (channelId === 'stepcode') {
            try {
                const parsed = parseStepCodeSessionInput(rawCreds);
                if (!parsed.credentials.apiKey) {
                    return reply.code(400).send({ error: 'StepCode 账号必须提供有效的 StepFun API Key 或 auth.json' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'StepCode 凭据解析失败' });
            }
        }
        if (channelId === 'kimi-work') {
            try {
                const parsed = parseKimiWorkSessionInput(rawCreds);
                if (!parsed.credentials.workToken) {
                    return reply.code(400).send({ error: 'Kimi Work 账号必须提供 Work Token 或 Kimi 桌面 config.json' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'Kimi Work 凭据解析失败' });
            }
        }
        if (channelId === 'phanthy-work') {
            try {
                const parsed = parsePhanthyWorkSessionInput(rawCreds);
                if (!parsed.hasToken) {
                    return reply.code(400).send({ error: 'PhanthyWork 账号必须提供 accessToken / refreshToken 或粘贴 credentials.json' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'PhanthyWork 凭据解析失败' });
            }
        }
        if (channelId === 'bohrium') {
            try {
                const parsed = parseBohriumSessionInput(rawCreds);
                if (!parsed.hasCredential) {
                    return reply.code(400).send({ error: 'Bohrium 账号必须提供 brmToken / Cookie / Magpie JSON / 桌面 .cookies 或 cpa_ API Key' });
                }
                for (const k of Object.keys(rawCreds)) delete rawCreds[k];
                Object.assign(rawCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'Bohrium 凭据解析失败' });
            }
        }
        if (channelId === 'loomy') {
            try {
                const parsedLoomy = parseLoomySessionInput(rawCreds);
                if (!parsedLoomy.credentials.accessToken && !parsedLoomy.credentials.webSessionCookie) {
                    return reply.code(400).send({ error: 'Loomy 账号必须提供有效的 Session Token、loomy_web_session Cookie 或完整 auth-session.json 内容' });
                }
                for (const k of Object.keys(rawCreds))
                    delete rawCreds[k];
                Object.assign(rawCreds, parsedLoomy.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Loomy 凭据解析失败' });
            }
        }
        if (channelId === 'custom-api' && typeof rawCreds.apiKey === 'string' && (rawCreds.apiKey.includes('|') || rawCreds.apiKey.includes('\t'))) {
            const allPx = deps.proxyRepo?.listAll?.() || [];
            const pxMap = new Map(allPx.map((p) => [p.id, p]));
            const parsed = parseCustomApiStructuredKeys(rawCreds.apiKey);
            if (parsed.length > 0) {
                const profiles = { ...(rawCreds._keyProfiles && typeof rawCreds._keyProfiles === 'object' ? rawCreds._keyProfiles : {}) };
                for (const entry of parsed) {
                    let pMode = 'inherit';
                    let pId = null;
                    if (entry.proxySpec) {
                        const low = entry.proxySpec.toLowerCase();
                        if (low === 'direct' || low === '直连' || low === '强制直连') pMode = 'direct';
                        else if (low !== 'inherit' && low !== '继承') {
                            const hitPx = pxMap.get(entry.proxySpec) || allPx.find((p) => String(p.label || '').trim().toLowerCase() === low) || allPx.find((p) => String(p.label || '').trim().toLowerCase().includes(low));
                            if (!hitPx) return reply.code(400).send({ error: `找不到指定的代理节点「${entry.proxySpec}」（Fail-Closed 拒绝静默回退直连）` });
                            pMode = 'bound';
                            pId = hitPx.id;
                        }
                    }
                    if (entry.label || entry.proxySpec || entry.weight != null || entry.dailyReqLimit != null) {
                        profiles[hashCustomApiKey(entry.key)] = normalizeKeyProfile({
                            label: entry.label,
                            enabled: true,
                            proxyMode: pMode,
                            proxyId: pId,
                            weight: entry.weight ?? 10,
                            dailyReqLimit: entry.dailyReqLimit ?? null,
                        });
                    }
                }
                rawCreds.apiKey = parsed.map((e) => e.key).join('\n');
                rawCreds._keyProfiles = profiles;
            }
        }
        const created = deps.accountRepo.create(channelId, {
            name: cleanName,
            enabled: body.enabled !== false,
            proxyMode,
            proxyId,
            maxConcurrency: typeof parsedMaxConc === 'number' ? Math.max(1, Math.round(parsedMaxConc)) : pod.meta.defaultMaxConcurrency,
            priority: typeof parsedPrio === 'number' ? parsedPrio : 100,
            weight: typeof parsedWeight === 'number' ? Math.min(100, Math.max(1, Math.round(parsedWeight))) : 10,
            remainCredits: typeof parsedRemain === 'number' ? parsedRemain : null,
            nearestExpiryAt: typeof parsedExpiry === 'number' ? parsedExpiry : null,
            credentials: rawCreds,
            fingerprint: body.fingerprint && typeof body.fingerprint === 'object' ? body.fingerprint : {},
        });
        commitAutoProxyIfNeeded(resolvedPx);
        // Ensure persistent hardware fingerprint right on creation
        const fp = ensureAccountFingerprint(created);
        const updated = deps.accountRepo.update(channelId, created.id, { fingerprint: fp });
        if (channelId === 'custom-api') {
            materializeCustomApiSeedModels(updated);
            triggerBestEffortCustomApiModelSync(updated.id);
        }
        else if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(channelId)) {
            triggerBestEffortChannelModelSync(channelId, updated.id);
        }
        triggerBestEffortQuotaProbe(channelId, updated.id);
        deps.scheduler.triggerOneTimeActivitiesForAccount?.(channelId, updated.id);
        return {
            account: deps.accountRepo.toPublicAccount(updated),
            ...(resolvedPx.autoAssigned ? {
                assignedProxy: resolvedPx.proxy
                    ? { id: resolvedPx.proxy.id, label: resolvedPx.proxy.label, protocol: resolvedPx.proxy.protocol, exitIp: resolvedPx.proxy.exitIp }
                    : null,
            } : {}),
        };
    });
    app.patch('/api/channels/:channelId/accounts/:accountId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const accountId = String(req.params.accountId);
        const body = req.body || {};
        const isAutoPatch = body.proxyMode === 'auto' || String(body.proxyId || '') === '__auto__';
        if (!isAutoPatch && body.proxyMode !== undefined && body.proxyMode !== 'bound' && body.proxyMode !== 'direct') {
            return reply.code(400).send({ error: `无效的代理模式: ${body.proxyMode}` });
        }
        const existing = deps.accountRepo.getById(channelId, accountId);
        if (!existing)
            return reply.code(404).send({ error: '账号不存在' });
        // Fail-Closed proxy binding validation + per-IP cap enforcement when changing/assigning proxy
        let nextProxyMode = body.proxyMode ?? existing.proxyMode;
        let nextProxyId = body.proxyId !== undefined
            ? (body.proxyId ? String(body.proxyId) : null)
            : nextProxyMode === 'direct'
                ? null
                : existing.proxyId;
        if (isAutoPatch) {
            try {
                const resolvedAutoPatch = resolveRequestedProxy(channelId, { proxyMode: 'auto', proxyId: '' }, { advance: true, excludeAccountId: accountId });
                nextProxyMode = resolvedAutoPatch.proxyMode;
                nextProxyId = resolvedAutoPatch.proxyId;
            }
            catch (err) {
                return reply.code(err?.statusCode || 409).send({ error: err?.message || '自动轮询分配代理失败' });
            }
        }
        else {
            if (nextProxyMode === 'bound' && (!nextProxyId || !deps.proxyRepo.getById(nextProxyId))) {
                return reply.code(400).send({ error: '代理模式下必须选择全局代理池中存在的有效代理节点' });
            }
            const proxyChanged = nextProxyMode === 'bound' && (existing.proxyMode !== 'bound' || existing.proxyId !== nextProxyId);
            if (proxyChanged) {
                const cap = deps.proxyRepo.checkProxyChannelCapacity(nextProxyId, channelId, { excludeAccountId: accountId });
                if (!cap.ok) {
                    const px = deps.proxyRepo.getById(nextProxyId);
                    const chName = deps.registry[channelId]?.meta?.name || channelId;
                    return reply.code(409).send({
                        error: `代理节点「${px?.label || nextProxyId}」在反代「${chName}」已绑定 ${cap.currentCount}/${cap.limit} 个账号，已达单 IP 账号上限。请更换其他代理或调整上限。`,
                    });
                }
            }
        }
        let nextCreds;
        if (body.credentials && typeof body.credentials === 'object') {
            nextCreds = { ...existing.credentials };
            for (const [k, v] of Object.entries(body.credentials)) {
                if (v === null || v === '__CLEAR__') {
                    delete nextCreds[k];
                }
                else if (typeof v === 'string') {
                    // If explicit clearFields includes k or replaceCredentials is true, allow clearing with ''
                    if (v === '' && (body.replaceCredentials || (Array.isArray(body.clearCredentialKeys) && body.clearCredentialKeys.includes(k)))) {
                        delete nextCreds[k];
                    }
                    else if (v !== '') {
                        nextCreds[k] = v;
                    }
                }
                else if (v !== undefined) {
                    nextCreds[k] = v;
                }
            }
        }
        if (channelId === 'kiro' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsedKiro = parseKiroCredentialsInput(nextCreds);
                for (const k of ['credentialsJson', 'credentials_json', 'sessionJson', 'session_json', 'access_token', 'refresh_token'])
                    delete nextCreds[k];
                Object.assign(nextCreds, parsedKiro.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Kiro 凭据解析失败' });
            }
        }
        if (channelId === 'aws-quick' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsedQuick = parseAwsQuickCredentialsInput(nextCreds);
                for (const k of ['sessionJson', 'session_json', 'credentialsJson', 'credentials_json'])
                    delete nextCreds[k];
                Object.assign(nextCreds, parsedQuick.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'AWS Quick 凭据解析失败' });
            }
        }
        if (channelId === 'codex' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            const incoming = body.credentials;
            const hasCodexMaterial = ['sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'authJson', 'auth_json', 'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token']
                .some((k) => typeof incoming[k] === 'string' && incoming[k].trim().length > 0) ||
                ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token'].some((k) => incoming[k] !== undefined && incoming[k] !== null && incoming[k] !== '');
            if (hasCodexMaterial) {
                try {
                    // Parse only the incoming token material against stable non-secret fields; stale stored tokens must never
                    // override newly pasted auth.json / token fields.
                    const parseBase = { ...existing.credentials };
                    for (const k of ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'accountId', 'account_id', 'chatgptUserId', 'chatgpt_user_id', 'planType', 'plan_type', 'email', 'expiresAt', 'expires_at', 'lastRefresh', 'last_refresh', 'sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'authJson', 'auth_json', 'tokens', 'endpoint', 'baseUrl', 'base_url', 'tokenUrl', 'token_url'])
                        delete parseBase[k];
                    const parsedCodex = parseCodexAuthInput({ ...parseBase, ...incoming });
                    // Preserve token/identity metadata when the update only replaces part of the material (e.g. refresh token rotation).
                    for (const k of ['accessToken', 'refreshToken', 'idToken', 'accountId', 'chatgptUserId', 'planType', 'email']) {
                        if (!parsedCodex.credentials[k] && existing.credentials?.[k])
                            parsedCodex.credentials[k] = existing.credentials[k];
                    }
                    for (const k of ['sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'authJson', 'auth_json', 'tokens', 'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'accountId', 'account_id', 'chatgptUserId', 'chatgpt_user_id', 'planType', 'plan_type', 'email', 'expiresAt', 'expires_at', 'lastRefresh', 'last_refresh'])
                        delete nextCreds[k];
                    Object.assign(nextCreds, parsedCodex.credentials);
                }
                catch (err) {
                    return reply.code(400).send({ error: err?.message || 'Codex 凭据解析失败' });
                }
            }
        }
        if (channelId === 'antigravity' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            const incoming = body.credentials;
            const hasCloudMaterial = ['sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'oauthJson', 'oauth_json', 'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token']
                .some((k) => typeof incoming[k] === 'string' && incoming[k].trim().length > 0) ||
                ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token'].some((k) => incoming[k] !== undefined && incoming[k] !== null && incoming[k] !== '');
            if (hasCloudMaterial) {
                try {
                    // Parse only the incoming credential (nested JSON wins over stale stored fields); stable
                    // account settings below are restored from the existing record when not present in the new input.
                    const parseBase = { ...existing.credentials };
                    for (const k of ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'email', 'id_token_email', 'google_account', 'projectId', 'project_id', 'cloudaicompanionProject', 'tier', 'tierId', 'userTier', 'tierName', 'tier_name', 'expiresAt', 'expires_at', 'expiry_date', 'sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'oauthJson', 'oauth_json', 'token', 'clientId', 'client_id', 'oauthClientId', 'clientSecret', 'client_secret', 'oauthClientSecret', 'endpoint', 'baseUrl', 'base_url', 'tokenUrl', 'token_url'])
                        delete parseBase[k];
                    const parsedCloud = parseCloudCodeAuthInput({ ...parseBase, ...incoming }, channelId);
                    for (const k of ['accessToken', 'refreshToken', 'idToken', 'projectId', 'tier', 'tierName', 'clientId', 'clientSecret', 'endpoint', 'tokenUrl', 'email']) {
                        if (!parsedCloud.credentials[k] && existing.credentials?.[k])
                            parsedCloud.credentials[k] = existing.credentials[k];
                    }
                    for (const k of ['sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'oauthJson', 'oauth_json', 'token', 'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'email', 'id_token_email', 'google_account', 'projectId', 'project_id', 'cloudaicompanionProject', 'tier', 'tierId', 'userTier', 'tierName', 'tier_name', 'expiresAt', 'expires_at', 'expiry_date', 'clientId', 'client_id', 'oauthClientId', 'clientSecret', 'client_secret', 'oauthClientSecret', 'endpoint', 'baseUrl', 'base_url', 'tokenUrl', 'token_url'])
                        delete nextCreds[k];
                    Object.assign(nextCreds, parsedCloud.credentials);
                }
                catch (err) {
                    return reply.code(400).send({ error: err?.message || 'Antigravity 凭据解析失败' });
                }
            }
        }
        if (channelId === 'gemini' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            const incoming = body.credentials;
            const hasCookieMaterial = ['cookieHeader', 'cookie_header', 'cookie', 'cookies', 'sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'psid']
                .some((k) => (typeof incoming[k] === 'string' && incoming[k].trim().length > 0) || (Array.isArray(incoming[k]) && incoming[k].length > 0));
            if (hasCookieMaterial) {
                try {
                    const parseBase = { ...existing.credentials };
                    for (const k of ['cookieHeader', 'cookie_header', 'cookie', 'cookies', 'sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'psid', 'psidts', 'at', 'bl', 'fsid', 'pushId', 'pctx', 'sessionId', 'language', 'hl', 'lastInitAt', 'lastRotateAt', 'lastRotateAttemptAt', 'lastRotateOkAt', 'rotateBackoffUntil', 'lastCookieSyncAt', 'endpoint', 'baseUrl', 'base_url', 'rotateUrl', 'rotate_url', 'email', '_tier', '_tierAt', '_discoveredModels', 'modelHeaders'])
                        delete parseBase[k];
                    const parsedWeb = parseGeminiWebSessionInput({ ...parseBase, ...incoming });
                    if (!parsedWeb.hasSession) {
                        return reply.code(400).send({ error: 'Gemini Web 账号必须提供包含 __Secure-1PSID 的有效 Cookie' });
                    }
                    for (const k of ['language', 'endpoint', 'rotateUrl', 'uploadUrl', 'uploadStartUrl', 'email']) {
                        if (!parsedWeb.credentials[k] && existing.credentials?.[k])
                            parsedWeb.credentials[k] = existing.credentials[k];
                    }
                    // A new cookie invalidates cached init tokens / discovered model catalog.
                    for (const k of ['cookieHeader', 'cookie_header', 'cookie', 'cookies', 'sessionJson', 'session_json', 'credentialsJson', 'credentials_json', 'psid', 'psidts', 'at', 'bl', 'fsid', 'pushId', 'pctx', 'sessionId', 'hl', 'lastInitAt', 'lastRotateAt', 'lastRotateAttemptAt', 'lastRotateOkAt', 'rotateBackoffUntil', 'lastCookieSyncAt', 'rotateUrl', 'rotate_url', '_tier', '_tierAt', '_discoveredModels', 'modelHeaders', 'endpoint', 'baseUrl', 'base_url'])
                        delete nextCreds[k];
                    Object.assign(nextCreds, parsedWeb.credentials);
                }
                catch (err) {
                    return reply.code(400).send({ error: err?.message || 'Gemini Web 凭据解析失败' });
                }
            }
        }
        if (channelId === 'magpie' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const endpointChanged = nextCreds.baseUrl !== existing.credentials?.baseUrl || nextCreds.apiKey !== existing.credentials?.apiKey || nextCreds.appId !== existing.credentials?.appId;
                // Changing only appId must re-derive the caller label key (magpie-<appId>)
                // unless the user explicitly supplied a new gateway key in this PATCH.
                const incoming = body.credentials;
                if (typeof incoming.appId === 'string' && incoming.appId.trim() && !incoming.apiKey && !incoming.key && !incoming.token) {
                    const oldKey = String(existing.credentials?.apiKey || '').trim();
                    const oldDerived = existing.credentials?.appId ? `magpie-${existing.credentials.appId}` : 'magpie-zyapi';
                    if (oldKey === oldDerived || !oldKey)
                        delete nextCreds.apiKey;
                }
                const parsedMagpie = parseMagpieCredentialsInput(nextCreds);
                for (const k of ['baseUrl', 'endpoint', 'url', 'gatewayUrl', 'gateway_url', 'base_url', 'apiKey', 'key', 'token', 'accessKey', 'authorization', 'appId', 'app_id', 'agent', 'caller', 'clientId', 'pin', 'accountPin', 'account', 'upstreamProtocol', 'protocol', 'session', 'magpieSession', 'sessionId'])
                    delete nextCreds[k];
                Object.assign(nextCreds, parsedMagpie.credentials);
                if (endpointChanged) {
                    delete nextCreds._discoveredModels;
                    delete nextCreds.gatewayName;
                    delete nextCreds.gatewayVersion;
                    delete nextCreds.gatewayModelsCount;
                    delete nextCreds.gatewayProbedAt;
                }
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Magpie 网关凭据解析失败' });
            }
        }
        if (channelId === 'custom-api' && nextCreds && (nextCreds.baseUrl !== existing.credentials?.baseUrl || nextCreds.apiKey !== existing.credentials?.apiKey)) {
            delete nextCreds._discoveredModels;
        }
        if ((channelId === 'qoder-cn' || channelId === 'qoder-intl') && nextCreds && typeof body.credentials?.accessToken === 'string' && body.credentials.accessToken.trim()) {
            const newTok = body.credentials.accessToken.trim();
            if (/^pt-/i.test(newTok)) {
                nextCreds.personalToken = newTok;
                nextCreds.authKind = 'pat';
                if (!body.credentials?.refreshToken)
                    delete nextCreds.refreshToken;
            }
            else if (!body.credentials?.personalToken) {
                delete nextCreds.personalToken;
                if (nextCreds.authKind === 'job' || nextCreds.authKind === 'pat') {
                    nextCreds.authKind = 'oauth';
                }
            }
        }
        if (channelId === 'opencode' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const engineMode = nextCreds.engineMode === 'opencode2api' || nextCreds.transport === 'opencode2api' || nextCreds.useLocalEngine === true;
                if (engineMode) {
                    nextCreds.apiKey = assertValidOpenCodeEngineKey(nextCreds.apiKey || nextCreds.accessToken);
                    delete nextCreds.accessToken;
                    nextCreds.engineMode = 'opencode2api';
                    nextCreds.baseUrl = normalizeOpenCodeEngineBaseUrl(nextCreds.baseUrl || nextCreds.engineBaseUrl || nextCreds.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
                    delete nextCreds.upstreamProtocol;
                    delete nextCreds.orgId;
                }
                else {
                    const validKey = assertValidOpenCodeApiKey(nextCreds.apiKey || nextCreds.accessToken);
                    nextCreds.apiKey = validKey;
                    delete nextCreds.accessToken;
                    nextCreds.baseUrl = normalizeOpenCodeBaseUrl(nextCreds.baseUrl || nextCreds.endpoint || OPENCODE_DEFAULT_BASE_URL);
                    if (!nextCreds.upstreamProtocol)
                        nextCreds.upstreamProtocol = 'auto';
                    if (typeof nextCreds.orgId === 'string') {
                        const cleanOrg = nextCreds.orgId.trim();
                        if (cleanOrg)
                            nextCreds.orgId = cleanOrg;
                        else
                            delete nextCreds.orgId;
                    }
                }
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'OpenCode Zen API Key / 引擎 server_key 校验失败' });
            }
        }
        if (channelId === 'codearts' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const hasRawSession = typeof body.credentials.sessionJson === 'string' && body.credentials.sessionJson.trim().length > 0;
                const parsedCa = parseCodeArtsSessionInput(hasRawSession ? { ...nextCreds, sessionJson: body.credentials.sessionJson } : nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsedCa.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || '华为码道 Session JSON 解析失败' });
            }
        }
        if (channelId === 'officeace' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parseOfficeAceSessionInput(nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || '果办凭据解析失败' });
            }
        }
        if ((channelId === 'doubao' || channelId === 'doubao-work') && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parseDoubaoSessionInput(nextCreds, { defaultProfile: channelId === 'doubao-work' ? 'desktop' : 'web' });
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || '豆包凭据解析失败' });
            }
        }
        if (channelId === 'stepcode' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parseStepCodeSessionInput(nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'StepCode 凭据解析失败' });
            }
        }
        if (channelId === 'kimi-work' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parseKimiWorkSessionInput(nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'Kimi Work 凭据解析失败' });
            }
        }
        if (channelId === 'phanthy-work' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parsePhanthyWorkSessionInput(nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'PhanthyWork 凭据解析失败' });
            }
        }
        if (channelId === 'bohrium' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const parsed = parseBohriumSessionInput(nextCreds);
                delete nextCreds.sessionJson;
                Object.assign(nextCreds, parsed.credentials);
            } catch (err) {
                return reply.code(400).send({ error: err?.message || 'Bohrium 凭据解析失败' });
            }
        }
        if (channelId === 'loomy' && nextCreds && body.credentials && typeof body.credentials === 'object') {
            try {
                const hasJsonInput = ['sessionJson', 'session_json', 'accessToken', 'access_token', 'session', 'token'].some((k) => typeof body.credentials[k] === 'string' && body.credentials[k].trim().startsWith('{'));
                const parsedLoomy = parseLoomySessionInput(body.credentials);
                if (hasJsonInput && !parsedLoomy.credentials.accessToken) {
                    return reply.code(400).send({ error: 'Loomy Session JSON 中未找到有效的 session / accessToken' });
                }
                delete nextCreds.sessionJson;
                delete nextCreds.session_json;
                delete nextCreds.session;
                delete nextCreds.access_token;
                delete nextCreds.token;
                Object.assign(nextCreds, parsedLoomy.credentials);
            }
            catch (err) {
                return reply.code(400).send({ error: err?.message || 'Loomy Session JSON 解析失败' });
            }
        }
        const credsChanged = Boolean(nextCreds && JSON.stringify(nextCreds) !== JSON.stringify(existing.credentials));
        const parsedMaxConc = parseOptionalNumber(body.maxConcurrency);
        const parsedPrio = parseOptionalNumber(body.priority);
        const parsedWeight = parseOptionalNumber(body.weight);
        const parsedRemain = body.remainCredits !== undefined ? parseOptionalNumber(body.remainCredits) : undefined;
        const parsedExpiry = body.nearestExpiryAt !== undefined ? parseOptionalNumber(body.nearestExpiryAt) : undefined;
        const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
        const updated = deps.accountRepo.update(channelId, accountId, {
            name: nextName,
            enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
            proxyMode: body.proxyMode,
            proxyId: body.proxyId !== undefined ? (body.proxyId || null) : undefined,
            maxConcurrency: typeof parsedMaxConc === 'number' ? Math.max(1, Math.round(parsedMaxConc)) : undefined,
            priority: typeof parsedPrio === 'number' ? parsedPrio : undefined,
            weight: typeof parsedWeight === 'number' ? Math.min(100, Math.max(1, Math.round(parsedWeight))) : undefined,
            remainCredits: parsedRemain,
            nearestExpiryAt: parsedExpiry,
            credentials: nextCreds,
            cooldownUntil: credsChanged ? null : undefined,
            lastError: body.lastError !== undefined ? body.lastError : credsChanged ? null : undefined,
        });
        if (credsChanged) {
            deps.cooldownRepo?.clearAccountCooldowns(accountId);
            if (channelId === 'custom-api') {
                clearCustomApiKeyCooldowns(accountId);
                materializeCustomApiSeedModels(updated);
            }
            else if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(channelId)) {
                triggerBestEffortChannelModelSync(channelId, updated.id);
            }
            triggerBestEffortQuotaProbe(channelId, updated.id);
        }
        if (body.proxyMode !== undefined || body.proxyId !== undefined) {
            deps.transport.agentFactory.evictAccount(accountId);
            const proxyChanged = body.proxyMode !== existing.proxyMode || (body.proxyId || null) !== (existing.proxyId || null);
            if (proxyChanged) {
                deps.cooldownRepo?.clearProxyCooldowns?.(accountId);
            }
        }
        if (credsChanged) {
            deps.responseCache?.clear?.();
        }
        return { account: deps.accountRepo.toPublicAccount(updated) };
    });
    app.post('/api/channels/:channelId/accounts/:accountId/refresh-token', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const accountId = String(req.params.accountId);
        const acc = deps.accountRepo.getById(channelId, accountId);
        if (!acc)
            return reply.code(404).send({ error: '账号不存在' });
        const pod = deps.registry[channelId];
        if (!pod.refreshCredentials) {
            return reply.code(400).send({ error: `${pod.meta.name} 不支持在线刷新令牌（请直接重新登录或更新凭证）` });
        }
        try {
            const res = await refreshAccountLocked(channelId, pod, acc);
            if (!res?.account) {
                return reply.code(400).send({ error: '刷新令牌失败（可能缺少 refreshToken 或上游已吊销该会话）' });
            }
            return { ok: true, account: deps.accountRepo.toPublicAccount(res.account) };
        }
        catch (err) {
            return reply.code(502).send({ error: `刷新令牌失败: ${err?.message || String(err)}` });
        }
    });
    app.post('/api/channels/:channelId/accounts/:accountId/rotate-fingerprint', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const accountId = String(req.params.accountId);
        const acc = deps.accountRepo.getById(channelId, accountId);
        if (!acc)
            return reply.code(404).send({ error: '账号不存在' });
        const nextFp = {
            ...acc.fingerprint,
            deviceId: channelId === 'trae' ? randomDigits(16) : crypto.randomUUID(),
            machineId: crypto.randomUUID(),
            deviceMid: crypto.randomUUID(),
            installationId: crypto.randomUUID(),
        };
        delete nextFp.devicePrivateKey;
        delete nextFp.devicePublicKey;
        delete nextFp.deviceProof;
        const nextCreds = { ...acc.credentials };
        if ('deviceId' in nextCreds)
            nextCreds.deviceId = nextFp.deviceId;
        if ('machineId' in nextCreds)
            nextCreds.machineId = nextFp.machineId;
        delete nextCreds.devicePrivateKey;
        delete nextCreds.devicePublicKey;
        delete nextCreds.deviceProof;
        const updated = deps.accountRepo.update(channelId, accountId, {
            fingerprint: nextFp,
            credentials: nextCreds,
        });
        return { ok: true, account: deps.accountRepo.toPublicAccount(updated) };
    });
    app.post('/api/channels/:channelId/accounts/batch', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return runAccountBatchAction(channelId, req.body || {}, reply);
    });
    app.delete('/api/channels/:channelId/accounts/:accountId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const accountId = String(req.params.accountId);
        deps.transport.agentFactory.evictAccount(accountId);
        deps.cooldownRepo?.clearAccountCooldowns(accountId);
        if (channelId === 'custom-api')
            clearCustomApiKeyCooldowns(accountId, true);
        deps.accountLimiter?.invalidateUsage(accountId);
        const deleted = deps.accountRepo.delete(channelId, accountId);
        return { deleted };
    });
    app.post('/api/channels/:channelId/accounts/import-legacy', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        const list = Array.isArray(body.accounts) ? body.accounts : Array.isArray(body) ? body : [];
        const res = importLegacyAccountsForChannel(channelId, list, deps.accountRepo, deps.proxyRepo);
        for (const a of res.accounts) {
            triggerBestEffortQuotaProbe(channelId, a.id);
        }
        return {
            channelId,
            importedCount: res.importedCount,
            skippedCount: res.skippedCount,
            errors: res.errors,
            accounts: res.accounts.map((a) => deps.accountRepo.toPublicAccount(a)),
        };
    });
    // ── Portable Per-Account Credential Export & Import (All 24 Pods) ───
    const sanitizePortableCredentials = (channelId, creds) => {
        const clone = creds && typeof creds === 'object' ? JSON.parse(JSON.stringify(creds)) : {};
        if (channelId === 'custom-api' && clone._keyProfiles && typeof clone._keyProfiles === 'object' && !Array.isArray(clone._keyProfiles)) {
            const cleanProfiles = {};
            for (const [fp, prof] of Object.entries(clone._keyProfiles)) {
                if (!prof || typeof prof !== 'object') continue;
                cleanProfiles[fp] = {
                    ...prof,
                    proxyMode: prof.proxyMode === 'direct' ? 'direct' : 'inherit',
                    proxyId: null,
                };
            }
            clone._keyProfiles = cleanProfiles;
        }
        return clone;
    };
    const buildCredentialDuplicateKey = (channelId, creds) => {
        const c = creds && typeof creds === 'object' ? creds : {};
        const pick = (...keys) => {
            for (const k of keys) {
                const v = c[k];
                if (typeof v === 'string' && v.trim()) return `${k}:${v.trim()}`;
            }
            return '';
        };
        const primary = channelId === 'custom-api'
            ? `${String(c.baseUrl || '').trim()}::${String(c.apiKey || c.accessToken || '').trim()}`
            : channelId === 'magpie'
                ? `${String(c.baseUrl || '').trim()}::${String(c.apiKey || c.appId || '').trim()}`
                : pick('refreshToken', 'refresh_token', 'workToken', 'personalToken', 'apiKey', 'api_key', 'cookieHeader', 'cookie', 'accessKey', 'modelAppKey', 'accessToken', 'access_token', 'jwt', 'webSessionCookie');
        const raw = primary || JSON.stringify(c);
        return crypto.createHash('sha256').update(`${channelId}::${raw}`).digest('hex');
    };
    const normalizeRawImportedCredentials = (channelId, rawInput) => {
        const rawCreds = rawInput && typeof rawInput === 'object' ? JSON.parse(JSON.stringify(rawInput)) : {};
        if (typeof rawCreds.accessToken === 'string' && rawCreds.accessToken.trim()) {
            const cleanTok = rawCreds.accessToken.trim().replace(/^Bearer\s+/i, '').replace(/^Cloud-IDE-JWT\s+/i, '').trim();
            rawCreds.accessToken = cleanTok;
            if ((channelId === 'qoder-cn' || channelId === 'qoder-intl') && /^pt-/i.test(cleanTok)) {
                rawCreds.personalToken = cleanTok;
                rawCreds.authKind = 'pat';
            }
        }
        if (typeof rawCreds.refreshToken === 'string' && rawCreds.refreshToken.trim()) {
            rawCreds.refreshToken = rawCreds.refreshToken.trim().replace(/^Bearer\s+/i, '').trim();
        }
        if (channelId === 'kiro') {
            const parsed = parseKiroCredentialsInput(rawCreds);
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'aws-quick') {
            const parsed = parseAwsQuickCredentialsInput(rawCreds);
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'codex') {
            const parsed = parseCodexAuthInput(rawCreds);
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'antigravity') {
            const parsed = parseCloudCodeAuthInput(rawCreds, channelId);
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'gemini') {
            const parsed = parseGeminiWebSessionInput(rawCreds);
            if (!parsed.hasSession) {
                throw new Error('Gemini Web 凭证缺少包含 __Secure-1PSID 的有效 Cookie');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'opencode') {
            const engineMode = rawCreds.engineMode === 'opencode2api' || rawCreds.transport === 'opencode2api' || rawCreds.useLocalEngine === true;
            if (engineMode) {
                rawCreds.apiKey = assertValidOpenCodeEngineKey(rawCreds.apiKey || rawCreds.accessToken);
                delete rawCreds.accessToken;
                rawCreds.engineMode = 'opencode2api';
                rawCreds.baseUrl = normalizeOpenCodeEngineBaseUrl(rawCreds.baseUrl || rawCreds.engineBaseUrl || rawCreds.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
            }
            else {
                rawCreds.apiKey = assertValidOpenCodeApiKey(rawCreds.apiKey || rawCreds.accessToken);
                delete rawCreds.accessToken;
                rawCreds.baseUrl = normalizeOpenCodeBaseUrl(rawCreds.baseUrl || rawCreds.endpoint || OPENCODE_DEFAULT_BASE_URL);
                if (!rawCreds.upstreamProtocol) rawCreds.upstreamProtocol = 'auto';
            }
            return rawCreds;
        }
        if (channelId === 'codearts') {
            const parsed = parseCodeArtsSessionInput(rawCreds);
            if (!parsed.credentials.accessKey || !parsed.credentials.secretKey) {
                throw new Error('华为码道凭证缺少 AccessKey (AK) 或 SecretKey (SK)');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'officeace') {
            const parsed = parseOfficeAceSessionInput(rawCreds);
            if (!(parsed.credentials.modelAppKey && parsed.credentials.modelAppSecret) && !(parsed.credentials.accessKey && parsed.credentials.secretKey && parsed.credentials.securityToken)) {
                throw new Error('果办 OfficeAce 凭证缺少有效 MaaS 密钥或 STS 凭据');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'doubao' || channelId === 'doubao-work') {
            const parsed = parseDoubaoSessionInput(rawCreds, { defaultProfile: channelId === 'doubao-work' ? 'desktop' : 'web' });
            if (!parsed.hasSession) {
                throw new Error('豆包凭证缺少包含 sessionid 的有效 Cookie');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'stepcode') {
            const parsed = parseStepCodeSessionInput(rawCreds);
            if (!parsed.credentials.apiKey) {
                throw new Error('StepCode 凭证缺少有效的 StepFun API Key');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'kimi-work') {
            const parsed = parseKimiWorkSessionInput(rawCreds);
            if (!parsed.credentials.workToken) {
                throw new Error('Kimi Work 凭证缺少有效的 Work Token');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'phanthy-work') {
            const parsed = parsePhanthyWorkSessionInput(rawCreds);
            if (!parsed.hasToken) {
                throw new Error('PhanthyWork 凭证缺少 accessToken 或 refreshToken');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'bohrium') {
            const parsed = parseBohriumSessionInput(rawCreds);
            if (!parsed.hasCredential) {
                throw new Error('Bohrium 凭证缺少 brmToken 或 cpa_ API Key');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        if (channelId === 'magpie') {
            const parsed = parseMagpieCredentialsInput(rawCreds);
            for (const k of ['baseUrl', 'endpoint', 'url', 'gatewayUrl', 'gateway_url', 'base_url', 'apiKey', 'key', 'token', 'accessKey', 'authorization', 'appId', 'app_id', 'agent', 'caller', 'clientId', 'pin', 'accountPin', 'account', 'upstreamProtocol', 'protocol', 'session', 'magpieSession', 'sessionId'])
                delete rawCreds[k];
            Object.assign(rawCreds, parsed.credentials);
            return rawCreds;
        }
        if (channelId === 'loomy') {
            const parsed = parseLoomySessionInput(rawCreds);
            if (!parsed.credentials.accessToken && !parsed.credentials.webSessionCookie) {
                throw new Error('Loomy 凭证缺少 Session Token 或 loomy_web_session Cookie');
            }
            return { ...rawCreds, ...parsed.credentials };
        }
        return rawCreds;
    };
    app.get('/api/channels/:channelId/accounts/:accountId/export-credential', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
            return reply.code(403).send({ error: '禁止跨站导出账号凭证' });
        }
        const accountId = String(req.params.accountId || '').trim();
        const acc = deps.accountRepo.getById(channelId, accountId);
        if (!acc) {
            return reply.code(404).send({ error: '账号不存在' });
        }
        if (acc.credentials?.__decryptionError) {
            return reply.code(500).send({ error: '当前账号凭证解密失败，请检查 CREDENTIAL_MASTER_KEY 配置' });
        }
        const pod = deps.registry[channelId];
        const portableCreds = sanitizePortableCredentials(channelId, acc.credentials);
        const portableFp = acc.fingerprint && typeof acc.fingerprint === 'object'
            ? JSON.parse(JSON.stringify(acc.fingerprint))
            : {};
        const bundle = {
            format: 'cph-account-credential',
            version: 1,
            exportedAt: new Date().toISOString(),
            channelId,
            channelName: pod.meta.name,
            channelBadge: pod.meta.badge || pod.meta.shortName || channelId,
            account: {
                name: acc.name,
                maxConcurrency: acc.maxConcurrency,
                priority: acc.priority,
                weight: acc.weight ?? 10,
                credentials: portableCreds,
                fingerprint: portableFp,
            },
        };
        const safeSlug = String(acc.name || acc.id).replace(/[\\/:*?"<>|\r\n\s]+/g, '_').slice(0, 48) || acc.id;
        const fileName = `cph-cred-${channelId}-${safeSlug}.json`;
        const wantDownload = String(req.query?.download || '').toLowerCase();
        if (wantDownload === '1' || wantDownload === 'true') {
            const safeAscii = fileName.replace(/[^\w.-]/g, '_');
            const encodedUtf8 = encodeURIComponent(fileName);
            return reply
                .header('Content-Type', 'application/json; charset=utf-8')
                .header('Content-Disposition', `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`)
                .send(JSON.stringify(bundle, null, 2));
        }
        return {
            ok: true,
            fileName,
            channelId,
            accountId: acc.id,
            accountName: acc.name,
            renewal: evaluateAccountRenewal(acc),
            credentialKeys: Object.keys(portableCreds),
            hasFingerprint: Object.keys(portableFp).length > 0,
            bundle,
        };
    });
    app.post('/api/channels/:channelId/accounts/import-credential', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const pod = deps.registry[channelId];
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        let rawPayload = body.payload !== undefined ? body.payload : body;
        if (typeof rawPayload === 'string') {
            const trimmed = rawPayload.trim();
            if (!trimmed) {
                return reply.code(400).send({ error: '请粘贴凭证 JSON 或选择导出的 .json 凭证文件' });
            }
            try {
                rawPayload = JSON.parse(trimmed);
            }
            catch {
                return reply.code(400).send({ error: '凭证 JSON 格式无效，请确认粘贴了完整的 JSON 内容' });
            }
        }
        if (!rawPayload || typeof rawPayload !== 'object') {
            return reply.code(400).send({ error: '无效的凭证导入内容' });
        }
        const rawList = Array.isArray(rawPayload)
            ? rawPayload
            : Array.isArray(rawPayload.accounts) && rawPayload.format !== 'cph-account-credential'
                ? rawPayload.accounts
                : [rawPayload];
        if (rawList.length === 0) {
            return reply.code(400).send({ error: '凭证导入列表为空' });
        }
        const onDuplicate = ['create', 'update', 'skip'].includes(body.onDuplicate) ? body.onDuplicate : 'create';
        const customNameOverride = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '';
        const overrideMaxConc = parseOptionalNumber(body.maxConcurrency);
        const overridePrio = parseOptionalNumber(body.priority);
        const overrideWeight = parseOptionalNumber(body.weight);
        // Default to auto round-robin proxy when caller omits proxyMode & proxyId on credential import
        const proxyInput = (body.proxyMode === undefined && body.proxyId === undefined)
            ? { proxyMode: 'auto', proxyId: '' }
            : { proxyMode: body.proxyMode, proxyId: body.proxyId };

        // Validate explicit bound proxy existence upfront before mutating anything (per-item cap checked on creation)
        const explicitNonAuto = String(proxyInput.proxyMode || '').toLowerCase() !== 'auto' && String(proxyInput.proxyId || '') !== '__auto__';
        if (explicitNonAuto) {
            try {
                resolveRequestedProxy(channelId, proxyInput, { advance: false, skipCapCheck: true });
            }
            catch (err) {
                return reply.code(err?.statusCode || 400).send({ error: err?.message || '所选代理节点不存在于全局代理池' });
            }
        }

        const existingList = deps.accountRepo.listByChannel(channelId);
        const existingBySig = new Map(existingList.map((a) => [buildCredentialDuplicateKey(channelId, a.credentials), a]));
        const importedAccounts = [];
        const assignedProxies = [];
        const errors = [];
        let importedCount = 0;
        let updatedCount = 0;
        let skippedCount = 0;

        for (let i = 0; i < rawList.length; i++) {
            const entry = rawList[i];
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                errors.push(`第 ${i + 1} 项不是有效的 JSON 对象`);
                continue;
            }
            const isBundle = entry.format === 'cph-account-credential' || (entry.account && typeof entry.account === 'object' && entry.account.credentials && typeof entry.account.credentials === 'object');
            const srcChannelId = typeof entry.channelId === 'string' && entry.channelId.trim() ? entry.channelId.trim() : null;
            if (srcChannelId && srcChannelId !== channelId) {
                const srcName = deps.registry[srcChannelId]?.meta?.name || entry.channelName || srcChannelId;
                errors.push(`该凭证属于渠道「${srcName} (${srcChannelId})」，请切换到对应反代专区后再导入`);
                continue;
            }
            const srcAccount = isBundle ? (entry.account || {}) : entry;
            const rawCredObj = isBundle
                ? srcAccount.credentials
                : (entry.credentials && typeof entry.credentials === 'object' && !Array.isArray(entry.credentials) ? entry.credentials : entry);
            if (!rawCredObj || typeof rawCredObj !== 'object' || Array.isArray(rawCredObj) || Object.keys(rawCredObj).length === 0) {
                errors.push(`第 ${i + 1} 项缺少有效的 credentials 凭证字段`);
                continue;
            }
            let normalizedCreds;
            try {
                normalizedCreds = isBundle
                    ? sanitizePortableCredentials(channelId, rawCredObj)
                    : sanitizePortableCredentials(channelId, normalizeRawImportedCredentials(channelId, rawCredObj));
            }
            catch (err) {
                errors.push(err?.message || `第 ${i + 1} 项凭证解析失败`);
                continue;
            }
            if (!normalizedCreds || Object.keys(normalizedCreds).length === 0) {
                errors.push(`第 ${i + 1} 项解析后凭证为空`);
                continue;
            }
            const importedFp = srcAccount.fingerprint && typeof srcAccount.fingerprint === 'object' && !Array.isArray(srcAccount.fingerprint)
                ? JSON.parse(JSON.stringify(srcAccount.fingerprint))
                : {};
            const baseName = (customNameOverride && rawList.length === 1)
                ? customNameOverride
                : customNameOverride
                    ? `${customNameOverride}-${i + 1}`
                    : (typeof srcAccount.name === 'string' && srcAccount.name.trim())
                        ? srcAccount.name.trim()
                        : `${pod.meta.shortName}-导入-${Date.now().toString().slice(-4)}`;

            const dupSig = buildCredentialDuplicateKey(channelId, normalizedCreds);
            const dupAcc = existingBySig.get(dupSig);
            if (dupAcc) {
                if (onDuplicate === 'skip') {
                    skippedCount++;
                    continue;
                }
                if (onDuplicate === 'update') {
                    const nextFp = Object.keys(importedFp).length > 0 ? { ...(dupAcc.fingerprint || {}), ...importedFp } : dupAcc.fingerprint;
                    const upd = deps.accountRepo.update(channelId, dupAcc.id, {
                        name: customNameOverride ? baseName : dupAcc.name,
                        credentials: normalizedCreds,
                        fingerprint: nextFp,
                        cooldownUntil: null,
                        lastError: null,
                    });
                    deps.cooldownRepo?.clearAccountCooldowns?.(dupAcc.id);
                    if (channelId === 'custom-api') {
                        clearCustomApiKeyCooldowns(dupAcc.id);
                        materializeCustomApiSeedModels(upd);
                    }
                    else if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(channelId)) {
                        triggerBestEffortChannelModelSync(channelId, upd.id);
                    }
                    triggerBestEffortQuotaProbe(channelId, upd.id);
                    importedAccounts.push(deps.accountRepo.toPublicAccount(upd));
                    updatedCount++;
                    continue;
                }
            }

            let resolvedPx;
            try {
                resolvedPx = resolveRequestedProxy(channelId, proxyInput, { advance: true });
            }
            catch (err) {
                errors.push(err?.message || '分配代理失败');
                continue;
            }

            const finalMaxConc = typeof overrideMaxConc === 'number'
                ? Math.max(1, Math.round(overrideMaxConc))
                : (Number.isFinite(Number(srcAccount.maxConcurrency)) ? Math.max(1, Math.round(Number(srcAccount.maxConcurrency))) : pod.meta.defaultMaxConcurrency);
            const finalPrio = typeof overridePrio === 'number'
                ? overridePrio
                : (Number.isFinite(Number(srcAccount.priority)) ? Number(srcAccount.priority) : 100);
            const finalWeight = typeof overrideWeight === 'number'
                ? Math.min(100, Math.max(1, Math.round(overrideWeight)))
                : (Number.isFinite(Number(srcAccount.weight)) ? Math.min(100, Math.max(1, Math.round(Number(srcAccount.weight)))) : 10);

            const created = deps.accountRepo.create(channelId, {
                name: baseName,
                enabled: body.enabled !== false,
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                maxConcurrency: finalMaxConc,
                priority: finalPrio,
                weight: finalWeight,
                credentials: normalizedCreds,
                fingerprint: importedFp,
            });
            const mergedFp = Object.keys(importedFp).length > 0
                ? { ...ensureAccountFingerprint(created), ...importedFp }
                : ensureAccountFingerprint(created);
            const updated = deps.accountRepo.update(channelId, created.id, { fingerprint: mergedFp }) || created;
            existingBySig.set(dupSig, updated);
            if (channelId === 'custom-api') {
                materializeCustomApiSeedModels(updated);
                triggerBestEffortCustomApiModelSync(updated.id);
            }
            else if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(channelId)) {
                triggerBestEffortChannelModelSync(channelId, updated.id);
            }
            triggerBestEffortQuotaProbe(channelId, updated.id);
            deps.scheduler.triggerOneTimeActivitiesForAccount?.(channelId, updated.id);
            importedAccounts.push(deps.accountRepo.toPublicAccount(updated));
            assignedProxies.push({
                accountId: updated.id,
                accountName: updated.name,
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                proxyLabel: resolvedPx.proxy?.label || (resolvedPx.proxyMode === 'bound' ? resolvedPx.proxyId : '直连'),
            });
            importedCount++;
        }

        if (importedCount === 0 && updatedCount === 0 && skippedCount === 0 && errors.length > 0) {
            const isCapErr = errors.some((e) => /上限/.test(String(e)));
            return reply.code(isCapErr ? 409 : 400).send({ error: errors[0], errors });
        }
        deps.responseCache?.clear?.();
        return {
            ok: true,
            channelId,
            importedCount,
            updatedCount,
            skippedCount,
            errorCount: errors.length,
            errors,
            accounts: importedAccounts,
            assignedProxies,
        };
    });
    // ── Remote Headless Linux Login (Pre-Login Proxy Binding & Cloud Isolated Browser) ──
    app.get('/api/channels/:channelId/login/capabilities', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return {
            channelId,
            cloudBrowserAvailable: deps.loginManager.browserManager.isAvailable(),
            inviteSupport: CHANNEL_INVITE_SUPPORT[channelId] || null,
        };
    });
    app.post('/api/channels/:channelId/login/start', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        let resolvedPx = null;
        try {
            const isModelScopeBatch = (channelId === 'modelscope-cn' || channelId === 'modelscope-intl');
            const wantsAuto = String(body.proxyMode || '').trim().toLowerCase() === 'auto' || String(body.proxyId || '').trim() === '__auto__';
            resolvedPx = resolveRequestedProxy(channelId, body, { advance: false });
            const result = await deps.loginManager.start({
                channelId,
                mode: body.mode,
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                autoProxyRotate: Boolean(isModelScopeBatch && wantsAuto),
                accountName: body.accountName ? String(body.accountName) : undefined,
                useCloudBrowser: Boolean(body.useCloudBrowser),
                allowGoogleOAuth: Boolean(body.allowGoogleOAuth),
                oauthVendor: body.oauthVendor === 'google' ? 'google' : body.oauthVendor === 'zai' ? 'zai' : undefined,
                captchaVerifyParam: body.captchaVerifyParam ? String(body.captchaVerifyParam) : undefined,
                deviceId: body.deviceId ? String(body.deviceId) : undefined,
                phone: body.phone ? String(body.phone) : undefined,
                password: body.password ? String(body.password) : undefined,
                accessToken: body.accessToken ? String(body.accessToken) : undefined,
                personalToken: body.personalToken ? String(body.personalToken) : undefined,
                refreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
                jwt: body.jwt ? String(body.jwt) : undefined,
                apiKey: body.apiKey ? String(body.apiKey) : undefined,
                uid: body.uid ? String(body.uid) : undefined,
                domain: body.domain ? String(body.domain) : undefined,
                enterpriseId: body.enterpriseId ? String(body.enterpriseId) : undefined,
                endpoint: body.endpoint ? String(body.endpoint) : undefined,
                appId: body.appId ? String(body.appId) : undefined,
                pin: body.pin ? String(body.pin) : undefined,
                gatewayUrl: body.gatewayUrl ? String(body.gatewayUrl) : undefined,
                machineId: body.machineId ? String(body.machineId) : undefined,
                zcodePlan: body.zcodePlan ? String(body.zcodePlan) : undefined,
                email: body.email ? String(body.email) : undefined,
                baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
                upstreamProtocol: body.upstreamProtocol ? String(body.upstreamProtocol) : undefined,
                engineMode: body.engineMode ? String(body.engineMode) : undefined,
                engineBaseUrl: body.engineBaseUrl ? String(body.engineBaseUrl) : undefined,
                customHeaders: body.customHeaders ? String(body.customHeaders) : undefined,
                supportedModels: body.supportedModels ? String(body.supportedModels) : undefined,
                sessionJson: body.sessionJson ? String(body.sessionJson) : undefined,
                accessKey: body.accessKey ? String(body.accessKey) : undefined,
                secretKey: body.secretKey ? String(body.secretKey) : undefined,
                securityToken: body.securityToken ? String(body.securityToken) : undefined,
                orgId: body.orgId ? String(body.orgId) : undefined,
                cookieHeader: body.cookieHeader ? String(body.cookieHeader) : undefined,
                cookies: body.cookies && typeof body.cookies === 'object' ? body.cookies : undefined,
                language: body.language ? String(body.language) : undefined,
                modelAppKey: body.modelAppKey ? String(body.modelAppKey) : undefined,
                modelAppSecret: body.modelAppSecret ? String(body.modelAppSecret) : undefined,
                maasBaseUrl: body.maasBaseUrl ? String(body.maasBaseUrl) : undefined,
                profile: body.profile ? String(body.profile) : undefined,
                workToken: body.workToken ? String(body.workToken) : undefined,
                webRefreshToken: body.webRefreshToken ? String(body.webRefreshToken) : undefined,
                quickProvider: body.quickProvider ? String(body.quickProvider) : undefined,
                region: body.region ? String(body.region) : undefined,
                tenantUrl: body.tenantUrl ? String(body.tenantUrl) : undefined,
                idToken: body.idToken ? String(body.idToken) : undefined,
                clientId: body.clientId ? String(body.clientId) : undefined,
                clientSecret: body.clientSecret ? String(body.clientSecret) : undefined,
                accountId: body.accountId ? String(body.accountId) : undefined,
                projectId: body.projectId ? String(body.projectId) : undefined,
                brmToken: body.brmToken ? String(body.brmToken) : undefined,
                inviteRef: body.inviteRef ? String(body.inviteRef) : (body.inviteCode ? String(body.inviteCode) : undefined),
                inviteCode: body.inviteCode ? String(body.inviteCode) : (body.inviteRef ? String(body.inviteRef) : undefined),
            });
            if (!(isModelScopeBatch && wantsAuto)) {
                commitAutoProxyIfNeeded(resolvedPx);
            }
            if (result.account) {
                if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(channelId)) {
                    triggerBestEffortChannelModelSync(channelId, result.account.id);
                }
                triggerBestEffortQuotaProbe(channelId, result.account.id);
            }
            if (Array.isArray(result.accounts)) {
                for (const a of result.accounts) {
                    triggerBestEffortQuotaProbe(channelId, a.id);
                }
            }
            return {
                ...result,
                ...(resolvedPx.autoAssigned ? {
                    assignedProxy: resolvedPx.proxy
                        ? { id: resolvedPx.proxy.id, label: resolvedPx.proxy.label, protocol: resolvedPx.proxy.protocol, exitIp: resolvedPx.proxy.exitIp }
                        : null,
                } : {}),
                account: result.account ? deps.accountRepo.toPublicAccount(result.account) : undefined,
                accounts: result.accounts ? result.accounts.map((a) => deps.accountRepo.toPublicAccount(a)) : undefined,
            };
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发起远程登录失败',
                ...(err?.captchaFailed ? { captchaFailed: true } : {}),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/autoclaw-cn/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('autoclaw-cn', body, { advance: false });
            const res = await deps.loginManager.sendAutoClawSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captchaVerifyParam: body.captchaVerifyParam ? String(body.captchaVerifyParam) : undefined,
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送短信验证码失败',
                ...(err?.captchaFailed ? { captchaFailed: true } : {}),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/autoclaw-cn/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyAutoClawSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('autoclaw-cn', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '短信验证码登录失败' });
        }
    });
    app.get('/api/channels/raccoon/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('raccoon', q, { advance: false });
            return await deps.loginManager.getRaccoonCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取小浣熊滑块配置失败' });
        }
    });
    app.post('/api/channels/raccoon/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('raccoon', body, { advance: false });
            return await deps.loginManager.getRaccoonCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取小浣熊滑块配置失败' });
        }
    });
    app.post('/api/channels/raccoon/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('raccoon', body, { advance: false });
            const res = await deps.loginManager.sendRaccoonSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                nationCode: body.nationCode ? String(body.nationCode) : undefined,
                captchaVerifyParam: String(body.captchaVerifyParam || body.captcha_param || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送小浣熊短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.get('/api/channels/loomy/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('loomy', q, { advance: false });
            return await deps.loginManager.getLoomyCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 Loomy 极验滑块配置失败' });
        }
    });
    app.post('/api/channels/loomy/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('loomy', body, { advance: false });
            return await deps.loginManager.getLoomyCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 Loomy 极验滑块配置失败' });
        }
    });
    app.post('/api/channels/loomy/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('loomy', body, { advance: false });
            const res = await deps.loginManager.sendLoomySms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captcha: body.captcha,
                lot_number: body.lot_number,
                captcha_output: body.captcha_output,
                pass_token: body.pass_token,
                gen_time: body.gen_time,
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
                endpoint: body.endpoint ? String(body.endpoint) : undefined,
                upstreamProtocol: body.upstreamProtocol ? String(body.upstreamProtocol) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            const safeMsg = String(err?.message || '发送讯飞 Loomy 短信验证码失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[LoomyLogin] sms/send failed: ${safeMsg}${rotated ? ' (auto proxy rotated)' : ''}`);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送讯飞 Loomy 短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/loomy/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyLoomySms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('loomy', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            const safeMsg = String(err?.message || '讯飞 Loomy 短信验证码登录失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[LoomyLogin] sms/verify failed: ${safeMsg}`);
            return reply.code(400).send({ error: err?.message || '讯飞 Loomy 短信验证码登录失败' });
        }
    });
    app.post('/api/channels/raccoon/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyRaccoonSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('raccoon', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '小浣熊短信验证码登录失败' });
        }
    });
    app.get('/api/channels/phanthy-work/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('phanthy-work', q, { advance: false });
            return await deps.loginManager.getPhanthyWorkCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId, q.baseUrl ? String(q.baseUrl) : '');
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 PhanthyWork 腾讯安全滑块配置失败' });
        }
    });
    app.post('/api/channels/phanthy-work/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('phanthy-work', body, { advance: false });
            return await deps.loginManager.getPhanthyWorkCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId, body.baseUrl ? String(body.baseUrl) : '');
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 PhanthyWork 腾讯安全滑块配置失败' });
        }
    });
    app.post('/api/channels/phanthy-work/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('phanthy-work', body, { advance: false });
            const res = await deps.loginManager.sendPhanthyWorkSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captchaTicket: String(body.captchaTicket || body.ticket || ''),
                captchaRandstr: String(body.captchaRandstr || body.randstr || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
                baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            const safeMsg = String(err?.message || '发送 PhanthyWork 短信验证码失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[PhanthyWorkLogin] sms/send failed: ${safeMsg}${rotated ? ' (auto proxy rotated)' : ''}`);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送 PhanthyWork 短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/phanthy-work/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyPhanthyWorkSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode !== undefined ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('phanthy-work', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            const safeMsg = String(err?.message || 'PhanthyWork 短信验证码登录失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[PhanthyWorkLogin] sms/verify failed: ${safeMsg}`);
            return reply.code(400).send({ error: err?.message || 'PhanthyWork 短信验证码登录失败' });
        }
    });
    app.post('/api/channels/autoclaw-intl/login/oauth-captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('autoclaw-intl', body, { advance: false });
            const cfg = await deps.loginManager.getAutoClawOauthCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
            return cfg;
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 AutoClaw 国际版滑块配置失败' });
        }
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/open', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const body = req.body || {};
        try {
            const browser = await deps.loginManager.openCloudBrowser(channelId, loginId, {
                allowGoogleOAuth: Boolean(body.allowGoogleOAuth),
            });
            return {
                ok: true,
                session: deps.loginManager.getStatus(loginId),
                browser: browser.getSnapshot(),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '启动云端隔离浏览器失败' });
        }
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/google-oauth', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const body = req.body || {};
        try {
            const allow = body.allow !== false;
            const res = deps.loginManager.setCloudBrowserGoogleOAuth(channelId, loginId, allow);
            if (allow && body.reload) {
                const browser = deps.loginManager.browserManager.get(loginId);
                await browser?.dispatchInput?.({ type: 'reload' })?.catch?.(() => {});
            }
            return { ok: true, ...res };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '切换 Google OAuth 放行状态失败' });
        }
    });
    app.get('/api/channels/:channelId/login/:loginId/browser/stream', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        const browser = deps.loginManager.browserManager.get(loginId);
        if (!browser) {
            return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
        }
        reply.hijack();
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        const sseHeaders = {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        };
        if (origin && deps.isAllowedAdminOrigin?.(req, origin)) {
            sseHeaders['Access-Control-Allow-Origin'] = origin;
            sseHeaders['Access-Control-Allow-Credentials'] = 'true';
            sseHeaders.Vary = 'Origin';
        }
        req.raw.socket?.setNoDelay?.(true);
        reply.raw.writeHead(200, sseHeaders);
        reply.raw.flushHeaders?.();
        let closed = false;
        let backpressured = false;
        let pendingFrame = null;
        const MAX_BUFFERED_BYTES = 48 * 1024;
        const sendEvent = (event, data) => {
            if (closed || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            try {
                reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
            catch {
                // ignore write race
            }
        };
        const sendFrame = (frame) => {
            if (closed || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            if (backpressured || reply.raw.writableLength > MAX_BUFFERED_BYTES) {
                pendingFrame = frame;
                return;
            }
            try {
                const ok = reply.raw.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
                if (!ok) {
                    backpressured = true;
                    reply.raw.once('drain', () => {
                        backpressured = false;
                        const next = pendingFrame;
                        pendingFrame = null;
                        if (next && !closed)
                            sendFrame(next);
                    });
                }
            }
            catch {
                cleanup();
            }
        };
        let unsubFrame = null;
        let unsubClose = null;
        let unsubDiag = null;
        let statusTimer = null;
        let keepaliveTimer = null;
        const cleanup = () => {
            if (closed)
                return;
            closed = true;
            pendingFrame = null;
            if (unsubFrame) {
                unsubFrame();
                unsubFrame = null;
            }
            if (unsubClose) {
                unsubClose();
                unsubClose = null;
            }
            if (unsubDiag) {
                unsubDiag();
                unsubDiag = null;
            }
            if (statusTimer) {
                clearInterval(statusTimer);
                statusTimer = null;
            }
            if (keepaliveTimer) {
                clearInterval(keepaliveTimer);
                keepaliveTimer = null;
            }
            try {
                if (!reply.raw.writableEnded)
                    reply.raw.end();
            }
            catch {
                // ignore
            }
        };
        req.raw.once('close', cleanup);
        reply.raw.once('close', cleanup);
        sendEvent('status', status);
        const hadFrame = Boolean(browser.getLatestFrame());
        if (typeof browser.onDiagnostic === 'function') {
            unsubDiag = browser.onDiagnostic((diag) => {
                sendEvent('diagnostic', diag);
            });
        }
        unsubFrame = browser.onFrame((frame) => {
            sendFrame(frame);
        });
        if (!hadFrame) {
            void browser.captureSingleFrame();
        }
        unsubClose = browser.onClose((reason) => {
            const latestStatus = deps.loginManager.getStatus(loginId);
            if (latestStatus)
                sendEvent('status', latestStatus);
            sendEvent('closed', { reason });
            cleanup();
        });
        let lastStatusSig = `${status.status}|${status.hint}|${status.error || ''}`;
        statusTimer = setInterval(() => {
            const cur = deps.loginManager.getStatus(loginId);
            if (!cur) {
                sendEvent('closed', { reason: '会话已失效' });
                cleanup();
                return;
            }
            const sig = `${cur.status}|${cur.hint}|${cur.error || ''}`;
            if (sig !== lastStatusSig) {
                lastStatusSig = sig;
                sendEvent('status', cur);
            }
            if (cur.status !== 'pending') {
                sendEvent('closed', { reason: cur.status });
                cleanup();
            }
        }, 1500);
        keepaliveTimer = setInterval(() => {
            if (closed || backpressured || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            try {
                reply.raw.write(': keepalive\n\n');
            }
            catch {
                cleanup();
            }
        }, 10_000);
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/input', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        const browser = deps.loginManager.browserManager.get(loginId);
        if (!browser) {
            return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
        }
        const body = req.body || {};
        if (!body.type) {
            return reply.code(400).send({ error: '缺少输入指令 type' });
        }
        try {
            await browser.dispatchInput(body);
            return { ok: true };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '发送交互指令失败' });
        }
    });
    app.post('/api/channels/:channelId/login/submit-callback', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        try {
            const res = await deps.loginManager.submitCallback(channelId, String(body.loginId || ''), String(body.callbackUrl || ''));
            if (res.account?.id) {
                triggerBestEffortQuotaProbe(channelId, res.account.id);
            }
            return {
                session: res.session,
                account: res.account ? deps.accountRepo.toPublicAccount(res.account) : null,
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '提交回调换证失败' });
        }
    });
    app.get('/api/channels/:channelId/login/status/:loginId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        return { session: status };
    });
    app.post('/api/channels/:channelId/login/cancel/:loginId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        return { canceled: deps.loginManager.cancel(loginId) };
    });
    // ── Proxies (backward-compatible aliases delegating to unified Global Proxy Pool) ──
    app.get('/api/channels/:channelId/proxies', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return { channelId, proxies: deps.proxyRepo.listAll() };
    });
    app.post('/api/channels/:channelId/proxies', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        try {
            if (typeof body.batchText === 'string') {
                const defaultProtocol = String(body.defaultProtocol || 'socks5h').trim().toLowerCase() || 'socks5h';
                const lines = body.batchText
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .filter((l) => l && !l.startsWith('#'));
                const created = [];
                const errors = [];
                lines.forEach((line, idx) => {
                    const [urlPart, ...rest] = line.split(/\s+/);
                    const labelPart = rest.join(' ').trim();
                    try {
                        const normalizedUrl = normalizeFlexibleProxyLine(urlPart, defaultProtocol);
                        created.push(deps.proxyRepo.createOrReuse({ url: normalizedUrl, label: labelPart || `节点-${idx + 1}` }, 'global').proxy);
                    }
                    catch (lineErr) {
                        errors.push({ line, error: lineErr?.message || '格式无效' });
                    }
                });
                if (created.length === 0 && errors.length > 0) {
                    return reply.code(400).send({ error: `批量导入代理全部失败: ${errors[0].error}`, errors });
                }
                return { count: created.length, proxies: created, errors };
            }
            const res = deps.proxyRepo.createOrReuse({ label: body.label, url: String(body.url || '') }, 'global');
            return { proxy: res.proxy, reused: res.reused };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '添加代理失败' });
        }
    });
    app.post('/api/channels/:channelId/proxies/:proxyId/test', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const proxyId = String(req.params.proxyId);
        const proxy = deps.proxyRepo.getById(proxyId);
        if (!proxy)
            return reply.code(404).send({ error: '代理不存在' });
        let httpsAgent = null;
        let httpAgent = null;
        try {
            const tcp = await tcpPingHost(proxy.host, proxy.port, 3500);
            if (!tcp.ok)
                throw new Error(`代理端口不可达 (${tcp.error})`);
            httpsAgent = buildAgentForProxyUrl(proxy.url, 'https:');
            httpAgent = (proxy.protocol === 'http' || proxy.protocol === 'https')
                ? buildAgentForProxyUrl(proxy.url, 'http:')
                : httpsAgent;
            const raceAbort = new AbortController();
            const runProbe = async (url, isHttp, parseFn) => {
                const t0 = Date.now();
                const res = await deps.transport.requestWithExplicitProxy('bound', proxy, {
                    method: 'GET',
                    url,
                    headers: { 'User-Agent': 'curl/8.5' },
                    timeoutMs: 5500,
                    signal: raceAbort.signal,
                    reuseAgent: isHttp ? httpAgent : httpsAgent,
                });
                if (res.status < 200 || res.status >= 300)
                    throw new Error(`HTTP ${res.status}`);
                const parsed = parseFn(res.data);
                if (!parsed || !parsed.exitIp)
                    throw new Error('empty geoip');
                return { ...parsed, latencyMs: Math.max(1, Date.now() - t0) };
            };
            let winner;
            try {
                winner = await Promise.any([
                    runProbe('http://myip.ipip.net/json', true, (d) => d?.ret === 'ok' && d?.data?.ip
                        ? { exitIp: String(d.data.ip).trim(), exitRegion: Array.from(new Set((d.data.location || []).filter(Boolean))).slice(0, 3).join(' · ') || '连通正常' }
                        : null),
                    runProbe('http://ip-api.com/json/?fields=status,countryCode,regionName,city,as,isp,query', true, (d) => d?.status === 'success' && d?.query
                        ? { exitIp: String(d.query).trim(), exitRegion: [d.countryCode, d.city || d.regionName, d.isp].filter(Boolean).join(' · ') || '连通正常' }
                        : null),
                    runProbe('https://ipinfo.io/json', false, (d) => d?.ip
                        ? { exitIp: String(d.ip).trim(), exitRegion: [d.country, d.city || d.region].filter(Boolean).join(' · ') || '连通正常' }
                        : null),
                ]);
            }
            catch (aggErr) {
                const firstErr = Array.isArray(aggErr?.errors) && aggErr.errors[0] ? aggErr.errors[0].message : aggErr?.message;
                throw new Error(firstErr || '所有出口探针均超时或不可达');
            }
            finally {
                raceAbort.abort();
            }
            const exitRegion = `${winner.exitRegion} · 握手 ${tcp.latencyMs}ms`;
            deps.proxyRepo.updateCheckResult(proxyId, {
                probeOk: true,
                exitIp: winner.exitIp,
                exitRegion,
                latencyMs: winner.latencyMs,
                lastError: null,
            });
            return { ok: true, exitIp: winner.exitIp, exitRegion, latencyMs: winner.latencyMs, tcpLatencyMs: tcp.latencyMs, protocol: proxy.protocol };
        }
        catch (err) {
            const errMsg = err?.message || '代理连通性测试失败';
            deps.proxyRepo.updateCheckResult(proxyId, {
                probeOk: false,
                exitIp: null,
                exitRegion: null,
                latencyMs: null,
                lastError: errMsg,
            });
            return reply.code(502).send({ ok: false, error: errMsg });
        }
        finally {
            try { httpsAgent?.destroy(); } catch {}
            if (httpAgent && httpAgent !== httpsAgent) {
                try { httpAgent.destroy(); } catch {}
            }
        }
    });
    app.delete('/api/channels/:channelId/proxies/:proxyId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const proxyId = String(req.params.proxyId);
        let disabledAccountCount = 0;
        for (const cid of CHANNEL_IDS) {
            for (const acc of deps.accountRepo.listByChannel(cid)) {
                const profiles = cid === 'custom-api' ? acc?.credentials?._keyProfiles : null;
                const matchesKeyProxy = Boolean(profiles && typeof profiles === 'object' && !Array.isArray(profiles) && Object.values(profiles).some((p) => p && p.proxyMode === 'bound' && p.proxyId === proxyId));
                if (acc.proxyId === proxyId || matchesKeyProxy) {
                    deps.transport.agentFactory.evictAccount(acc.id);
                    if (acc.proxyId === proxyId && acc.proxyMode === 'bound') {
                        deps.accountRepo.update(cid, acc.id, {
                            enabled: false,
                            lastError: '绑定的代理节点已被删除，已自动停用并保持 Fail-Closed 防止直连泄漏',
                        });
                        disabledAccountCount++;
                    }
                }
            }
        }
        const deleted = deps.proxyRepo.delete(proxyId);
        return { deleted, disabledAccountCount };
    });
    // In-memory read-only activity eligibility preview cache: channelId -> accountId -> activityId -> preview
    const activityPreviewCache = new Map();
    const PREVIEW_TTL_MS = 15 * 60_000;
    const bjDayOf = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
    const getFreshPreviews = (channelId) => {
        const raw = activityPreviewCache.get(channelId);
        if (!raw)
            return {};
        const now = Date.now();
        const today = bjDayOf(now);
        const out = {};
        let dirty = false;
        for (const [accId, actMap] of Object.entries(raw)) {
            const cleanAct = {};
            for (const [actId, item] of Object.entries(actMap || {})) {
                const ts = Number(item?.checkedAt || 0);
                if (ts > 0 && now - ts <= PREVIEW_TTL_MS && bjDayOf(ts) === today) {
                    cleanAct[actId] = item;
                }
                else {
                    dirty = true;
                }
            }
            if (Object.keys(cleanAct).length > 0)
                out[accId] = cleanAct;
        }
        if (dirty)
            activityPreviewCache.set(channelId, out);
        return out;
    };
    const isPreviewAuthError = (mapOrMsg) => {
        const re = /\b401\b|\b403\b|token_expired|token.*expir|invalid.?token|token.?invalid|not.?login|unauthorized|jwt.*失效|凭证.*失效|登录.*过期|未登录|已失效|重新登录/i;
        if (typeof mapOrMsg === 'string')
            return re.test(mapOrMsg);
        if (mapOrMsg && typeof mapOrMsg === 'object') {
            return Object.values(mapOrMsg).some((v) => v?.status === 'error' && re.test(`${v.label || ''} ${v.detail || ''}`));
        }
        return false;
    };
    // ── Channel-Exclusive Activities & Check-in ─────────────────────────
    app.get('/api/channels/:channelId/activities', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const pod = deps.registry[channelId];
        return {
            channelId,
            activities: pod.meta.activities,
            recentLogs: deps.statsRepo.listActivityLogs(channelId, 50),
            latestByAccount: deps.statsRepo.getLatestActivitiesByChannel(channelId),
            previewsByAccount: getFreshPreviews(channelId),
            supportsPreview: Boolean(pod.previewActivities),
            scheduleStatus: deps.scheduler.getChannelScheduleStatus?.(channelId) || { jobs: [], running: [], pendingRetries: [] },
        };
    });
    app.post('/api/channels/:channelId/activities/preview', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const pod = deps.registry[channelId];
        const body = req.body || {};
        const targetAccountId = body.accountId ? String(body.accountId) : null;
        const accounts = targetAccountId
            ? [deps.accountRepo.getById(channelId, targetAccountId)].filter(Boolean)
            : deps.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
        const existingCache = { ...getFreshPreviews(channelId) };
        const updatedForRequest = {};
        const tryRefreshForPreview = async (acc) => {
            try {
                return (await refreshAccountLocked(channelId, pod, acc, { requireEnabled: true }))?.account ?? null;
            }
            catch {
                return null;
            }
        };
        for (let acc of accounts) {
            if (!acc)
                continue;
            if (!pod.previewActivities) {
                updatedForRequest[acc.id] = {};
                continue;
            }
            try {
                let map = await pod.previewActivities(acc);
                if (isPreviewAuthError(map)) {
                    const refreshed = await tryRefreshForPreview(acc);
                    if (refreshed) {
                        acc = refreshed;
                        map = await pod.previewActivities(acc);
                    }
                }
                existingCache[acc.id] = map;
                updatedForRequest[acc.id] = map;
            }
            catch (err) {
                const msg = err?.message || String(err);
                if (isPreviewAuthError(msg)) {
                    const refreshed = await tryRefreshForPreview(acc);
                    if (refreshed) {
                        try {
                            const map = await pod.previewActivities(refreshed);
                            existingCache[acc.id] = map;
                            updatedForRequest[acc.id] = map;
                            continue;
                        }
                        catch {
                            // fall through to error map
                        }
                    }
                }
                const errMap = {};
                for (const act of pod.meta.activities) {
                    if (act.category !== 'quota' && act.category !== 'maintenance') {
                        errMap[act.id] = {
                            activityId: act.id,
                            status: 'error',
                            label: '探测失败',
                            detail: msg,
                            checkedAt: Date.now(),
                        };
                    }
                }
                existingCache[acc.id] = errMap;
                updatedForRequest[acc.id] = errMap;
            }
        }
        const mergedCache = { ...getFreshPreviews(channelId), ...updatedForRequest };
        activityPreviewCache.set(channelId, mergedCache);
        return {
            channelId,
            supportsPreview: Boolean(pod.previewActivities),
            probedAccounts: accounts.length,
            previewsByAccount: mergedCache,
            updatedPreviews: updatedForRequest,
        };
    });
    app.post('/api/channels/:channelId/activities/apply-recommended', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        const res = deps.scheduler.applyRecommendedSchedules(channelId);
        return { ok: true, ...res };
    });
    app.post('/api/channels/:channelId/activities/run-suite', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        const steps = await deps.scheduler.runDailySuite(channelId, { isScheduled: false });
        activityPreviewCache.delete(channelId);
        return { channelId, steps };
    });
    app.post('/api/channels/:channelId/activities/:activityId/run', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const activityId = String(req.params.activityId);
        const pod = deps.registry[channelId];
        const actSpec = pod.meta.activities.find((a) => a.id === activityId);
        if (!actSpec) {
            return reply.code(400).send({ error: `专区 ${pod.meta.name} 不支持该活动动作: ${activityId}` });
        }
        const body = req.body || {};
        const accountId = body.accountId ? String(body.accountId) : null;
        const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map((x) => String(x || '').trim()).filter(Boolean) : undefined;
        const onlyPending = Boolean(body.onlyPending);
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        if (!accountId) {
            const results = await deps.scheduler.runBatchActivity(channelId, activityId, params, {
                ...(accountIds && accountIds.length > 0 ? { onlyAccountIds: accountIds } : {}),
                ...(onlyPending ? { onlyPending: true } : {}),
            });
            activityPreviewCache.delete(channelId);
            return { channelId, activityId, batch: true, onlyPending, results };
        }
        let account = deps.accountRepo.getById(channelId, accountId);
        if (!account)
            return reply.code(404).send({ error: '账号不存在于当前专区' });
        const proxy = account.proxyMode === 'bound' && account.proxyId ? deps.proxyRepo.getById(account.proxyId) : null;
        const isAuthFailure = (msg) => /\b401\b|\b403\b|token_expired|token.*expir|invalid.?token|token.?invalid|not.?login|unauthorized|jwt.*失效|凭证.*失效|登录.*过期|未登录|已失效|已过期|重新登录/i.test(String(msg || ''));
        const isTransientCheckin = (msg) => {
            const s = String(msg || '');
            if (!s || isNonFatalActivityMessage(s) || /\b3007\b|验证码|captcha|已达上限|未在开放期|防封/i.test(s))
                return false;
            if (isAuthFailure(s))
                return false;
            return /\b50[0234]\b|HTTP 5\d\d|请稍后重试|timeout|timed\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|出站失败/i.test(s);
        };
        const canImmediateRetryAct = actSpec?.category !== 'query' && actSpec?.category !== 'maintenance';
        const tryRefreshSingle = async () => {
            try {
                const refreshedRes = await refreshAccountLocked(channelId, pod, account, { requireEnabled: true });
                if (refreshedRes?.account) {
                    account = refreshedRes.account;
                    return true;
                }
            }
            catch {
                // ignore refresh failure
            }
            return false;
        };
        try {
            let res;
            try {
                res = await pod.executeActivity(activityId, account, params);
            }
            catch (firstErr) {
                const firstMsg = firstErr?.message || String(firstErr);
                if (isAuthFailure(firstMsg) && (await tryRefreshSingle())) {
                    res = await pod.executeActivity(activityId, account, params);
                }
                else if (canImmediateRetryAct && isTransientCheckin(firstMsg)) {
                    await new Promise((r) => setTimeout(r, process.env.VITEST || process.env.NODE_ENV === 'test' ? 30 : 1500));
                    res = await pod.executeActivity(activityId, account, params);
                }
                else {
                    throw firstErr;
                }
            }
            if (!res.success && isAuthFailure(res.message) && (await tryRefreshSingle())) {
                res = await pod.executeActivity(activityId, account, params);
            }
            else if (!res.success && canImmediateRetryAct && isTransientCheckin(res.message)) {
                await new Promise((r) => setTimeout(r, process.env.VITEST || process.env.NODE_ENV === 'test' ? 30 : 1500));
                res = await pod.executeActivity(activityId, account, params);
            }
            if (res.updatedCredentials && typeof res.updatedCredentials === 'object') {
                deps.accountRepo.update(channelId, account.id, { credentials: res.updatedCredentials });
            }
            if (res.quotaUpdate) {
                const nowQuo = Date.now();
                const nextRemain = res.quotaUpdate.remainCredits !== undefined ? res.quotaUpdate.remainCredits : account.remainCredits;
                const cleanedPrevExp = account.nearestExpiryAt && account.nearestExpiryAt > nowQuo ? account.nearestExpiryAt : null;
                const nextExpiry = res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : cleanedPrevExp;
                const nextDetail = mergeQuotaDetail(account.quotaDetail, { ...res.quotaUpdate, nearestExpiryAt: nextExpiry });
                deps.accountRepo.update(channelId, account.id, {
                    remainCredits: nextRemain,
                    nearestExpiryAt: nextExpiry,
                    quotaDetail: nextDetail,
                    lastError: res.success ? null : (isNonFatalActivityMessage(res.message) ? account.lastError : res.message),
                });
                deps.statsRepo?.recordCreditSnapshot?.({
                    channelId,
                    accountId: account.id,
                    remainCredits: nextRemain,
                    usedCredits: res.quotaUpdate.used ?? nextDetail?.used ?? null,
                });
            }
            else if (res.success && account.lastError) {
                deps.accountRepo.update(channelId, account.id, { lastError: null });
            }
            if (actSpec?.category === 'checkin' || activityId.includes('checkin')) {
                deps.accountRepo.update(channelId, account.id, {
                    checkinState: {
                        ...account.checkinState,
                        lastRunAt: Date.now(),
                        lastSuccess: res.success,
                        lastMessage: res.message,
                    },
                });
            }
            const cachedChannelPreviews = activityPreviewCache.get(channelId);
            if (cachedChannelPreviews && cachedChannelPreviews[account.id]) {
                delete cachedChannelPreviews[account.id];
            }
            let refreshedQuota = null;
            const quotaStaleOrMissing = account.remainCredits === null || (account.nearestExpiryAt != null && account.nearestExpiryAt <= Date.now());
            if (res.success && !res.quotaUpdate && actSpec?.category !== 'quota' && actSpec?.category !== 'maintenance' && (!res.alreadyCompleted || Boolean(res.rewardSummary) || quotaStaleOrMissing)) {
                const quotaAct = pod.meta.activities.find((a) => a.category === 'quota');
                if (quotaAct) {
                    let qTimer = null;
                    try {
                        const freshAcc = deps.accountRepo.getById(channelId, account.id) || account;
                        const qRes = await Promise.race([
                            pod.executeActivity(quotaAct.id, freshAcc, {}),
                            new Promise((_, rej) => {
                                qTimer = setTimeout(() => rej(new Error('quota refresh timeout')), 12_000);
                            }),
                        ]);
                        if (qRes?.quotaUpdate) {
                            refreshedQuota = qRes.quotaUpdate;
                            const nextRemain = qRes.quotaUpdate.remainCredits !== undefined ? qRes.quotaUpdate.remainCredits : freshAcc.remainCredits;
                            const nextDetail = mergeQuotaDetail(freshAcc.quotaDetail, qRes.quotaUpdate);
                            deps.accountRepo.update(channelId, freshAcc.id, {
                                remainCredits: nextRemain,
                                nearestExpiryAt: qRes.quotaUpdate.nearestExpiryAt !== undefined ? qRes.quotaUpdate.nearestExpiryAt : freshAcc.nearestExpiryAt,
                                quotaDetail: nextDetail,
                            });
                            deps.statsRepo?.recordCreditSnapshot?.({
                                channelId,
                                accountId: freshAcc.id,
                                remainCredits: nextRemain,
                                usedCredits: qRes.quotaUpdate.used ?? nextDetail?.used ?? null,
                            });
                        }
                    }
                    catch {
                        // best-effort inline quota refresh never breaks activity success
                    }
                    finally {
                        if (qTimer)
                            clearTimeout(qTimer);
                    }
                }
            }
            deps.statsRepo.recordActivity({
                channelId,
                accountId: account.id,
                accountName: account.name,
                proxyId: account.proxyId,
                proxyUrl: proxy?.url ? redactProxyUrl(proxy.url) : null,
                activityId,
                activityName: actSpec?.name ?? activityId,
                success: res.success,
                alreadyCompleted: res.alreadyCompleted,
                rewardSummary: res.rewardSummary ?? null,
                message: res.message,
                rawDetail: res.data ?? null,
            });
            return { channelId, activityId, accountId, result: res, quotaRefreshed: Boolean(refreshedQuota || res.quotaUpdate) };
        }
        catch (err) {
            const message = err?.message || String(err);
            if (!isNonFatalActivityMessage(message)) {
                deps.accountRepo.update(channelId, account.id, { lastError: message });
            }
            if (actSpec?.category === 'checkin' || activityId.includes('checkin')) {
                deps.accountRepo.update(channelId, account.id, {
                    checkinState: {
                        ...account.checkinState,
                        lastRunAt: Date.now(),
                        lastSuccess: false,
                        lastMessage: message,
                    },
                });
            }
            deps.statsRepo.recordActivity({
                channelId,
                accountId: account.id,
                accountName: account.name,
                proxyId: account.proxyId,
                proxyUrl: proxy?.url ? redactProxyUrl(proxy.url) : null,
                activityId,
                activityName: actSpec?.name ?? activityId,
                success: false,
                message,
            });
            return reply.code(502).send({ channelId, activityId, accountId, result: { success: false, message } });
        }
    });
    // ── Channel Models ──────────────────────────────────────────────────
    app.get('/api/channels/:channelId/models', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return { channelId, models: deps.modelRepo.listByChannel(channelId) };
    });
    app.post('/api/channels/:channelId/models', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        const modelId = String(body.modelId || '').trim();
        if (!modelId) {
            return reply.code(400).send({ error: 'modelId 不能为空' });
        }
        const originalModelId = typeof body.originalModelId === 'string' && body.originalModelId.trim()
            ? body.originalModelId.trim()
            : undefined;
        const prev = deps.modelRepo.getById(channelId, originalModelId || modelId);
        const hasCaps = Boolean(body.capabilities && typeof body.capabilities === 'object');
        // Newly created models are user-managed: mark capabilities.manual so remote catalog sync never prunes them
        // (UI ModelsTab already sends manual; API-created models lacked the flag and were pruned on next sync).
        const isNewModel = !prev && !originalModelId;
        const incomingCaps = hasCaps ? { ...body.capabilities } : {};
        if (isNewModel && incomingCaps.manual === undefined) {
            incomingCaps.manual = true;
        }
        try {
            const model = deps.modelRepo.upsert(channelId, {
                modelId,
                upstreamId: body.upstreamId !== undefined && String(body.upstreamId).trim()
                    ? String(body.upstreamId).trim()
                    : prev?.upstreamId || modelId,
                displayName: body.displayName !== undefined && String(body.displayName).trim()
                    ? String(body.displayName).trim()
                    : prev?.displayName || modelId,
                aliases: Array.isArray(body.aliases)
                    ? body.aliases.map((a) => String(a).trim()).filter(Boolean)
                    : prev?.aliases || [],
                enabled: typeof body.enabled === 'boolean' ? body.enabled : prev ? prev.enabled : true,
                capabilities: hasCaps ? incomingCaps : (isNewModel ? { chat: true, manual: true } : {}),
            }, originalModelId, { replaceCapabilities: hasCaps || isNewModel });
            return { model };
        }
        catch (err) {
            return reply.code(err?.statusCode === 409 ? 409 : 400).send({ error: err?.message || '保存模型配置失败' });
        }
    });
    const materializeCustomApiSeedModels = (account) => {
        if (!account || account.channelId !== 'custom-api')
            return 0;
        const seeds = extractCustomApiSeedModels(account);
        let added = 0;
        for (const s of seeds) {
            const prev = deps.modelRepo.getById('custom-api', s.modelId);
            if (!prev) {
                deps.modelRepo.upsert('custom-api', {
                    modelId: s.modelId,
                    upstreamId: s.upstreamId,
                    displayName: s.displayName,
                    aliases: [],
                    enabled: true,
                    capabilities: s.capabilities || { chat: true },
                });
                added++;
            }
        }
        return added;
    };
    const triggerBestEffortChannelModelSync = (targetChannelId, accountId) => {
        if (process.env.VITEST || process.env.NODE_ENV === 'test')
            return;
        const timer = setTimeout(() => {
            void syncChannelRemoteModels(targetChannelId, accountId).catch(() => {});
        }, 350);
        timer.unref?.();
    };
    const triggerBestEffortCustomApiModelSync = (accountId) => triggerBestEffortChannelModelSync('custom-api', accountId);
    deps.loginManager.onAccountCreated = (cid, aid) => {
        deps.scheduler.triggerOneTimeActivitiesForAccount?.(cid, aid);
        if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'magpie'].includes(cid)) {
            triggerBestEffortChannelModelSync(cid, aid);
        }
        triggerBestEffortQuotaProbe(cid, aid);
    };
    app.post('/api/channels/:channelId/models/sync', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        const requestedAccountId = body.accountId ? String(body.accountId) : undefined;
        try {
            return await syncChannelRemoteModels(channelId, requestedAccountId);
        }
        catch (err) {
            const msg = err?.message || '同步远端模型目录失败';
            const isUserErr = msg.includes('暂不支持') || msg.includes('添加至少一个账号');
            return reply.code(isUserErr ? 400 : 502).send({ error: msg });
        }
    });
    app.post('/api/channels/:channelId/models/batch-toggle', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        if (typeof body.enabled !== 'boolean') {
            return reply.code(400).send({ error: '批量切换模型状态必须明确传入 boolean 类型的 enabled 参数' });
        }
        const enabled = body.enabled;
        const filterIds = Array.isArray(body.modelIds)
            ? new Set(body.modelIds.map((x) => String(x)))
            : null;
        const models = deps.modelRepo.listByChannel(channelId);
        let affected = 0;
        for (const m of models) {
            if (filterIds && !filterIds.has(m.modelId))
                continue;
            if (m.enabled !== enabled) {
                deps.modelRepo.upsert(channelId, {
                    modelId: m.modelId,
                    upstreamId: m.upstreamId,
                    displayName: m.displayName,
                    aliases: m.aliases,
                    enabled,
                    capabilities: m.capabilities,
                });
                affected++;
            }
        }
        return { ok: true, channelId, enabled, affected, models: deps.modelRepo.listByChannel(channelId) };
    });
    app.post('/api/models/sync-all', async () => {
        const results = [];
        for (const cid of CHANNEL_IDS) {
            const pod = deps.registry[cid];
            if (!pod.syncModels) {
                results.push({
                    channelId: cid,
                    channelName: pod.meta.name,
                    ok: true,
                    skipped: true,
                    fetchedCount: 0,
                    addedCount: 0,
                    updatedCount: 0,
                    error: '无远端目录接口',
                });
                continue;
            }
            const accounts = deps.accountRepo.listByChannel(cid);
            if (accounts.length === 0) {
                results.push({
                    channelId: cid,
                    channelName: pod.meta.name,
                    ok: true,
                    skipped: true,
                    fetchedCount: 0,
                    addedCount: 0,
                    updatedCount: 0,
                    error: '暂无账号',
                });
                continue;
            }
            try {
                const r = await syncChannelRemoteModels(cid);
                results.push({
                    channelId: cid,
                    channelName: pod.meta.name,
                    ok: true,
                    fetchedCount: r.fetchedCount,
                    addedCount: r.addedCount,
                    updatedCount: r.updatedCount,
                    accountName: r.accountName,
                });
            }
            catch (err) {
                results.push({
                    channelId: cid,
                    channelName: pod.meta.name,
                    ok: false,
                    fetchedCount: 0,
                    addedCount: 0,
                    updatedCount: 0,
                    error: err?.message || '同步失败',
                });
            }
        }
        const totalFetched = results.reduce((s, r) => s + r.fetchedCount, 0);
        const totalAdded = results.reduce((s, r) => s + r.addedCount, 0);
        const totalUpdated = results.reduce((s, r) => s + r.updatedCount, 0);
        return { results, totalFetched, totalAdded, totalUpdated };
    });
    app.delete('/api/channels/:channelId/models/*', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        let modelId = '';
        try {
            modelId = decodeURIComponent(String(req.params['*'] || '')).trim();
        }
        catch {
            return reply.code(400).send({ error: '无效的模型 ID 编码' });
        }
        if (!modelId) {
            return reply.code(400).send({ error: '模型 ID 不能为空' });
        }
        return { deleted: deps.modelRepo.delete(channelId, modelId) };
    });
    // ── ZCode Shared Aliyun Captcha Token Pool ──────────────────────────
    app.get('/api/zcode/captcha', async (req) => {
        const q = req.query || {};
        const region = q.region === 'cn' || q.region === 'intl' ? q.region : undefined;
        return zcodeCaptchaPool.getStats(region);
    });
    app.post('/api/zcode/captcha', async (req, reply) => {
        const body = req.body || {};
        const topBucket = body.bucket === 'cn' || body.bucket === 'intl' ? body.bucket : undefined;
        const list = Array.isArray(body.tokens)
            ? body.tokens.map((t) => ({
                param: String(t?.param || ''),
                region: t?.region ? String(t.region) : undefined,
                bucket: t?.bucket === 'cn' || t?.bucket === 'intl' ? t.bucket : topBucket,
            }))
            : body.param
                ? [{ param: String(body.param), region: body.region ? String(body.region) : undefined, bucket: topBucket }]
                : [];
        if (list.length === 0) {
            return reply.code(400).send({ error: '缺少验证码参数 param 或 tokens[]' });
        }
        const accepted = zcodeCaptchaPool.push(list);
        let autoClaim = null;
        if (body.autoClaim === true && accepted > 0 && deps.scheduler) {
            const targetBucket = topBucket || (list[0]?.bucket === 'intl' ? 'intl' : 'cn');
            const targetChannelId = targetBucket === 'intl' ? 'zcode-intl' : 'zcode-cn';
            const pendingList = zcodeCaptchaPool.getPendingClaims(targetBucket);
            const explicitAccountIds = Array.isArray(body.accountIds) ? body.accountIds.map(String).filter(Boolean) : [];
            const explicitPlanId = typeof body.planId === 'string' && body.planId.trim() ? body.planId.trim() : undefined;
            const chosenPending = explicitPlanId
                ? pendingList.find((p) => p.planId === explicitPlanId) || pendingList[0]
                : pendingList[0];
            const targetPlanId = explicitPlanId || chosenPending?.planId;
            const targetAccountIds = explicitAccountIds.length > 0
                ? explicitAccountIds
                : (chosenPending?.accountIds?.length ? chosenPending.accountIds.slice(0, accepted) : undefined);
            if (targetPlanId || (targetAccountIds && targetAccountIds.length > 0)) {
                try {
                    const results = await deps.scheduler.runBatchActivity(
                        targetChannelId,
                        'daily_claim',
                        targetPlanId ? { planId: targetPlanId } : undefined,
                        { isScheduled: false, onlyAccountIds: targetAccountIds }
                    );
                    autoClaim = { triggered: true, channelId: targetChannelId, planId: targetPlanId || null, results };
                }
                catch (err) {
                    autoClaim = { triggered: false, channelId: targetChannelId, error: err?.message || String(err) };
                }
            }
        }
        return { accepted, ...(autoClaim ? { autoClaim } : {}), ...zcodeCaptchaPool.getStats(topBucket) };
    });
    // ── Channel-Isolated Reports & Live Audit Logs ──────────────────────
    app.get('/api/channels/:channelId/reports', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return deps.statsRepo.getChannelReport(channelId);
    });
    app.get('/api/channels/:channelId/logs', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const q = req.query || {};
        const limit = Number(q.limit || 100);
        const offset = Number(q.offset || 0);
        const reqRes = deps.statsRepo.queryRequestLogs({
            channelId,
            statusGroup: q.statusGroup || q.status,
            onlyErrors: q.onlyErrors === 'true' || q.onlyErrors === '1',
            onlyFailover: q.onlyFailover === 'true' || q.onlyFailover === '1',
            isTest: q.isTest,
            model: q.model,
            accountId: q.accountId,
            apiKeyId: q.apiKeyId,
            q: q.q,
            limit,
            offset,
        });
        const actRes = deps.statsRepo.queryActivityLogs({
            channelId,
            success: q.success,
            accountId: q.accountId,
            activityId: q.activityId,
            q: q.q,
            limit,
            offset,
        });
        return {
            channelId,
            requestLogs: reqRes.items,
            requestTotal: reqRes.total,
            activityLogs: actRes.items,
            activityTotal: actRes.total,
            limit: reqRes.limit,
            offset: reqRes.offset,
        };
    });
    app.delete('/api/channels/:channelId/logs', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const q = req.query || {};
        const type = q.type === 'requests' || q.type === 'activities' ? q.type : 'all';
        let olderThanDays;
        if (q.olderThanDays != null && String(q.olderThanDays).trim() !== '') {
            const parsedDays = Number(q.olderThanDays);
            if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
                return reply.code(400).send({ error: 'olderThanDays 必须为正数' });
            }
            olderThanDays = parsedDays;
        }
        const res = deps.statsRepo.clearLogs({ channelId, type, olderThanDays });
        return { ok: true, channelId, ...res };
    });
}
