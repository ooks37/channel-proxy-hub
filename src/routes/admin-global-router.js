import { CHANNEL_IDS, isChannelId } from '../types/channel.js';
import { normalizeModelKey } from '../db/repos/model-repo.js';
import { getEffectiveNearestExpiryAt, getShortTermExpiringInfo } from '../core/router/account-selector.js';
import { matchCustomApiAccountModel, customApiModelCatalog, getCustomApiKeyCount, getCustomApiWeight, getCustomApiLatencyMs } from '../channels/custom-api/index.js';
function redactEndpointBaseUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s)
        return '';
    try {
        const u = new URL(s);
        if (u.username || u.password) {
            u.username = '***';
            u.password = '';
        }
        for (const [qk, qv] of Array.from(u.searchParams.entries())) {
            if (/(key|token|secret|auth|pass|sig|credential)/i.test(qk) && qv) {
                u.searchParams.set(qk, '***');
            }
        }
        return u.toString();
    }
    catch {
        return s
            .replace(/\/\/[^/@\s]+@/g, '//***@')
            .replace(/([?&](?:api_?key|key|token|access_token|secret|auth|password|sig|signature)=)[^&\s]+/gi, '$1***');
    }
}
const VALID_ROUTE_STRATEGIES = new Set(['channel-then-expiry', 'expiring-then-channel', 'global-expiry-first', 'balance-first', 'weighted-rr', 'smart-health', 'cost-first']);
function staleRoute(route, body) {
    return body.expectedUpdatedAt !== undefined && Number(body.expectedUpdatedAt) !== route.updatedAt;
}
const conflict = reply => reply.code(409).send({ error: '路由已被其他操作修改，请刷新后重新编辑，原配置未被覆盖' });

