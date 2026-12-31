import { zcodeCaptchaPool } from '../channels/zcode-shared/captcha-pool.js';

export function registerAdminChannelReportsLogRoutes(app, deps, helpers) {
    const { assertChannelId } = helpers;

    // ── ZCode Shared Aliyun Captcha Token Pool ──────────────────────────
    app.get('/api/zcode/captcha', async (req) => {
        const q = req.query || {};
        const region = q.region === 'cn' || q.region === 'intl' ? q.region : undefined;
        return zcodeCaptchaPool.getStats(region);
    });
    app.delete('/api/zcode/captcha/pending', async (req) => {
        const q = req.query || {};
        const region = q.region === 'cn' || q.region === 'intl' ? q.region : undefined;
        const cleared = zcodeCaptchaPool.clearPendingClaims(region);
        return { ok: true, cleared, ...zcodeCaptchaPool.getStats(region) };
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
            const targetActivityId = body.activityId === 'weekly_claim' || body.activityId === 'daily_claim'
                ? body.activityId
                : (chosenPending?.activityId === 'weekly_claim' ? 'weekly_claim' : 'daily_claim');
            const targetCampaignId = typeof body.campaignId === 'string' && body.campaignId.trim()
                ? body.campaignId.trim()
                : (chosenPending?.campaignId || undefined);
            const targetAccountIds = explicitAccountIds.length > 0
                ? explicitAccountIds
                : (chosenPending?.accountIds?.length ? chosenPending.accountIds.slice(0, accepted) : undefined);
            if (targetPlanId || (targetAccountIds && targetAccountIds.length > 0)) {
                try {
                    const claimParams = {
                        ...(targetPlanId ? { planId: targetPlanId } : {}),
                        ...(targetCampaignId ? { campaignId: targetCampaignId } : {}),
                    };
                    const results = await deps.scheduler.runBatchActivity(
                        targetChannelId,
                        targetActivityId,
                        Object.keys(claimParams).length > 0 ? claimParams : undefined,
                        { isScheduled: false, onlyAccountIds: targetAccountIds, includeCaptchaPending: true }
                    );
                    const remainingPending = zcodeCaptchaPool.getPendingClaims(targetBucket);
                    const remainingAccounts = remainingPending.reduce((s, p) => s + Number(p.accountCount || 0), 0);
                    autoClaim = {
                        triggered: true,
                        channelId: targetChannelId,
                        activityId: targetActivityId,
                        planId: targetPlanId || null,
                        results,
                        remainingAccounts,
                    };
                }
                catch (err) {
                    autoClaim = { triggered: false, channelId: targetChannelId, activityId: targetActivityId, error: err?.message || String(err) };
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
