import { classifyActivity, isSkippedActivity } from '../core/scheduler/activity-catalog.js';
import { beforeActivitySend, isNonFatalActivityMessage, isActivityAuthFailure } from '../core/scheduler/channel-scheduler.js';
import { redactProxyUrl } from '../core/egress/proxy-agent-factory.js';
import { sanitizeDiagnosticMessage } from '../core/scheduler/account-diagnosis.js';
import { zcodeCaptchaPool } from '../channels/zcode-shared/captcha-pool.js';

export function registerAdminChannelActivityRoutes(app, deps, helpers) {
    const { assertChannelId, mergeQuotaDetail, refreshAccountLocked } = helpers;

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
    app.post('/api/channels/:channelId/activities/catchup', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const out = await deps.scheduler.runDailyCatchupSweep({
            channelIds: [channelId],
            force: req.body?.force !== false,
        });
        return {
            channelId,
            ...out,
            scheduleStatus: deps.scheduler.getChannelScheduleStatus?.(channelId) || null,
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
    const collectCaptchaPendingFromSteps = (channelId, pod, steps, filterAccIds = null) => {
        const out = [];
        const seen = new Set();
        const enabledAccs = deps.accountRepo.listByChannel(channelId).filter((a) => a.enabled);
        const accById = new Map(enabledAccs.map((a) => [a.id, a]));
        const filterSet = filterAccIds && filterAccIds.length > 0 ? new Set(filterAccIds) : null;
        for (const step of steps || []) {
            for (const r of step.results || []) {
                if (r.success || r.skipped) continue;
                const d = r.data || {};
                if (!d.captchaRequired && Number(d.code) !== 3007) continue;
                const actId = d.activityId || step.activityId;
                const key = `${channelId}:${actId}:${r.accountId}:${d.planId || ''}`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push({
                    channelId,
                    channelName: pod.meta.name,
                    activityId: actId,
                    activityName: step.activityName || actId,
                    accountId: r.accountId,
                    accountName: r.accountName || accById.get(r.accountId)?.name || r.accountId,
                    code: Number(d.code || 0) || undefined,
                    planId: d.planId ? String(d.planId) : undefined,
                    planName: d.planName ? String(d.planName) : undefined,
                    campaignId: d.campaignId ? String(d.campaignId) : undefined,
                    points: Number(d.points || 0) || undefined,
                    captchaConfig: d.captchaConfig || null,
                    message: r.message || '',
                });
            }
        }
        if (channelId === 'zcode-cn' || channelId === 'zcode-intl') {
            const region = channelId === 'zcode-intl' ? 'intl' : 'cn';
            const persisted = zcodeCaptchaPool.getPendingClaims(region).filter((p) => p.channelId === channelId);
            const cachedCfg = zcodeCaptchaPool.getConfig(region) || null;
            for (const p of persisted) {
                const actId = p.activityId || 'daily_claim';
                const actSpec = (pod.meta.activities || []).find((a) => a.id === actId);
                for (const accId of p.accountIds || []) {
                    if (filterSet && !filterSet.has(accId)) continue;
                    const acc = accById.get(accId);
                    if (!acc) continue;
                    const key = `${channelId}:${actId}:${accId}:${p.planId || ''}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push({
                        channelId,
                        channelName: pod.meta.name,
                        activityId: actId,
                        activityName: actSpec?.name || actId,
                        accountId: accId,
                        accountName: acc.name || accId,
                        code: 3007,
                        planId: p.planId ? String(p.planId) : undefined,
                        planName: p.planName ? String(p.planName) : undefined,
                        campaignId: p.campaignId ? String(p.campaignId) : undefined,
                        captchaConfig: cachedCfg,
                        message: `待验证礼包 [${p.planName || p.planId}]`,
                    });
                }
            }
        }
        return out;
    };
    app.post('/api/channels/:channelId/activities/run-suite', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        const pod = deps.registry[channelId];
        const steps = await deps.scheduler.runDailySuite(channelId, { isScheduled: false });
        activityPreviewCache.delete(channelId);
        const captchaPending = collectCaptchaPendingFromSteps(channelId, pod, steps);
        return { channelId, steps, captchaPending };
    });
    app.post('/api/channels/:channelId/activities/run-daily-all', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId) return;
        const pod = deps.registry[channelId];
        const body = req.body || {};
        const onlyPending = body.onlyPending !== false && !body.force;
        const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map((x) => String(x || '').trim()).filter(Boolean) : undefined;
        const steps = await deps.scheduler.runChannelDailyAll(channelId, {
            isScheduled: false,
            onlyPending,
            ...(accountIds && accountIds.length > 0 ? { onlyAccountIds: accountIds } : {}),
        });
        activityPreviewCache.delete(channelId);
        const captchaPending = collectCaptchaPendingFromSteps(channelId, pod, steps, accountIds);
        return { channelId, onlyPending, steps, captchaPending };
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
        const lockKey = `${channelId}:${activityId}`;
        if (deps.scheduler.runningActivities.has(lockKey)) return reply.code(409).send({error:'该活动正在执行，请稍后查看结果'});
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
        const isAuthFailure = isActivityAuthFailure;
        const isTransientCheckin = (msg) => {
            const s = String(msg || '');
            if (!s || isNonFatalActivityMessage(s) || /\b3007\b|验证码|captcha|已达上限|未在开放期|防封/i.test(s))
                return false;
            if (isAuthFailure(s))
                return false;
            return /\b50[0234]\b|HTTP 5\d\d|请稍后重试|timeout|timed\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|出站失败/i.test(s);
        };
        const isWrite = classifyActivity(channelId,actSpec).scheduleKind !== 'query';
        const canImmediateRetryAct = !isWrite && actSpec.category !== 'maintenance';
        let triedRefresh = false;
        const tryRefreshSingle = async () => {
            if (triedRefresh) return false;
            triedRefresh = true;
            try {
                const refreshedRes = await refreshAccountLocked(channelId, pod, account, { requireEnabled: true });
                if (refreshedRes?.account && JSON.stringify(refreshedRes.account.credentials) !== JSON.stringify(account.credentials)) {
                    account = refreshedRes.account;
                    return true;
                }
            }
            catch {
                // ignore refresh failure
            }
            return false;
        };
        deps.scheduler.runningActivities.add(lockKey);
        try {
            deps.scheduler.journal.set(channelId,activityId,[accountId],{state:'running'});
            let res;
            try {
                res = await pod.executeActivity(activityId, account, params);
            }
            catch (firstErr) {
                const firstMsg = firstErr?.message || String(firstErr);
                if (isAuthFailure(firstMsg) && (await tryRefreshSingle())) {
                    res = await pod.executeActivity(activityId, account, params);
                }
                else if ((canImmediateRetryAct || beforeActivitySend(firstMsg)) && isTransientCheckin(firstMsg)) {
                    await new Promise((r) => setTimeout(r, process.env.VITEST || process.env.NODE_ENV === 'test' ? 30 : 1500));
                    res = await pod.executeActivity(activityId, account, params);
                }
                else {
                    throw firstErr;
                }
            }
            if (!res.success && !res.alreadyCompleted && !res.data?.captchaRequired && isAuthFailure(res.message) && (await tryRefreshSingle())) {
                res = await pod.executeActivity(activityId, account, params);
            }
            else if (!res.success && !res.alreadyCompleted && !res.data?.captchaRequired && (canImmediateRetryAct || beforeActivitySend(res.message)) && isTransientCheckin(res.message)) {
                await new Promise((r) => setTimeout(r, process.env.VITEST || process.env.NODE_ENV === 'test' ? 30 : 1500));
                res = await pod.executeActivity(activityId, account, params);
            }
            const isWindowNotOpen = Boolean(res.data?.windowNotOpen);
            const isInProgress = Boolean(res.data?.inProgress);
            if (!isWindowNotOpen && !isInProgress && isSkippedActivity(res)) res = { ...res, alreadyCompleted: true, data: { ...res.data, skipped: true } };
            const current = deps.accountRepo.getById(channelId, accountId);
            if (!current || (account.enabled && !current.enabled) || JSON.stringify(current.credentials) !== JSON.stringify(account.credentials)) {
                deps.scheduler.journal.set(channelId,activityId,[accountId],{state:'uncertain'});
                return reply.code(409).send({error:'账号已变更，原任务结果待核对'});
            }
            account = current;
            if (res.updatedCredentials && typeof res.updatedCredentials === 'object') {
                deps.accountRepo.update(channelId, account.id, { credentials: res.updatedCredentials });
            }
            if (res.quotaUpdate) {
                const nowQuo = Date.now();
                const nextRemain = res.quotaUpdate.remainCredits !== undefined
                    ? res.quotaUpdate.remainCredits
                    : (res.quotaUpdate.remain !== undefined ? res.quotaUpdate.remain : account.remainCredits);
                const cleanedPrevExp = account.nearestExpiryAt && account.nearestExpiryAt > nowQuo ? account.nearestExpiryAt : null;
                const nextExpiry = res.quotaUpdate.nearestExpiryAt !== undefined ? res.quotaUpdate.nearestExpiryAt : cleanedPrevExp;
                const nextDetail = mergeQuotaDetail(account.quotaDetail, { ...res.quotaUpdate, nearestExpiryAt: nextExpiry });
                deps.accountRepo.update(channelId, account.id, {
                    remainCredits: nextRemain,
                    nearestExpiryAt: nextExpiry,
                    quotaDetail: nextDetail,
                    lastError: res.success ? null : (isNonFatalActivityMessage(res.message) || isWindowNotOpen || isInProgress || res.data?.skipped || res.data?.captchaRequired ? account.lastError : res.message),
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
            else if (!res.success && res.message && !isNonFatalActivityMessage(res.message) && !isWindowNotOpen && !isInProgress && !res.data?.skipped) {
                const cleanErr = sanitizeDiagnosticMessage(res.message, 240);
                if (!res.data?.captchaRequired) {
                    deps.accountRepo.update(channelId, account.id, { lastError: cleanErr });
                    deps.quarantineManager?.recordActivityFailure?.(channelId, account, {
                        statusCode: Number(res.data?.statusCode || res.status || 0),
                        message: cleanErr,
                        activityId,
                    });
                }
            }
            if (res.success && !res.data?.skipped && !isInProgress) {
                deps.quarantineManager?.recordLiveGatewaySuccess?.(account.id);
            }
            if (actSpec?.category === 'checkin' || activityId.includes('checkin') || (channelId.startsWith('zcode-') && activityId === 'daily_claim')) {
                const isNeutralState = isWindowNotOpen || isInProgress || Boolean(res.data?.skipped);
                const lastState = isInProgress ? 'in_progress' : isWindowNotOpen ? 'window_closed' : res.data?.skipped ? 'skipped' : res.data?.captchaRequired ? 'captcha_required' : (res.success ? 'ok' : 'error');
                deps.accountRepo.update(channelId, account.id, {
                    checkinState: {
                        ...account.checkinState,
                        lastRunAt: Date.now(),
                        lastState,
                        lastSuccess: isNeutralState ? (account.checkinState?.lastSuccess ?? true) : Boolean(res.success),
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
            if (res.success && !res.data?.skipped && !isInProgress && !res.quotaUpdate && actSpec?.category !== 'quota' && actSpec?.category !== 'maintenance' && (!res.alreadyCompleted || Boolean(res.rewardSummary) || quotaStaleOrMissing)) {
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
                        const latest = deps.accountRepo.getById(channelId,account.id);
                        if (!latest || (freshAcc.enabled && !latest.enabled) || JSON.stringify(freshAcc.credentials) !== JSON.stringify(latest.credentials))
                            throw new Error('账号已变更，忽略旧额度查询');
                        if (qRes?.quotaUpdate) {
                            refreshedQuota = qRes.quotaUpdate;
                            const nextRemain = qRes.quotaUpdate.remainCredits !== undefined
                                ? qRes.quotaUpdate.remainCredits
                                : (qRes.quotaUpdate.remain !== undefined ? qRes.quotaUpdate.remain : freshAcc.remainCredits);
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
                        deps.scheduler.recordQuotaOutcome(channelId,account,quotaAct,{success:Boolean(refreshedQuota),message:qRes?.message});
                    }
                    catch (err) {
                        deps.scheduler.recordQuotaOutcome(channelId,account,quotaAct,{success:false,message:err?.message});
                    }
                    finally {
                        if (qTimer)
                            clearTimeout(qTimer);
                    }
                }
            }
            const finalRawDetail = isWindowNotOpen
                ? { ...(res.data || {}), windowNotOpen: true, skipped: true }
                : isInProgress
                    ? { ...(res.data || {}), inProgress: true, skipped: true }
                    : (res.data ?? null);
            deps.statsRepo.recordActivity({
                channelId,
                accountId: account.id,
                accountName: account.name,
                proxyId: account.proxyId,
                proxyUrl: proxy?.url ? redactProxyUrl(proxy.url) : null,
                activityId,
                activityName: actSpec?.name ?? activityId,
                success: !isWindowNotOpen && !isInProgress && res.success && !res.data?.skipped,
                alreadyCompleted: !isWindowNotOpen && !isInProgress && Boolean(res.alreadyCompleted),
                rewardSummary: res.rewardSummary ?? null,
                message: res.message,
                rawDetail: finalRawDetail,
            });
            deps.scheduler.finishActivity(channelId,activityId,accountId,res,{uncertain:isWrite && isTransientCheckin(res.message)});
            return { channelId, activityId, accountId, result: res, quotaRefreshed: Boolean(refreshedQuota || res.quotaUpdate) };
        }
        catch (err) {
            const message = sanitizeDiagnosticMessage(err?.message || String(err), 240);
            if (!isNonFatalActivityMessage(message)) {
                deps.accountRepo.update(channelId, account.id, { lastError: message });
                deps.quarantineManager?.recordActivityFailure?.(channelId, account, {
                    statusCode: Number(err?.statusCode || err?.status || 0),
                    message,
                    activityId,
                });
            }
            if (actSpec?.category === 'checkin' || activityId.includes('checkin') || (channelId.startsWith('zcode-') && activityId === 'daily_claim')) {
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
            deps.scheduler.finishActivity(channelId,activityId,accountId,{success:false,message},{uncertain:isWrite && !isAuthFailure(message) && !beforeActivitySend(message)});
            return reply.code(502).send({ channelId, activityId, accountId, result: { success: false, message } });
        } finally {
            deps.scheduler.runningActivities.delete(lockKey);
        }
    });
}
