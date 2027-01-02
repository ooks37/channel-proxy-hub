import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import dns from 'node:dns';
import net from 'node:net';
try {
    dns.setDefaultResultOrder('ipv4first');
    if (typeof net.setDefaultAutoSelectFamily === 'function') {
        net.setDefaultAutoSelectFamily(false);
    }
}
catch {
    // ignore
}
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { CHANNEL_IDS } from './types/channel.js';
import { createDatabase } from './db/index.js';
import { AccountRepo } from './db/repos/account-repo.js';
import { ProxyRepo } from './db/repos/proxy-repo.js';
import { ModelRepo } from './db/repos/model-repo.js';
import { ConfigRepo } from './db/repos/config-repo.js';
import { RouterRepo } from './db/repos/router-repo.js';
import { StatsRepo } from './db/repos/stats-repo.js';
import { ApiKeyRepo, GlobalSettingsRepo } from './db/repos/api-key-repo.js';
import { CooldownRepo } from './db/repos/cooldown-repo.js';
import { AccountTransport } from './core/egress/account-transport.js';
import { GlobalSmartRouter } from './core/router/global-smart-router.js';
import { SingleFlightRefreshMutex } from './core/router/single-flight-refresh.js';
import { AccountLimiter } from './core/router/account-limiter.js';
import { PromptSanitizer } from './core/disguise/prompt-sanitizer.js';
import { DisguiseWatchManager } from './core/disguise/disguise-watch-manager.js';
import { ProtocolWatchManager } from './core/disguise/protocol-watch-manager.js';
import { analyzeAndPlanDisguiseUpgrade } from './core/disguise/disguise-ai-analyzer.js';
import { runAiCodePatch } from './core/disguise/ai-code-patcher.js';
import { verifyDeployedClient } from './core/disguise/canary-verifier.js';
import { UpgradeExperienceStore } from './core/disguise/upgrade-experience.js';
import { CLIENT_VERSION_DEFAULTS } from './core/disguise/version-sync.js';
import { ProtocolSyncManager } from './core/disguise/protocol-sync-manager.js';
import { GatewayResponseCache } from './core/cache/response-cache.js';
import { ChannelScheduler } from './core/scheduler/channel-scheduler.js';
import { AccountQuarantineManager } from './core/scheduler/account-quarantine.js';
import { zcodeCaptchaPool } from './channels/zcode-shared/captcha-pool.js';
import { DOUBAO_WORK_AID, isValidDoubaoDeviceId } from './channels/doubao-shared/index.js';
import { RemoteLoginManager } from './core/auth/remote-login-manager.js';
import { initAdminAuthSalt, registerAdminAuthRoutes, verifyAdminRequest } from './core/auth/admin-auth.js';
import { createChannelRegistry } from './channels/registry.js';
import { registerAdminChannelRoutes } from './routes/admin-channels.js';
import { registerAdminGlobalRouterRoutes } from './routes/admin-global-router.js';
import { registerAdminGlobalResourceRoutes } from './routes/admin-global-resources.js';
import { listAssistantModels, registerAdminAiAssistantRoutes } from './routes/admin-ai-assistant.js';
import { registerUpdateHealth } from './routes/update-health.js';
import { registerProxyGatewayRoutes } from './routes/proxy-gateway.js';
import { registerMetricsRoutes } from './routes/metrics.js';
import { WebhookNotifier } from './core/alerts/webhook-notifier.js';