export function registerAdminGlobalRouterRoutes(app, deps) {
    const enrichStickySessions = (rawList) => {
        const now = Date.now();
        const accById = new Map();
        for (const cid of CHANNEL_IDS) {
            for (const a of deps.accountRepo.listByChannel(cid)) {
                accById.set(a.id, a);
            }
        }
        return rawList.map((s) => {
            const acc = accById.get(s.accountId);
            const inCooldown = Boolean((acc?.cooldownUntil && acc.cooldownUntil > now) || deps.cooldownRepo?.isBlocked?.(s.accountId, s.upstreamModel, now));
            return {
                ...s,
                accountName: acc?.name || s.accountId,
                channelName: deps.registry[s.channelId]?.meta?.name || s.channelId,
                inFlight: deps.router.getInFlightCount(s.accountId),
                maxConcurrency: acc?.maxConcurrency ?? null,
                remainCredits: acc?.remainCredits ?? null,
                inCooldown,
            };
        });
    };
    app.get('/api/global-router/routes', async () => {
        const routes = deps.routerRepo.listAll();
        const runtime = deps.router.getRuntimeSnapshot();
        const now = Date.now();
        const channelModels = {};
        const blockedModelsByChannel = {};
        const activeModelCooldowns = deps.cooldownRepo?.listAllActive?.(now) ?? {};
        const cutoff24h = now - 24 * 3600_000;
        const targetTelemetry = {};
        const routeStats24h = {};
        try {
            const dbRef = deps.statsRepo?.db;
            if (dbRef) {
                const tRows = dbRef.prepare(`
                    SELECT channel_id, upstream_model,
                        COUNT(*) as reqs,
                        SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
                        SUM(CASE WHEN status_code = 429 THEN 1 ELSE 0 END) as r429,
                        SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END) as r5xx,
                        SUM(CASE WHEN COALESCE(account_id, '') != 'router-blocked' AND attempts_count > 1 THEN 1 ELSE 0 END) as failovers,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN latency_ms END)) as avg_ms,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN ttft_ms END)) as avg_ttft,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN output_tps END), 1) as avg_tps
                    FROM channel_request_logs
                    WHERE is_test = 0 AND created_at >= ?
                    GROUP BY channel_id, upstream_model
                `).all(cutoff24h);
                for (const r of tRows) {
                    const reqs = Number(r.reqs ?? 0);
                    const ok = Number(r.ok_reqs ?? 0);
                    const teleObj = {
                        channelId: String(r.channel_id),
                        upstreamModel: String(r.upstream_model || ''),
                        requests24h: reqs,
                        successRate24h: reqs > 0 ? Math.round((ok / reqs) * 1000) / 1000 : 1,
                        r429: Number(r.r429 ?? 0),
                        r5xx: Number(r.r5xx ?? 0),
                        failovers24h: Number(r.failovers ?? 0),
                        avgLatencyMs: r.avg_ms != null ? Number(r.avg_ms) : null,
                        avgTtftMs: r.avg_ttft != null ? Number(r.avg_ttft) : null,
                        avgOutputTps: r.avg_tps != null ? Number(r.avg_tps) : null,
                    };
                    const key = `${String(r.channel_id)}::${String(r.upstream_model || '').toLowerCase()}`;
                    targetTelemetry[key] = teleObj;
                    const nKey = normalizeModelKey(r.upstream_model);
                    if (nKey) {
                        const normKey = `${String(r.channel_id)}::norm::${nKey}`;
                        if (!targetTelemetry[normKey] || reqs > targetTelemetry[normKey].requests24h) {
                            targetTelemetry[normKey] = teleObj;
                        }
                    }
                }
                const rRows = dbRef.prepare(`
                    SELECT LOWER(model) as mkey,
                        COUNT(*) as reqs,
                        SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
                        SUM(CASE WHEN status_code = 429 THEN 1 ELSE 0 END) as r429,
                        SUM(CASE WHEN COALESCE(account_id, '') != 'router-blocked' AND attempts_count > 1 THEN 1 ELSE 0 END) as failovers,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN ttft_ms END)) as avg_ttft,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN output_tps END), 1) as avg_tps
                    FROM channel_request_logs
                    WHERE is_test = 0 AND created_at >= ?
                    GROUP BY LOWER(model)
                `).all(cutoff24h);
                for (const r of rRows) {
                    const reqs = Number(r.reqs ?? 0);
                    const ok = Number(r.ok_reqs ?? 0);
                    routeStats24h[String(r.mkey)] = {
                        requests24h: reqs,
                        successRate24h: reqs > 0 ? Math.round((ok / reqs) * 1000) / 1000 : 1,
                        r429: Number(r.r429 ?? 0),
                        failovers24h: Number(r.failovers ?? 0),
                        failoverRate24h: reqs > 0 ? Math.round((Number(r.failovers ?? 0) / reqs) * 1000) / 1000 : 0,
                        avgTtftMs: r.avg_ttft != null ? Number(r.avg_ttft) : null,
                        avgOutputTps: r.avg_tps != null ? Number(r.avg_tps) : null,
                    };
                }
            }
        }
        catch {
            // non-fatal telemetry fallback
        }
        const channelPools = CHANNEL_IDS.map((cid) => {
            const accounts = deps.accountRepo.listByChannel(cid);
            const enabled = accounts.filter((a) => a.enabled);
            const cCfg = deps.configRepo?.getOrCreate?.(cid);
            const totalWeight = enabled.reduce((s, a) => s + (cid === 'custom-api' ? getCustomApiWeight(a) : Number(a.weight ?? 10)), 0);
            const hasCustomWeights = enabled.some((a) => (cid === 'custom-api' ? getCustomApiWeight(a) : Number(a.weight ?? 10)) !== 10);
            const inFlightTotal = enabled.reduce((s, a) => s + (runtime.inFlightByAccount[a.id] ?? 0), 0);
            const maxCapTotal = enabled.reduce((s, a) => s + Math.max(1, a.maxConcurrency), 0);
            const soonestExpiry = enabled
                .map((a) => getEffectiveNearestExpiryAt(a, now))
                .filter((v) => typeof v === 'number' && v > now)
                .sort((a, b) => a - b)[0] ?? null;
            const probed = accounts.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
            const totalRemainCredits = probed.length > 0
                ? Math.round(probed.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
                : null;
            const rawModels = deps.modelRepo
                ? deps.modelRepo.listByChannel(cid)
                : deps.registry[cid].meta.defaultModels;
            channelModels[cid] = rawModels.map((m) => ({ ...m, canonicalKey: normalizeModelKey(m.modelId) || normalizeModelKey(m.upstreamId) }));
            if (enabled.length > 0) {
                const blocked = [];
                for (const m of rawModels) {
                    if (m.enabled === false)
                        continue;
                    const uKey = m.upstreamId || m.modelId;
                    const matching = cid === 'custom-api' ? enabled.filter(a => matchCustomApiAccountModel(a, uKey)) : enabled;
                    const allBlocked = matching.length > 0 && matching.every((a) => Boolean((a.cooldownUntil && a.cooldownUntil > now) || deps.cooldownRepo?.isBlocked?.(a.id, uKey, now)));
                    if (allBlocked) {
                        blocked.push(uKey);
                        if (m.modelId && m.modelId !== uKey)
                            blocked.push(m.modelId);
                    }
                }
                if (blocked.length > 0)
                    blockedModelsByChannel[cid] = blocked;
            }
            let activeCooldownCount = 0;
            let sunk429Count = 0;
            const sinkWindowMs = 30 * 60_000;
            for (const a of accounts) {
                const mcList = activeModelCooldowns[a.id] || [];
                const mc = mcList.length;
                if (mc > 0)
                    activeCooldownCount += mc;
                else if (a.cooldownUntil && a.cooldownUntil > now)
                    activeCooldownCount += 1;
                if (mcList.some((m) => m.last429At && (now - m.last429At) <= sinkWindowMs)) {
                    sunk429Count += 1;
                }
            }
            let shortExpiringCredits = 0;
            let shortExpiringAccounts = 0;
            const _sed = Number(deps.globalSettingsRepo?.get()?.shortExpiryDays);
            const _wMs = (Number.isFinite(_sed) && _sed > 0 ? _sed : 15) * 86_400_000;
            for (const a of enabled) {
                const expInfo = getShortTermExpiringInfo(a, now, _wMs);
                if (expInfo.hasExpiring) {
                    shortExpiringAccounts++;
                    shortExpiringCredits += Number(expInfo.remain || 0);
                }
            }
            return {
                channelId: cid,
                channelName: deps.registry[cid].meta.name,
                loadBalanceStrategy: cCfg?.loadBalanceStrategy || (cid === 'custom-api' ? 'round-robin' : 'expiry-first'),
                totalWeight,
                hasCustomWeights,
                enabledAccounts: enabled.length,
                totalAccounts: accounts.length,
                probedAccounts: probed.length,
                totalRemainCredits,
                shortExpiringCredits: Math.round(shortExpiringCredits * 100) / 100,
                shortExpiringAccounts,
                shortExpiryDays: Number.isFinite(_sed) && _sed > 0 ? _sed : 15,
                inFlightTotal,
                maxCapTotal,
                soonestExpiry,
                activeCooldownCount,
                sunk429Count,
            };
        });
        const customApiEndpoints = deps.accountRepo.listByChannel('custom-api').map((a) => ({
            id: a.id,
            name: a.name,
            enabled: a.enabled,
            priority: a.priority,
            weight: getCustomApiWeight(a),
            latencyMs: getCustomApiLatencyMs(a.id),
            keyCount: getCustomApiKeyCount(a),
            upstreamProtocol: String(a.credentials?.upstreamProtocol || 'openai-chat'),
            baseUrl: redactEndpointBaseUrl(a.credentials?.baseUrl || ''),
            supportedModels: String(a.credentials?.supportedModels || ''),
            modelMapping: String(a.credentials?.modelMapping || ''),
            catalog: customApiModelCatalog(a),
            discoveredModels: Array.isArray(a.credentials?._discoveredModels) ? a.credentials._discoveredModels : [],
        }));
        return {
            routes: routes.map((r) => ({ ...r, canonicalKey: normalizeModelKey(r.unifiedModel), aliasKeys: (r.aliases || []).map(normalizeModelKey).filter(Boolean) })),
            runtime,
            channelPools,
            channelModels,
            blockedModelsByChannel,
            customApiEndpoints,
            targetTelemetry,
            routeStats24h,
            stickySessions: enrichStickySessions(deps.router.listStickySessions()),
            learnedContextLimits: deps.router.listLearnedContextLimits?.() || [],
            autoCrossChannelFallback: deps.globalSettingsRepo?.get?.()?.autoCrossChannelFallback !== false,
        };
    });
    const upsertRouteHandler = async (body, reply, forcedEditingId) => {
        const unifiedModel = String(body.unifiedModel || '').trim();
        if (!unifiedModel) {
            return reply.code(400).send({ error: 'unifiedModel 不能为空' });
        }
        const routeEnabled = body.enabled !== false;
        const rawTargets = Array.isArray(body.targets) ? body.targets : [];
        const targets = [];
        for (let idx = 0; idx < rawTargets.length; idx++) {
            const t = rawTargets[idx];
            const cid = String(t?.channelId || '').trim();
            if (!isChannelId(cid)) {
                return reply.code(400).send({ error: `无效的目标反代专区: ${cid || '(空)'}` });
            }
            const rawPrio = Number(t.priority ?? idx + 1);
            const accId = typeof t?.accountId === 'string' && t.accountId.trim() ? t.accountId.trim() : undefined;
            let upstreamModel = String(t.upstreamModel || unifiedModel).trim() || unifiedModel;
            const targetEnabled = t.enabled !== false;
            if (routeEnabled && targetEnabled && cid === 'custom-api') {
                const ep = accId && deps.accountRepo.getById(cid, accId);
                if (accId && (!ep || !matchCustomApiAccountModel(ep, upstreamModel)))
                    return reply.code(400).send({ error: `目标 P${idx + 1} 的端点不存在或不支持模型 ${upstreamModel}` });
                if (deps.modelRepo.findAnyByModelOrAlias(cid, upstreamModel)?.enabled === false)
                    return reply.code(400).send({ error: `自定义 API 模型 ${upstreamModel} 已停用` });
            }
            if (routeEnabled && targetEnabled && cid !== 'custom-api' && deps.modelRepo) {
                const chModels = deps.modelRepo.listByChannel(cid);
                if (chModels.length > 0) {
                    const matched = deps.modelRepo.findAnyByModelOrAlias(cid, upstreamModel) ||
                        deps.modelRepo.findNormalizedMatch?.(cid, upstreamModel);
                    if (!matched || matched.enabled === false) {
                        const sample = chModels.filter((m) => m.enabled !== false).slice(0, 6).map((m) => m.upstreamId || m.modelId).join(', ');
                        return reply.code(400).send({
                            error: `专区 [${deps.registry[cid]?.meta?.name || cid}] 不支持或已禁用模型 "${upstreamModel}"（可用模型示例: ${sample || '无'}）`,
                        });
                    }
                    upstreamModel = matched.upstreamId || matched.modelId;
                }
            }
            const rawMaxCtx = t.maxContextTokens != null && String(t.maxContextTokens).trim() !== '' ? Number(t.maxContextTokens) : NaN;
            const maxContextTokens = Number.isFinite(rawMaxCtx) && rawMaxCtx >= 4000 ? Math.min(10_000_000, Math.round(rawMaxCtx)) : undefined;
            targets.push({
                channelId: cid,
                ...(accId ? { accountId: accId } : {}),
                upstreamModel,
                priority: Number.isFinite(rawPrio) ? Math.round(rawPrio) : idx + 1,
                weight: t.weight != null && Number.isFinite(Number(t.weight)) ? Math.max(1, Number(t.weight)) : 1,
                ...(maxContextTokens ? { maxContextTokens } : {}),
                enabled: targetEnabled,
            });
        }
        if (routeEnabled && !targets.some((t) => t.enabled)) {
            return reply.code(400).send({ error: '启用的全局路由至少需要配置一个启用状态的目标渠道' });
        }
        const strategy = typeof body.strategy === 'string' && VALID_ROUTE_STRATEGIES.has(body.strategy)
            ? body.strategy
            : 'channel-then-expiry';
        const rawTtl = body.stickyTtlSec != null ? Number(body.stickyTtlSec) : 1800;
        const stickyTtlSec = Number.isFinite(rawTtl) ? Math.min(86400, Math.max(0, Math.round(rawTtl))) : 1800;
        const rawQueue = body.queueTimeoutMs != null ? Number(body.queueTimeoutMs) : 15000;
        const queueTimeoutMs = Number.isFinite(rawQueue) ? Math.min(60_000, Math.max(0, Math.round(rawQueue))) : 15000;
        let maxRetries = null;
        if (body.maxRetries !== undefined && body.maxRetries !== null && String(body.maxRetries).trim() !== '') {
            const parsedRetries = Number(body.maxRetries);
            if (Number.isFinite(parsedRetries)) {
                maxRetries = Math.min(15, Math.max(0, Math.round(parsedRetries)));
            }
        }
        const editingId = forcedEditingId ?? (body.id ? String(body.id) : undefined);
        const seenAliases = new Set([unifiedModel.toLowerCase()]);
        const aliases = [];
        for (const rawAlias of Array.isArray(body.aliases) ? body.aliases : []) {
            const a = String(rawAlias || '').trim();
            const low = a.toLowerCase();
            if (!a || seenAliases.has(low))
                continue;
            seenAliases.add(low);
            aliases.push(a);
        }
        const incomingKeys = [unifiedModel, ...aliases];
        const otherRoutes = deps.routerRepo.listAll().filter((r) => r.id !== editingId);
        for (const r of otherRoutes) {
            const existingKeys = new Set([r.unifiedModel, ...(r.aliases || [])].map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
            const collided = incomingKeys.find((k) => existingKeys.has(k.toLowerCase()));
            if (collided) {
                return reply.code(409).send({ error: `模型名或别名 "${collided}" 与已有规则 "${r.unifiedModel}" 冲突，请修改名称或直接编辑已有规则` });
            }
        }
        const prevRoute = editingId ? deps.routerRepo.getById(editingId) : null;
        try {
            const route = deps.routerRepo.upsert({
                id: editingId,
                unifiedModel,
                displayName: body.displayName ? String(body.displayName).trim() : unifiedModel,
                aliases,
                strategy,
                stickyTtlSec,
                queueTimeoutMs,
                maxRetries,
                enabled: routeEnabled,
                targets,
            });
            deps.responseCache?.clear?.();
            if (prevRoute)
                deps.router.clearStickyForRoute?.(prevRoute);
            deps.router.clearStickyForRoute?.(route);
            return { route };
        }
        catch (err) {
            const msg = err?.message || '保存全局模型路由失败';
            const friendly = /UNIQUE/i.test(msg)
                ? `统一模型名 "${unifiedModel}" 已存在，请修改或直接编辑已有规则`
                : msg;
            return reply.code(400).send({ error: friendly });
        }
    };
    app.post('/api/global-router/routes', async (req, reply) => {
        return upsertRouteHandler(req.body || {}, reply);
    });
    app.put('/api/global-router/routes/:id', async (req, reply) => {
        const id = String(req.params.id);
        const existing = deps.routerRepo.getById(id);
        if (!existing) {
            return reply.code(404).send({ error: '全局路由规则不存在' });
        }
        const patch = req.body && typeof req.body === 'object' ? req.body : {};
        if (staleRoute(existing, patch)) return conflict(reply);
        const merged = {
            ...existing,
            ...patch,
            id,
            maxRetries: Object.prototype.hasOwnProperty.call(patch, 'maxRetries') ? patch.maxRetries : existing.maxRetries,
        };
        return upsertRouteHandler(merged, reply, id);
    });
    app.delete('/api/global-router/routes/:id', async (req) => {
        const id = String(req.params.id);
        const prevRoute = deps.routerRepo.getById(id);
        const deleted = deps.routerRepo.delete(id);
        if (deleted) {
            deps.responseCache?.clear?.();
            if (prevRoute)
                deps.router.clearStickyForRoute?.(prevRoute);
        }
        return { deleted };
    });
    app.post('/api/global-router/routes/:id/probe', async (req, reply) => {
        const id = String(req.params.id);
        const route = deps.routerRepo.getById(id);
        if (!route)
            return reply.code(404).send({ error: '全局路由规则不存在' });
        const targets = (route.targets || []).filter((t) => t.enabled).sort((a, b) => a.priority - b.priority);
        if (targets.length === 0)
            return reply.code(400).send({ error: '该路由未启用任何上游目标渠道' });
        const headers = { 'content-type': 'application/json' };
        if (req.headers.authorization) headers.authorization = String(req.headers.authorization);
        if (req.headers.cookie) headers.cookie = String(req.headers.cookie);
        const results = await Promise.all(targets.map(async (t) => {
            const accs = deps.router.accountsForTarget(t).filter(a => a.enabled && (t.channelId !== 'custom-api' || matchCustomApiAccountModel(a, t.upstreamModel)));
            if (accs.length === 0) {
                return {
                    channelId: t.channelId,
                    channelName: deps.registry[t.channelId]?.meta?.name || t.channelId,
                    accountId: t.accountId || null,
                    accountName: t.accountId ? (deps.accountRepo.getById(t.channelId, t.accountId)?.name || t.accountId) : null,
                    upstreamModel: t.upstreamModel,
                    ok: false,
                    statusCode: 0,
                    latencyMs: 0,
                    error: t.accountId ? '指定端点未启用或不存在' : '该专区暂无启用账号',
                };
            }
            const t0 = Date.now();
            try {
                const res = await app.inject({
                    method: 'POST',
                    url: '/api/test-model',
                    headers,
                    payload: {
                        channelId: t.channelId,
                        ...(t.accountId ? { accountId: t.accountId } : {}),
                        model: t.upstreamModel,
                        protocol: 'openai',
                        stream: false,
                        max_tokens: 16,
                        messages: [{ role: 'user', content: 'Hi, reply OK only.' }],
                    },
                });
                const latencyMs = Math.max(1, Date.now() - t0);
                let errText = null;
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    try {
                        const j = JSON.parse(res.body);
                        errText = String(j.error?.message || j.error || j.message || res.body).slice(0, 160);
                    } catch {
                        errText = String(res.body || `HTTP ${res.statusCode}`).slice(0, 160);
                    }
                }
                const accHdr = res.headers['x-cph-account'] ? decodeURIComponent(String(res.headers['x-cph-account'])) : null;
                return {
                    channelId: t.channelId,
                    channelName: deps.registry[t.channelId]?.meta?.name || t.channelId,
                    accountId: t.accountId || null,
                    accountName: accHdr || accs[0]?.name || null,
                    upstreamModel: t.upstreamModel,
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    statusCode: res.statusCode,
                    latencyMs,
                    error: errText,
                };
            }
            catch (err) {
                return {
                    channelId: t.channelId,
                    channelName: deps.registry[t.channelId]?.meta?.name || t.channelId,
                    accountId: t.accountId || null,
                    accountName: null,
                    upstreamModel: t.upstreamModel,
                    ok: false,
                    statusCode: 502,
                    latencyMs: Math.max(1, Date.now() - t0),
                    error: err?.message || '探针异常',
                };
            }
        }));
        const okCount = results.filter((r) => r.ok).length;
        return { ok: true, routeId: id, total: results.length, okCount, results };
    });
    app.post('/api/global-router/routes/:id/simulate', async (req, reply) => {
        const id = String(req.params.id);
        const route = deps.routerRepo.getById(id);
        if (!route)
            return reply.code(404).send({ error: '全局路由规则不存在' });
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const result = deps.router.simulateRoute(route, {
            estimatedInputTokens: Number(body.estimatedInputTokens || 0),
            requestedMaxOutputTokens: Number(body.requestedMaxOutputTokens || 4096),
            sessionKey: body.sessionKey ? String(body.sessionKey) : '',
            apiKeyId: body.apiKeyId ? String(body.apiKeyId) : null,
            allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : null,
        });
        const channelNames = {};
        for (const cid of CHANNEL_IDS) {
            channelNames[cid] = deps.registry[cid]?.meta?.name || cid;
        }
        return {
            ok: true,
            ...result,
            selected: result.selected ? { ...result.selected, channelName: channelNames[result.selected.channelId] || result.selected.channelId } : null,
            rankedCandidates: result.rankedCandidates.map((c) => ({ ...c, channelName: channelNames[c.channelId] || c.channelId })),
            skippedTargets: result.skippedTargets.map((s) => ({ ...s, channelName: channelNames[s.channelId] || s.channelId })),
        };
    });
    app.post('/api/global-router/routes/:id/optimize', async (req, reply) => {
        const id = String(req.params.id);
        const route = deps.routerRepo.getById(id);
        if (!route)
            return reply.code(404).send({ error: '全局路由规则不存在' });
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (staleRoute(route, body)) return conflict(reply);
        const now = Date.now();
        const cutoff24h = now - 24 * 3600_000;
        const dbRef = deps.statsRepo?.db;
        const telemetryMap = new Map();
        if (dbRef) {
            try {
                const rows = dbRef.prepare(`
                    SELECT channel_id, upstream_model, COUNT(*) as reqs,
                        SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
                        SUM(CASE WHEN status_code = 429 THEN 1 ELSE 0 END) as r429,
                        SUM(CASE WHEN status_code = 402 THEN 1 ELSE 0 END) as r402,
                        SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END) as r5xx,
                        SUM(CASE WHEN COALESCE(account_id, '') != 'router-blocked' AND attempts_count > 1 THEN 1 ELSE 0 END) as failovers,
                        ROUND(AVG(CASE WHEN status_code >= 200 AND status_code < 300 THEN ttft_ms END)) as avg_ttft
                    FROM channel_request_logs
                    WHERE is_test = 0 AND created_at >= ?
                    GROUP BY channel_id, upstream_model
                `).all(cutoff24h);
                for (const r of rows) {
                    const reqs = Number(r.reqs ?? 0);
                    const ok = Number(r.ok_reqs ?? 0);
                    telemetryMap.set(`${r.channel_id}::${String(r.upstream_model || '').toLowerCase()}`, {
                        reqs,
                        okReqs: ok,
                        okRate: reqs > 0 ? ok / reqs : 1,
                        r429: Number(r.r429 ?? 0),
                        r402: Number(r.r402 ?? 0),
                        r5xx: Number(r.r5xx ?? 0),
                        failoverRate: reqs > 0 ? Number(r.failovers ?? 0) / reqs : 0,
                        avgTtftMs: r.avg_ttft != null ? Number(r.avg_ttft) : null,
                    });
                }
            }
            catch {
                // ignore
            }
        }
        const FATAL_ERR_RE = /刷新令牌已失效|已吊销|Cookie 已失效|ECONNREFUSED|Fail-Closed|HTTP 402/i;
        const enabledCtxCaps = (route.targets || [])
            .filter((t) => t.enabled)
            .map((t) => deps.router.getTargetMaxContextTokens(t) || 0)
            .filter((v) => v > 0);
        const minRouteCtx = enabledCtxCaps.length > 0 ? Math.min(...enabledCtxCaps) : 0;
        const maxRouteCtx = enabledCtxCaps.length > 0 ? Math.max(...enabledCtxCaps) : 0;
        const hasContextTiers = enabledCtxCaps.length >= 2 && minRouteCtx > 0 && maxRouteCtx >= minRouteCtx * 1.4;
        const scoredTargets = (route.targets || []).map((t) => {
            const accs = deps.router.accountsForTarget(t).filter(a => a.enabled && (t.channelId !== 'custom-api' || matchCustomApiAccountModel(a, t.upstreamModel)));
            const eligibleAccs = accs.filter((a) => deps.router.isEligibleForModel(a, t.upstreamModel, now));
            const eligibleCnt = eligibleAccs.length;
            const tele = telemetryMap.get(`${t.channelId}::${String(t.upstreamModel || '').toLowerCase()}`) || null;
            const costEst = deps.router.estimateTargetCost(t, now);
            const targetCtx = deps.router.getTargetMaxContextTokens(t) || 0;
            let score = 0;
            const reasons = [];
            if (!t.enabled) {
                score -= 1000;
                reasons.push('已停用');
            }
            else {
                // Credit depletion check: if channel tracks credits and all enabled accounts have 0 credits, demote strongly.
                const creditTracked = accs.filter((a) => typeof a.remainCredits === 'number');
                const withCredits = creditTracked.filter((a) => a.remainCredits > 0);
                const allZeroCredits = creditTracked.length > 0 && creditTracked.length === accs.length && withCredits.length === 0;
                // Fatal account error check (revoked token / dead proxy / refused local engine)
                const fatalErrCnt = accs.filter((a) => FATAL_ERR_RE.test(String(a.lastError || ''))).length;
                const healthyCleanCnt = eligibleAccs.filter((a) => {
                    if (FATAL_ERR_RE.test(String(a.lastError || ''))) return false;
                    if (typeof a.remainCredits === 'number' && a.remainCredits <= 0) return false;
                    return true;
                }).length;

                if (allZeroCredits) {
                    score -= 90;
                    reasons.push('全部账号余额耗尽(0积分)');
                }
                else if (healthyCleanCnt > 0) {
                    score += 55 + Math.min(25, healthyCleanCnt * 5);
                    reasons.push(`${healthyCleanCnt} 个健康有额号`);
                    // Context-tier preference: prioritize healthy low-context targets for short prompts so large-context pools are preserved
                    if (hasContextTiers && targetCtx > 0 && targetCtx <= maxRouteCtx * 0.72) {
                        score += 18;
                        reasons.push(`低上下文优先利用(${Math.round(targetCtx / 1000)}K)`);
                    }
                }
                else if (eligibleCnt > 0) {
                    score += 20;
                    reasons.push(`${eligibleCnt} 个可用号(存在告警)`);
                }
                else if (accs.length > 0) {
                    score -= 40;
                    reasons.push('账号冷却/满载');
                }
                else {
                    score -= 200;
                    reasons.push('无启用账号');
                }

                if (fatalErrCnt > 0 && accs.length > 0) {
                    const ratio = fatalErrCnt / accs.length;
                    score -= Math.round(ratio * 65);
                    reasons.push(`${fatalErrCnt}/${accs.length} 号存在致命报错`);
                }
                if (costEst.tier === 0 && !allZeroCredits && fatalErrCnt < accs.length) {
                    score += 12;
                    reasons.push('免费通道');
                }
                if (tele && tele.reqs >= 1) {
                    if (tele.r402 > 0) {
                        score -= Math.min(50, tele.r402 * 25);
                        reasons.push(`24h 出现 ${tele.r402} 次 402 欠费`);
                    }
                    if (tele.r5xx > 0 && tele.okReqs === 0) {
                        score -= Math.min(45, tele.r5xx * 20);
                        reasons.push(`24h 仅返回 5xx(${tele.r5xx})`);
                    }
                    if (tele.reqs >= 3) {
                        score += tele.okRate * 40;
                        score -= tele.failoverRate * 25;
                        if (tele.r429 > 0) score -= Math.min(20, tele.r429 * 2);
                        if (tele.avgTtftMs != null) score -= Math.min(18, (tele.avgTtftMs / 1000) * 1.2);
                        if (tele.okReqs >= 10 && tele.okRate >= 0.9) score += 12;
                        reasons.push(`24h 成功 ${(tele.okRate * 100).toFixed(0)}%(${tele.okReqs}次)`);
                        if (tele.avgTtftMs != null) reasons.push(`TTFT ${(tele.avgTtftMs / 1000).toFixed(1)}s`);
                    }
                }
            }
            return { target: t, score: Math.round(score * 10) / 10, reasons };
        });
        scoredTargets.sort((a, b) => b.score - a.score || a.target.priority - b.target.priority);
        const recommendedTargets = scoredTargets.map((s, idx) => ({
            ...s.target,
            priority: idx + 1,
        }));
        const recommendedQueueTimeoutMs = Math.max(15000, Number(route.queueTimeoutMs || 0));
        const changed = JSON.stringify(recommendedTargets.map((t) => `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${t.priority}`)) !==
            JSON.stringify((route.targets || []).map((t) => `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${t.priority}`)) ||
            recommendedQueueTimeoutMs !== Number(route.queueTimeoutMs || 0);
        if (body.apply === true && changed) {
            const updated = deps.routerRepo.upsert({
                ...route,
                queueTimeoutMs: recommendedQueueTimeoutMs,
                targets: recommendedTargets,
            });
            deps.responseCache?.clear?.();
            deps.router.clearStickyForRoute?.(updated);
            return {
                ok: true,
                applied: true,
                changed,
                route: updated,
                plan: scoredTargets.map((s, idx) => ({
                    channelId: s.target.channelId,
                    channelName: deps.registry[s.target.channelId]?.meta?.name || s.target.channelId,
                    upstreamModel: s.target.upstreamModel,
                    oldPriority: s.target.priority,
                    newPriority: idx + 1,
                    score: s.score,
                    reasons: s.reasons,
                })),
                recommendedQueueTimeoutMs,
            };
        }
        return {
            ok: true,
            applied: false,
            changed,
            recommendedQueueTimeoutMs,
            plan: scoredTargets.map((s, idx) => ({
                channelId: s.target.channelId,
                channelName: deps.registry[s.target.channelId]?.meta?.name || s.target.channelId,
                upstreamModel: s.target.upstreamModel,
                oldPriority: s.target.priority,
                newPriority: idx + 1,
                score: s.score,
                reasons: s.reasons,
            })),
        };
    });
    app.get('/api/global-router/sticky', async () => {
        return { stickySessions: enrichStickySessions(deps.router.listStickySessions()) };
    });
    const deleteSingleStickyKey = (rawKey) => {
        let key = String(rawKey || '');
        try {
            key = decodeURIComponent(key);
        }
        catch {
            // keep raw
        }
        const deleted = key ? Boolean(deps.router.deleteStickySession?.(key)) : false;
        return { ok: true, deleted };
    };
    app.delete('/api/global-router/sticky/:stickyKey', async (req) => {
        return deleteSingleStickyKey(req.params.stickyKey);
    });
    app.delete('/api/global-router/sticky/*', async (req) => {
        return deleteSingleStickyKey(req.params['*']);
    });
    app.delete('/api/global-router/sticky', async (req) => {
        const qKey = req.query?.stickyKey ?? req.body?.stickyKey;
        if (qKey != null && String(qKey).trim()) {
            return deleteSingleStickyKey(String(qKey));
        }
        const cleared = deps.router.clearStickySessions();
        return { ok: true, cleared };
    });
    app.delete('/api/global-router/context-limits', async () => {
        const cleared = deps.router.clearLearnedContextLimits?.() ?? 0;
        return { ok: true, cleared };
    });
    app.post('/api/global-router/routes/:id/reorder-targets', async (req, reply) => {
        const id = String(req.params.id);
        const route = deps.routerRepo.getById(id);
        if (!route)
            return reply.code(404).send({ error: '全局路由规则不存在' });
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (staleRoute(route, body)) return conflict(reply);
        const targets = (route.targets || []).map((t) => ({ ...t }));
        let nextStrategy = route.strategy;
        if (typeof body.toggleIndex === 'number' && targets[body.toggleIndex]) {
            const nextEnabled = !targets[body.toggleIndex].enabled;
            if (!nextEnabled && route.enabled && targets.filter((t, i) => (i === body.toggleIndex ? false : t.enabled)).length === 0) {
                return reply.code(400).send({ error: '启用的全局路由至少保留一个启用的目标顺位' });
            }
            targets[body.toggleIndex].enabled = nextEnabled;
        }
        else if (typeof body.weightIndex === 'number' && targets[body.weightIndex] && Number.isFinite(Number(body.weight))) {
            targets[body.weightIndex].weight = Math.max(1, Math.min(20, Math.round(Number(body.weight))));
        }
        else if (typeof body.fromIndex === 'number' && typeof body.toIndex === 'number' &&
            targets[body.fromIndex] && targets[body.toIndex] && body.fromIndex !== body.toIndex) {
            const [moved] = targets.splice(body.fromIndex, 1);
            targets.splice(body.toIndex, 0, moved);
        }
        else if (typeof body.strategy === 'string' && body.strategy.trim()) {
            if (!VALID_ROUTE_STRATEGIES.has(body.strategy.trim())) return reply.code(400).send({ error: '未知路由策略' });
            nextStrategy = body.strategy.trim();
        }
        else {
            return reply.code(400).send({ error: '缺少有效的顺位调整参数' });
        }
        const normalized = targets.map((t, idx) => ({ ...t, priority: idx + 1 }));
        const updated = deps.routerRepo.upsert({ ...route, strategy: nextStrategy, targets: normalized });
        deps.responseCache?.clear?.();
        deps.router.clearStickyForRoute?.(updated);
        return { ok: true, route: updated };
    });
    app.post('/api/global-router/optimize-all', async (req) => {
        const apply = Boolean(req.body?.apply);
        const routes = deps.routerRepo.listAll().filter((r) => r.enabled && (r.targets || []).length > 1);
        const headers = { 'content-type': 'application/json' };
        if (req.headers.authorization) headers.authorization = String(req.headers.authorization);
        if (req.headers.cookie) headers.cookie = String(req.headers.cookie);
        const items = [];
        let changedCount = 0;
        let appliedCount = 0;
        for (const r of routes) {
            const res = await app.inject({
                method: 'POST',
                url: `/api/global-router/routes/${encodeURIComponent(r.id)}/optimize`,
                headers,
                payload: { apply },
            });
            if (res.statusCode >= 200 && res.statusCode < 300) {
                const j = JSON.parse(res.body);
                if (j.changed) changedCount++;
                if (j.applied) appliedCount++;
                items.push({ routeId: r.id, unifiedModel: r.unifiedModel, changed: Boolean(j.changed), applied: Boolean(j.applied) });
            }
        }
        return { ok: true, totalChecked: routes.length, changedCount, appliedCount, items };
    });
    app.post('/api/global-router/sync-cross-channel', async (req) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const apply = Boolean(body.apply);
        const targetRouteId = body.routeId ? String(body.routeId).trim() : '';
        const routes = targetRouteId
            ? [deps.routerRepo.getById(targetRouteId)].filter(Boolean)
            : deps.routerRepo.listAll().filter((r) => r.enabled);
        const UNHEALTHY_ACCOUNT_RE = /刷新令牌已失效|已吊销|Cookie 已失效|ECONNREFUSED|Fail-Closed|Please bind your Alibaba Cloud|绑定阿里云|access_rejected|710022004|missing_or_expired_plan/i;
        const SKIP_AUTO_CHANNEL_MODELS = new Set([
            'workbuddy-intl::gpt-6.3-astra',
            'modelscope-cn::*',
        ]);
        // Detect channels whose recent 24h logs show 0 successes and active risk/ban errors so sync skips them automatically
        const blockedChannels24h = new Set();
        try {
            const dbRef = deps.statsRepo?.db;
            if (dbRef) {
                const cutoff = Date.now() - 24 * 3600_000;
                const rows = dbRef.prepare(`
                    SELECT channel_id,
                        SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_cnt,
                        MAX(CASE WHEN status_code >= 400 THEN created_at ELSE 0 END) as last_err_at,
                        MAX(CASE WHEN status_code >= 200 AND status_code < 300 THEN created_at ELSE 0 END) as last_ok_at
                    FROM channel_request_logs
                    WHERE created_at >= ?
                    GROUP BY channel_id
                `).all(cutoff);
                for (const row of rows) {
                    const cid = String(row.channel_id || '');
                    if (!cid || Number(row.last_err_at || 0) <= Number(row.last_ok_at || 0))
                        continue;
                    const latestErr = dbRef.prepare(`
                        SELECT error_msg FROM channel_request_logs
                        WHERE channel_id = ? AND status_code >= 400 AND created_at >= ?
                        ORDER BY created_at DESC LIMIT 1
                    `).get(cid, cutoff);
                    if (latestErr && UNHEALTHY_ACCOUNT_RE.test(String(latestErr.error_msg || ''))) {
                        blockedChannels24h.add(cid);
                    }
                }
            }
        }
        catch {
            // ignore optional telemetry check
        }
        const items = [];
        let changedCount = 0;
        let appliedCount = 0;
        for (const r of routes) {
            const origTargets = Array.isArray(r.targets) ? r.targets.map((t) => ({ ...t })) : [];
            const nextTargets = [];
            const fixedModels = [];
            const removedModels = [];
            const addedChannels = [];
            const seenChannelModels = new Set();
            for (const t of origTargets) {
                if (t.channelId === 'custom-api') {
                    const k = `${t.channelId}::${t.accountId || ''}::${String(t.upstreamModel || '').toLowerCase()}`;
                    if (!seenChannelModels.has(k)) {
                        seenChannelModels.add(k);
                        nextTargets.push(t);
                    }
                    continue;
                }
                const chModels = deps.modelRepo ? deps.modelRepo.listByChannel(t.channelId) : [];
                if (chModels.length > 0) {
                    const exact = deps.modelRepo.findAnyByModelOrAlias(t.channelId, t.upstreamModel);
                    if (exact && exact.enabled !== false) {
                        const resolved = exact.upstreamId || exact.modelId;
                        if (resolved !== t.upstreamModel) {
                            fixedModels.push({ channelId: t.channelId, from: t.upstreamModel, to: resolved });
                            t.upstreamModel = resolved;
                        }
                    }
                    else {
                        const norm = deps.modelRepo.findNormalizedMatch?.(t.channelId, t.upstreamModel);
                        if (norm && norm.enabled !== false) {
                            const resolved = norm.upstreamId || norm.modelId;
                            fixedModels.push({ channelId: t.channelId, from: t.upstreamModel, to: resolved });
                            t.upstreamModel = resolved;
                        }
                        else {
                            removedModels.push({ channelId: t.channelId, upstreamModel: t.upstreamModel, reason: '模型在渠道目录中已下架或停用' });
                            continue;
                        }
                    }
                }
                const k = `${t.channelId}::${String(t.upstreamModel || '').toLowerCase()}`;
                if (!seenChannelModels.has(k)) {
                    seenChannelModels.add(k);
                    nextTargets.push(t);
                }
            }
            const existingChannels = new Set(nextTargets.map((t) => t.channelId));
            const routeKey = normalizeModelKey(r.unifiedModel);
            const candidates = [];
            if (routeKey && deps.modelRepo) {
                for (const cid of CHANNEL_IDS) {
                    if (cid === 'custom-api' || existingChannels.has(cid))
                        continue;
                    if (blockedChannels24h.has(cid))
                        continue;
                    if (SKIP_AUTO_CHANNEL_MODELS.has(`${cid}::*`) || SKIP_AUTO_CHANNEL_MODELS.has(`${cid}::${routeKey}`))
                        continue;
                    const accs = deps.accountRepo.listByChannel(cid).filter((a) => a.enabled &&
                        !UNHEALTHY_ACCOUNT_RE.test(String(a.lastError || '')) &&
                        (a.remainCredits === null || a.remainCredits > 0 || a.quotaDetail?.unlimited));
                    if (accs.length === 0)
                        continue;
                    const exact = deps.modelRepo.findAnyByModelOrAlias(cid, r.unifiedModel);
                    const matched = (exact && exact.enabled)
                        ? exact
                        : (exact && !exact.enabled ? null : deps.modelRepo.findNormalizedMatch?.(cid, r.unifiedModel));
                    if (!matched || !matched.enabled)
                        continue;
                    if (matched.capabilities?.chat === false)
                        continue;
                    const totalCredits = accs.reduce((s, a) => s + (typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits) ? a.remainCredits : 1000), 0);
                    candidates.push({
                        channelId: cid,
                        upstreamModel: matched.upstreamId || matched.modelId,
                        usableAccounts: accs.length,
                        totalCredits,
                    });
                }
            }
            candidates.sort((a, b) => b.usableAccounts - a.usableAccounts || b.totalCredits - a.totalCredits);
            for (const c of candidates) {
                nextTargets.push({
                    channelId: c.channelId,
                    upstreamModel: c.upstreamModel,
                    priority: nextTargets.length + 1,
                    weight: 1,
                    enabled: true,
                });
                addedChannels.push({ channelId: c.channelId, upstreamModel: c.upstreamModel, usableAccounts: c.usableAccounts });
            }
            // Never strip a route down to 0 enabled targets
            const finalTargets = nextTargets.some((t) => t.enabled)
                ? nextTargets.map((t, idx) => ({ ...t, priority: idx + 1 }))
                : origTargets;
            const changed = JSON.stringify(finalTargets.map((t) => `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${t.priority}:${t.enabled}`)) !==
                JSON.stringify(origTargets.map((t) => `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${t.priority}:${t.enabled}`));
            if (changed) changedCount++;
            let applied = false;
            if (apply && changed) {
                const updated = deps.routerRepo.upsert({
                    ...r,
                    queueTimeoutMs: Math.max(15000, Number(r.queueTimeoutMs || 0)),
                    targets: finalTargets,
                });
                deps.responseCache?.clear?.();
                deps.router.clearStickyForRoute?.(updated);
                applied = true;
                appliedCount++;
            }
            items.push({
                routeId: r.id,
                unifiedModel: r.unifiedModel,
                changed,
                applied,
                beforeCount: origTargets.length,
                afterCount: finalTargets.length,
                fixedModels,
                removedModels,
                addedChannels,
            });
        }
        return { ok: true, totalChecked: routes.length, changedCount, appliedCount, items };
    });
}
