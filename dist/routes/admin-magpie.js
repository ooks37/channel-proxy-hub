// Magpie built-in plugin center: gateway status, plugin global config (app_meta
// `magpie_plugin_state_v1`), import-link builder, companion provider-plugin source
// and one-click ZYAPI gateway API key provisioning for magpie.

import crypto from 'node:crypto';
import {
    MAGPIE_DEFAULT_PORT,
    MAGPIE_PROTOCOL_VALUES,
    buildMagpieImportLink,
    buildMagpieProviderPluginSource,
    magpiePluginPackageJson,
    normalizeMagpieBaseUrl,
    probeMagpieGateway,
    resolveMagpieDefaultBaseUrl,
    resolveMagpiePort,
} from '../channels/magpie/index.js';

const STATE_KEY = 'magpie_plugin_state_v1';

function parseState(raw) {
    if (!raw)
        return null;
    try {
        const obj = JSON.parse(String(raw));
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    }
    catch {
        return null;
    }
}

function normalizeConfig(input, prev = {}) {
    const base = { ...prev };
    const merged = { ...base, ...(input && typeof input === 'object' ? input : {}) };
    const portRaw = Number(merged.port ?? MAGPIE_DEFAULT_PORT);
    const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : MAGPIE_DEFAULT_PORT;
    let baseUrl = String(merged.baseUrl || '').trim();
    try {
        baseUrl = baseUrl ? normalizeMagpieBaseUrl(baseUrl) : `http://127.0.0.1:${port}`;
    }
    catch {
        baseUrl = `http://127.0.0.1:${port}`;
    }
    const rawAppId = String(merged.appId || '').trim();
    const appId = rawAppId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(rawAppId) ? rawAppId : 'zyapi';
    const protocol = MAGPIE_PROTOCOL_VALUES.includes(String(merged.upstreamProtocol || '').toLowerCase())
        ? String(merged.upstreamProtocol).toLowerCase()
        : 'auto';
    const keyName = String(merged.keyName || 'Magpie 本地网关').trim().slice(0, 80) || 'Magpie 本地网关';
    const modelsRaw = Array.isArray(merged.importModels)
        ? merged.importModels.map((m) => String(m || '').trim()).filter(Boolean)
        : String(merged.importModels || '').split(/[,，\s]+/).map((m) => m.trim()).filter(Boolean);
    const providerName = String(merged.providerName || 'ZYAPI').trim().slice(0, 60) || 'ZYAPI';
    const autoPushModels = merged.autoSyncModels !== false;
    const allowedChannelsRaw = Array.isArray(merged.keyAllowedChannels)
        ? merged.keyAllowedChannels.map((x) => String(x || '').trim()).filter(Boolean)
        : String(merged.keyAllowedChannels || 'magpie').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    const allowedChannels = allowedChannelsRaw.filter((cid) => cid === 'magpie' || cid === '*');
    return {
        port,
        baseUrl,
        appId,
        upstreamProtocol: protocol,
        keyName,
        importModels: modelsRaw.slice(0, 200),
        providerName,
        autoSyncModels: autoPushModels,
        // The import link points magpie at ZYAPI, so the key must be allowed to
        // call at least the magpie pod (or * for every pod).
        keyAllowedChannels: allowedChannels.length > 0 ? allowedChannels : ['magpie'],
    };
}

function maskGatewayKey(raw) {
    const s = String(raw || '').trim();
    if (!s)
        return '';
    if (s.length <= 8)
        return '****';
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function deriveBaseUrlFromRequest(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (!host)
        return '';
    return `${proto}://${host}`.replace(/\/+$/, '');
}

function normalizePublicOrigin(raw) {
    const s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s)
        return '';
    try {
        const u = new URL(s);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return '';
        if (u.username || u.password)
            return '';
        return `${u.protocol}//${u.host}`;
    }
    catch {
        return '';
    }
}

