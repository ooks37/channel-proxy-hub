// Shared pod factory for the Gemini CLI and Antigravity (agy) channels.

import crypto from 'node:crypto';
import {
    buildCloudCodeBody,
    buildCloudCodeHeaders,
    buildQuotaUpdateFromBuckets,
    classifyCloudCodeError,
    cloudCodeCooldownMs,
    cloudCodeVersion,
    ensureCloudCodeReady,
    fetchCloudCodeQuota,
    refreshCloudCodeCredentials,
    resolveCloudCodeEndpoint,
} from './core.js';

export function createCloudCodeChannel(transport, profile, config) {
    const label = profile === 'antigravity' ? 'Antigravity' : 'Gemini CLI';
    return {
        meta: {
            ...config.meta,
            defaultModels: config.defaultModels.map((m) => ({ ...m })),
            activities: [
                {
                    id: 'get_balance',
                    name: '额度查询',
                    description: `查询 ${label} 的 Google Cloud Code Assist 配额桶与重置时间`,
                    category: 'quota',
                },
            ],
        },

        async ensureReadyForChat(account) {
            return ensureCloudCodeReady(transport, account, profile);
        },

        prepareChatRequest(account, req) {
            const creds = account?.credentials || {};
            const model = String(req.upstreamModel || req.model || req.body?.model || '').trim();
            const sessionId = crypto.randomUUID();
            const body = buildCloudCodeBody(req.body, {
                model,
                projectId: String(creds.projectId || ''),
                sessionId,
            });
            const base = resolveCloudCodeEndpoint(creds, profile);
            return {
                url: `${base}/v1internal:streamGenerateContent?alt=sse`,
                method: 'POST',
                headers: buildCloudCodeHeaders(creds, profile, model, 'text/event-stream'),
                body,
                disguiseReport: `${label} ${cloudCodeVersion(profile)} · cloudcode-pa · ${creds.tierName || creds.tier || 'Google'}`,
                upstreamProtocol: 'cloudcode-gemini',
                forceUpstreamStream: true,
            };
        },

        classifyUpstreamError: classifyCloudCodeError,
        getUpstreamCooldownMs: cloudCodeCooldownMs,
        refreshCredentials: (account) => refreshCloudCodeCredentials(transport, account, profile),

        async syncModels() {
            return config.defaultModels.map((m) => ({ ...m }));
        },

        async executeActivity(activityId, account) {
            if (activityId !== 'get_balance' && activityId !== 'probe_balance')
                return { success: false, message: `${label} 不支持动作: ${activityId}` };
            let current = account;
            let updated = null;
            try {
                if (!current?.credentials?.projectId) {
                    const ready = await ensureCloudCodeReady(transport, current, profile);
                    if (ready) {
                        current = { ...current, credentials: ready };
                        updated = ready;
                    }
                }
                const q = await fetchCloudCodeQuota(transport, current, profile);
                if (q.updatedCredentials)
                    updated = q.updatedCredentials;
                const quotaUpdate = buildQuotaUpdateFromBuckets(
                    q.data?.buckets,
                    current?.credentials?.tierName || current?.credentials?.tier || 'Google Cloud Code'
                );
                const parts = [quotaUpdate.planName];
                if (quotaUpdate.remainKnown)
                    parts.push(`剩余 ${quotaUpdate.remain}%`);
                return {
                    success: true,
                    message: `${label} 通道正常 · ${parts.join(' · ')}`,
                    rewardSummary: quotaUpdate.remainKnown ? `剩 ${quotaUpdate.remain}%` : quotaUpdate.planName,
                    quotaUpdate,
                    ...(updated ? { updatedCredentials: updated } : {}),
                    data: q.data,
                };
            }
            catch (err) {
                return { success: false, message: `${label} 额度查询失败: ${err?.message || '未知错误'}` };
            }
        },
    };
}