const APP_VERSION = (() => {
    try {
        const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
        return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '1.0.0';
    } catch {
        return '1.0.0';
    }
})();
// Commit this process booted from, read once from .git without spawning git. /health exposes it so the update
// watchdog can confirm the restarted process really runs the target commit instead of a stale one.
const APP_COMMIT = (() => {
    const SHA_RE = /^[0-9a-f]{40}$/i;
    try {
        const gitDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (SHA_RE.test(head)) return head.toLowerCase();
        const m = /^ref:\s*(refs\/[\w./-]+)$/.exec(head);
        if (!m || m[1].includes('..')) return '';
        const ref = m[1];
        try {
            const loose = fs.readFileSync(path.join(gitDir, ref), 'utf8').trim();
            if (SHA_RE.test(loose)) return loose.toLowerCase();
        } catch {
            // not a loose ref: fall through to packed-refs
        }
        const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
        for (const line of packed.split(/\r?\n/)) {
            const [sha, name] = line.trim().split(' ');
            if (name === ref && SHA_RE.test(sha || '')) return sha.toLowerCase();
        }
        return '';
    } catch {
        return '';
    }
})();
import { SystemUpdateManager } from './core/system/update-manager.js';
import { OssBackupManager } from './core/system/oss-backup-manager.js';
import { buildFullBackupJson, importFullBackupJson } from './core/system/backup-io.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export async function buildApp(options = {}) {
    const dbPath = options.dbPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'hub.db');
    const db = createDatabase(dbPath);
    initAdminAuthSalt(db);
    const responseCache = new GatewayResponseCache();
    const invalidateResponses = () => responseCache.clear();
    const accountRepo = new AccountRepo(db, invalidateResponses);
    accountRepo.backfillMissingFingerprints();
    const proxyRepo = new ProxyRepo(db);
    const modelRepo = new ModelRepo(db, invalidateResponses);
    const configRepo = new ConfigRepo(db);
    const routerRepo = new RouterRepo(db, invalidateResponses);
    const statsRepo = new StatsRepo(db);
    const apiKeyRepo = new ApiKeyRepo(db);
    const globalSettingsRepo = new GlobalSettingsRepo(db);
    const cooldownRepo = new CooldownRepo(db);
    const promptSanitizer = new PromptSanitizer(db);
    const accountLimiter = new AccountLimiter(db, (cid, accountId, reason) => {
        accountRepo.update(cid, accountId, {
            enabled: false,
            lastError: `触发声明式限额自动停用: ${reason}`,
        });
    });
    apiKeyRepo.ensureDefaultKey();
    const transport = options.transportOverride ??
        new AccountTransport({
            resolveProxy: (acc) => acc.proxyMode === 'bound' && acc.proxyId
                ? proxyRepo.getById(acc.proxyId)
                : null,
        });
    const registry = createChannelRegistry(transport);
    // Seed default channel models and configs once per channel (strictly isolated; never resurrect intentionally deleted models/routes)
    const hasMetaSentinel = (key) => Boolean(db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key));
    const setMetaSentinel = (key) => db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(key, String(Date.now()));
    for (const cid of CHANNEL_IDS) {
        const pod = registry[cid];
        configRepo.getOrCreate(cid, {
            checkinCron: pod.meta.defaultCheckinCron,
            claimCron: pod.meta.defaultClaimCron,
            defaultMaxConcurrency: pod.meta.defaultMaxConcurrency,
        });
        const modelSeedKey = `initial_models_seeded_${cid}`;
        if (!hasMetaSentinel(modelSeedKey)) {
            if (modelRepo.listByChannel(cid).length === 0) {
                for (const m of pod.meta.defaultModels) {
                    modelRepo.upsert(cid, {
                        modelId: m.modelId,
                        upstreamId: m.upstreamId,
                        displayName: m.displayName,
                        aliases: m.aliases,
                        enabled: true,
                        capabilities: m.capabilities ?? { chat: true },
                    });
                }
            }
            setMetaSentinel(modelSeedKey);
        }
    }
    // One-time idempotent backfill: populate newly added built-in image/video models on existing databases without overwriting user customizations
    if (!hasMetaSentinel('media_models_backfill_v1310')) {
        for (const cid of CHANNEL_IDS) {
            const pod = registry[cid];
            const existing = new Set(modelRepo.listByChannel(cid).map((m) => String(m.modelId || '').toLowerCase()));
            for (const m of (pod?.meta?.defaultModels || [])) {
                const c = m.capabilities || {};
                const isMedia = Boolean(c.image || c.imageGeneration || c.imageEditing || c.video || c.videoGeneration);
                if (!isMedia || existing.has(String(m.modelId || '').toLowerCase()))
                    continue;
                modelRepo.upsert(cid, {
                    modelId: m.modelId,
                    upstreamId: m.upstreamId,
                    displayName: m.displayName,
                    aliases: m.aliases,
                    enabled: true,
                    capabilities: c,
                });
            }
        }
        setMetaSentinel('media_models_backfill_v1290');
        setMetaSentinel('media_models_backfill_v1310');
    }
    // Persist/hydrate ZCode pending 3007 gift claims across PM2 restarts (non-memory DBs)
    if (dbPath && dbPath !== ':memory:') {
        zcodeCaptchaPool.attachDb(db);
    }
    // One-time idempotent migration (v1.38.0): unify legacy split ZCode check-in & gift-claim crons
    // so both zcode-cn & zcode-intl run unified multi-window checkin+gift-claim schedules automatically
    if (!hasMetaSentinel('zcode_unified_checkin_claim_v1380')) {
        const zcDefaults = {
            'zcode-cn': { oldCheckins: ['58 18 * * *', '1 19 * * *'], nextCron: '1,31 10,19,20 * * *', oldClaims: ['1,31 10,19 * * *', '5 10,19 * * *'] },
            'zcode-intl': { oldCheckins: ['1 19 * * *', '3 19 * * *'], nextCron: '5,35 10,19,20 * * *', oldClaims: ['6 19 * * *', '5,35 10,19 * * *'] },
        };
        for (const [cid, spec] of Object.entries(zcDefaults)) {
            const cfg = configRepo.getOrCreate(cid);
            if (!cfg) continue;
            const patch = {};
            if (spec.oldCheckins.includes(String(cfg.checkinCron || '').trim())) {
                patch.checkinCron = spec.nextCron;
            }
            if (spec.oldClaims.includes(String(cfg.claimCron || '').trim())) {
                patch.claimCron = spec.nextCron;
            }
            if (Object.keys(patch).length > 0) {
                configRepo.update(cid, patch);
            }
        }
        setMetaSentinel('zcode_unified_checkin_claim_v1380');
    }
    // One-time idempotent migration (v1.39.0): heal all-channel audit findings on existing databases:
    // 1) Restore doubao-work accounts with a valid deviceId that were downgraded to web/497858 back to desktop/1044603
    // 2) Upgrade workbuddy-cn legacy claimCron ('0 */12 * * *' / '10 9 * * *' / '15 9 * * *') to multi-window '15 9,12,16,20 * * *' for 2h cat_travel + daily streak_manager
    // 3) Normalize legacy zcode-intl weekly_claim cron '0 20 * * 5' -> '12 19 * * 5,1' and disable empty daily suite flags on zcode-*/raccoon
    if (!hasMetaSentinel('all_channels_fix_v1390')) {
        try {
            for (const dwAcc of accountRepo.listByChannel('doubao-work')) {
                const c = dwAcc?.credentials || {};
                const hasDedicatedDesktopDevice = Boolean(isValidDoubaoDeviceId(c.deviceId) && (!c.webId || String(c.deviceId) !== String(c.webId)));
                if (hasDedicatedDesktopDevice && (c.clientProfile !== 'desktop' || String(c.appId || '') !== DOUBAO_WORK_AID)) {
                    accountRepo.update('doubao-work', dwAcc.id, {
                        credentials: { ...c, clientProfile: 'desktop', appId: DOUBAO_WORK_AID },
                    });
                }
            }
            const wbCfg = configRepo.getOrCreate('workbuddy-cn');
            if (wbCfg && ['0 */12 * * *', '10 9 * * *', '15 9 * * *'].includes(String(wbCfg.claimCron || '').trim())) {
                configRepo.update('workbuddy-cn', { claimCron: '15 9,12,16,20 * * *' });
            }
            const ziCfg = configRepo.getOrCreate('zcode-intl');
            if (ziCfg && Array.isArray(ziCfg.extraSchedules)) {
                let changed = false;
                const nextExtra = ziCfg.extraSchedules.map((ex) => {
                    if (ex?.activityId === 'weekly_claim' && String(ex.cron || '').trim() === '0 20 * * 5') {
                        changed = true;
                        return { ...ex, cron: '12 19 * * 5,1' };
                    }
                    return ex;
                });
                if (changed) {
                    configRepo.update('zcode-intl', { extraSchedules: nextExtra });
                }
            }
            for (const noSuiteCid of ['zcode-cn', 'zcode-intl', 'raccoon']) {
                const c = configRepo.getOrCreate(noSuiteCid);
                if (c?.autoClaimEnabled) {
                    configRepo.update(noSuiteCid, { autoClaimEnabled: false });
                }
            }
        }
        catch {
            // best-effort idempotent migration
        }
        setMetaSentinel('all_channels_fix_v1390');
    }
    // Seed a starter DeepSeek V4.1 Flash cross-channel route once on initial install
    if (!hasMetaSentinel('initial_global_route_seeded')) {
        if (routerRepo.listAll().length === 0) {
            routerRepo.upsert({
                unifiedModel: 'deepseek-v4.1-flash',
                displayName: 'DeepSeek V4.1 Flash（跨渠道优先路由示例）',
                aliases: ['deepseek-flash', 'deepseek-v4-flash'],
                strategy: 'channel-then-expiry',
                stickyTtlSec: 1800,
                queueTimeoutMs: 15000,
                enabled: true,
                targets: [
                    { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
                    { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
                    { channelId: 'workbuddy-intl', upstreamModel: 'deepseek-v4.1-flash', priority: 3, enabled: true },
                ],
            });
        }
        setMetaSentinel('initial_global_route_seeded');
    }
    const refreshMutex = new SingleFlightRefreshMutex();
    const notifier = new WebhookNotifier({ getSettings: () => globalSettingsRepo.get() });
    const resolveCanonicalModel = (cid, model) => {
        if (cid === 'custom-api') return model; // per-endpoint mapping runs after selection
        const exact = modelRepo.findAnyByModelOrAlias(cid, model);
        return exact?.upstreamId || modelRepo.findNormalizedMatch(cid, model)?.upstreamId || model;
    };
    const lookupModel = (cid, model) => modelRepo.findAnyByModelOrAlias(cid, model) ||
        (cid !== 'custom-api' ? modelRepo.findNormalizedMatch(cid, model, { includeDisabled: true }) : null);
    let quarantineManager = null;
    const router = new GlobalSmartRouter({
        getGlobalSettings: () => globalSettingsRepo.get(),
        findRoute: (model) => routerRepo.findByModelOrAlias(model),
        findAnyRoute: (model) => routerRepo.findAnyByModelOrAlias(model),
        listChannelAccounts: (cid) => accountRepo.listByChannel(cid),
        getChannelConfig: (cid) => configRepo.getOrCreate(cid),
        resolveCanonicalModel,
        isChannelPaused: (cid) => Number(registry[cid]?.chatPauseMs?.() || 0) > 0,
        isModelEnabled: (cid, model) => {
            const m = lookupModel(cid, model);
            return m ? m.enabled !== false : true;
        },
        resolveModelContextLimit: (cid, model) => {
            const m = lookupModel(cid, model);
            const cap = Number(m?.capabilities?.maxInputTokens || 0);
            return Number.isFinite(cap) && cap > 0 ? cap : null;
        },
        resolveModelMultiplier: (cid, model) => {
            const m = lookupModel(cid, model);
            const raw = m?.capabilities?.credits ?? m?.capabilities?.creditRatio ?? null;
            if (raw == null) return null;
            const s = String(raw).trim().toLowerCase();
            if (/^(free|免费|限免|0|0\.0+|x0(\.0+)?|0(\.0+)?x)$/.test(s) || s.includes('免费') || s.includes('限免')) return 0;
            const match = s.match(/(\d+(?:\.\d+)?)/);
            return match ? Number(match[1]) : null;
        },
        getCreditTokenRatios: () => statsRepo.getCreditTokenRatios(),
        onCooldownAccount: (cid, accountId, cooldownUntil) => {
            accountRepo.update(cid, accountId, { cooldownUntil });
        },
        onAccountQuarantineCandidate: (info) => quarantineManager?.recordLiveGatewayFailure(info.channelId, info.account, info),
        onAccountLiveSuccess: (accountId) => quarantineManager?.recordLiveGatewaySuccess(accountId),
        cooldownRepo,
        accountLimiter,
        proxyRepo,
        notifier,
    });
    accountLimiter.setRuntimeHooks({
        resolveCanonicalModel,
        getInFlightCount: (accId, modelScope, cid) => router.getInFlightCountForModel(accId, modelScope, cid),
    });
    quarantineManager = new AccountQuarantineManager({
        db,
        registry,
        accountRepo,
        proxyRepo,
        modelRepo,
        cooldownRepo,
        refreshMutex,
        transport,
        notifier,
        responseCache,
    });
    quarantineManager.adoptExistingDisabledAccounts();
    // Prune orphaned targets from global_model_routes, retired configs/models & quarantine entries (v1.34.0/v1.35.0 slim-down)
    try {
        const activeChannelSet = new Set(CHANNEL_IDS);
        const placeholders = CHANNEL_IDS.map(() => '?').join(',');
        db.prepare(`DELETE FROM channel_configs WHERE channel_id NOT IN (${placeholders})`).run(...CHANNEL_IDS);
        db.prepare(`DELETE FROM channel_models WHERE channel_id NOT IN (${placeholders})`).run(...CHANNEL_IDS);
        db.prepare(`UPDATE channel_accounts SET enabled = 0 WHERE enabled = 1 AND channel_id NOT IN (${placeholders})`).run(...CHANNEL_IDS);
        for (const r of routerRepo.listAll()) {
            const orig = Array.isArray(r.targets) ? r.targets : [];
            const kept = orig.filter((t) => activeChannelSet.has(t.channelId));
            if (kept.length !== orig.length) {
                routerRepo.upsert({
                    ...r,
                    targets: kept,
                    enabled: kept.length > 0 ? r.enabled : false,
                });
            }
        }
        const qRow = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('account_quarantine_v1');
        if (qRow?.value) {
            const qState = JSON.parse(qRow.value);
            if (qState?.entries && typeof qState.entries === 'object') {
                let changed = false;
                for (const [k, v] of Object.entries(qState.entries)) {
                    if (!activeChannelSet.has(v?.channelId)) {
                        delete qState.entries[k];
                        changed = true;
                    }
                }
                if (changed) {
                    db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run('account_quarantine_v1', JSON.stringify(qState));
                }
            }
        }
        // Also prune retired clients from persisted disguise_watch_state_v1, protocol_watch_state_v1, upgrade_experience_v1 & app_meta
        const activeClientKeys = new Set(Object.keys(CLIENT_VERSION_DEFAULTS));
        const dwRow = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('disguise_watch_state_v1');
        if (dwRow?.value) {
            const dwState = JSON.parse(dwRow.value);
            let dwChanged = false;
            if (Array.isArray(dwState.pendingUpdates)) {
                const keptPending = dwState.pendingUpdates.filter((p) => p?.key && activeClientKeys.has(p.key));
                if (keptPending.length !== dwState.pendingUpdates.length) {
                    dwState.pendingUpdates = keptPending;
                    dwChanged = true;
                }
            }
            if (Array.isArray(dwState.dismissed)) {
                const keptDismissed = dwState.dismissed.filter((d) => d?.key && activeClientKeys.has(d.key));
                if (keptDismissed.length !== dwState.dismissed.length) {
                    dwState.dismissed = keptDismissed;
                    dwChanged = true;
                }
            }
            for (const mapField of ['latest', 'previousVersions', 'lastKnown']) {
                if (dwState[mapField] && typeof dwState[mapField] === 'object' && !Array.isArray(dwState[mapField])) {
                    for (const k of Object.keys(dwState[mapField])) {
                        if (!activeClientKeys.has(k)) { delete dwState[mapField][k]; dwChanged = true; }
                    }
                }
            }
            if (dwChanged) {
                db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run('disguise_watch_state_v1', JSON.stringify(dwState));
            }
        }
        const pwRow = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('protocol_watch_state_v1');
        if (pwRow?.value) {
            const pwState = JSON.parse(pwRow.value);
            if (Array.isArray(pwState.incidents)) {
                const keptIncidents = pwState.incidents.filter((inc) => !inc?.channelId || inc.channelId === '*' || activeChannelSet.has(inc.channelId));
                if (keptIncidents.length !== pwState.incidents.length) {
                    pwState.incidents = keptIncidents;
                    db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run('protocol_watch_state_v1', JSON.stringify(pwState));
                }
            }
        }
        const expRow = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('upgrade_experience_v1');
        if (expRow?.value) {
            const expState = JSON.parse(expRow.value);
            let expChanged = false;
            if (expState.clients && typeof expState.clients === 'object') {
                for (const k of Object.keys(expState.clients)) {
                    if (!activeClientKeys.has(k)) { delete expState.clients[k]; expChanged = true; }
                }
            }
            if (expState.quarantined && typeof expState.quarantined === 'object') {
                for (const k of Object.keys(expState.quarantined)) {
                    const clientKey = String(k).split('@')[0];
                    if (clientKey && !activeClientKeys.has(clientKey)) { delete expState.quarantined[k]; expChanged = true; }
                }
            }
            if (expChanged) {
                db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run('upgrade_experience_v1', JSON.stringify(expState));
            }
        }
        const metaRows = db.prepare("SELECT key FROM app_meta WHERE key LIKE 'activity_recovery_v1:%' OR key LIKE 'initial_models_seeded_%' OR key = 'magpie_plugin_state_v1'").all();
        for (const r of metaRows) {
            const mk = String(r.key || '');
            if (mk === 'magpie_plugin_state_v1') {
                db.prepare('DELETE FROM app_meta WHERE key = ?').run(mk);
            } else if (mk.startsWith('activity_recovery_v1:')) {
                const cid = mk.slice('activity_recovery_v1:'.length);
                if (cid && cid !== 'heartbeat' && !activeChannelSet.has(cid)) {
                    db.prepare('DELETE FROM app_meta WHERE key = ?').run(mk);
                }
            } else if (mk.startsWith('initial_models_seeded_')) {
                const cid = mk.slice('initial_models_seeded_'.length);
                if (cid && !activeChannelSet.has(cid)) {
                    db.prepare('DELETE FROM app_meta WHERE key = ?').run(mk);
                }
            }
        }
    } catch {}
    const scheduler = new ChannelScheduler(registry, accountRepo, configRepo, proxyRepo, statsRepo, refreshMutex, globalSettingsRepo, cooldownRepo, notifier);
    scheduler.setAgentFactory?.(transport.agentFactory);
    scheduler.setDbPath?.(dbPath);
    scheduler.setQuarantineManager?.(quarantineManager);
    const loginManager = new RemoteLoginManager(transport, accountRepo, proxyRepo);
    loginManager.onAccountRefreshed = (_cid, accountId) => {
        cooldownRepo.clearAuthCooldowns(accountId);
        quarantineManager.clearAccountQuarantine(accountId, 'remote_login_refreshed');
    };
    const updateManager = new SystemUpdateManager({
        getAutomation: () => ({
            ...scheduler.automationStatus(),
            backupRunning: ossBackupManager._running,
            protocolsRunning: protocolWatchManager._running || disguiseWatchManager._running || disguiseWatchManager._bgAutoDeploys.size > 0,
        }),
        db,
        dbPath,
        rootDir: path.resolve(__dirname, '..'),
        router,
        proxyRepo,
        transport,
        notifier,
        statsRepo,
    });
    const backupIoDeps = {
        db,
        configRepo,
        accountRepo,
        modelRepo,
        globalSettingsRepo,
        apiKeyRepo,
        proxyRepo,
        routerRepo,
        promptSanitizer,
        accountLimiter,
        responseCache,
        router,
        scheduler,
    };
    const ossBackupManager = new OssBackupManager({
        db,
        dbPath,
        proxyRepo,
        statsRepo,
        notifier,
        buildFullExportJson: () => buildFullBackupJson(backupIoDeps),
        importFullJson: (payload) => importFullBackupJson(backupIoDeps, payload),
    });
    const upgradeExperienceStore = new UpgradeExperienceStore({ db });
    const protocolSyncManager = new ProtocolSyncManager({
        db,
        reviewFor: key => protocolWatchManager.reviewFor(key),
        notifier,
    });
    let disguiseWatchManager = null;
    const protocolWatchManager = new ProtocolWatchManager({
        db,
        notifier,
        activeChannelIds: CHANNEL_IDS,
        getSettings: () => globalSettingsRepo.get(),
        getOverridesSnapshot: () => protocolSyncManager.getClientOverridesSnapshot(),
        onRollbackVersion: (key, version) => protocolSyncManager.upsertClientProtocol(
            { key, version, allowDowngrade: true }, { source: 'protocol-watch-rollback' }),
        withReleaseTransaction: (key, fn) => protocolSyncManager.withReleaseTransaction(key, fn),
        onRollbackOverrides: (snapshot, key) => protocolSyncManager.restoreClientOverridesSnapshot(snapshot, key),
        onAutoRollback: (info) => disguiseWatchManager?.handleLiveRollback?.(info),
        onReverifyRelease: async (key, version) => verifyDeployedClient({ key, version, registry, accountRepo }),
    });
    disguiseWatchManager = new DisguiseWatchManager({
        db,
        rootDir: path.resolve(__dirname, '..'),
        notifier,
        experienceStore: upgradeExperienceStore,
        isAlertOnly: () => protocolWatchManager.isAlertOnly(),
        reviewFor: key => protocolWatchManager.reviewFor(key),
        onBreakingChangeDetected: (info) => {
            protocolWatchManager.reportExternalIncident({
                id: `disguise-breaking:${info.key}@${info.to}`,
                scope: 'disguise',
                channelId: info.channelId || info.key,
                category: info.endpointChanges?.length ? 'endpoint_gone' : 'structure_changed',
                label: `${info.label || info.key} ${info.from} → ${info.to} 检测到接口/高风险变更`,
                suggestion: info.reason || '已拦截自动热部署，请人工对比新客户端接口路径与签名后再手动升级。',
                evidence: {
                    key: info.key,
                    from: info.from,
                    to: info.to,
                    breakingRisk: info.breakingRisk,
                    endpointChanges: info.endpointChanges || [],
                    sample: info.summary || '',
                },
                needsManual: true,
            });
        },
        // Explicit selective "deploy" / "ai-upgrade": hot-apply the new version (and optional AI-recommended
        // userAgent/headers overrides) to the runtime registry (zero restart) and protocol override catalog,
        // while keeping ProtocolWatchManager's rollback configPackage in sync before & after every deploy.
        onDeployUpdate: async (key, version, overridePayload = null) => {
            if (key && version) protocolSyncManager.withReleaseTransaction(key, () => {
                if (!protocolWatchManager.recordDeploySnapshot(`pre-deploy:${key}`)) throw new Error('未能保存升级前快照，停止部署');
                const patch = { key, version };
                let hasProtocolPatch = false;
                if (overridePayload && typeof overridePayload === 'object') {
                    if (overridePayload.userAgent) { patch.userAgent = overridePayload.userAgent; hasProtocolPatch = true; }
                    if (overridePayload.headers && Object.keys(overridePayload.headers).length > 0) { patch.headers = overridePayload.headers; hasProtocolPatch = true; }
                    if (Array.isArray(overridePayload.removeHeaders) && overridePayload.removeHeaders.length > 0) { patch.removeHeaders = overridePayload.removeHeaders; hasProtocolPatch = true; }
                    if (overridePayload.runtimeVersions && Object.keys(overridePayload.runtimeVersions).length > 0) { patch.runtimeVersions = overridePayload.runtimeVersions; hasProtocolPatch = true; }
                    if (Array.isArray(overridePayload.pathRewrites) && overridePayload.pathRewrites.length > 0) { patch.pathRewrites = overridePayload.pathRewrites; hasProtocolPatch = true; }
                    if (overridePayload.queryParams && Object.keys(overridePayload.queryParams).length > 0) { patch.queryParams = overridePayload.queryParams; hasProtocolPatch = true; }
                    if (overridePayload.bodyDefaults && Object.keys(overridePayload.bodyDefaults).length > 0) { patch.bodyDefaults = overridePayload.bodyDefaults; hasProtocolPatch = true; }
                    if (overridePayload.notes) patch.notes = overridePayload.notes;
                }
                protocolSyncManager.upsertClientProtocol(patch, { source: hasProtocolPatch ? 'disguise-ai-upgrade' : 'disguise-deploy' });
                const saved = protocolWatchManager.recordDeploySnapshot(`post-deploy:${key}@${version}`);
                if (saved?.versions?.[key] !== version) throw new Error('升级后快照验收失败，取消本次写入');
            });
        },
        isAcceptedRelease: (key, version) => protocolWatchManager.isAcceptedRelease(key, version),
        onVerifyDeploy: async (key, version) => verifyDeployedClient({ key, version, registry, accountRepo }),
        onRecordCanary: (key, version, canary) => protocolWatchManager.recordReleaseCanary(key, version, canary),
        onRollbackDeploy: async (key, version) => protocolWatchManager.rollbackCanary(key, version),
        // Explicit selective "push/对接": broadcast the newly detected version to downstream nodes.
        // Push does NOT bypass deploy: local runtime version is only mutated when the admin explicitly deploys.
        canPush: () => protocolSyncManager.hasPushTargets(),
        onPushUpdate: async (key, version) => {
            return protocolSyncManager.pushToSubscribers({
                clientKeys: [key],
                trigger: 'disguise-watch',
                overrideVersions: version ? { [key]: version } : null,
            });
        },
    });
    const app = Fastify({
        logger: false,
        trustProxy: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
        bodyLimit: 100 * 1024 * 1024,
        keepAliveTimeout: 65_000,
        // Must strictly exceed keepAliveTimeout (65s) so Nginx keepalive reuse never hits Node 22's default 60s headersTimeout race.
        headersTimeout: 70_000,
        // Per-request & SSE idle timeouts are enforced explicitly by proxy-gateway; disable Node's global 300s hard cap.
        requestTimeout: 0,
        // Hijacked SSE streams are invisible to Fastify; without this, close() waits on them until the 10s force-exit.
        forceCloseConnections: true,
    });
    if (app.server) {
        app.server.headersTimeout = 70_000;
        app.server.requestTimeout = 0;
    }
    app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, async (req, body) => {
        const ct = String(req.headers['content-type'] || '');
        const form = await new Response(body, { headers: { 'content-type': ct } }).formData();
        const out = {};
        const images = [];
        const rawParts = [];
        for (const [k, v] of form.entries()) {
            if (typeof v === 'string') {
                rawParts.push({ name: k, isFile: false, value: v });
                if (k === 'n') {
                    const num = Number(v);
                    out[k] = Number.isFinite(num) ? num : v;
                }
                else {
                    out[k] = v;
                }
            }
            else if (v && typeof v.arrayBuffer === 'function') {
                const buf = Buffer.from(await v.arrayBuffer());
                const isImageField = k === 'image' || k === 'image[]' || k === 'mask';
                const isRefField = k === 'input_reference';
                const mime = v.type || ((isImageField || isRefField) ? 'image/png' : 'application/octet-stream');
                const filename = typeof v.name === 'string' && v.name ? v.name : ((isImageField || isRefField) ? 'image.png' : 'upload.bin');
                rawParts.push({ name: k, isFile: true, filename, contentType: mime, buffer: buf });
                if (isImageField || (isRefField && mime.startsWith('image/') && buf.length <= 20 * 1024 * 1024)) {
                    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
                    if (k === 'image' || k === 'image[]') {
                        images.push(dataUrl);
                    }
                    else {
                        out[k] = dataUrl;
                    }
                }
                else {
                    out[k] = `[file:${filename} (${buf.length}B ${mime})]`;
                }
            }
        }
        if (images.length === 1) {
            out.image = images[0];
        }
        else if (images.length > 1) {
            out.image = images;
        }
        req._multipartParts = rawParts;
        return out;
    });
    const explicitCorsOrigins = new Set(String(process.env.ADMIN_CORS_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean));
    const normalizeRequestPathname = (rawUrl) => {
        const rawPath = String(rawUrl || '').split('?')[0];
        let decoded = rawPath;
        try {
            decoded = decodeURIComponent(rawPath);
        }
        catch {
            decoded = rawPath.replace(/%[0-9a-fA-F]{2}/g, (m) => {
                try {
                    return decodeURIComponent(m);
                }
                catch {
                    return m;
                }
            });
        }
        return decoded.replace(/\/{2,}/g, '/');
    };
    const isAdminApiPath = (pathname) => pathname === '/api' || pathname.startsWith('/api/');
    const isAllowedAdminOrigin = (req, origin) => {
        const clean = typeof origin === 'string' ? origin.trim() : '';
        if (!clean)
            return false;
        if (explicitCorsOrigins.has(clean))
            return true;
        try {
            const parsed = new URL(clean);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
                return false;
            const rawIp = String(req.socket?.remoteAddress || req.ip || '');
            const isFromLoopbackProxy = rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1';
            const rawHostHeader = isFromLoopbackProxy && req.headers['x-forwarded-host']
                ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
                : String(req.headers.host || '').trim();
            const reqHost = rawHostHeader.toLowerCase();
            if (reqHost && parsed.host.toLowerCase() === reqHost)
                return true;
            const reqHostname = reqHost.replace(/:\d+$/, '');
            const isLocalServer = reqHostname === 'localhost' || reqHostname === '127.0.0.1';
            return Boolean(isLocalServer && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'));
        }
        catch {
            return false;
        }
    };
    await app.register(cors, {
        delegator: (req, callback) => {
            const urlPath = normalizeRequestPathname(req.url);
            const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
            if (!isAdminApiPath(urlPath)) {
                callback(null, { origin: true, credentials: false });
                return;
            }
            if (!origin) {
                callback(null, { origin: false, credentials: true });
                return;
            }
            const allowed = isAllowedAdminOrigin(req, origin);
            callback(null, { origin: allowed, credentials: allowed });
        },
    });
    let draining = false;
    function isReady() {
        if (draining || !webDistDir || !CHANNEL_IDS.length) return false;
        try {
            // Empty accounts/routes are valid on a fresh installation. Check schema, not user data.
            db.prepare('SELECT id FROM channel_accounts LIMIT 1').get();
            db.prepare('SELECT id FROM global_model_routes LIMIT 1').get();
            return requiredWebFiles.length > 1 && requiredWebFiles.every(file => fs.existsSync(file));
        } catch { return false; }
    }
    app.get('/ready', async (_, reply) => {
        const ready = isReady();
        return reply.header('Cache-Control', 'no-store').code(ready ? 200 : 503).send({ ready });
    });
    app.get('/health', async () => ({
        ready: isReady(),
        ok: true,
        service: 'zyapi',
        version: APP_VERSION,
        commit: APP_COMMIT,
        channels: CHANNEL_IDS.length,
        uptimeSec: Math.round(process.uptime()),
    }));
    // Static asset compression cache: each /assets/* file is compressed ONCE per (mtime, size, encoding)
    // at max quality (br q11 / gzip 9) off the event loop, instead of re-compressing multi-MB bundles
    // on every request. Until an entry is ready, requests fall back to the streaming compressor below.
    let staticAssetRoot = null;
    const staticCompressCache = new Map();
    const STATIC_COMPRESS_CACHE_MAX_BYTES = 64 * 1024 * 1024;
    let staticCompressCacheBytes = 0;
    const compressStaticBuffer = (buf, enc) => new Promise((resolve, reject) => {
        const done = (err, out) => (err ? reject(err) : resolve(out));
        if (enc === 'br') {
            zlib.brotliCompress(buf, {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
                    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
                    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
                },
            }, done);
        }
        else {
            zlib.gzip(buf, { level: 9 }, done);
        }
    });
    const resolveStaticAssetFile = (pathname) => {
        if (!staticAssetRoot || !pathname.startsWith('/assets/')) return null;
        const filePath = path.resolve(staticAssetRoot, '.' + pathname);
        return filePath.startsWith(path.join(staticAssetRoot, 'assets') + path.sep) ? filePath : null;
    };
    const ensureStaticAssetCompressed = async (pathname, enc) => {
        const filePath = resolveStaticAssetFile(pathname);
        if (!filePath) return null;
        let st;
        try {
            st = await fs.promises.stat(filePath);
        }
        catch {
            return null;
        }
        if (!st.isFile() || st.size < 1024 || st.size > 16 * 1024 * 1024) return null;
        const key = `${filePath}|${enc}`;
        const sig = `${st.mtimeMs}|${st.size}`;
        const hit = staticCompressCache.get(key);
        if (hit && hit.sig === sig) return hit;
        if (hit) {
            staticCompressCacheBytes -= hit.bytes;
            staticCompressCache.delete(key);
        }
        const entry = { sig, bytes: 0, buf: null, promise: null };
        entry.promise = fs.promises.readFile(filePath)
            .then((raw) => compressStaticBuffer(raw, enc))
            .then((out) => {
            if (staticCompressCache.get(key) !== entry) return out;
            entry.buf = out;
            entry.bytes = out.length;
            staticCompressCacheBytes += out.length;
            for (const [k, v] of staticCompressCache) {
                if (staticCompressCacheBytes <= STATIC_COMPRESS_CACHE_MAX_BYTES) break;
                if (k === key) continue;
                staticCompressCacheBytes -= v.bytes;
                staticCompressCache.delete(k);
            }
            return out;
        })
            .catch(() => {
            if (staticCompressCache.get(key) === entry) staticCompressCache.delete(key);
            return null;
        });
        staticCompressCache.set(key, entry);
        return entry;
    };
    const peekStaticAssetCompressed = async (pathname, enc) => {
        const entry = await ensureStaticAssetCompressed(pathname, enc);
        return entry && entry.buf ? entry.buf : null;
    };
    app.addHook('onSend', async (req, reply, payload) => {
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
        const pathname = normalizeRequestPathname(req.url);
        if (isAdminApiPath(pathname)) {
            reply.header('Cache-Control', 'no-store, private');
            reply.header('Pragma', 'no-cache');
        }
        else if (!pathname.startsWith('/v1/') && !/^\/[^/]+\/v1(?:\/|$)/.test(pathname)) {
            reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-eval' https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com https://*.alibabacloud.com https://*.geetest.com https://*.geevisit.com https://turing.captcha.qcloud.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com https://*.captcha.qq.com https://ssl.captcha.qq.com; style-src 'self' 'unsafe-inline' https://*.alicdn.com https://*.alibabacloud.com https://*.geetest.com https://*.geevisit.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com https://*.captcha.qq.com; img-src 'self' data: blob: https:; font-src 'self' data: https://*.alicdn.com https://*.alibabacloud.com https://*.geetest.com https://*.geevisit.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com; media-src 'self' blob: https://*.geetest.com https://*.geevisit.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com; connect-src 'self' https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com https://*.alibabacloud.com https://*.mmstat.com https://*.geetest.com https://*.geevisit.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com https://*.captcha.qq.com https://ssl.captcha.qq.com; frame-src 'self' https://*.alicdn.com https://*.aliyuncs.com https://*.aliyun.com https://*.alibabacloud.com https://*.geetest.com https://*.geevisit.com https://*.captcha.qcloud.com https://*.captcha.gtimg.com https://*.captcha.qq.com https://ssl.captcha.qq.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'");
        }
        // Versioned assets (`/assets/*?v=<APP_VERSION>`) are content-addressed by the release version,
        // so they can be cached immutably; un-versioned requests keep `no-cache, must-revalidate`.
        if (pathname.startsWith('/assets/') && reply.statusCode >= 200 && reply.statusCode < 400) {
            const vMatch = /[?&]v=([^&#]+)/.exec(String(req.url || ''));
            if (vMatch && vMatch[1] === APP_VERSION) {
                reply.header('Cache-Control', 'public, max-age=31536000, immutable');
            }
        }
        // Safe non-SSE HTTP compression (br / gzip) for static assets & JSON responses >= 1024 bytes
        if (req.method !== 'HEAD' &&
            !req.headers.range &&
            reply.statusCode >= 200 &&
            reply.statusCode < 300 &&
            reply.statusCode !== 204 &&
            reply.statusCode !== 206 &&
            !reply.getHeader('content-encoding') &&
            payload != null) {
            const ct = String(reply.getHeader('content-type') || '').toLowerCase();
            const isCompressible = ct &&
                !ct.includes('text/event-stream') &&
                /^(?:text\/(?:html|css|plain|javascript|xml)|application\/(?:javascript|x-javascript|json|xml|rss\+xml)|image\/svg\+xml)\b/.test(ct);
            if (isCompressible) {
                const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
                const enc = ae.includes('br') ? 'br' : ae.includes('gzip') ? 'gzip' : '';
                if (enc) {
                    const markCompressedHeaders = () => {
                        reply.header('Content-Encoding', enc);
                        const prevVary = String(reply.getHeader('vary') || '');
                        if (!/\baccept-encoding\b/i.test(prevVary)) {
                            reply.header('Vary', prevVary ? `${prevVary}, Accept-Encoding` : 'Accept-Encoding');
                        }
                        const etag = reply.getHeader('etag');
                        if (typeof etag === 'string' && etag.startsWith('"')) {
                            reply.header('ETag', `W/${etag}`);
                        }
                    };
                    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
                        const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
                        if (buf.length >= 1024) {
                            const compressed = enc === 'br'
                                ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
                                : zlib.gzipSync(buf, { level: 5 });
                            markCompressedHeaders();
                            reply.header('Content-Length', String(compressed.length));
                            return compressed;
                        }
                    }
                    else if (typeof payload === 'object' && typeof payload.pipe === 'function') {
                        const cachedBuf = await peekStaticAssetCompressed(pathname, enc);
                        if (cachedBuf) {
                            if (typeof payload.destroy === 'function') payload.destroy();
                            markCompressedHeaders();
                            reply.header('Content-Length', String(cachedBuf.length));
                            return cachedBuf;
                        }
                        const rawLen = Number(reply.getHeader('content-length') || 0);
                        if (rawLen === 0 || rawLen >= 1024) {
                            const compressor = enc === 'br'
                                ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
                                : zlib.createGzip({ level: 5 });
                            reply.removeHeader('content-length');
                            markCompressedHeaders();
                            payload.on('error', (err) => compressor.destroy(err));
                            return payload.pipe(compressor);
                        }
                    }
                }
            }
        }
        return payload;
    });
    registerAdminAuthRoutes(app);
    // Protect ALL /api/* admin endpoints via strict allowlist when admin password is enabled
    // Protocol sync federation endpoints authenticate via their own external keys (timingSafeEqual)
    const PUBLIC_ADMIN_PATHS = new Set([
        '/api/auth/status',
        '/api/auth/login',
        '/api/auth/logout',
        '/api/metrics',
        '/api/protocol-sync/feed',
        '/api/protocol-sync/subscribe',
        '/api/protocol-sync/unsubscribe',
        '/api/protocol-sync/receive',
    ]);
    app.addHook('onRequest', async (req, reply) => {
        const pathname = normalizeRequestPathname(req.url);
        if (isAdminApiPath(pathname) && !PUBLIC_ADMIN_PATHS.has(pathname)) {
            const method = String(req.method || 'GET').toUpperCase();
            const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
            // Browsers always send Sec-Fetch-Site; only same-origin (console) or none (typed/bookmark) may mutate.
            // Blocks same-site subdomain pages whose requests would otherwise carry the SameSite=Strict cookie.
            if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                return reply.code(403).send({ error: '已拒绝跨站管理请求' });
            }
            if (!verifyAdminRequest(req)) {
                return reply.code(401).send({ error: '请先登录管理后台' });
            }
        }
    });
    registerAdminGlobalResourceRoutes(app, {
        db,
        dbPath,
        notifier,
        registry,
        accountRepo,
        proxyRepo,
        modelRepo,
        configRepo,
        routerRepo,
        statsRepo,
        apiKeyRepo,
        globalSettingsRepo,
        transport,
        router,
        promptSanitizer,
        accountLimiter,
        cooldownRepo,
        scheduler,
        responseCache,
        updateManager,
        ossBackupManager,
        disguiseWatchManager,
        protocolSyncManager,
        protocolWatchManager,
        quarantineManager,
    });
    registerAdminChannelRoutes(app, {
        registry,
        accountRepo,
        routerRepo,
        proxyRepo,
        modelRepo,
        configRepo,
        statsRepo,
        transport,
        scheduler,
        loginManager,
        router,
        cooldownRepo,
        accountLimiter,
        refreshMutex,
        responseCache,
        quarantineManager,
        isAllowedAdminOrigin,
    });
    registerAdminGlobalRouterRoutes(app, {
        globalSettingsRepo,
        routerRepo,
        accountRepo,
        modelRepo,
        registry,
        router,
        cooldownRepo,
        transport,
        configRepo,
        statsRepo,
        responseCache,
    });
    registerAdminAiAssistantRoutes(app, {
        registry,
        accountRepo,
        modelRepo,
        routerRepo,
        router,
        configRepo,
        statsRepo,
        scheduler,
        cooldownRepo,
        proxyRepo,
    });
    registerMetricsRoutes(app, {
        dbPath,
        router,
        accountRepo,
        proxyRepo,
        statsRepo,
        cooldownRepo,
        responseCache,
        protocolSyncManager,
    });
    const testModel = registerProxyGatewayRoutes(app, {
        db,
        notifier,
        registry,
        accountRepo,
        proxyRepo,
        modelRepo,
        configRepo,
        routerRepo,
        statsRepo,
        apiKeyRepo,
        globalSettingsRepo,
        transport,
        router,
        cooldownRepo,
        refreshMutex,
        promptSanitizer,
        accountLimiter,
        responseCache,
        quarantineManager,
        isAllowedAdminOrigin,
    });
    disguiseWatchManager.onNewVersions = registerUpdateHealth(app, { db, registry, accountRepo, modelRepo, routerRepo,
        releaseAt: () => {
            const job = updateManager._readPersistedState();
            return job?.status === 'succeeded' && job.healthOk && job.targetSha === APP_COMMIT ? job.completedAt : null;
        },
    }, testModel);
    // Private in-process runner for AI disguise analysis (reuses live hub routing & fallback without admin cookies)
    const disguiseAiRunner = Fastify({ logger: false });
    disguiseAiRunner.post('/api/test-model', testModel);
    app.addHook('preClose', async () => {
        draining = true;
        await disguiseAiRunner.close();
    });
    const invokeDisguiseAi = async ({ messages, modelKey: requestedKey, maxTokens = 1800 }) => {
        const allModels = listAssistantModels({ registry, accountRepo, modelRepo, routerRepo });
        const candidates = [];
        const pushUnique = (m) => { if (m && !candidates.includes(m)) candidates.push(m); };
        if (requestedKey) {
            pushUnique(allModels.find((m) => m.key === requestedKey || m.model === requestedKey));
        }
        // Prefer 'smart' global router first, then other global routes, then 1 model per distinct channel
        pushUnique(allModels.find((m) => m.source === 'global' && m.model === 'smart'));
        for (const m of allModels.filter((x) => x.source === 'global')) pushUnique(m);
        const seenChannels = new Set();
        for (const m of allModels.filter((x) => x.source !== 'global')) {
            const ch = m.channelId || '';
            if (!ch || seenChannels.has(ch)) continue;
            seenChannels.add(ch);
            pushUnique(m);
        }
        if (candidates.length === 0) {
            return { ok: false, error: '当前没有可用的全局路由或专区对话模型' };
        }
        let lastErr = '模型调用失败';
        for (const choice of candidates.slice(0, 8)) {
            try {
                const res = await disguiseAiRunner.inject({
                    method: 'POST',
                    url: '/api/test-model',
                    payload: {
                        model: choice.model,
                        ...(choice.channelId ? { channelId: choice.channelId } : {}),
                        protocol: 'openai',
                        stream: false,
                        temperature: 0.1,
                        max_tokens: maxTokens,
                        messages,
                    },
                });
                if (res.statusCode === 200) {
                    const data = res.json();
                    const content = data?.choices?.[0]?.message?.content;
                    if (typeof content === 'string' && content.includes('{') && content.includes('}')) {
                        return { ok: true, content, modelUsed: choice.key || choice.model };
                    }
                    lastErr = `模型 ${choice.model} 未返回 JSON 内容`;
                    continue;
                }
                lastErr = `模型 ${choice.model} 返回 HTTP ${res.statusCode}`;
            }
            catch (err) {
                lastErr = `模型 ${choice.model} 异常: ${err?.message || err}`;
            }
        }
        return { ok: false, error: lastErr };
    };
    const patchBackupsDir = dbPath === ':memory:'
        ? path.join(path.resolve(__dirname, '..'), 'data', 'ai-patch-backups')
        : path.join(path.dirname(path.resolve(dbPath)), 'ai-patch-backups');
    disguiseWatchManager.patchBackupsDir = patchBackupsDir;
    disguiseWatchManager.listAvailableModels = () => listAssistantModels({ registry, accountRepo, modelRepo, routerRepo }).map((m) => ({
        key: m.key,
        label: m.label || m.model,
        model: m.model,
        source: m.source,
        channelId: m.channelId || null,
    }));
    disguiseWatchManager.aiAnalyzer = async (pendingItem, { modelKey = '', experienceContext = null, previousAttemptError = null } = {}) => {
        const allowAiCodePatch = Boolean(disguiseWatchManager.getConfig()?.allowAiCodePatch);
        return analyzeAndPlanDisguiseUpgrade({
            key: pendingItem.key,
            from: pendingItem.from,
            to: pendingItem.to,
            artifactFile: pendingItem.download?.file || null,
            rootDir: path.resolve(__dirname, '..'),
            protocolSyncManager,
            invokeAi: invokeDisguiseAi,
            modelKey,
            experienceContext,
            previousAttemptError,
            allowAiCodePatch,
        });
    };
    disguiseWatchManager.aiCodePatcher = async ({ key, from = '', to = '', instructions = '', diff = null, evidence = null, modelKey = '' } = {}) => {
        return runAiCodePatch({
            rootDir: path.resolve(__dirname, '..'),
            key,
            from,
            to,
            instructions,
            diff,
            evidence,
            invokeAi: invokeDisguiseAi,
            modelKey,
            backupsDir: patchBackupsDir,
            verifyCanary: async ({ key: ck, version }) => verifyDeployedClient({ key: ck, version, registry, accountRepo }),
        });
    };
    // Serve built Vue 3 console if present
    const webDistCandidates = [
        path.resolve(__dirname, '..', 'dist', 'web'),
        path.resolve(process.cwd(), 'dist', 'web'),
    ];
    const webDistDir = webDistCandidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
    staticAssetRoot = webDistDir || null;
    const requiredWebFiles = webDistDir ? [path.join(webDistDir, 'index.html'),
        ...[...fs.readFileSync(path.join(webDistDir, 'index.html'), 'utf8')
            .matchAll(/"\/assets\/([\w.-]+\.(?:js|css))\?/g)].map(m => path.join(webDistDir, 'assets', m[1]))] : [];
    if (webDistDir && !options.disableScheduler) {
        // Pre-warm the static compression cache sequentially in the background (1 file at a time,
        // off the event loop) so the first visitor after a restart already gets cached br/gzip.
        setTimeout(async () => {
            try {
                const files = fs.readdirSync(path.join(webDistDir, 'assets'))
                    .filter((f) => /\.(?:js|mjs|css|svg|json)$/i.test(f));
                for (const f of files) {
                    for (const enc of ['br', 'gzip']) {
                        const entry = await ensureStaticAssetCompressed(`/assets/${f}`, enc);
                        if (entry && entry.promise) await entry.promise;
                    }
                }
            }
            catch { /* best-effort warm-up */ }
        }, 1500).unref();
    }
    const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1d4ed8"/><stop offset="100%" stop-color="#0284c7"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="28" fill="#fff">CP</text></svg>';
    app.get('/favicon.svg', async (_req, reply) => reply
        .header('Content-Type', 'image/svg+xml; charset=utf-8')
        .header('Cache-Control', 'public, max-age=604800')
        .send(FAVICON_SVG));
    app.get('/favicon.ico', async (_req, reply) => reply
        .header('Content-Type', 'image/svg+xml; charset=utf-8')
        .header('Cache-Control', 'public, max-age=604800')
        .send(FAVICON_SVG));
    app.get('/apple-touch-icon.png', async (_req, reply) => reply.code(204).send());
    app.get('/apple-touch-icon-precomposed.png', async (_req, reply) => reply.code(204).send());
    if (webDistDir) {
        await app.register(fastifyStatic, {
            root: webDistDir,
            prefix: '/',
            wildcard: false,
            cacheControl: false,
            setHeaders: (res, filePath) => {
                if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) {
                    const baseName = path.basename(filePath);
                    if (/^index-[A-Za-z0-9_-]{6,}\.(?:js|css|woff2?|svg|png|webp)$/i.test(baseName) ||
                        /-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|svg|png|webp)$/i.test(baseName)) {
                        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                    }
                    else {
                        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
                    }
                }
                else if (filePath.endsWith('index.html')) {
                    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
                    res.setHeader('Pragma', 'no-cache');
                    res.setHeader('Expires', '0');
                }
            },
        });
        app.setNotFoundHandler(async (req, reply) => {
            const urlPath = normalizeRequestPathname(req.url);
            if ((req.method !== 'GET' && req.method !== 'HEAD') ||
                urlPath.startsWith('/assets/') ||
                isAdminApiPath(urlPath) ||
                urlPath.startsWith('/v1/') ||
                /^\/[^/]+\/v1(?:\/|$)/.test(urlPath)) {
                return reply.code(404).send({ error: 'Not Found' });
            }
            return reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0').header('Pragma', 'no-cache').sendFile('index.html');
        });
    }
    if (!options.disableScheduler) {
        scheduler.startAll();
        updateManager.startAutoCheck();
        ossBackupManager.startSchedule();
        disguiseWatchManager.startSchedule();
        protocolSyncManager.startSchedule();
        protocolWatchManager.startSchedule();
        // startSchedule owns the first staggered check and respects disabled settings.
    }
    // preClose runs before the HTTP server is closed: stop background work, give in-flight upstream requests
    // a short grace period, then abort the rest so streams end instead of pinning the shutdown.
    app.addHook('preClose', async () => {
        protocolSyncManager.stopSchedule();
        protocolSyncManager.abortInFlightFetches?.();
        disguiseWatchManager.stopSchedule();
        protocolWatchManager.stopSchedule();
        ossBackupManager.stopSchedule();
        updateManager.stopAutoCheck();
        scheduler.stopAll();
        const deadline = Date.now() + 3_000;
        while (router.listInFlightRequests().length > 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 200));
        }
        for (const r of router.listInFlightRequests()) {
            router.abortInFlightRequest(r.id);
        }
    });
    app.addHook('onClose', async () => {
        protocolSyncManager.stopSchedule();
        disguiseWatchManager.stopSchedule();
        protocolWatchManager.stopSchedule();
        ossBackupManager.stopSchedule();
        updateManager.stopAutoCheck();
        scheduler.stopAll();
        // Chromium shutdown has no timeout of its own; never let it consume the whole close budget.
        await Promise.race([
            Promise.resolve().then(() => loginManager.shutdown()).catch(() => {}),
            new Promise((r) => { const t = setTimeout(r, 4_000); t.unref?.(); }),
        ]);
        transport.agentFactory?.evictAll?.();
        db.close();
    });
    return app;
}
