import { normalizeFlexibleProxyLine } from '../../db/repos/proxy-repo.js';
import { isChannelId } from '../../types/channel.js';
import { parseCodeArtsSessionInput } from '../../channels/codearts/index.js';
import { parseLoomySessionInput } from '../../channels/loomy/index.js';
import { parseCodexAuthInput } from '../../channels/codex/index.js';
import { parseCloudCodeAuthInput } from '../../channels/cloudcode-shared/core.js';
import { parseGeminiWebSessionInput } from '../../channels/gemini-web-shared/core.js';
import { parseMuseAuthInput } from '../../channels/muse/index.js';
import { parseCopilotAuthInput } from '../../channels/github-copilot/index.js';
import { parseMiniMaxAuthInput } from '../../channels/minimax-shared/index.js';
import { parseMoBookAuthInput } from '../../channels/mobook/index.js';
import { parseMeooAuthInput } from '../../channels/meoo/index.js';
import { parseBailuCodeAuthInput } from '../../channels/bailucode/index.js';
import { parseOpenDesignAuthInput } from '../../channels/opendesign/index.js';
import { parseClineAuthInput } from '../../channels/cline/index.js';
import { parseFactoryAuthInput } from '../../channels/factory/index.js';
import { parseNousAuthInput } from '../../channels/nous/index.js';
function getLegacyCredFingerprint(creds) {
    if (!creds || typeof creds !== 'object')
        return '';
    return String(creds.accessToken || creds.access_token || creds.personalToken || creds.personal_token || creds.token || creds.apiKey || creds.api_key || creds.jwt || creds.accessKey || creds.access_key || creds.access_key_id || creds.ak || creds.refreshToken || creds.refresh_token || creds.cookieHeader || creds.cookie || creds.psid || '').trim();
}
export function classifyLegacyAccountChannel(raw) {
    const nested = raw.credentials && typeof raw.credentials === 'object' ? raw.credentials : {};
    const explicitChannel = String(raw.channelId || raw.channel_id || '').trim().toLowerCase();
    if (explicitChannel && isChannelId(explicitChannel))
        return explicitChannel;
    const provider = String(raw.provider || raw.type || '').trim().toLowerCase();
    const endpoint = String(raw.endpoint || raw.baseUrl || raw.base_url || nested.endpoint || nested.baseUrl || nested.base_url || '').trim().toLowerCase();
    const domain = String(raw.domain || nested.domain || '').trim().toLowerCase();
    const region = String(raw.region || raw.edition || nested.region || '').trim().toLowerCase();
    if (provider === 'custom-api' || provider === 'custom' || provider === 'openai-compatible')
        return 'custom-api';
    if (provider === 'workbuddy-cn')
        return 'workbuddy-cn';
    if (provider === 'workbuddy-intl')
        return 'workbuddy-intl';
    if (provider === 'workbuddy' ||
        endpoint.includes('codebuddy.cn') ||
        endpoint.includes('copilot.tencent.com') ||
        endpoint.includes('workbuddy.cn') ||
        endpoint.includes('workbuddy.ai') ||
        domain.includes('copilot.tencent.com') ||
        domain.includes('codebuddy.cn') ||
        domain.includes('workbuddy.ai')) {
        if (endpoint.includes('workbuddy.ai') || domain.includes('workbuddy.ai') || region === 'intl' || region === 'global') {
            return 'workbuddy-intl';
        }
        return 'workbuddy-cn';
    }
    if (provider === 'zcode-cn' || provider === 'bigmodel')
        return 'zcode-cn';
    if (provider === 'zcode-intl' || provider === 'zai')
        return 'zcode-intl';
    if (provider === 'zcode') {
        if (region === 'cn' || region === 'china' || endpoint.includes('bigmodel.cn'))
            return 'zcode-cn';
        return 'zcode-intl';
    }
    if (provider === 'autoclaw-intl' ||
        provider === 'autoclaw_intl' ||
        provider === 'openclaw-intl' ||
        endpoint.includes('autoglm-api.autoglm.ai')) {
        return 'autoclaw-intl';
    }
    if (provider === 'autoclaw' ||
        provider === 'autoclaw-cn' ||
        provider === 'openclaw' ||
        endpoint.includes('autoglm-acceleration-api.zhipuai.cn')) {
        if (region === 'intl' || region === 'global')
            return 'autoclaw-intl';
        return 'autoclaw-cn';
    }
    if (provider === 'raccoon' || provider === 'sensetime' || provider === 'xiaohuanxiong' || endpoint.includes('xiaohuanxiong.com')) {
        return 'raccoon';
    }
    if (provider === 'trae' || provider === 'trae-solo') {
        return 'trae';
    }
    if (provider === 'modelscope-intl' || endpoint.includes('modelscope.ai'))
        return 'modelscope-intl';
    if (provider === 'modelscope' || provider === 'modelscope-cn' || endpoint.includes('modelscope.cn')) {
        if (region === 'intl' || region === 'global')
            return 'modelscope-intl';
        return 'modelscope-cn';
    }
    if (provider === 'qoder-intl' ||
        provider === 'qoder_intl' ||
        provider === 'qodercli-intl' ||
        endpoint.includes('api.qoder.sh') ||
        (endpoint.includes('qoder.com') && !endpoint.includes('qoder.com.cn'))) {
        return 'qoder-intl';
    }
    if (provider === 'qoder' ||
        provider === 'qoder-cn' ||
        provider === 'qoder_cn' ||
        provider === 'qodercli' ||
        provider === 'qoderclicn' ||
        endpoint.includes('qoder.cn') ||
        endpoint.includes('qoder.com.cn')) {
        if (region === 'intl' || region === 'global')
            return 'qoder-intl';
        return 'qoder-cn';
    }
    if (provider === 'loomy' ||
        provider === 'imodel' ||
        provider === 'imodel-anthropic' ||
        provider === 'xunfei' ||
        provider === 'xfyun' ||
        endpoint.includes('loomyad.xunfei.cn') ||
        endpoint.includes('loomy.xunfei.cn') ||
        (Boolean(raw.session || nested.session) && Boolean(raw.userid || raw.userId || nested.userid || nested.userId))) {
        return 'loomy';
    }
    if (provider === 'opencode' || provider === 'opencode-zen' || endpoint.includes('opencode.ai')) {
        return 'opencode';
    }
    if (provider === 'officeace' || provider === 'officeclaw' || endpoint.includes('officeace.') || endpoint.includes('agentarts.') || Boolean(raw.modelAppKey || nested.modelAppKey)) {
        return 'officeace';
    }
    if (provider === 'doubao-work' || provider === 'doubaowork') {
        return 'doubao-work';
    }
    if (provider === 'doubao' || endpoint.includes('doubao.com')) {
        return 'doubao';
    }
    if (provider === 'stepcode' || provider === 'stepfun' || endpoint.includes('stepfun.com') || endpoint.includes('stepfun.ai')) {
        return 'stepcode';
    }
    if (provider === 'kimi-work' || endpoint.includes('agent-gw.kimi.com')) {
        return 'kimi-work';
    }
    if (provider === 'phanthy-work' || provider === 'phanthy' || provider === 'phanthywork' || endpoint.includes('code.phanthy.com')) {
        return 'phanthy-work';
    }
    if (provider === 'bohrium' || provider === 'bohr' || provider === 'bohrium-scix' || endpoint.includes('bohrium.com') || Boolean(raw.brmToken || nested.brmToken)) {
        return 'bohrium';
    }
    if (provider === 'antigravity' || provider === 'agy' || endpoint.includes('daily-cloudcode-pa.googleapis.com') || Boolean(raw.antigravityOauthToken || nested.antigravityOauthToken)) {
        return 'antigravity';
    }
    if (provider === 'gemini' || provider === 'gemini-web' || provider === 'geminiweb' || endpoint.includes('gemini.google.com')) {
        return 'gemini';
    }
    if (provider === 'codex' || provider === 'chatgpt' || provider === 'openai-codex' || endpoint.includes('chatgpt.com/backend-api/codex') || Boolean(raw.chatgptAccountId || nested.chatgptAccountId || raw.accountId && raw.refreshToken)) {
        return 'codex';
    }
    if (provider === 'muse' || provider === 'muse-code' || endpoint.includes('api.meta.ai')) {
        return 'muse';
    }
    if (provider === 'github-copilot' || provider === 'copilot' || endpoint.includes('githubcopilot.com')) {
        return 'github-copilot';
    }
    if (provider === 'minimax-code-intl' || provider === 'minimax-code-global' || endpoint.includes('agent.minimax.io')) {
        return 'minimax-code-intl';
    }
    if (provider === 'minimax-code' || provider === 'minimax-code-cn' || endpoint.includes('agent.minimax.cn')) {
        return 'minimax-code-cn';
    }
    if (provider === 'mobook' || endpoint.includes('shuwenda.com') || endpoint.includes('mobook.me')) {
        return 'mobook';
    }
    if (provider === 'meoo' || endpoint.includes('meoo.host') || endpoint.includes('meoo.com')) {
        return 'meoo';
    }
    if (provider === 'bailucode' || provider === 'bailu' || endpoint.includes('bailucode.com')) {
        return 'bailucode';
    }
    if (provider === 'opendesign' || provider === 'open-design' || endpoint.includes('open-design.ai')) {
        return 'opendesign';
    }
    if (provider === 'cline' || endpoint.includes('api.cline.bot')) {
        return 'cline';
    }
    if (provider === 'factory' || provider === 'factory-droid' || endpoint.includes('api.factory.ai') || endpoint.includes('api.eu.factory.ai')) {
        return 'factory';
    }
    if (provider === 'nous' || provider === 'nous-portal' || endpoint.includes('nousresearch.com')) {
        return 'nous';
    }
    if (provider === 'codearts' ||
        provider === 'codearts-agent' ||
        provider === 'codearts-cn' ||
        provider === 'huawei' ||
        provider === 'huaweicloud' ||
        provider === 'madao' ||
        endpoint.includes('snap-access') ||
        endpoint.includes('myhuaweicloud.com') ||
        endpoint.includes('myhuaweicloud.cn') ||
        endpoint.includes('codearts.huaweicloud.com') ||
        Boolean(raw.accessKey || raw.access_key || raw.access_key_id || nested.accessKey || nested.access_key_id)) {
        return 'codearts';
    }
    return null;
}
function importSingleRecord(targetChannel, raw, index, accountRepo, proxyRepo, existingByChannel) {
    const nested = raw.credentials && typeof raw.credentials === 'object' ? raw.credentials : {};
    const merged = { ...nested, ...raw };
    const credentials = {};
    for (const k of [
        'accessToken',
        'access_token',
        'token',
        'refreshToken',
        'refresh_token',
        'apiKey',
        'api_key',
        'jwt',
        'uid',
        'userId',
        'user_id',
        'email',
        'domain',
        'enterpriseId',
        'enterprise_id',
        'endpoint',
        'baseUrl',
        'base_url',
        'upstreamProtocol',
        'authStyle',
        'supportedModels',
        'modelMapping',
        'customHeaders',
        'weight',
        'balanceEndpoint',
        'zcodePlan',
        'zcode_plan',
        'phone',
        'machineId',
        'machine_id',
        'deviceId',
        'device_id',
        'personalToken',
        'personal_token',
        'authKind',
        'auth_kind',
        'expiresAt',
        'expires_at',
        'refreshTokenExpiresAt',
        'organizationId',
        'organizationName',
        'cookieHeader',
        'cookie_header',
        'cookie',
        'cookies',
        'sessionJson',
        'session_json',
        'language',
        'hl',
        'psid',
        'psidts',
        'rotateUrl',
        'rotate_url',
        'uploadUrl',
        'upload_url',
        'appId',
        'pin',
    ]) {
        if (merged[k] !== undefined && merged[k] !== null && merged[k] !== '') {
            credentials[k] = merged[k];
        }
    }
    if (credentials.access_token && !credentials.accessToken) {
        credentials.accessToken = credentials.access_token;
    }
    if (credentials.token && !credentials.accessToken) {
        credentials.accessToken = credentials.token;
    }
    if (credentials.refresh_token && !credentials.refreshToken) {
        credentials.refreshToken = credentials.refresh_token;
    }
    if (credentials.api_key && !credentials.apiKey) {
        credentials.apiKey = credentials.api_key;
    }
    if (credentials.user_id && !credentials.userId) {
        credentials.userId = credentials.user_id;
    }
    if (credentials.enterprise_id && !credentials.enterpriseId) {
        credentials.enterpriseId = credentials.enterprise_id;
    }
    if (credentials.base_url && !credentials.baseUrl) {
        credentials.baseUrl = credentials.base_url;
    }
    if (credentials.machine_id && !credentials.machineId) {
        credentials.machineId = credentials.machine_id;
    }
    if (credentials.device_id && !credentials.deviceId) {
        credentials.deviceId = credentials.device_id;
    }
    if (credentials.personal_token && !credentials.personalToken) {
        credentials.personalToken = credentials.personal_token;
    }
    if (credentials.auth_kind && !credentials.authKind) {
        credentials.authKind = credentials.auth_kind;
    }
    if (credentials.expires_at && !credentials.expiresAt) {
        credentials.expiresAt = credentials.expires_at;
    }
    if (targetChannel === 'codearts') {
        try {
            const parsedCa = parseCodeArtsSessionInput(merged);
            Object.assign(credentials, parsedCa.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    if (targetChannel === 'loomy') {
        try {
            const parsedLoomy = parseLoomySessionInput(merged);
            Object.assign(credentials, parsedLoomy.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    if (targetChannel === 'codex') {
        try {
            const parsedCodex = parseCodexAuthInput(merged.tokens && typeof merged.tokens === 'object' ? { ...merged, ...merged.tokens } : merged);
            Object.assign(credentials, parsedCodex.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    if (targetChannel === 'antigravity') {
        try {
            const parsedCloud = parseCloudCodeAuthInput(merged, targetChannel);
            Object.assign(credentials, parsedCloud.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    if (targetChannel === 'gemini') {
        try {
            const parsedWeb = parseGeminiWebSessionInput(merged);
            Object.assign(credentials, parsedWeb.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    const magpieParsers = {
        muse: parseMuseAuthInput,
        'github-copilot': parseCopilotAuthInput,
        'minimax-code-cn': parseMiniMaxAuthInput,
        'minimax-code-intl': parseMiniMaxAuthInput,
        mobook: parseMoBookAuthInput,
        meoo: parseMeooAuthInput,
        bailucode: parseBailuCodeAuthInput,
        opendesign: parseOpenDesignAuthInput,
        cline: parseClineAuthInput,
        factory: parseFactoryAuthInput,
        nous: parseNousAuthInput,
    };
    if (magpieParsers[targetChannel]) {
        try {
            const parsedM = magpieParsers[targetChannel](merged);
            if (parsedM?.credentials) Object.assign(credentials, parsedM.credentials);
        }
        catch {
            // fallback to copied keys
        }
    }
    const accName = String(raw.name || raw.nickname || raw.accountLabel || raw.account_label || raw.account?.label || raw.email || nested.email || credentials.userName || `${targetChannel}-imported-${index + 1}`);
    const credFp = getLegacyCredFingerprint(credentials);
    if (!credFp) {
        return { error: `账号 [${accName}] 缺少有效令牌/API Key，已跳过` };
    }
    if (existingByChannel) {
        let bucket = existingByChannel.get(targetChannel);
        if (!bucket) {
            const list = accountRepo.listByChannel(targetChannel) || [];
            bucket = {
                fps: new Set(list.map((a) => getLegacyCredFingerprint(a.credentials)).filter(Boolean)),
                nameKeys: new Set(list.map((a) => `${String(a.name || '').trim()}::${getLegacyCredFingerprint(a.credentials)}`)),
            };
            existingByChannel.set(targetChannel, bucket);
        }
        const nameKey = `${accName.trim()}::${credFp}`;
        if ((credFp && bucket.fps.has(credFp)) || bucket.nameKeys.has(nameKey)) {
            return { duplicate: true };
        }
        if (credFp)
            bucket.fps.add(credFp);
        bucket.nameKeys.add(nameKey);
    }
    let proxyMode = 'direct';
    let proxyId = null;
    let proxyCreated = false;
    if (raw.proxy !== undefined && raw.proxy !== null && raw.proxy !== '') {
        const rawProxy = typeof raw.proxy === 'string' ? raw.proxy.trim() : '';
        if (!rawProxy) {
            return { error: `账号 [${raw.name || '?'}] 的 proxy 字段格式非字符串，为防真实 IP 泄漏已拒绝导入` };
        }
        try {
            const normalizedUrl = normalizeFlexibleProxyLine(rawProxy);
            const res = proxyRepo.createOrReuse({ url: normalizedUrl }, 'global');
            proxyId = res.proxy.id;
            proxyMode = 'bound';
            proxyCreated = !res.reused;
        }
        catch (err) {
            // Fail-Closed: NEVER silently downgrade an account with a broken proxy to direct!
            return { error: `账号 [${raw.name || '?'}] 代理无效 (${err?.message || rawProxy})，为防直连漏 IP 已跳过` };
        }
    }
    const acc = accountRepo.create(targetChannel, {
        name: accName,
        enabled: raw.enabled !== false,
        proxyMode,
        proxyId,
        credentials,
        fingerprint: {
            deviceId: raw.deviceId || raw.device_id || undefined,
            machineId: raw.machineId || raw.machine_id || undefined,
            deviceMid: raw.device_mid || raw.deviceMid || undefined,
        },
    });
    return { account: acc, proxyCreated };
}
export function importLegacyAccountsForChannel(channelId, rawAccounts, accountRepo, proxyRepo) {
    const imported = [];
    const errors = [];
    const existingByChannel = new Map();
    let skippedCount = 0;
    for (const item of rawAccounts) {
        if (!item || typeof item !== 'object') {
            skippedCount++;
            continue;
        }
        const raw = item;
        const matched = classifyLegacyAccountChannel(raw);
        if (matched !== null && matched !== channelId) {
            skippedCount++;
            continue;
        }
        const res = importSingleRecord(channelId, raw, imported.length, accountRepo, proxyRepo, existingByChannel);
        if (res.error || !res.account) {
            if (res.error)
                errors.push(res.error);
            skippedCount++;
            continue;
        }
        imported.push(res.account);
    }
    return { importedCount: imported.length, skippedCount, errors, accounts: imported };
}
/** One-click auto-dispatch import: classifies every account into its exact isolated pod AND deduplicates proxies into Global Proxy Pool */
export function importLegacyAccountsAutoDispatch(rawAccounts, accountRepo, proxyRepo) {
    const imported = [];
    const errors = [];
    const byChannel = {};
    const existingByChannel = new Map();
    let skippedCount = 0;
    let proxiesCreated = 0;
    for (const item of rawAccounts) {
        if (!item || typeof item !== 'object') {
            skippedCount++;
            continue;
        }
        const raw = item;
        const matched = classifyLegacyAccountChannel(raw);
        if (!matched) {
            errors.push(`账号 [${raw.name || '?'}] 无法识别所属反代渠道 (provider=${raw.provider || '空'})，已跳过`);
            skippedCount++;
            continue;
        }
        const res = importSingleRecord(matched, raw, imported.length, accountRepo, proxyRepo, existingByChannel);
        if (res.error || !res.account) {
            if (res.error)
                errors.push(res.error);
            skippedCount++;
            continue;
        }
        if (res.proxyCreated)
            proxiesCreated++;
        byChannel[matched] = (byChannel[matched] || 0) + 1;
        imported.push(res.account);
    }
    return {
        importedCount: imported.length,
        skippedCount,
        proxiesCreated,
        byChannel,
        errors,
        accounts: imported,
    };
}
