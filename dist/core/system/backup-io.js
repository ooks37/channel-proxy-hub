import { CHANNEL_IDS, isChannelId } from '../../types/channel.js';

export function buildFullBackupJson(deps) {
    const channels = {};
    for (const cid of CHANNEL_IDS) {
        channels[cid] = {
            config: deps.configRepo.getOrCreate(cid),
            accounts: deps.accountRepo.listByChannel(cid),
            models: deps.modelRepo.listByChannel(cid),
        };
    }
    return {
        version: '1.0.0',
        exportedAt: Date.now(),
        globalSettings: deps.globalSettingsRepo.get(),
        apiKeys: deps.apiKeyRepo.listAll(),
        proxies: deps.proxyRepo.listAll(),
        globalRoutes: deps.routerRepo?.listAll() ?? [],
        promptSanitizerRules: deps.promptSanitizer?.listRules() ?? [],
        accountLimiterRules: deps.accountLimiter?.listRules() ?? [],
        channels,
    };
}

export function importFullBackupJson(deps, body) {
    if (!body || typeof body !== 'object' || (!body.channels && !body.proxies && !body.globalSettings)) {
        const err = new Error('无效的全量备份 JSON 格式');
        err.statusCode = 400;
        throw err;
    }
    let proxiesImported = 0;
    let accountsImported = 0;
    let routesImported = 0;
    let keysImported = 0;
    const proxyIdMap = new Map();
    const accountIdMap = new Map();
    const channelsToReload = [];

    const runImport = () => {
        if (body.globalSettings && typeof body.globalSettings === 'object') {
            deps.globalSettingsRepo.update(body.globalSettings);
        }
        if (Array.isArray(body.proxies)) {
            for (const p of body.proxies) {
                if (!p?.url) continue;
                try {
                    const created = deps.proxyRepo.createOrReuse({ label: p.label, groupTag: p.groupTag, url: p.url }, 'global');
                    if (p.id) proxyIdMap.set(String(p.id), created.proxy.id);
                    if (!created.reused) proxiesImported++;
                }
                catch {
                    // skip invalid proxy
                }
            }
        }
        if (Array.isArray(body.apiKeys)) {
            const existingKeys = new Set(deps.apiKeyRepo.listAll().map((k) => k.keyValue));
            for (const k of body.apiKeys) {
                if (!k?.keyValue || existingKeys.has(String(k.keyValue))) continue;
                try {
                    deps.apiKeyRepo.create({
                        name: k.name || '导入密钥',
                        keyValue: k.keyValue,
                        enabled: k.enabled !== false,
                        allowedChannels: k.allowedChannels,
                        allowedModels: k.allowedModels,
                        expiresAt: k.expiresAt,
                        rpmLimit: k.rpmLimit,
                        tpmLimit: k.tpmLimit,
                        maxTotalTokens: k.maxTotalTokens,
                        quotaPeriod: k.quotaPeriod,
                    }, k);
                    existingKeys.add(String(k.keyValue));
                    keysImported++;
                }
                catch {
                    // ignore duplicate
                }
            }
        }
        if (body.channels && typeof body.channels === 'object') {
            for (const cid of CHANNEL_IDS) {
                const chData = body.channels[cid];
                if (!chData || typeof chData !== 'object') continue;
                if (chData.config && typeof chData.config === 'object') {
                    deps.configRepo.update(cid, chData.config);
                    channelsToReload.push(cid);
                }
                if (Array.isArray(chData.models)) {
                    for (const m of chData.models) {
                        if (!m?.modelId) continue;
                        deps.modelRepo.upsert(cid, {
                            modelId: m.modelId,
                            upstreamId: m.upstreamId || m.modelId,
                            displayName: m.displayName || m.modelId,
                            aliases: Array.isArray(m.aliases) ? m.aliases : [],
                            enabled: m.enabled !== false,
                            capabilities: m.capabilities || {},
                        }, undefined, { replaceCapabilities: Boolean(m.capabilities && typeof m.capabilities === 'object') });
                    }
                }
                if (Array.isArray(chData.accounts)) {
                    const existingList = deps.accountRepo.listByChannel(cid);
                    const existingBySig = new Map(existingList.map((a) => [`${a.name}::${JSON.stringify(a.credentials)}`, a.id]));
                    for (const a of chData.accounts) {
                        if (!a?.credentials) continue;
                        const sig = `${a.name}::${JSON.stringify(a.credentials)}`;
                        const existingId = existingBySig.get(sig);
                        if (existingId) {
                            if (a.id) accountIdMap.set(String(a.id), existingId);
                            continue;
                        }
                        const mappedProxyId = a.proxyId && proxyIdMap.has(String(a.proxyId))
                            ? proxyIdMap.get(String(a.proxyId))
                            : a.proxyId && deps.proxyRepo.getById(String(a.proxyId))
                                ? String(a.proxyId)
                                : null;
                        const wasBound = a.proxyMode === 'bound';
                        const missingBoundProxy = wasBound && !mappedProxyId;
                        const createdAcc = deps.accountRepo.create(cid, {
                            name: a.name || `${cid}-imported`,
                            enabled: missingBoundProxy ? false : a.enabled !== false,
                            proxyMode: wasBound ? 'bound' : 'direct',
                            proxyId: mappedProxyId ?? (wasBound && a.proxyId ? String(a.proxyId) : null),
                            maxConcurrency: a.maxConcurrency,
                            priority: a.priority,
                            weight: a.weight,
                            remainCredits: a.remainCredits,
                            nearestExpiryAt: a.nearestExpiryAt,
                            credentials: a.credentials,
                            fingerprint: a.fingerprint,
                            quotaDetail: a.quotaDetail,
                        });
                        if (a.id) accountIdMap.set(String(a.id), createdAcc.id);
                        if (missingBoundProxy || a.checkinState) {
                            deps.accountRepo.update(cid, createdAcc.id, {
                                ...(a.checkinState ? { checkinState: a.checkinState } : {}),
                                ...(missingBoundProxy
                                    ? {
                                        lastError: '导入备份时原绑定代理未找到，已自动停用并保持 Fail-Closed 防止直连泄漏',
                                    }
                                    : {}),
                            });
                        }
                        existingBySig.set(sig, createdAcc.id);
                        accountsImported++;
                    }
                }
            }
        }
        if (Array.isArray(body.globalRoutes) && deps.routerRepo) {
            for (const r of body.globalRoutes) {
                if (!r?.unifiedModel) continue;
                const safeTargets = Array.isArray(r.targets)
                    ? r.targets
                        .filter((t) => t && isChannelId(String(t.channelId || '')))
                        .map((t) => ({
                            ...t,
                            ...(t.accountId
                                ? { accountId: accountIdMap.get(String(t.accountId)) ?? t.accountId }
                                : {}),
                        }))
                    : [];
                try {
                    deps.routerRepo.upsert({
                        unifiedModel: String(r.unifiedModel).trim(),
                        displayName: r.displayName || r.unifiedModel,
                        aliases: Array.isArray(r.aliases) ? r.aliases : [],
                        strategy: r.strategy,
                        stickyTtlSec: r.stickyTtlSec,
                        queueTimeoutMs: r.queueTimeoutMs,
                        maxRetries: r.maxRetries,
                        enabled: r.enabled !== false,
                        targets: safeTargets,
                    });
                    routesImported++;
                }
                catch {
                    // skip malformed route entry without aborting entire restore
                }
            }
        }
        if (Array.isArray(body.promptSanitizerRules) && deps.promptSanitizer) {
            deps.promptSanitizer.saveRules(body.promptSanitizerRules);
        }
        if (Array.isArray(body.accountLimiterRules) && deps.accountLimiter) {
            const remappedRules = body.accountLimiterRules.map((rule) => {
                if (rule && typeof rule === 'object' && rule.accountId && accountIdMap.has(String(rule.accountId))) {
                    return { ...rule, accountId: accountIdMap.get(String(rule.accountId)) };
                }
                return rule;
            });
            deps.accountLimiter.saveRules(remappedRules);
        }
    };

    try {
        if (deps.db?.transaction) {
            const txRes = deps.db.transaction(runImport);
            if (typeof txRes === 'function') txRes();
        }
        else {
            runImport();
        }
    }
    catch (err) {
        deps.accountRepo?.invalidate?.();
        deps.configRepo?.cache?.clear?.();
        deps.modelRepo?.invalidate?.();
        deps.routerRepo?.invalidate?.();
        deps.apiKeyRepo?.invalidate?.();
        if (deps.globalSettingsRepo && 'cached' in deps.globalSettingsRepo) {
            deps.globalSettingsRepo.cached = null;
        }
        deps.promptSanitizer?.reload?.();
        deps.accountLimiter?.reload?.();
        deps.responseCache?.clear?.();
        throw err;
    }

    deps.accountRepo?.invalidate?.();
    deps.responseCache?.clear?.();
    deps.router?.clearStickySessions?.();
    for (const cid of channelsToReload) {
        deps.scheduler?.reloadChannel(cid);
    }
    return {
        ok: true,
        proxiesImported,
        accountsImported,
        routesImported,
        keysImported,
    };
}