export function registerAdminMagpieRoutes(app, deps) {
    const db = deps.db;
    const readRow = () => db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATE_KEY)?.value || '';
    const saveState = (state) => {
        db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(STATE_KEY, JSON.stringify(state));
    };
    const loadState = () => parseState(readRow());
    const getEffectiveConfig = () => normalizeConfig(loadState()?.config || {});
    const listMagpieAccounts = () => deps.accountRepo.listByChannel('magpie');
    const getGatewayKeyRow = () => {
        const st = loadState();
        const id = st?.gatewayKeyId;
        if (!id)
            return null;
        const k = deps.apiKeyRepo.getById(id);
        return k && k.enabled ? k : null;
    };
    const ensureGatewayKey = (config, opts = {}) => {
        const st = loadState() || {};
        let key = st.gatewayKeyId ? deps.apiKeyRepo.getById(st.gatewayKeyId) : null;
        if (key && key.enabled) {
            if (opts.keyName && key.name !== opts.keyName) {
                key = deps.apiKeyRepo.update(key.id, { name: opts.keyName });
            }
            return key;
        }
        const allowedChannels = config.keyAllowedChannels.filter((c) => c === 'magpie' || c === '*');
        key = deps.apiKeyRepo.create({
            name: config.keyName,
            allowedChannels: allowedChannels.length > 0 ? allowedChannels : ['magpie'],
            allowedModels: [],
            enabled: true,
        });
        const next = { ...st, gatewayKeyId: key.id, updatedAt: Date.now() };
        saveState(next);
        return key;
    };
    const deleteGatewayKey = () => {
        const st = loadState();
        if (st?.gatewayKeyId) {
            try {
                deps.apiKeyRepo.delete(st.gatewayKeyId);
            }
            catch {
                // ignore
            }
            saveState({ ...st, gatewayKeyId: null, updatedAt: Date.now() });
        }
        return { ok: true };
    };

    const buildImportPayload = (config, keyValue, opts = {}) => {
        const publicOrigin = normalizePublicOrigin(opts.publicOrigin) || deriveBaseUrlFromRequest(opts.req);
        const chat = publicOrigin ? `${publicOrigin}/v1` : `${resolveMagpieDefaultBaseUrl()}/v1`;
        const anthropic = publicOrigin || resolveMagpieDefaultBaseUrl();
        const models = config.importModels.length > 0
            ? config.importModels
            : Array.from(new Set(deps.modelRepo.listByChannel('magpie').filter((m) => m.enabled && (m.capabilities?.chat !== false)).map((m) => m.modelId))).slice(0, 40);
        return buildMagpieImportLink({
            name: config.providerName,
            chat,
            anthropic,
            responses: chat,
            key: keyValue || '',
            models,
            website: publicOrigin || '',
        });
    };

    const buildStatus = async (opts = {}) => {
        const config = getEffectiveConfig();
        const state = loadState() || {};
        const accounts = listMagpieAccounts();
        const keyRow = getGatewayKeyRow();
        const probe = opts.probe === false
            ? null
            : await probeMagpieGateway({
                baseUrl: config.baseUrl,
                apiKey: opts.probeApiKey || undefined,
                appId: config.appId,
                timeoutMs: opts.timeoutMs,
            });
        const linkedRoutes = (deps.routerRepo?.listAll?.() || [])
            .filter((r) => (r.targets || []).some((t) => t.channelId === 'magpie'))
            .map((r) => ({ id: r.id, unifiedModel: r.unifiedModel, enabled: r.enabled }));
        return {
            ok: true,
            config,
            plugin: {
                providerId: 'zyapi',
                providerName: config.providerName,
                packageName: 'zyapi-magpie-provider',
                protocol: config.upstreamProtocol,
                version: '1.0.0',
            },
            helpers: {
                defaultPort: MAGPIE_DEFAULT_PORT,
                magicPortEnv: resolveMagpiePort(),
                magicDefaultBaseUrl: resolveMagpieDefaultBaseUrl(),
                protocolValues: MAGPIE_PROTOCOL_VALUES,
            },
            gatewayKey: keyRow
                ? {
                    id: keyRow.id,
                    name: keyRow.name,
                    masked: maskGatewayKey(keyRow.keyValue),
                    enabled: keyRow.enabled,
                    allowedChannels: keyRow.allowedChannels,
                    requestCount: keyRow.requestCount,
                    totalTokens: keyRow.totalTokens,
                    lastUsedAt: keyRow.lastUsedAt,
                    createdAt: keyRow.createdAt,
                }
                : null,
            gateway: probe,
            accounts: accounts.map((a) => ({
                id: a.id,
                name: a.name,
                enabled: a.enabled,
                baseUrl: a.credentials?.baseUrl || '',
                appId: a.credentials?.appId || '',
                pin: a.credentials?.pin || '',
                upstreamProtocol: a.credentials?.upstreamProtocol || 'auto',
                gatewayVersion: a.credentials?.gatewayVersion || '',
                gatewayModelsCount: Number(a.credentials?.gatewayModelsCount || 0) || 0,
                gatewayProbedAt: Number(a.credentials?.gatewayProbedAt || 0) || null,
                lastError: a.lastError || null,
                remainCredits: a.remainCredits,
                planName: a.quotaDetail?.planName || '',
            })),
            models: deps.modelRepo.listByChannel('magpie').map((m) => ({
                modelId: m.modelId,
                displayName: m.displayName,
                enabled: m.enabled,
                chat: m.capabilities?.chat !== false,
                magpieKind: m.capabilities?.magpieKind || 'chat',
                magpieProvider: m.capabilities?.magpieProvider || '',
            })),
            linkedRoutes,
            lastProbeAt: state.lastProbeAt || null,
        };
    };

    app.get('/api/magpie/status', async (req) => {
        const q = req.query || {};
        const probe = !(q.probe === '0' || q.probe === 'false');
        return buildStatus({ probe, timeoutMs: Number(q.timeoutMs || 2500) });
    });

    app.get('/api/magpie/config', async () => {
        const st = loadState() || {};
        return { ok: true, config: getEffectiveConfig(), updatedAt: st.updatedAt || null };
    });

    app.patch('/api/magpie/config', async (req) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const prevState = loadState() || {};
        const prevConfig = getEffectiveConfig();
        const config = normalizeConfig({ ...prevConfig, ...body }, prevConfig);
        const state = { ...prevState, config, updatedAt: Date.now() };
        saveState(state);
        // Keep the existing gateway API key's name / channel scopes in sync.
        if (state.gatewayKeyId) {
            const key = deps.apiKeyRepo.getById(state.gatewayKeyId);
            if (key) {
                deps.apiKeyRepo.update(key.id, {
                    name: config.keyName,
                    allowedChannels: config.keyAllowedChannels,
                });
            }
        }
        const status = await buildStatus({ probe: body.probe === true });
        return { ...status, config };
    });

    app.post('/api/magpie/probe', async (req) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const config = getEffectiveConfig();
        const baseUrl = body.baseUrl ? String(body.baseUrl) : config.baseUrl;
        const result = await probeMagpieGateway({
            baseUrl,
            apiKey: body.apiKey ? String(body.apiKey) : undefined,
            appId: body.appId ? String(body.appId) : config.appId,
            pin: body.pin ? String(body.pin) : undefined,
            timeoutMs: Number(body.timeoutMs || 3000),
        });
        if (result.online) {
            const st = loadState() || {};
            saveState({ ...st, lastProbeAt: Date.now(), lastProbeVersion: result.version || '' });
        }
        return { ok: true, probe: result };
    });

    app.post('/api/magpie/gateway-key', async (req, reply) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.rotate === true) {
            const st = loadState() || {};
            if (st.gatewayKeyId) {
                try {
                    deps.apiKeyRepo.delete(st.gatewayKeyId);
                }
                catch {
                    // ignore
                }
            }
            saveState({ ...st, gatewayKeyId: null });
        }
        const config = getEffectiveConfig();
        if (body.name) {
            config.keyName = String(body.name).trim().slice(0, 80) || config.keyName;
        }
        if (Array.isArray(body.allowedChannels)) {
            const filtered = body.allowedChannels.map((c) => String(c || '').trim()).filter((c) => c === 'magpie' || c === '*');
            config.keyAllowedChannels = filtered.length > 0 ? filtered : ['magpie'];
        }
        const st = loadState() || {};
        saveState({ ...st, config, updatedAt: Date.now() });
        const key = ensureGatewayKey(config, { keyName: body.name ? config.keyName : undefined });
        if (!key) {
            return reply.code(500).send({ error: '创建 Magpie 网关专用 API Key 失败' });
        }
        try {
            deps.apiKeyRepo.invalidate?.();
        }
        catch {
            // ignore
        }
        const link = buildImportPayload(config, key.keyValue, { req, publicOrigin: body.publicOrigin });
        return {
            ok: true,
            key: { id: key.id, name: key.name, keyValue: key.keyValue, masked: maskGatewayKey(key.keyValue), allowedChannels: key.allowedChannels },
            importLink: link,
        };
    });

    app.delete('/api/magpie/gateway-key', async () => deleteGatewayKey());

    app.post('/api/magpie/import-link', async (req, reply) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const config = getEffectiveConfig();
            const withKey = body.withKey !== false && body.withKey !== 'false';
            let keyValue = '';
            if (withKey) {
                let key = getGatewayKeyRow();
                if (!key) {
                    key = ensureGatewayKey(config);
                    try {
                        deps.apiKeyRepo.invalidate?.();
                    }
                    catch {
                        // ignore
                    }
                }
                keyValue = key.keyValue;
            }
            const link = buildImportPayload(config, keyValue, { req, publicOrigin: body.publicOrigin });
            const st = loadState() || {};
            saveState({ ...st, lastImportLinkAt: Date.now() });
            return { ok: true, importLink: link, withKey: Boolean(keyValue) };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '生成 Magpie 导入链接失败' });
        }
    });

    app.get('/api/magpie/plugin-source', async (req) => {
        const q = req.query || {};
        const config = getEffectiveConfig();
        const hubUrl = resolvePublicOriginFromReqOrConfig(q, config, req);
        const models = config.importModels.length > 0
            ? config.importModels
            : deps.modelRepo.listByChannel('magpie').filter((m) => m.enabled && m.capabilities?.chat !== false).map((m) => m.modelId).slice(0, 40);
        const source = buildMagpieProviderPluginSource({ hubUrl, models, packageName: 'zyapi-magpie-provider' });
        const packageJson = magpiePluginPackageJson({ version: '1.0.0' });
        const formats = [{
            name: 'index.mjs',
            content: source,
        }, {
            name: 'package.json',
            content: packageJson,
        }];
        const installHint = `mkdir -p ~/zyapi-magpie-provider && cd ~/zyapi-magpie-provider\n# 写入 packet 中的 index.mjs 与 package.json 两个文件后:\nmagpie plugin add "$(pwd)"`;
        if (String(q.format || '').toLowerCase() === 'json') {
            return { ok: true, packageName: 'zyapi-magpie-provider', files: formats, installHint };
        }
        return {
            ok: true,
            packageName: 'zyapi-magpie-provider',
            files: formats,
            installHint,
        };
    });
}

function resolvePublicOriginFromReqOrConfig(query, config, req) {
    const raw = query?.hubUrl || config?.publicOrigin || deriveBaseUrlFromRequest(req || { headers: {} });
    const clean = normalizePublicOrigin(raw);
    if (clean)
        return clean;
    return 'http://127.0.0.1:3065';
}
