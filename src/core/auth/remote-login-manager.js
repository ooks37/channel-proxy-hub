import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { randomDesktopDeviceName, randomDesktopModel, randomDigits, } from '../disguise/fingerprint-store.js';
import { decodeWorkBuddyJwtMeta, getWorkBuddyChatUa, getWorkBuddyIdeVersion, WB_CN_CHAT_ORIGIN, WB_INTL_ORIGIN, } from '../../channels/workbuddy-shared/disguise.js';
import { decodeJwtUserId, getEffectiveZCodeAppVersion, resolveZCodeCodingKey, ZCODE_APP_VERSION, ZCODE_REGIONS, } from '../../channels/zcode-shared/disguise.js';
import { buildRaccoonAuthHeaders, buildRaccoonNodeFetchHeaders, decodeRaccoonJwtClaims, encryptRaccoonPhone, maskRaccoonPhone, normalizeRaccoonNationCode, normalizeRaccoonPhone, RACCOON_CAPTCHA_DEFAULT, RACCOON_ORIGIN, stripBearerPrefix, } from '../../channels/raccoon/index.js';
import { buildTraeDeviceProof, parseTraeExchangeResult, TRAE_CLIENT_UA, TRAE_DEVICE_BRAND, TRAE_DEVICE_NAME, TRAE_IDE_VERSION, getTraeIdeVersion, TRAE_OS_VERSION, TRAE_PLUGIN_VERSION, TRAE_SOLO_CLIENT_ID, } from '../../channels/trae/index.js';
import { extractModelScopeIdentity, isModelScopeEnvelopeFailed, MODELSCOPE_SITES, MODELSCOPE_WEB_UA, getModelScopeWebUa, probeModelScopeSdkToken, } from '../../channels/modelscope-shared/core.js';
import { buildQoderAuthUrl, buildQoderIdentityHeaders, createQoderPkcePair, decodeQoderJwt, exchangeQoderPat, fetchQoderUserInfo, getQoderRegionConfig, isQoderPatToken, parseQoderTimestampMs, QODER_DEFAULT_TOKEN_TTL_MS, stripQoderBearer, } from '../../channels/qoder-shared/core.js';
import { DOUBAO_ORIGIN, bootstrapDoubaoSession, fetchDoubaoIdentity, initDoubaoQrLogin, normalizeDoubaoCookieString, parseDoubaoSessionInput, pollDoubaoQrLogin } from '../../channels/doubao-shared/index.js';
import { buildCodexTokenCredentials } from '../../channels/codex/index.js';
import { CODEX_OAUTH_CLIENT_ID, CODEX_SCOPE, CODEX_TOKEN_URL } from '../../channels/codex/auth.js';
import { QuickLoginFlow, buildAwsQuickTokenCredentials } from '../../channels/aws-quick/index.js';
import { PHANTHY_BASE_URL, PHANTHY_HEADLESS_REDIRECT_URI, getPhanthyWebLoginUa, buildNextActionMultipartBody, buildPhanthyAuthorizeUrl, discoverPhanthyLoginConfig, ensurePhanthyDesktopIdentity, exchangePhanthyAuthCode, fetchPhanthyActivitySummary, fetchPhanthyProfile, formatCookieHeader, generatePhanthyPkcePair, maskPhanthyPhone, mergeSetCookieHeader, normalizePhanthyPhone, parseNextActionFlightPayload, parsePhanthyCallbackInput, parsePhanthyWorkSessionInput, registerPhanthyDesktopInstallation, resolvePhanthyBaseUrl } from '../../channels/phanthy-work/index.js';
import { initMuseDeviceLogin, mintMuseApiKey, parseMuseAuthInput, pollMuseDeviceLogin } from '../../channels/muse/index.js';
import { parseMuseAiAuthInput } from '../../channels/muse-ai/index.js';
import { MUSE_AI_ORIGIN, renewMuseAiSessionHttp } from '../../core/protocol/muse-ai-hatch.js';
import { RemoteBrowserManager, } from './remote-browser-session.js';
const LOOPBACK_MIN_CALLBACK_PORT = 10000;
function sanitizeForeignBaseUrl(rawUrl, channelId) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    if (channelId !== 'custom-api' && /^https?:\/\/(?:www\.)?opencode\.ai(?:\/|$)/i.test(s)) {
        return '';
    }
    return s;
}
export const CHANNEL_INVITE_SUPPORT = Object.freeze({
    'phanthy-work': {
        supported: true,
        modes: ['sms', 'paste_callback'],
        param: 'inviteCode',
        label: '邀请码（选填 · 新账号注册双方各得 3,000 积分）',
        placeholder: '留空跳过，或粘贴邀请码 / /r/ 链接',
    },
    raccoon: {
        supported: true,
        modes: ['sms', 'phone', 'paste_callback'],
        param: 'inviter_user_id',
        label: '邀请人 ID / 邀请码（选填 · 随登录写入 inviter_user_id）',
        placeholder: '留空跳过，或粘贴邀请人 ID / 邀请链接',
    },
    'workbuddy-cn': {
        supported: true,
        modes: ['poll'],
        param: 'inviteCode',
        label: '邀请码（选填 · 附加 inviteCode 到官方授权链接）',
        placeholder: '留空跳过，或粘贴邀请码 / 邀请链接',
    },
    'workbuddy-intl': {
        supported: true,
        modes: ['poll'],
        param: 'inviteCode',
        label: '邀请码（选填 · 附加 inviteCode 到官方授权链接）',
        placeholder: '留空跳过，或粘贴邀请码 / 邀请链接',
    },
    'zcode-cn': {
        supported: true,
        modes: ['poll'],
        param: 'invite_code',
        label: '邀请码（选填 · 附加 invite_code 到 ZCode 授权链接）',
        placeholder: '留空跳过，或粘贴邀请码 / zcode.z.ai/invite/... 链接',
    },
    'zcode-intl': {
        supported: true,
        modes: ['poll'],
        param: 'invite_code',
        label: '邀请码（选填 · 附加 invite_code 到 ZCode 授权链接）',
        placeholder: '留空跳过，或粘贴邀请码 / zcode.z.ai/invite/... 链接',
    },
    'qoder-cn': {
        supported: true,
        modes: ['poll'],
        param: 'referral_code',
        label: '邀请码 / Referral Code（选填 · 附加 referral_code 到授权链接）',
        placeholder: '留空跳过，或粘贴 referral_code / qoder.com/referral 链接',
    },
    'qoder-intl': {
        supported: true,
        modes: ['poll'],
        param: 'referral_code',
        label: '邀请码 / Referral Code（选填 · 附加 referral_code 到授权链接）',
        placeholder: '留空跳过，或粘贴 referral_code / qoder.com/referral 链接',
    },
    trae: {
        supported: true,
        modes: ['paste_callback'],
        param: 'invite_code',
        label: '邀请码（选填 · 附加 invite_code 到 Trae 授权链接）',
        placeholder: '留空跳过，或粘贴邀请码 / 邀请链接',
    },
    'modelscope-cn': {
        supported: true,
        modes: ['browser'],
        param: 'inviteCode',
        label: '邀请码（选填 · 附加 inviteCode 到魔搭登录页）',
        placeholder: '留空跳过，或粘贴邀请码 / 邀请链接',
    },
});
export function extractInviteCodeInput(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) {
        try {
            const u = new URL(s);
            for (const key of ['inviteCode', 'invite_code', 'referral_code', 'referralCode', 'inviter_user_id', 'ref', 'code', 'invite']) {
                const v = String(u.searchParams.get(key) || '').trim();
                if (v) return v.slice(0, 64);
            }
            const segMatch = /\/(?:r|invite|referral)\/([A-Za-z0-9_-]{3,64})/i.exec(u.pathname);
            if (segMatch) return segMatch[1].slice(0, 64);
        } catch {
            // fall through
        }
    }
    return s.replace(/[\r\n\t\s]+/g, '').slice(0, 64);
}
export function appendInviteQueryParam(rawUrl, paramName, rawInvite) {
    const code = extractInviteCodeInput(rawInvite);
    if (!code || !rawUrl || !paramName) return rawUrl;
    try {
        const u = new URL(rawUrl);
        if (!u.searchParams.has(paramName)) {
            u.searchParams.set(paramName, code);
        }
        return u.toString();
    } catch {
        return rawUrl;
    }
}
function buildWorkBuddyLoginHeaders(channelId, domain, accessToken) {
    const edition = channelId === 'workbuddy-intl' ? 'intl' : 'cn';
    const base = {
        Accept: 'application/json',
        'User-Agent': getWorkBuddyChatUa(edition),
        'X-Product': 'SaaS',
        'X-Product-Version': getWorkBuddyIdeVersion(edition),
        'X-Domain': domain,
    };
    if (accessToken) {
        return {
            ...base,
            Authorization: `Bearer ${accessToken}`,
        };
    }
    return {
        ...base,
        'Content-Type': 'application/json',
        'X-No-Authorization': 'true',
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true',
    };
}
function formatExitLabel(proxyMode, proxy) {
    if (proxyMode === 'bound' && proxy) {
        return `[${proxy.protocol}] ${proxy.label} (${proxy.exitIp || proxy.host})`;
    }
    return '服务器直连 (Direct)';
}
const TRAE_CN_DEFAULT_ORIGINS = [
    'https://api.trae.cn',
    'https://api.trae.com.cn',
    'https://www.trae.cn',
];
function isAllowedTraeLoginHost(rawHost) {
    try {
        const normalized = /^https?:\/\//i.test(rawHost) ? rawHost : `https://${rawHost}`;
        const u = new URL(normalized);
        if (u.protocol !== 'https:')
            return false;
        const host = u.hostname.toLowerCase();
        return (host === 'trae.cn' ||
            host.endsWith('.trae.cn') ||
            host === 'trae.com.cn' ||
            host.endsWith('.trae.com.cn') ||
            host === 'trae.ai' ||
            host.endsWith('.trae.ai'));
    }
    catch {
        return false;
    }
}
function normalizeTraeHost(rawHost) {
    const s = rawHost.trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}
export function resolveTraeApiHost(rawHost) {
    if (rawHost && isAllowedTraeLoginHost(rawHost)) {
        const norm = normalizeTraeHost(rawHost);
        try {
            const u = new URL(norm);
            if (u.hostname.toLowerCase().startsWith('www.')) {
                return `${u.protocol}//api.${u.hostname.slice(4)}`.replace(/\/+$/, '');
            }
            return `${u.protocol}//${u.host}`.replace(/\/+$/, '');
        }
        catch {
            // fall through
        }
    }
    return 'https://api.trae.cn';
}
export function isTraeCallbackUrl(u) {
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/authorize/i.test(u))
        return false;
    return /[?&](authCodeInfo|auth_code_info|AuthCodeInfo|authCode|auth_code|AuthCode|authorization_code|code|refreshToken|refresh_token|RefreshToken|accessToken|access_token|userJwt|user_jwt|data|isRedirect|error|error_code|errorCode|errorMsg)=/i.test(u);
}
export function buildTraeExchangeCandidateUrls(loginHost) {
    const apiHost = resolveTraeApiHost(loginHost);
    const origins = [apiHost, 'https://api.trae.cn', 'https://api.trae.com.cn', ...TRAE_CN_DEFAULT_ORIGINS];
    const seen = new Set();
    const cleanOrigins = [];
    for (const o of origins) {
        const clean = o.replace(/\/+$/, '');
        try {
            if (new URL(clean).hostname.toLowerCase().startsWith('www.'))
                continue;
        }
        catch {
            continue;
        }
        if (!seen.has(clean)) {
            seen.add(clean);
            cleanOrigins.push(clean);
        }
    }
    const urls = [];
    for (const clean of cleanOrigins) {
        urls.push(`${clean}/trae/api/v3/oauth/ExchangeToken`);
    }
    for (const clean of cleanOrigins) {
        urls.push(`${clean}/cloudide/api/v3/trae/oauth/ExchangeToken`);
    }
    return urls;
}
function generatePkcePair() {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}
function generateEcP256KeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return { publicPem: publicKey, privatePem: privateKey };
}
function goQueryEscape(v) {
    return encodeURIComponent(v)
        .replace(/%20/g, '+')
        .replace(/\*/g, '%2A');
}
function applyZCodeInterstitial(region, authorizeUrl) {
    try {
        const u = new URL(authorizeUrl);
        const existingRedirect = u.searchParams.get('redirect') || u.searchParams.get('redirect_uri') || '';
        // Preserve upstream CLI callback URL (e.g. https://zcode.z.ai/api/v1/oauth/cli/callback/bigmodel or /zai)!
        // Overwriting it with zcode://oauth/callback breaks OAuth redirect_uri validation & leaves /oauth/cli/poll pending forever.
        if (existingRedirect && (/\/oauth\/cli\/callback\b/i.test(existingRedirect) || /^https?:\/\//i.test(existingRedirect))) {
            return authorizeUrl;
        }
        const zcodeOrigin = ZCODE_REGIONS[region].zcodeOrigin;
        const interstitial = `${zcodeOrigin}/app/oauth/login?redirect=${encodeURIComponent('zcode://oauth/callback')}&app_version=${getEffectiveZCodeAppVersion()}`;
        const paramName = region === 'cn' ? 'redirect' : 'redirect_uri';
        u.searchParams.set(paramName, interstitial);
        return u.toString();
    }
    catch {
        return authorizeUrl;
    }
}
function extractTraeHostFromGuidance(data) {
    const layers = [
        data,
        data?.Result,
        data?.result,
        data?.data,
        data?.data?.Result,
        data?.data?.result,
    ];
    for (const layer of layers) {
        if (!layer || typeof layer !== 'object')
            continue;
        for (const k of ['LoginHost', 'loginHost', 'LoginURL', 'loginUrl', 'login_url']) {
            const v = layer[k];
            if (typeof v === 'string' && v.trim() && isAllowedTraeLoginHost(v.trim())) {
                return normalizeTraeHost(v.trim());
            }
        }
    }
    return null;
}
function findAuthCodeInObject(obj) {
    if (!obj || typeof obj !== 'object')
        return '';
    const rec = obj;
    for (const k of ['authCode', 'auth_code', 'AuthCode', 'AuthCodeToken', 'code', 'Code']) {
        if (typeof rec[k] === 'string' && String(rec[k]).trim()) {
            return String(rec[k]).trim();
        }
    }
    for (const v of Object.values(rec)) {
        if (v && typeof v === 'object') {
            const nested = findAuthCodeInObject(v);
            if (nested)
                return nested;
        }
    }
    return '';
}
function maskTokenShort(tok) {
    return tok.length <= 10 ? '****' : `${tok.slice(0, 6)}...${tok.slice(-4)}`;
}
function parseWorkBuddyTime(raw) {
    if (raw === null || raw === undefined || raw === '')
        return undefined;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    const s = String(raw).trim();
    if (!s)
        return undefined;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0)
            return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
        return undefined;
    }
    const ms = Date.parse(s);
    return Number.isNaN(ms) || ms <= 0 ? undefined : ms;
}
export class RemoteLoginManager {
    transport;
    accountRepo;
    proxyRepo;
    sessions = new Map();
    browserManager = new RemoteBrowserManager();
    onAccountCreated;
    onAccountRefreshed;
    raccoonCaptchaCache = null;
    phanthyLoginConfigCache = new Map();
    upsertAccountByIdentity(channelId, createPayload) {
        if (channelId !== 'custom-api') {
            const creds = createPayload.credentials || {};
            const incomingUid = String(creds.uid || creds.userId || '').trim();
            const incomingPhone = String(creds.phone || '').trim();
            const incomingExtraKey = (channelId === 'doubao' || channelId === 'doubao-work') ? String(creds.sessionid || '').trim()
                : channelId === 'muse-ai' ? String(creds.vmId || creds.hatchSess || creds.wsUrl || '').trim()
                : channelId === 'aws-quick' ? String(creds.email || creds.actorArn || creds.awsAccountId || '').trim()
                : channelId === 'phanthy-work' ? String(creds.accountUuid || creds.email || creds.refreshToken || '').trim()
                : channelId === 'codex' ? String(creds.chatgptUserId || creds.accountId || creds.email || creds.refreshToken || '').trim()
                : channelId === 'muse' ? String(creds.email || creds.apiKey || creds.accessToken || '').trim()
                : '';
            if (incomingUid || incomingPhone || incomingExtraKey) {
                const existing = this.accountRepo.listByChannel(channelId).find((acc) => {
                    const c = acc.credentials || {};
                    const accUid = String(c.uid || c.userId || '').trim();
                    const accPhone = String(c.phone || '').trim();
                    const accExtraKey = (channelId === 'doubao' || channelId === 'doubao-work') ? String(c.sessionid || '').trim()
                        : channelId === 'muse-ai' ? String(c.vmId || c.hatchSess || c.wsUrl || '').trim()
                        : channelId === 'aws-quick' ? String(c.email || c.actorArn || c.awsAccountId || '').trim()
                        : channelId === 'phanthy-work' ? String(c.accountUuid || c.email || c.refreshToken || '').trim()
                        : channelId === 'codex' ? String(c.chatgptUserId || c.accountId || c.email || c.refreshToken || '').trim()
                        : channelId === 'muse' ? String(c.email || c.apiKey || c.accessToken || '').trim()
                        : '';
                    if (incomingUid && accUid)
                        return incomingUid === accUid;
                    if (!incomingUid && incomingPhone && accPhone)
                        return incomingPhone === accPhone;
                    if (incomingUid && !accUid && incomingPhone && accPhone)
                        return incomingPhone === accPhone;
                    if (incomingExtraKey && accExtraKey && incomingExtraKey === accExtraKey)
                        return true;
                    return false;
                });
                if (existing) {
                    const mergedCreds = { ...existing.credentials };
                    for (const [k, v] of Object.entries(creds)) {
                        if (v !== undefined && v !== null && v !== '') {
                            mergedCreds[k] = v;
                        }
                    }
                    const mergedFp = createPayload.fingerprint
                        ? { ...(existing.fingerprint || {}), ...createPayload.fingerprint }
                        : existing.fingerprint;
                    const isAutoName = (n) => !n ||
                        n.startsWith(`${channelId}-`) ||
                        n.startsWith('小浣熊-') ||
                        n.startsWith('AutoClaw-') ||
                        n.startsWith('Loomy-');
                    const nextName = isAutoName(existing.name) && createPayload.name
                        ? createPayload.name
                        : existing.name;
                    const updated = this.accountRepo.update(channelId, existing.id, {
                        name: nextName,
                        enabled: true,
                        proxyMode: createPayload.proxyMode ?? existing.proxyMode,
                        proxyId: createPayload.proxyId !== undefined ? createPayload.proxyId : existing.proxyId,
                        credentials: mergedCreds,
                        ...(mergedFp ? { fingerprint: mergedFp } : {}),
                        cooldownUntil: null,
                        lastError: null,
                    });
                    if (updated) {
                        this.onAccountRefreshed?.(channelId, updated.id);
                        return updated;
                    }
                }
            }
        }
        return this.accountRepo.create(channelId, createPayload);
    }
    cleanupOrphanBrowserDirs(maxAgeMs = 15 * 60_000) {
        if (process.env.VITEST || process.env.NODE_ENV === 'test')
            return 0;
        let removed = 0;
        try {
            const tmp = os.tmpdir();
            const now = Date.now();
            for (const name of fs.readdirSync(tmp)) {
                if (!name.startsWith('cph-login-'))
                    continue;
                const full = path.join(tmp, name);
                try {
                    const st = fs.statSync(full);
                    if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) {
                        fs.rmSync(full, { recursive: true, force: true });
                        removed++;
                    }
                }
                catch {
                    // ignore locked or concurrent dir
                }
            }
        }
        catch {
            // ignore readdir failure
        }
        return removed;
    }
    constructor(transport, accountRepo, proxyRepo) {
        queueMicrotask(() => { this.cleanupOrphanBrowserDirs(); });
        this.transport = transport;
        this.accountRepo = accountRepo;
        this.proxyRepo = proxyRepo;
    }
    pruneOldSessions() {
        const now = Date.now();
        const cutoff = now - 30 * 60_000;
        for (const [id, s] of this.sessions.entries()) {
            if (s.status === 'pending' && s.expiresAt && now > s.expiresAt) {
                this.stopTimer(s);
                s.status = 'failed';
                s.error = '远程登录已超时，请重新发起';
                s._internal = undefined;
                void this.browserManager.close(id, '登录会话超时自动回收');
            }
            if (s.status !== 'pending' && s.createdAt < cutoff) {
                this.sessions.delete(id);
            }
        }
    }
    resolveProxyStrict(_channelId, proxyMode, proxyId) {
        if (proxyMode === 'direct')
            return null;
        if (!proxyId) {
            throw new Error('已选择代理模式，请先在登录弹窗中指定一个代理节点（禁止裸连）');
        }
        const px = this.proxyRepo.getById(proxyId);
        if (!px) {
            throw new Error(`全局代理池中找不到指定的代理节点 (${proxyId})，已阻断远程登录`);
        }
        return px;
    }
    publicSession(s) {
        const { _internal: _ignored, ...pub } = s;
        const browser = this.browserManager.get(s.loginId);
        const snap = browser && !browser.isClosed ? browser.getSnapshot() : null;
        return {
            ...pub,
            cloudBrowserActive: Boolean(snap),
            cloudBrowserAvailable: this.browserManager.isAvailable(),
            allowGoogleOAuth: snap ? Boolean(snap.allowGoogleOAuth) : Boolean(pub.allowGoogleOAuth),
            googleDiagnostic: snap ? snap.googleDiagnostic : null,
        };
    }
    getStatus(loginId) {
        this.pruneOldSessions();
        const s = this.sessions.get(loginId);
        if (!s)
            return null;
        if (s.status === 'pending' && Date.now() > s.expiresAt) {
            this.stopTimer(s);
            s.status = 'failed';
            s.error = '远程登录已超时，请重新发起';
            s._internal = undefined;
            void this.browserManager.close(loginId, '登录会话超时');
        }
        return this.publicSession(s);
    }
    cancel(loginId) {
        const s = this.sessions.get(loginId);
        if (!s)
            return false;
        this.stopTimer(s);
        if (s.status === 'pending') {
            s.status = 'canceled';
        }
        s._internal = undefined;
        void this.browserManager.close(loginId, '用户已取消登录');
        return true;
    }
    async openCloudBrowser(channelId, loginId, opts = {}) {
        const session = this.sessions.get(loginId);
        if (!session || session.channelId !== channelId) {
            throw new Error('找不到对应的远程登录会话（可能已过期或取消）');
        }
        if (session.status !== 'pending') {
            throw new Error(`当前登录会话状态为 ${session.status}，无法启动云端浏览器`);
        }
        if (!session.authUrl) {
            throw new Error('当前登录方式没有可打开的网页授权链接');
        }
        if (!this.browserManager.isAvailable()) {
            throw new Error('当前服务器未检测到可用的 Chromium 运行环境，无法启动云端隔离浏览器');
        }
        const proxy = this.resolveProxyStrict(channelId, session.proxyMode, session.proxyId);
        const region = channelId === 'workbuddy-intl' ||
            channelId === 'zcode-intl' ||
            channelId === 'qoder-intl' ||
            channelId === 'codex' ||
            channelId === 'aws-quick' ||
            channelId === 'muse' ||
            channelId === 'muse-ai'
            ? 'intl'
            : 'cn';
        let callbackMatcher;
        let onCallbackUrl;
        if (channelId === 'trae') {
            callbackMatcher = isTraeCallbackUrl;
            onCallbackUrl = (caughtUrl) => {
                if (session.status !== 'pending' || session._internal?.submitting)
                    return;
                session.hint = '已自动拦截 Trae 授权回调，正在通过同出口代理完成换证…';
                void this.submitCallback('trae', loginId, caughtUrl).catch((err) => {
                    const msg = String(err?.message || '');
                    if (session._internal?.submitting || session.status !== 'pending' || /正在处理授权回调|已结束|无法重复提交/.test(msg))
                        return;
                    session.status = 'failed';
                    session.error = msg || '自动拦截回调换证失败';
                    this.stopTimer(session);
                    session._internal = undefined;
                    void this.browserManager.close(loginId, '回调换证失败');
                });
            };
        }
        else if (channelId === 'raccoon') {
            callbackMatcher = (u) => /^office-raccoon:\/\/auth\/callback/i.test(u);
            onCallbackUrl = (caughtUrl) => {
                if (session.status !== 'pending')
                    return;
                session.hint = '已自动拦截小浣熊授权回调，正在通过同出口代理完成换证…';
                void this.submitCallback('raccoon', loginId, caughtUrl).catch((err) => {
                    if (session.status === 'pending') {
                        session.status = 'failed';
                        session.error = err?.message || '自动拦截小浣熊回调换证失败';
                    }
                    void this.browserManager.close(loginId, '回调换证失败');
                });
            };
        }
        else if (channelId === 'aws-quick') {
            callbackMatcher = (u) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?(?:\?|$)/i.test(u) && /[?&](?:code|error)=/i.test(u) && /[?&]state=/i.test(u);
            onCallbackUrl = (caughtUrl) => {
                if (session.status !== 'pending' || session._internal?.submitting)
                    return;
                session.hint = '已自动拦截 Amazon Quick OAuth 授权码，正在通过同出口代理完成换证…';
                void this.submitCallback('aws-quick', loginId, caughtUrl).catch((err) => {
                    const msg = String(err?.message || '');
                    if (session._internal?.submitting || session.status !== 'pending' || /正在处理|已结束|无法重复提交/.test(msg))
                        return;
                    session.status = 'failed';
                    session.error = msg || '自动拦截 Amazon Quick 回调换证失败';
                    this.stopTimer(session);
                    session._internal = undefined;
                    void this.browserManager.close(loginId, '回调换证失败');
                });
            };
        }
        else if (channelId === 'phanthy-work') {
            callbackMatcher = (u) => (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/oauth\/(?:callback|code\/success)\b/i.test(u) || /^https:\/\/(?:[a-z0-9-]+\.)?phanthy\.com\/oauth\/code\/success\b/i.test(u)) && /[?&](?:code|error)=/i.test(u);
            onCallbackUrl = (caughtUrl) => {
                if (session.status !== 'pending' || session._internal?.submitting)
                    return;
                session.hint = '已自动拦截 PhanthyWork OAuth 授权码，正在完成 PKCE 换证与 Ed25519 桌面端核验…';
                void this.submitCallback('phanthy-work', loginId, caughtUrl).catch((err) => {
                    const msg = String(err?.message || '');
                    if (session._internal?.submitting || session.status !== 'pending' || /正在处理|已结束|无法重复提交/.test(msg))
                        return;
                    session.status = 'failed';
                    session.error = msg || '自动拦截 PhanthyWork 回调换证失败';
                    this.stopTimer(session);
                    session._internal = undefined;
                    void this.browserManager.close(loginId, '回调换证失败');
                });
            };
        }
        else if (channelId === 'codex') {
            callbackMatcher = (u) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/auth\/callback\b/i.test(u) && /[?&](code|error)=/i.test(u);
            onCallbackUrl = (caughtUrl) => {
                if (session.status !== 'pending' || session._internal?.submitting)
                    return;
                session.hint = '已自动拦截 OpenAI Codex OAuth 回调，正在通过同出口代理换取 Token…';
                void this.submitCallback('codex', loginId, caughtUrl).catch((err) => {
                    const msg = String(err?.message || '');
                    if (session._internal?.submitting || session.status !== 'pending' || /正在处理|已结束|无法重复提交/.test(msg))
                        return;
                    session.status = 'failed';
                    session.error = msg || '自动拦截 Codex 回调换证失败';
                    this.stopTimer(session);
                    session._internal = undefined;
                    void this.browserManager.close(loginId, '回调换证失败');
                });
            };
        }
        const wantGoogleOAuth = Boolean(
            opts?.allowGoogleOAuth ||
            session.allowGoogleOAuth ||
            session._internal?.allowGoogleOAuth ||
            (proxy && proxy.protocol === 'https')
        );
        const browser = await this.browserManager.launch({
            loginId,
            channelId,
            url: session.authUrl,
            proxy,
            region,
            allowGoogleOAuth: wantGoogleOAuth,
            callbackMatcher,
            onCallbackUrl,
        });
        session.cloudBrowserActive = true;
        session.allowGoogleOAuth = browser.getSnapshot().allowGoogleOAuth;
        session.hint =
            session.mode === 'paste_callback'
                ? `云端隔离浏览器已通过 ${session.exitLabel || '所选出口'} 打开授权页，请在下方画面内完成登录（完成后将自动拦截回调并换证，无需手动复制）`
                : `云端隔离浏览器已通过 ${session.exitLabel || '所选出口'} 打开授权页（100% 同 IP + 独立环境），请在下方画面内完成登录，成功后将自动入库…`;
        browser.onClose(() => {
            session.cloudBrowserActive = false;
        });
        return browser;
    }
    setCloudBrowserGoogleOAuth(channelId, loginId, allow) {
        const session = this.sessions.get(loginId);
        if (!session || session.channelId !== channelId) {
            throw new Error('登录任务不存在或已过期');
        }
        session.allowGoogleOAuth = Boolean(allow);
        if (session._internal) {
            session._internal.allowGoogleOAuth = Boolean(allow);
        }
        const browser = this.browserManager.get(loginId);
        if (!browser) {
            return { session: this.publicSession(session), browser: null };
        }
        const snapshot = browser.setAllowGoogleOAuth(Boolean(allow));
        session.allowGoogleOAuth = snapshot.allowGoogleOAuth;
        return { session: this.publicSession(session), browser: snapshot };
    }
    async maybeLaunchCloudBrowser(input, session) {
        const isGoogleSelected = Boolean(
            input?.allowGoogleOAuth ||
            session.allowGoogleOAuth
        );
        if (isGoogleSelected) {
            session.allowGoogleOAuth = true;
            if (session._internal) session._internal.allowGoogleOAuth = true;
        }
        if (!input.useCloudBrowser || !session.authUrl || !this.browserManager.isAvailable())
            return;
        if (isGoogleSelected) {
            const proxy = this.resolveProxyStrict(session.channelId, session.proxyMode, session.proxyId);
            if (!proxy || proxy.protocol !== 'https') {
                session.cloudBrowserActive = false;
                session.hint = session.mode === 'paste_callback'
                    ? `检测到当前节点为明文代理（国内机房明文 SOCKS5/HTTP 连接 accounts.google.com 会在 TLS 握手阶段被中断），已自动为您切换为本机浏览器 Google 授权：1. 点击下方「打开登录页」完成 Google 登录；2. 授权跳转至 http://localhost:... 后复制地址栏完整 URL 粘贴到下方提交，后端将走所选节点自动换证。（配置加密 https:// 代理可直接点击「改用云端同代理浏览器打开」）`
                    : `检测到当前节点为明文代理，已自动为您切换为本机浏览器 Google 授权：点击下方「打开登录页」完成 Google 登录即可，后端正通过所选节点自动轮询入库，无需手动复制粘贴。（配置加密 https:// 代理可直接点击「改用云端同代理浏览器打开」）`;
                return;
            }
        }
        try {
            await this.openCloudBrowser(session.channelId, session.loginId, { allowGoogleOAuth: isGoogleSelected });
        }
        catch (err) {
            session.cloudBrowserActive = false;
            session.hint = `${session.hint}（云端浏览器启动失败：${err?.message || '未知错误'}，您仍可复制链接在本地无痕+同代理浏览器中打开）`;
        }
    }
    stopTimer(s) {
        if (s._internal?.timer) {
            clearInterval(s._internal.timer);
            s._internal.timer = undefined;
        }
        if (s._internal?.callbackServer) {
            try {
                s._internal.callbackServer.close();
            }
            catch {
                // ignore
            }
            s._internal.callbackServer = undefined;
        }
    }
    async handleDirectTokenMode(input, loginId, defaultName, now, expiresAt, proxy = null) {
        const rawToken = (input.accessToken || input.apiKey || input.jwt || input.sessionJson || input.cookieHeader || (input.channelId === 'aws-quick' ? (input.idToken || input.refreshToken) : '') || (['phanthy-work', 'codex'].includes(input.channelId) ? input.refreshToken : '') || '').trim();
        if (!rawToken) {
            throw new Error('请输入有效的访问令牌 / API Key / JWT');
        }
        let credentials = {};
        let maxConcurrency = 2;
        let derivedName = (input.accountName || '').trim() || defaultName;
        if (input.channelId === 'workbuddy-cn' || input.channelId === 'workbuddy-intl') {
            let parsedJson = null;
            if (rawToken.startsWith('{')) {
                try {
                    const obj = JSON.parse(rawToken);
                    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                        parsedJson = obj;
                    }
                }
                catch {
                    // fall back to treating rawToken as an opaque access token
                }
            }
            const cleanTok = stripBearerPrefix(String(parsedJson?.accessToken || parsedJson?.access_token || parsedJson?.token || (!parsedJson ? rawToken : '')));
            if (!cleanTok) {
                throw new Error('WorkBuddy 必须提供有效的 accessToken（或包含 accessToken 的凭证 JSON）');
            }
            const jwtMeta = decodeWorkBuddyJwtMeta(cleanTok);
            const edition = input.channelId === 'workbuddy-intl' ? 'intl' : 'cn';
            const defaultEndpoint = edition === 'intl' ? WB_INTL_ORIGIN : WB_CN_CHAT_ORIGIN;
            const defaultDomain = edition === 'intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com';
            const customDomain = String(input.domain || parsedJson?.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
            const customEnterpriseId = String(input.enterpriseId || parsedJson?.enterpriseId || parsedJson?.enterprise_id || '').trim();
            credentials = {
                accessToken: cleanTok,
                refreshToken: String(input.refreshToken || parsedJson?.refreshToken || parsedJson?.refresh_token || '').trim(),
                uid: String(input.uid || parsedJson?.uid || parsedJson?.userId || jwtMeta.uid || '').trim(),
                endpoint: String(input.endpoint || parsedJson?.endpoint || '').trim() || defaultEndpoint,
                domain: customDomain || defaultDomain,
                ...(customEnterpriseId ? { enterpriseId: customEnterpriseId } : {}),
            };
            const derivedNickname = String(parsedJson?.nickname || jwtMeta.nickname || '').trim();
            if (!input.accountName?.trim() && derivedNickname) {
                derivedName = derivedNickname;
            }
        }
        else if (input.channelId === 'zcode-cn' || input.channelId === 'zcode-intl') {
            const looksJwt = rawToken.split('.').length === 3;
            const jwt = (input.jwt || (looksJwt ? rawToken : '')).trim();
            const apiKey = (input.apiKey || (!looksJwt ? rawToken : '')).trim();
            const userId = jwt ? decodeJwtUserId(jwt) || '' : '';
            const explicitPlan = input.zcodePlan === 'coding-plan' || input.zcodePlan === 'start-plan' ? input.zcodePlan : '';
            credentials = {
                apiKey,
                jwt,
                userId,
                zcodePlan: explicitPlan || (apiKey ? 'coding-plan' : 'start-plan'),
            };
            maxConcurrency = 3;
        }
        else if (input.channelId === 'trae') {
            const cleanTok = rawToken.replace(/^Cloud-IDE-JWT\s+/i, '').trim();
            credentials = {
                accessToken: cleanTok,
                refreshToken: (input.refreshToken || '').trim(),
                uid: (input.uid || '').trim(),
                ...(String(input.machineId || '').trim() ? { machineId: String(input.machineId).trim() } : {}),
                ...(String(input.deviceId || '').trim() ? { deviceId: String(input.deviceId).trim() } : {}),
                authClientId: TRAE_SOLO_CLIENT_ID,
            };
            maxConcurrency = 8;
        }
        else if (input.channelId === 'qoder-cn' || input.channelId === 'qoder-intl') {
            const region = input.channelId === 'qoder-intl' ? 'intl' : 'cn';
            const cfg = getQoderRegionConfig(region);
            const cleanTok = stripQoderBearer(rawToken);
            const rawRefresh = stripQoderBearer(input.refreshToken || '');
            const isPat = isQoderPatToken(cleanTok) || isQoderPatToken(rawRefresh);
            const patTok = stripQoderBearer(input.personalToken || (isQoderPatToken(cleanTok) ? cleanTok : '') || (isQoderPatToken(rawRefresh) ? rawRefresh : ''));
            const safeRefresh = isQoderPatToken(rawRefresh) ? '' : rawRefresh;
            const claims = isQoderPatToken(cleanTok) ? {} : decodeQoderJwt(cleanTok);
            credentials = {
                authKind: isPat && !/^drt-/i.test(safeRefresh) ? 'pat' : 'oauth',
                accessToken: cleanTok,
                refreshToken: safeRefresh,
                ...(patTok ? { personalToken: patTok } : {}),
                endpoint: (input.endpoint || '').trim() || cfg.gatewayBaseUrl,
                openApiBaseUrl: cfg.openApiBaseUrl,
                ...(String(input.email || '').trim() ? { email: String(input.email).trim() } : claims.email ? { email: claims.email } : {}),
                ...(String(input.uid || '').trim() ? { userId: String(input.uid).trim() } : claims.userId ? { userId: claims.userId } : {}),
                ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
            };
            if (!input.accountName?.trim() && (claims.userName || claims.email || claims.userId)) {
                derivedName = claims.userName || claims.email || `${cfg.shortName}-${String(claims.userId).slice(-6)}`;
            }
            maxConcurrency = 3;
        }
        else if (input.channelId === 'raccoon') {
            const cleanTok = stripBearerPrefix(rawToken);
            const claims = decodeRaccoonJwtClaims(cleanTok);
            credentials = {
                accessToken: cleanTok,
                refreshToken: stripBearerPrefix(input.refreshToken || ''),
                ...(String(input.phone || '').trim() ? { phone: String(input.phone).trim() } : {}),
                ...(String(input.endpoint || '').trim() ? { endpoint: String(input.endpoint).trim() } : {}),
                ...(claims.userId ? { userId: claims.userId } : {}),
                ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
            };
            if (!input.accountName?.trim() && claims.displayName) {
                derivedName = claims.displayName;
            }
        }
        else if (input.channelId === 'doubao' || input.channelId === 'doubao-work') {
            const isWork = input.channelId === 'doubao-work';
            const rawCookieInput = String(input.cookieHeader || '').trim();
            const isJsonCookie = rawCookieInput.startsWith('{') || rawCookieInput.startsWith('[');
            const parsed = parseDoubaoSessionInput({
                sessionJson: input.sessionJson || (isJsonCookie ? rawCookieInput : (rawToken.startsWith('{') || rawToken.startsWith('[') ? rawToken : '')),
                cookieHeader: !isJsonCookie ? (rawCookieInput || (!input.sessionJson && !rawToken.startsWith('{') && !rawToken.startsWith('[') ? rawToken : '')) : '',
                deviceId: input.deviceId || '',
            }, { defaultProfile: isWork ? 'desktop' : 'web' });
            if (!parsed.hasSession) {
                throw new Error('豆包凭据缺少有效的 sessionid Cookie，请完整复制包含 sessionid=... 的 Cookie 或使用云端官方页面登录');
            }
            credentials = parsed.credentials;
            maxConcurrency = isWork ? 1 : 2;
        }
        else if (input.channelId === 'codex') {
            const codexRawIsJson = rawToken.startsWith('{');
            const parsed = buildCodexTokenCredentials({
                sessionJson: input.sessionJson || input.credentialsJson || input.authJson || (codexRawIsJson ? rawToken : ''),
                accessToken: codexRawIsJson ? '' : (input.accessToken || (!input.refreshToken ? rawToken : '')),
                refreshToken: input.refreshToken || '',
                idToken: input.idToken || input.jwt || '',
                accountId: input.accountId || input.chatgptAccountId || input.projectId || input.uid || '',
                email: input.email || '',
                endpoint: sanitizeForeignBaseUrl(input.endpoint || input.baseUrl, 'codex'),
            });
            if (!parsed.credentials.accessToken && !parsed.credentials.refreshToken) {
                throw new Error('Codex 必须提供 auth.json 内容、access_token 或 refresh_token');
            }
            credentials = { lastRefresh: Date.now(), ...parsed.credentials };
            if (!input.accountName?.trim()) {
                const tail = String(credentials.email || credentials.accountId || credentials.chatgptUserId || '').slice(-8);
                derivedName = 'Codex-' + (tail || Date.now().toString().slice(-4));
            }
            maxConcurrency = 2;
        }
        else if (input.channelId === 'aws-quick') {
            const parsed = buildAwsQuickTokenCredentials({
                sessionJson: input.sessionJson || (rawToken.startsWith('{') ? rawToken : ''),
                refreshToken: input.refreshToken,
                accessToken: input.accessToken,
                idToken: input.idToken || input.jwt,
                quickProvider: input.quickProvider,
                region: input.region,
                tenantUrl: sanitizeForeignBaseUrl(input.tenantUrl || input.endpoint || input.baseUrl, 'aws-quick'),
                clientId: input.clientId,
                clientSecret: input.clientSecret,
                email: input.email,
            });
            credentials = parsed.credentials;
            if (!input.accountName?.trim() && parsed.email) {
                derivedName = parsed.email;
            }
            maxConcurrency = 2;
        }
        else if (input.channelId === 'phanthy-work') {
            const parsed = parsePhanthyWorkSessionInput({
                sessionJson: input.sessionJson || (rawToken.startsWith('{') ? rawToken : ''),
                accessToken: input.accessToken || (!rawToken.startsWith('{') && !input.refreshToken ? rawToken : ''),
                refreshToken: input.refreshToken || '',
                upstreamProtocol: input.upstreamProtocol || 'auto',
                baseUrl: resolvePhanthyBaseUrl({ baseUrl: sanitizeForeignBaseUrl(input.baseUrl || input.endpoint || '', 'phanthy-work') }),
            });
            if (!parsed.hasToken) {
                throw new Error('PhanthyWork 必须提供 credentials.json 内容，或有效的 accessToken / refreshToken');
            }
            credentials = parsed.credentials;
            if (!input.accountName?.trim() && (parsed.displayName || parsed.email)) {
                derivedName = parsed.displayName || parsed.email;
            }
            maxConcurrency = 3;
        }
        else if (input.channelId === 'muse') {
            const parsed = parseMuseAuthInput({
                sessionJson: input.sessionJson || (rawToken.startsWith('{') ? rawToken : ''),
                apiKey: input.apiKey || (rawToken.startsWith('LLM|') ? rawToken : ''),
                accessToken: input.accessToken || (rawToken.startsWith('dca:') ? rawToken : ''),
                baseUrl: sanitizeForeignBaseUrl(input.baseUrl || input.endpoint || '', 'muse'),
            });
            if (!parsed.hasCredential) {
                throw new Error('Meta Muse Code 必须提供 LLM| Key、dca: Token 或 ~/.config/muse/auth.json');
            }
            credentials = parsed.credentials;
            if (credentials.accessToken && !credentials.apiKey) {
                try {
                    const doReq = (opts) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, opts);
                    const minted = await mintMuseApiKey(doReq, credentials.accessToken);
                    credentials = { ...credentials, apiKey: minted.apiKey, baseUrl: minted.baseUrl, ...(minted.email ? { email: minted.email } : {}), ...(minted.tierName ? { tierName: minted.tierName } : {}), refreshedAt: Date.now() };
                } catch {}
            }
            if (!input.accountName?.trim() && derivedName === defaultName && (credentials.email || credentials.uid)) {
                derivedName = credentials.email ? `Muse-${credentials.email}` : `Muse-${credentials.uid}`;
            }
            maxConcurrency = 8;
        }
        else if (input.channelId === 'muse-ai') {
            const parsed = parseMuseAiAuthInput({
                sessionJson: input.sessionJson || rawToken,
                cookieHeader: input.cookieHeader || '',
                accessToken: input.accessToken || '',
                baseUrl: input.baseUrl || '',
            });
            if (!parsed.hasCredential) {
                throw new Error('Muse.ai 必须提供包含 hatch_sess= 的 Cookie / Cookie JSON / cURL 或 wss:// 链接');
            }
            credentials = { ...parsed.credentials };
            if ((credentials.cookieHeader || credentials.hatchSess) && typeof this.transport?.requestWithExplicitProxy === 'function') {
                const isTestDefaultOrigin = (process.env.NODE_ENV === 'test' || process.env.VITEST) && (!credentials.baseUrl || credentials.baseUrl === MUSE_AI_ORIGIN);
                if (!isTestDefaultOrigin) {
                    try {
                        const proxyTransport = {
                            requestJson: (_acc, opts) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, opts),
                        };
                        const info = await renewMuseAiSessionHttp(proxyTransport, null, credentials, { wakeVm: false });
                        credentials = {
                            ...credentials,
                            ...(info.cookieHeader ? { cookieHeader: info.cookieHeader } : {}),
                            ...(info.hatchSess ? { hatchSess: info.hatchSess } : {}),
                            ...(info.vmId ? { vmId: info.vmId } : {}),
                            ...(info.cookieHeader?.includes('__Host-hatch_one_tap=') ? { hasOneTap: true } : {}),
                            refreshedAt: Date.now(),
                        };
                    } catch (probeErr) {
                        if (probeErr?.name === 'EgressProxyUnreachableError' || probeErr?.name === 'EgressProxyMissingError') {
                            throw probeErr;
                        }
                        if (probeErr?.status === 401 || probeErr?.status === 403 || probeErr?.code === 'MUSE_AUTH_EXPIRED') {
                            throw new Error(probeErr?.message || 'Muse.ai Cookie 已失效或未登录 (HTTP 401)，请重新登录 muse.ai 并复制有效 Cookie');
                        }
                    }
                }
            }
            if (!input.accountName?.trim() && derivedName === defaultName) {
                const suffix = String(credentials.vmId || credentials.hatchSess || 'web').slice(-6);
                derivedName = `Muse.ai-${suffix}`;
            }
            maxConcurrency = 2;
        }
        else if (input.channelId === 'custom-api') {
            const baseUrl = String(input.baseUrl || input.endpoint || '').trim();
            if (!baseUrl) {
                throw new Error('自定义 API 渠道必须填写上游 Base URL');
            }
            credentials = {
                baseUrl,
                apiKey: rawToken,
                ...(input.upstreamProtocol ? { upstreamProtocol: String(input.upstreamProtocol).trim() } : {}),
                ...(input.customHeaders ? { customHeaders: String(input.customHeaders) } : {}),
                ...(input.supportedModels ? { supportedModels: String(input.supportedModels) } : {}),
            };
            maxConcurrency = 5;
        }
        else {
            throw new Error(`渠道 ${input.channelId} 不支持手动令牌直录`);
        }
        const account = this.upsertAccountByIdentity(input.channelId, {
            name: derivedName,
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            maxConcurrency,
            credentials,
        });
        const session = {
            loginId,
            channelId: input.channelId,
            mode: 'token',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: account.name,
            status: 'completed',
            state: loginId,
            hint: '令牌凭证已绑定所选代理直接入库',
            accountId: account.id,
            createdAt: now,
            expiresAt,
        };
        this.sessions.set(loginId, session);
        this.onAccountCreated?.(input.channelId, account.id);
        return { ...this.publicSession(session), account };
    }
    async start(input) {
        this.pruneOldSessions();
        const proxy = this.resolveProxyStrict(input.channelId, input.proxyMode, input.proxyId);
        const exitLabel = formatExitLabel(input.proxyMode, proxy);
        const loginId = `login-${input.channelId}-${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const expiresAt = now + 10 * 60_000;
        const defaultName = (input.accountName || '').trim() || `${input.channelId}-${crypto.randomBytes(3).toString('hex')}`;
        // 0. Honor mode === 'token' (Qoder PAT pt- exchange + CodeArts Session JSON/AKSK + direct token ingest)
        if ((input.channelId === 'qoder-cn' || input.channelId === 'qoder-intl') && input.mode === 'token') {
            return this.handleQoderTokenMode(input, loginId, defaultName, now, expiresAt, proxy);
        }
        if (input.mode === 'token' && input.channelId !== 'modelscope-cn') {
            return this.handleDirectTokenMode(input, loginId, defaultName, now, expiresAt, proxy);
        }
        // 1. WorkBuddy CN / Intl: Cloud OAuth State Polling (CN hits copilot.tencent.com + platform=workbuddy!)
        if (input.channelId === 'workbuddy-cn' || input.channelId === 'workbuddy-intl') {
            const edition = input.channelId === 'workbuddy-intl' ? 'intl' : 'cn';
            const endpoint = edition === 'intl' ? WB_INTL_ORIGIN : WB_CN_CHAT_ORIGIN;
            const domain = edition === 'intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com';
            const platform = edition === 'intl' ? 'workbuddy-ai' : 'workbuddy';
            const initRes = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
                method: 'POST',
                url: `${endpoint}/v2/plugin/auth/state?platform=${platform}`,
                headers: buildWorkBuddyLoginHeaders(input.channelId, domain),
                body: {},
                timeoutMs: 30_000,
            });
            const data = initRes.data?.data ?? initRes.data ?? {};
            const state = String(data.state || data.authState || '');
            const rawWbAuthUrl = String(data.authUrl || data.auth_url || '');
            if (!state || !rawWbAuthUrl) {
                throw new Error(`WorkBuddy 发起远程登录失败 (HTTP ${initRes.status}): ${initRes.rawText.slice(0, 160)}`);
            }
            const authUrl = appendInviteQueryParam(rawWbAuthUrl, 'inviteCode', input.inviteCode);
            const session = {
                loginId,
                channelId: input.channelId,
                mode: 'poll',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: defaultName,
                status: 'pending',
                authUrl,
                state,
                exitLabel,
                hint: edition === 'intl' ? '请优先在云端隔离浏览器完成登录（国际版首次加载官方 OneID 脚本约 4MB，空白等待 10-20 秒属正常现象），服务器正通过所选代理轮询取证…' : '请优先在云端同代理隔离浏览器中完成登录（若使用本地浏览器，请开启无痕模式并挂同一代理），服务器正通过所选代理轮询取证…',
                createdAt: now,
                expiresAt,
                _internal: { endpoint },
            };
            this.sessions.set(loginId, session);
            this.startWorkBuddyPolling(session, proxy);
            await this.maybeLaunchCloudBrowser(input, session);
            return this.publicSession(session);
        }
        // 2. ZCode CN / Intl: Cloud CLI OAuth Polling on https://zcode.z.ai
        if (input.channelId === 'zcode-cn' || input.channelId === 'zcode-intl') {
            const region = input.channelId === 'zcode-cn' ? 'cn' : 'intl';
            const cfg = ZCODE_REGIONS[region];
            const pollToken = crypto.randomBytes(32).toString('hex');
            const initRes = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
                method: 'POST',
                url: `${cfg.zcodeOrigin}/api/v1/oauth/cli/init`,
                headers: {
                    Authorization: `Bearer ${pollToken}`,
                    'Content-Type': 'application/json',
                    'User-Agent': `ZCode/${getEffectiveZCodeAppVersion()}`,
                    'HTTP-Referer': cfg.zcodeOrigin,
                },
                body: { provider: cfg.upstreamProvider },
                timeoutMs: 15_000,
            });
            const data = initRes.data?.data ?? {};
            const flowId = String(data.flow_id || '');
            const rawAuthUrl = String(data.authorize_url || '');
            if (!flowId || !rawAuthUrl) {
                throw new Error(`ZCode ${cfg.label}发起远程登录失败 (HTTP ${initRes.status}): ${initRes.rawText.slice(0, 160)}`);
            }
            const authUrl = appendInviteQueryParam(applyZCodeInterstitial(region, rawAuthUrl), 'invite_code', input.inviteCode);
            const effectivePollToken = String(data.poll_token || pollToken).trim() || pollToken;
            const pollSec = Math.max(1, Number(data.poll_interval_sec || 3));
            const session = {
                loginId,
                channelId: input.channelId,
                mode: 'poll',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: defaultName,
                status: 'pending',
                authUrl,
                state: flowId,
                exitLabel,
                hint: region === 'cn' ? '请优先在云端同代理隔离浏览器完成授权（微信扫码需约 6-8 秒加载二维码，上游会话约 5 分钟有效），服务器正通过所选代理轮询换取 coding_key + JWT…' : '请优先在云端同代理隔离浏览器完成授权（上游授权会话约 5 分钟有效，Google 登录如遇明文 SOCKS5 断流可切外部链接或 HTTPS 代理），服务器正通过所选代理轮询换取 coding_key + JWT…',
                createdAt: now,
                expiresAt,
                _internal: { pollToken: effectivePollToken, flowId },
            };
            this.sessions.set(loginId, session);
            this.startZCodePolling(session, region, pollSec * 1000, proxy);
            await this.maybeLaunchCloudBrowser(input, session);
            return this.publicSession(session);
        }
        // 3. Trae: Real loopback callback server + Exact 22-param PKCE Authorization URL + www.trae.cn fallback + EC P-256
        if (input.channelId === 'trae') {
            const pkce = generatePkcePair();
            const keyPair = generateEcP256KeyPair();
            const deviceId = randomDigits(16);
            const machineId = crypto.randomUUID();
            const deviceName = randomDesktopDeviceName();
            const deviceModel = randomDesktopModel();
            let loginHost = 'https://www.trae.cn';
            for (const origin of TRAE_CN_DEFAULT_ORIGINS) {
                try {
                    const guidanceRes = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
                        method: 'POST',
                        url: `${origin}/cloudide/api/v3/trae/GetLoginGuidance`,
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'User-Agent': TRAE_CLIENT_UA,
                        },
                        body: { loginTraceID: '', login_trace_id: '' },
                        timeoutMs: 8_000,
                    });
                    const resolved = extractTraeHostFromGuidance(guidanceRes.data);
                    if (resolved) {
                        loginHost = resolved.replace(/^https:\/\/api\./i, 'https://www.');
                        break;
                    }
                }
                catch (err) {
                    if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                        throw err;
                    }
                }
            }
            let callbackServer = null;
            let virtualPort = 32000 + crypto.randomInt(0, 28000);
            try {
                const bound = await this.listenLoopbackCallback((req, res) => {
                    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${virtualPort}`);
                    const cors = {
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
                    };
                    if (req.method === 'OPTIONS') {
                        res.writeHead(204, cors).end();
                        return;
                    }
                    if (!reqUrl.pathname.startsWith('/authorize')) {
                        res.writeHead(404, cors).end('Not found');
                        return;
                    }
                    const fullUrl = reqUrl.toString();
                    const errMsg = reqUrl.searchParams.get('errorMsg') || reqUrl.searchParams.get('error') || '';
                    const isErr = Boolean(errMsg || reqUrl.searchParams.get('error_code') || reqUrl.searchParams.get('errorCode') || reqUrl.searchParams.get('isRedirect') === 'false');
                    const doneUrl = isErr
                        ? `${loginHost}/authorization?redirect=1&error_code=1&error_msg=${encodeURIComponent(errMsg || '授权失败')}`
                        : `${loginHost}/authorization?redirect=1`;
                    res.writeHead(302, { ...cors, Location: doneUrl }).end();
                    const curPre = this.sessions.get(loginId);
                    if (!curPre || curPre.status !== 'pending' || curPre._internal?.submitting)
                        return;
                    curPre.hint = '已收到 Trae 本地回环回调，正在通过同出口代理完成换证…';
                    void this.submitCallback('trae', loginId, fullUrl).catch((err) => {
                        const cur = this.sessions.get(loginId);
                        const msg = String(err?.message || '');
                        if (!cur || cur.status !== 'pending' || cur._internal?.submitting || /正在处理授权回调|已结束|无法重复提交/.test(msg))
                            return;
                        cur.status = 'failed';
                        cur.error = msg || 'Trae 回调换证失败';
                        this.stopTimer(cur);
                        cur._internal = undefined;
                        void this.browserManager.close(loginId, '回调换证失败');
                    });
                });
                callbackServer = bound.server;
                virtualPort = bound.port;
            }
            catch {
                callbackServer = null;
            }
            const callbackUrl = `http://127.0.0.1:${virtualPort}/authorize`;
            const loginTraceId = crypto.randomUUID();
            const qsParts = [
                'login_version=1',
                'auth_from=solo',
                'login_channel=native_ide',
                `plugin_version=${goQueryEscape(TRAE_PLUGIN_VERSION)}`,
                'auth_type=local',
                `client_id=${TRAE_SOLO_CLIENT_ID}`,
                'redirect=0',
                `login_trace_id=${goQueryEscape(loginTraceId)}`,
                `auth_callback_url=${callbackUrl}`, // MUST stay unencoded for official frontend regex
                `machine_id=${goQueryEscape(machineId)}`,
                `device_id=${goQueryEscape(deviceId)}`,
                `x_device_id=${goQueryEscape(deviceId)}`,
                `x_machine_id=${goQueryEscape(machineId)}`,
                `x_device_brand=${goQueryEscape(deviceModel || TRAE_DEVICE_BRAND)}`,
                `x_device_type=${goQueryEscape('windows')}`,
                `x_os_version=${goQueryEscape(TRAE_OS_VERSION)}`,
                `x_env=${goQueryEscape('prod')}`,
                `x_app_version=${goQueryEscape(getTraeIdeVersion())}`,
                `x_app_type=${goQueryEscape('trae')}`,
                `code_challenge=${goQueryEscape(pkce.challenge)}`,
                'code_challenge_method=S256',
                'hide_saas_login=true',
                ...(extractInviteCodeInput(input.inviteCode) ? [`invite_code=${goQueryEscape(extractInviteCodeInput(input.inviteCode))}`] : []),
            ];
            const authUrl = `${loginHost}/authorization?${qsParts.join('&')}`;
            const session = {
                loginId,
                channelId: 'trae',
                mode: 'paste_callback',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: defaultName,
                status: 'pending',
                authUrl,
                state: loginTraceId,
                exitLabel,
                hint: '在云端隔离浏览器完成手机号/扫码登录并点击授权，本地回环服务会自动接管回调并换证入库；若使用本地浏览器，跳转 127.0.0.1 后粘贴地址栏完整网址即可。',
                createdAt: now,
                expiresAt: now + 15 * 60_000,
                _internal: {
                    codeVerifier: pkce.verifier,
                    deviceId,
                    machineId,
                    deviceName,
                    deviceModel,
                    devicePublicKey: keyPair.publicPem,
                    devicePrivateKey: keyPair.privatePem,
                    loginHost,
                    callbackUrl,
                    callbackServer,
                },
            };
            this.sessions.set(loginId, session);
            await this.maybeLaunchCloudBrowser(input, session);
            return this.publicSession(session);
        }
        // 4. Raccoon: Phone+Password AES-128-CFB Direct Login OR OAuth Callback Paste (fake SMS code removed)
        if (input.channelId === 'raccoon') {
            if (input.mode === 'sms') {
                throw new Error('小浣熊短信验证码登录请使用 /api/channels/raccoon/login/sms/send 与 /verify 流程');
            }
            if (input.mode === 'phone') {
                const nationCode = normalizeRaccoonNationCode(input.nationCode || '86');
                const phone = normalizeRaccoonPhone(input.phone || '', nationCode);
                const password = String(input.password ?? '').trim();
                if (!password) {
                    throw new Error('请输入小浣熊手机号与密码');
                }
                const encryptedPhone = encryptRaccoonPhone(phone);
                const encryptedPassword = encryptRaccoonPhone(password);
                const deviceId = crypto.randomUUID();
                const rcPhoneInv = extractInviteCodeInput(input.inviteCode);
                const loginRes = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
                    method: 'POST',
                    url: `${RACCOON_ORIGIN}/api/web/auth/v1/login_with_password`,
                    headers: buildRaccoonAuthHeaders(),
                    body: {
                        nation_code: nationCode,
                        phone: encryptedPhone,
                        password: encryptedPassword,
                        ...(rcPhoneInv ? { inviter_user_id: rcPhoneInv } : {}),
                    },
                    timeoutMs: 20_000,
                });
                const bizCode = Number(loginRes.data?.code ?? (loginRes.status >= 200 && loginRes.status < 300 ? 0 : loginRes.status));
                const d = loginRes.data?.data ?? {};
                const accessToken = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
                if (loginRes.status < 200 || loginRes.status >= 300 || bizCode !== 0 || !accessToken) {
                    if (bizCode === 200004) {
                        throw new Error('小浣熊手机号或密码错误（若账号未设置过密码，请切换为「手机号 + 短信验证码直登」）');
                    }
                    throw new Error(`小浣熊直登失败 (HTTP ${loginRes.status}, code=${bizCode}): ${loginRes.data?.details || loginRes.data?.msg || loginRes.data?.message || loginRes.rawText.slice(0, 160)}`);
                }
                const claims = decodeRaccoonJwtClaims(accessToken);
                const account = this.upsertAccountByIdentity('raccoon', {
                    name: (input.accountName || '').trim() || claims.displayName || `小浣熊-${phone.slice(-4)}`,
                    proxyMode: input.proxyMode,
                    proxyId: input.proxyId,
                    credentials: {
                        accessToken,
                        refreshToken: stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')),
                        phone,
                        userId: String(d.user_id || d.userId || claims.userId || ''),
                        ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
                    },
                    fingerprint: { deviceId },
                });
                const session = {
                    loginId,
                    channelId: 'raccoon',
                    mode: 'phone',
                    proxyMode: input.proxyMode,
                    proxyId: input.proxyId,
                    accountName: account.name,
                    status: 'completed',
                    state: loginId,
                    exitLabel,
                    hint: '手机号 AES-128-CFB 走代理直登成功',
                    accountId: account.id,
                    createdAt: now,
                    expiresAt,
                };
                this.sessions.set(loginId, session);
                this.onAccountCreated?.('raccoon', account.id);
                return { ...this.publicSession(session), account };
            }
            const state = crypto.randomUUID();
            // Official desktop login URL: https://xiaohuanxiong.com/authorize?login_source=desktop&appname=办公小浣熊客户端
            const u = new URL('/authorize', RACCOON_ORIGIN);
            u.searchParams.set('login_source', 'desktop');
            u.searchParams.set('appname', '办公小浣熊客户端');
            const rcInv = extractInviteCodeInput(input.inviteCode);
            if (rcInv) u.searchParams.set('inviter_user_id', rcInv);
            const session = {
                loginId,
                channelId: 'raccoon',
                mode: 'paste_callback',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: defaultName,
                status: 'pending',
                authUrl: u.toString(),
                state,
                exitLabel,
                hint: '在云端隔离浏览器中登录可自动拦截 office-raccoon:// 回调换证；若使用本地浏览器，请复制回调链接粘贴到下方输入框。',
                createdAt: now,
                expiresAt,
            };
            this.sessions.set(loginId, session);
            await this.maybeLaunchCloudBrowser(input, session);
            return this.publicSession(session);
        }
        // 5. ModelScope CN: Cloud Browser login OR Batch multi-line ms- Token Probe
        if (input.channelId === 'modelscope-cn') {
            if (input.mode === 'browser') {
                return this.startModelScopeBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
            }
            const region = 'cn';
            const site = MODELSCOPE_SITES[region];
            const rawTokens = (input.accessToken || '')
                .split(/[\r\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean);
            const uniqueTokens = Array.from(new Set(rawTokens));
            if (uniqueTokens.length === 0) {
                throw new Error(`请输入至少一条 ${site.name} 的 ms- 令牌`);
            }
            const batchReport = [];
            const accounts = [];
            for (let idx = 0; idx < uniqueTokens.length; idx++) {
                const token = uniqueTokens[idx];
                const masked = maskTokenShort(token);
                let tokenProxyMode = input.proxyMode;
                let tokenProxyId = input.proxyId;
                let tokenProxy = proxy;
                if (input.autoProxyRotate) {
                    const rr = this.proxyRepo.pickNextRoundRobinProxy({ channelId: input.channelId, region, advance: true });
                    if (rr?.capReached) {
                        batchReport.push({
                            tokenMasked: masked,
                            ok: false,
                            error: `当前反代所有可用代理均已达单 IP 账号上限（每 IP 最多 ${rr.maxAccountsPerProxy} 个）`,
                        });
                        continue;
                    }
                    if (rr?.proxy) {
                        tokenProxyMode = 'bound';
                        tokenProxyId = rr.proxy.id;
                        tokenProxy = rr.proxy;
                    }
                    else {
                        tokenProxyMode = 'direct';
                        tokenProxyId = null;
                        tokenProxy = null;
                    }
                }
                else if (tokenProxyMode === 'bound' && tokenProxyId && idx > 0) {
                    const cap = this.proxyRepo.checkProxyChannelCapacity(tokenProxyId, input.channelId);
                    if (!cap.ok) {
                        batchReport.push({
                            tokenMasked: masked,
                            ok: false,
                            error: `所选代理在当前反代已达单 IP 账号上限 (${cap.currentCount}/${cap.limit})`,
                        });
                        continue;
                    }
                }
                try {
                    const cookieHeaders = {
                        Accept: 'application/json',
                        'User-Agent': getModelScopeWebUa(),
                        'Accept-Language': region === 'cn' ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
                        Cookie: `m_session_id=${token}`,
                        Origin: site.webOrigin,
                        Referer: `${site.webOrigin}/`,
                    };
                    const probeRes = await this.transport.requestWithExplicitProxy(tokenProxyMode, tokenProxy, {
                        method: 'GET',
                        url: `${site.webOrigin}/api/v1/users/login/info`,
                        headers: cookieHeaders,
                        timeoutMs: 20_000,
                    });
                    let havanaId = '';
                    let displayName = '';
                    let authType = 'session';
                    let moli = null;
                    const sessionOk = probeRes.status >= 200 && probeRes.status < 300 && !isModelScopeEnvelopeFailed(probeRes.data);
                    if (sessionOk) {
                        const extracted = extractModelScopeIdentity(probeRes.data);
                        havanaId = extracted.havanaId;
                        displayName = extracted.displayName;
                    }
                    if (sessionOk && havanaId) {
                        // Best-effort Magicubes balance read (only available for web m_session_id cookie)
                        try {
                            const bRes = await this.transport.requestWithExplicitProxy(tokenProxyMode, tokenProxy, {
                                method: 'GET',
                                url: `${site.webOrigin}/openapi/v1/magicubes/balance`,
                                headers: cookieHeaders,
                                timeoutMs: 12_000,
                            });
                            const bd = bRes.data?.Data ?? bRes.data?.data ?? {};
                            if (bd.available_balance != null && Number.isFinite(Number(bd.available_balance))) {
                                moli = Number(bd.available_balance);
                            }
                        }
                        catch {
                            // best effort
                        }
                    }
                    else {
                        // Fallback: verify as ModelScope SDK API Access Token (ms-...) via /v1/chat/completions auth gate
                        const sdkProbe = await probeModelScopeSdkToken((req) => this.transport.requestWithExplicitProxy(tokenProxyMode, tokenProxy, req), site, token);
                        if (!sdkProbe.ok) {
                            const cookieErr = `Cookie 校验 HTTP ${probeRes.status}: ${probeRes.data?.Message || probeRes.data?.message || '拒绝访问'}`;
                            const sdkErr = `SDK 令牌校验 HTTP ${sdkProbe.status}: ${sdkProbe.message}`;
                            throw new Error(`${site.badge} 校验失败 (${cookieErr}；${sdkErr})`);
                        }
                        authType = 'api-token';
                        const tokHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
                        havanaId = `sdk-${tokHash}`;
                        displayName = `${site.shortName}-SDK-${tokHash.slice(-6)}`;
                    }
                    const targetId = `${input.channelId}-${havanaId}`;
                    const existingAcc = this.accountRepo.getById(input.channelId, targetId);
                    const baseCustomName = (input.accountName || '').trim();
                    const finalName = baseCustomName && uniqueTokens.length === 1
                        ? baseCustomName
                        : baseCustomName
                            ? `${baseCustomName}-${idx + 1}`
                            : displayName || `${site.shortName}-${havanaId.slice(-6)}`;
                    const account = existingAcc
                        ? this.accountRepo.update(input.channelId, existingAcc.id, {
                            name: baseCustomName ? finalName : displayName || existingAcc.name,
                            proxyMode: tokenProxyMode,
                            proxyId: tokenProxyId,
                            remainCredits: moli !== null ? moli : existingAcc.remainCredits,
                            cooldownUntil: null,
                            lastError: null,
                            credentials: { ...existingAcc.credentials, accessToken: token, userId: havanaId, authType },
                        })
                        : this.accountRepo.create(input.channelId, {
                            id: targetId,
                            name: finalName,
                            proxyMode: tokenProxyMode,
                            proxyId: tokenProxyId,
                            remainCredits: moli,
                            credentials: { accessToken: token, userId: havanaId, authType },
                        });
                    accounts.push(account);
                    batchReport.push({
                        tokenMasked: masked,
                        ok: true,
                        authType,
                        accountId: account.id,
                        accountName: account.name,
                        proxyId: tokenProxyId,
                        proxyLabel: tokenProxy?.label || (tokenProxyMode === 'bound' ? tokenProxyId : '直连'),
                    });
                }
                catch (err) {
                    if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                        throw err;
                    }
                    batchReport.push({
                        tokenMasked: masked,
                        ok: false,
                        error: err?.message || String(err),
                    });
                }
            }
            if (accounts.length === 0) {
                const firstErr = batchReport[0]?.error || '探活失败';
                throw new Error(`ms- 令牌探活全部失败 (${batchReport.length} 条): ${firstErr}`);
            }
            const okCount = accounts.length;
            const failCount = batchReport.length - okCount;
            const session = {
                loginId,
                channelId: input.channelId,
                mode: 'token',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: accounts[0].name,
                status: 'completed',
                state: loginId,
                hint: uniqueTokens.length > 1
                    ? `批量探活完成：成功 ${okCount} 条${failCount > 0 ? `，失败 ${failCount} 条` : ''}（已自动识别 SDK 令牌 / Cookie 并去重）`
                    : batchReport[0]?.authType === 'api-token'
                        ? 'ModelScope SDK 推理令牌已走所选代理验证入库（注：魔粒签到与余额查询仅支持网页 Cookie m_session_id）'
                        : 'm_session_id Cookie 已走所选代理探活入库',
                accountId: accounts[0].id,
                batchReport,
                createdAt: now,
                expiresAt,
            };
            this.sessions.set(loginId, session);
            for (const acc of accounts) {
                this.onAccountCreated?.(input.channelId, acc.id);
            }
            return { ...this.publicSession(session), account: accounts[0], accounts };
        }
        // 7. Qoder CN / Intl: PKCE S256 Web OAuth Device Polling + Cloud Browser
        if (input.channelId === 'qoder-cn' || input.channelId === 'qoder-intl') {
            const region = input.channelId === 'qoder-intl' ? 'intl' : 'cn';
            const cfg = getQoderRegionConfig(region);
            const pkce = createQoderPkcePair();
            const nonce = crypto.randomUUID();
            const authUrl = appendInviteQueryParam(buildQoderAuthUrl(region, pkce.challenge, nonce), 'referral_code', input.inviteCode);
            const session = {
                loginId,
                channelId: input.channelId,
                mode: 'poll',
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                accountName: defaultName,
                status: 'pending',
                authUrl,
                state: nonce,
                exitLabel,
                hint: `请在云端隔离浏览器中登录 ${cfg.name}（若使用本地浏览器，请开启无痕并挂同一代理），后端正通过所选代理轮询换取 AccessToken + RefreshToken…`,
                createdAt: now,
                expiresAt,
                _internal: { region, pkce, nonce },
            };
            this.sessions.set(loginId, session);
            this.startQoderPolling(session, region, proxy);
            await this.maybeLaunchCloudBrowser(input, session);
            return this.publicSession(session);
        }
        if (input.channelId === 'doubao' || input.channelId === 'doubao-work') {
            if (input.mode === 'qr') {
                return this.startDoubaoQrLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
            }
            return this.startDoubaoBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        if (input.channelId === 'aws-quick') {
            return this.startAwsQuickOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        if (input.channelId === 'phanthy-work') {
            if (input.mode === 'sms') {
                throw new Error('PhanthyWork 短信验证码登录请使用 /api/channels/phanthy-work/login/sms/send 与 /verify 流程');
            }
            return this.startPhanthyWorkOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        if (input.channelId === 'muse-ai') {
            return this.startMuseAiBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        if (input.channelId === 'codex') {
            return this.startCodexOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        if (input.channelId === 'muse') {
            return this.startMagpieDeviceLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy);
        }
        throw new Error(`不支持远程登录的专区: ${input.channelId}`);
    }
    async getRaccoonCaptchaConfig(proxyMode = 'direct', proxyId = null) {
        const effMode = proxyMode === 'bound' || proxyId ? 'bound' : 'direct';
        const proxy = this.resolveProxyStrict('raccoon', effMode, effMode === 'bound' ? proxyId : null);
        const now = Date.now();
        if (this.raccoonCaptchaCache && this.raccoonCaptchaCache.expiresAt > now) {
            return this.raccoonCaptchaCache.value;
        }
        let cfg = { ...RACCOON_CAPTCHA_DEFAULT };
        try {
            const res = await this.transport.requestWithExplicitProxy(effMode, proxy, {
                method: 'GET',
                url: `${RACCOON_ORIGIN}/login`,
                headers: {
                    Accept: 'text/html',
                    'User-Agent': getPhanthyWebLoginUa(),
                    'Accept-Language': 'zh-CN,zh;q=0.9',
                },
                timeoutMs: 6_000,
            });
            const html = res.rawText || '';
            const m = html.match(/\\"captcha\\":\{\\"scene\\":\\"([^"\\]+)\\",\\"prefix\\":\\"([^"\\]+)\\",\\"region\\":\\"([^"\\]+)\\"\}/) ||
                html.match(/"captcha":\{"scene":"([^"]+)","prefix":"([^"]+)","region":"([^"]+)"\}/);
            if (m && m[1] && m[2]) {
                cfg = { enabled: true, sceneId: m[1].trim(), prefix: m[2].trim(), region: (m[3] || 'cn').trim() || 'cn', supplier: 'aliyun' };
            }
        }
        catch {
            // fallback to verified official defaults
        }
        this.raccoonCaptchaCache = { value: cfg, expiresAt: now + 6 * 3600_000 };
        return cfg;
    }
    async sendRaccoonSms(input) {
        this.pruneOldSessions();
        const proxy = this.resolveProxyStrict('raccoon', input.proxyMode, input.proxyId);
        const nationCode = normalizeRaccoonNationCode(input.nationCode);
        const phone = normalizeRaccoonPhone(input.phone, nationCode);
        const captchaParam = String(input.captchaVerifyParam || '').trim();
        if (!captchaParam) {
            const err = new Error('请先在弹出的阿里云滑块中完成人机验证');
            err.captchaFailed = true;
            throw err;
        }
        const deviceId = crypto.randomUUID();
        const res = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
            method: 'POST',
            url: `${RACCOON_ORIGIN}/api/web/auth/v1/send_sms`,
            headers: buildRaccoonAuthHeaders(),
            body: {
                nation_code: nationCode,
                phone: encryptRaccoonPhone(phone),
                captcha_param: captchaParam,
            },
            timeoutMs: 20_000,
        });
        const bizCode = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
        const detail = String(res.data?.details || res.data?.msg || res.data?.message || res.rawText.slice(0, 160));
        const detailLow = detail.toLowerCase();
        const isCaptchaErr = bizCode === 100006 || res.data?.data?.captcha_result === false || detailLow.includes('captcha');
        if (res.status < 200 || res.status >= 300 || bizCode !== 0) {
            if (isCaptchaErr) {
                const err = new Error('人机滑块验证未通过，请在弹窗中重新滑动验证');
                err.captchaFailed = true;
                throw err;
            }
            if (detailLow.includes('nation_code')) {
                throw new Error(`不支持的国际区号: +${nationCode}`);
            }
            if (res.status === 429 || detailLow.includes('limit') || detailLow.includes('frequent')) {
                throw new Error(`短信发送过于频繁，请稍后再试 (${detail})`);
            }
            throw new Error(`发送小浣熊短信验证码失败 (HTTP ${res.status}, code=${bizCode}): ${detail}`);
        }
        const loginId = `login-raccoon-${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const exitLabel = formatExitLabel(input.proxyMode, proxy);
        const phoneMasked = maskRaccoonPhone(phone);
        const session = {
            loginId,
            channelId: 'raccoon',
            mode: 'sms',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: (input.accountName || '').trim() || `小浣熊-${phone.slice(-4)}`,
            status: 'pending',
            state: loginId,
            exitLabel,
            hint: `验证码已通过 ${exitLabel} 发送至 ${phoneMasked}，请输入 6 位短信验证码完成登录`,
            createdAt: now,
            expiresAt: now + 10 * 60_000,
            _internal: { deviceId, phone, nationCode, inviteCode: extractInviteCodeInput(input.inviteCode), submitting: false },
        };
        this.sessions.set(loginId, session);
        return { loginId, phoneMasked, deviceId, exitLabel };
    }
    async verifyRaccoonSms(input) {
        const session = this.sessions.get(input.loginId);
        if (!session || session.channelId !== 'raccoon' || session.mode !== 'sms') {
            throw new Error('小浣熊短信登录会话不存在或已失效，请重新获取验证码');
        }
        if (session.status !== 'pending' || Date.now() > session.expiresAt) {
            session.status = 'failed';
            session._internal = undefined;
            throw new Error('小浣熊短信登录会话已过期，请重新获取验证码');
        }
        if (session._internal?.submitting) {
            throw new Error('验证码正在核验中，请勿重复提交');
        }
        const cleanCode = String(input.code || '').trim();
        if (!/^\d{4,8}$/.test(cleanCode)) {
            throw new Error('请输入有效的 6 位数字短信验证码');
        }
        session._internal.submitting = true;
        try {
            const proxy = this.resolveProxyStrict('raccoon', session.proxyMode, session.proxyId);
            const phone = session._internal?.phone || '';
            const nationCode = session._internal?.nationCode || '86';
            const deviceId = session._internal?.deviceId || crypto.randomUUID();
            const inviterUserId = extractInviteCodeInput(input.inviteCode || session._internal?.inviteCode || '');
            const res = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                method: 'POST',
                url: `${RACCOON_ORIGIN}/api/web/auth/v1/login_with_sms`,
                headers: buildRaccoonAuthHeaders(),
                body: {
                    nation_code: nationCode,
                    phone: encryptRaccoonPhone(phone),
                    sms_code: cleanCode,
                    utm_source: '',
                    inviter_user_id: inviterUserId,
                },
                timeoutMs: 20_000,
            });
            const bizCode = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
            const d = res.data?.data ?? {};
            const accessToken = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
            if (res.status < 200 || res.status >= 300 || bizCode !== 0 || !accessToken) {
                if (bizCode === 100007) {
                    throw new Error('短信验证码错误或已过期，请检查后重试');
                }
                throw new Error(`小浣熊短信验证登录失败 (HTTP ${res.status}, code=${bizCode}): ${res.data?.details || res.data?.msg || res.data?.message || res.rawText.slice(0, 160)}`);
            }
            if (session.status !== 'pending') {
                throw new Error('短信登录会话已结束，请重新发起');
            }
            const refreshToken = stripBearerPrefix(String(d.refresh_token || d.refreshToken || ''));
            const claims = decodeRaccoonJwtClaims(accessToken);
            const finalName = (input.accountName || '').trim() ||
                (session.accountName && !session.accountName.startsWith('小浣熊-') ? session.accountName : '') ||
                claims.displayName ||
                `小浣熊-${phone.slice(-4)}`;
            const account = this.upsertAccountByIdentity('raccoon', {
                name: finalName,
                proxyMode: session.proxyMode,
                proxyId: session.proxyId,
                credentials: {
                    accessToken,
                    refreshToken,
                    phone,
                    userId: String(d.user_id || d.userId || claims.userId || ''),
                    ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
                },
                fingerprint: { deviceId },
            });
            session.status = 'completed';
            session.accountId = account.id;
            session._internal = undefined;
            this.onAccountCreated?.('raccoon', account.id);
            return { session: this.publicSession(session), account };
        }
        finally {
            if (session._internal)
                session._internal.submitting = false;
        }
    }
    async submitCallback(channelId, loginId, rawCallbackUrl) {
        const session = this.sessions.get(loginId);
        if (!session || session.channelId !== channelId) {
            throw new Error('找不到对应的远程登录会话（可能已过期或取消），请重新发起登录');
        }
        if (session.status !== 'pending') {
            throw new Error(`当前登录会话状态为 ${session.status}，无法重复提交回调`);
        }
        if (Date.now() > session.expiresAt) {
            this.stopTimer(session);
            session.status = 'failed';
            session.error = '登录会话已过期，请重新发起登录';
            session._internal = undefined;
            throw new Error(session.error);
        }
        if (session._internal?.submitting) {
            throw new Error('正在处理授权回调，请勿重复提交');
        }
        session._internal = session._internal ?? {};
        session._internal.submitting = true;
        try {
            return await this._submitCallbackLocked(channelId, loginId, session, rawCallbackUrl);
        }
        finally {
            if (session._internal)
                session._internal.submitting = false;
        }
    }
    async _submitCallbackLocked(channelId, loginId, session, rawCallbackUrl) {
        const proxy = this.resolveProxyStrict(channelId, session.proxyMode, session.proxyId);
        const trimmed = rawCallbackUrl.trim();
        if (channelId === 'trae') {
            let queryParams;
            try {
                const parsed = trimmed.includes('://')
                    ? new URL(trimmed)
                    : new URL(`http://127.0.0.1/authorize?${trimmed.replace(/^\?/, '')}`);
                queryParams = parsed.searchParams;
            }
            catch {
                throw new Error('Trae 回调地址格式无法解析，请粘贴包含 authCode=... 的完整网址');
            }
            const errParam = queryParams.get('error') ||
                queryParams.get('error_code') ||
                queryParams.get('err') ||
                queryParams.get('errorCode') ||
                queryParams.get('errorMsg') ||
                '';
            if (errParam || queryParams.get('isRedirect') === 'false') {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = errParam || '上游拒绝重定向 (isRedirect=false)';
                session._internal = undefined;
                void this.browserManager.close(loginId, 'Trae 上游拒绝授权');
                throw new Error(`Trae 上游返回登录错误: ${session.error}`);
            }
            let authCode = (queryParams.get('authCode') ||
                queryParams.get('auth_code') ||
                queryParams.get('AuthCode') ||
                queryParams.get('authorization_code') ||
                queryParams.get('code') ||
                '').trim();
            if (!authCode) {
                const infoRaw = queryParams.get('authCodeInfo') ||
                    queryParams.get('auth_code_info') ||
                    queryParams.get('AuthCodeInfo') ||
                    '';
                if (infoRaw) {
                    try {
                        authCode = findAuthCodeInObject(JSON.parse(infoRaw));
                    }
                    catch {
                        // ignore
                    }
                }
            }
            let directRefresh = (queryParams.get('refreshToken') ||
                queryParams.get('refresh_token') ||
                queryParams.get('RefreshToken') ||
                queryParams.get('refresh-token') ||
                queryParams.get('data') ||
                '').trim();
            const rawLoginHost = (queryParams.get('loginHost') ||
                queryParams.get('login_host') ||
                queryParams.get('LoginHost') ||
                queryParams.get('host') ||
                queryParams.get('consoleHost') ||
                '').trim();
            if (rawLoginHost && !isAllowedTraeLoginHost(rawLoginHost)) {
                throw new Error(`回调参数中的 loginHost 不受信任 (${rawLoginHost})，已拦截潜在 SSRF`);
            }
            const loginHost = rawLoginHost
                ? normalizeTraeHost(rawLoginHost)
                : (session._internal?.loginHost || 'https://www.trae.cn').replace(/\/+$/, '');
            const apiHost = resolveTraeApiHost(loginHost);
            let directAccessToken = (queryParams.get('accessToken') ||
                queryParams.get('access_token') ||
                '')
                .trim()
                .replace(/^Cloud-IDE-JWT\s+/i, '')
                .trim();
            const rawUserJwt = (queryParams.get('userJwt') || queryParams.get('user_jwt') || '').trim();
            if (!directAccessToken && rawUserJwt && rawUserJwt !== '[object Object]') {
                if (rawUserJwt.startsWith('{')) {
                    try {
                        const parsedJwtObj = parseTraeExchangeResult({ Result: JSON.parse(rawUserJwt) });
                        if (parsedJwtObj.accessToken)
                            directAccessToken = parsedJwtObj.accessToken;
                        if (parsedJwtObj.refreshToken && !directRefresh)
                            directRefresh = parsedJwtObj.refreshToken;
                    }
                    catch {
                        // ignore malformed JSON
                    }
                }
                else if (rawUserJwt.split('.').length === 3) {
                    directAccessToken = rawUserJwt;
                }
            }
            if (!authCode && !directRefresh && !directAccessToken) {
                throw new Error('粘贴的回调地址中既没有 authCode，也没有 refreshToken 或 accessToken');
            }
            let accessToken = directAccessToken;
            let refreshToken = directRefresh;
            let expiresAt = directAccessToken
                ? parseTraeExchangeResult({ Result: { Token: directAccessToken } }).expiresAt
                : undefined;
            let authClientId = TRAE_SOLO_CLIENT_ID;
            let uid = '';
            let screenName = '';
            const rawUserInfo = (queryParams.get('userInfo') || queryParams.get('user_info') || '').trim();
            if (rawUserInfo && rawUserInfo.startsWith('{')) {
                try {
                    const uObj = JSON.parse(rawUserInfo);
                    uid = String(uObj.UserID || uObj.userId || uObj.uid || '').trim();
                    screenName = String(uObj.ScreenName || uObj.Nickname || uObj.Username || uObj.Name || '').trim();
                }
                catch {
                    // ignore
                }
            }
            if (authCode) {
                const candidateUrls = buildTraeExchangeCandidateUrls(loginHost);
                let lastErr = '';
                let exchanged = false;
                for (const exUrl of candidateUrls) {
                    try {
                        const exRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                            method: 'POST',
                            url: exUrl,
                            headers: {
                                'Content-Type': 'application/json',
                                Accept: 'application/json',
                                'x-cloudide-token': '',
                                'User-Agent': TRAE_CLIENT_UA,
                            },
                            body: {
                                ClientID: TRAE_SOLO_CLIENT_ID,
                                ClientSecret: '',
                                AuthCode: authCode,
                                CodeVerifier: session._internal?.codeVerifier || '',
                                CanUseNewUIDToken: true,
                                IDEVersion: getTraeIdeVersion(),
                                DeviceInfo: {
                                    DeviceID: session._internal?.deviceId || '',
                                    MachineID: session._internal?.machineId || '',
                                    PlatformCode: 'SOLO_PC',
                                    DeviceType: 'PC',
                                    DeviceName: session._internal?.deviceName || TRAE_DEVICE_NAME,
                                    DeviceModel: session._internal?.deviceModel || TRAE_DEVICE_BRAND,
                                    ClientVersion: getTraeIdeVersion(),
                                    DevicePublicKey: session._internal?.devicePublicKey || '',
                                    DeviceBrand: 'Microsoft',
                                    DeviceCPU: '',
                                    OSInfo: 'windows',
                                    OSVersion: TRAE_OS_VERSION,
                                },
                            },
                            timeoutMs: 20_000,
                        });
                        const parsed = parseTraeExchangeResult(exRes.data);
                        if (exRes.status >= 200 && exRes.status < 300 && parsed.accessToken) {
                            accessToken = parsed.accessToken;
                            refreshToken = parsed.refreshToken || refreshToken;
                            expiresAt = parsed.expiresAt;
                            if (parsed.authClientId)
                                authClientId = parsed.authClientId;
                            exchanged = true;
                            break;
                        }
                        lastErr = `HTTP ${exRes.status}: ${exRes.rawText.slice(0, 140)}`;
                    }
                    catch (err) {
                        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                            throw err;
                        }
                        lastErr = err?.message || String(err);
                    }
                }
                if (!exchanged) {
                    throw new Error(`Trae 三源回退换证均失败: ${lastErr}`);
                }
            }
            else if (directRefresh && !accessToken) {
                const refreshOrigins = Array.from(new Set([apiHost, 'https://api.trae.cn', 'https://api.trae.com.cn'].filter(Boolean)));
                const privKey = String(session._internal?.devicePrivateKey || '').trim();
                const pubKey = String(session._internal?.devicePublicKey || '').trim();
                const modes = privKey ? [false, true] : [false];
                let lastErr = '';
                let exchanged = false;
                for (const useProof of modes) {
                    if (exchanged)
                        break;
                    for (const origin of refreshOrigins) {
                        const path = useProof ? '/trae/api/v3/oauth/ExchangeToken' : '/cloudide/api/v3/trae/oauth/ExchangeToken';
                        try {
                            const exRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                                method: 'POST',
                                url: `${origin.replace(/\/+$/, '')}${path}`,
                                headers: {
                                    'Content-Type': 'application/json',
                                    Accept: 'application/json',
                                    ...(useProof ? { 'x-cloudide-token': '' } : {}),
                                    'User-Agent': TRAE_CLIENT_UA,
                                },
                                body: useProof
                                    ? {
                                        ClientID: TRAE_SOLO_CLIENT_ID,
                                        ClientSecret: '',
                                        RefreshToken: directRefresh,
                                        IDEVersion: getTraeIdeVersion(),
                                        DeviceInfo: {
                                            DeviceID: session._internal?.deviceId || '',
                                            MachineID: session._internal?.machineId || '',
                                            PlatformCode: 'SOLO_PC',
                                            DeviceType: 'PC',
                                            DeviceName: session._internal?.deviceName || TRAE_DEVICE_NAME,
                                            DeviceModel: session._internal?.deviceModel || TRAE_DEVICE_BRAND,
                                            ClientVersion: getTraeIdeVersion(),
                                            DevicePublicKey: pubKey,
                                            DeviceBrand: 'Microsoft',
                                            DeviceCPU: '',
                                            OSInfo: 'windows',
                                            OSVersion: TRAE_OS_VERSION,
                                        },
                                        DeviceProof: buildTraeDeviceProof(privKey, path, TRAE_SOLO_CLIENT_ID, directRefresh),
                                    }
                                    : {
                                        ClientID: TRAE_SOLO_CLIENT_ID,
                                        ClientSecret: '-',
                                        RefreshToken: directRefresh,
                                        UserID: '',
                                    },
                                timeoutMs: 20_000,
                            });
                            const parsed = parseTraeExchangeResult(exRes.data);
                            if (exRes.status >= 200 && exRes.status < 300 && parsed.accessToken) {
                                accessToken = parsed.accessToken;
                                refreshToken = parsed.refreshToken || directRefresh;
                                expiresAt = parsed.expiresAt;
                                if (parsed.authClientId)
                                    authClientId = parsed.authClientId;
                                exchanged = true;
                                break;
                            }
                            lastErr = `HTTP ${exRes.status}: ${exRes.rawText.slice(0, 140)}`;
                        }
                        catch (err) {
                            if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                                throw err;
                            }
                            lastErr = err?.message || String(err);
                        }
                    }
                }
                if (!exchanged) {
                    throw new Error(`Trae 通过 refreshToken 换取 accessToken 失败: ${lastErr}`);
                }
            }
            if (accessToken) {
                // Best-effort GetUserInfo to capture real UID & nickname (prefer api.trae.cn)
                const uiOrigins = Array.from(new Set([apiHost, 'https://api.trae.cn'].filter(Boolean)));
                for (const origin of uiOrigins) {
                    try {
                        const uiRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                            method: 'POST',
                            url: `${origin.replace(/\/+$/, '')}/cloudide/api/v3/trae/GetUserInfo`,
                            headers: {
                                'Content-Type': 'application/json',
                                Accept: 'application/json',
                                'X-Cloudide-Token': accessToken,
                                'User-Agent': TRAE_CLIENT_UA,
                            },
                            body: { ReqSource: 'IDE', IDEVersion: getTraeIdeVersion() },
                            timeoutMs: 10_000,
                        });
                        const ur = uiRes.data?.Result ?? uiRes.data?.result ?? uiRes.data ?? {};
                        uid = String(ur.UserID || ur.userId || ur.uid || '').trim() || uid;
                        screenName = String(ur.ScreenName || ur.Nickname || ur.Username || ur.username || ur.Name || '').trim() || screenName;
                        if (uid || screenName)
                            break;
                    }
                    catch {
                        // best effort
                    }
                }
            }
            if (session.status !== 'pending') {
                throw new Error('Trae 登录会话已结束，拒绝重复写入账号');
            }
            const account = this.upsertAccountByIdentity('trae', {
                name: session.accountName.startsWith('trae-') && screenName ? screenName : session.accountName,
                proxyMode: session.proxyMode,
                proxyId: session.proxyId,
                maxConcurrency: 8,
                credentials: {
                    accessToken,
                    refreshToken,
                    uid,
                    authClientId,
                    machineId: session._internal?.machineId || '',
                    deviceId: session._internal?.deviceId || '',
                    apiHost,
                    ...(expiresAt ? { expiresAt } : {}),
                },
                fingerprint: {
                    deviceId: session._internal?.deviceId,
                    machineId: session._internal?.machineId,
                    deviceName: session._internal?.deviceName,
                    deviceModel: session._internal?.deviceModel,
                    devicePublicKey: session._internal?.devicePublicKey,
                    devicePrivateKey: session._internal?.devicePrivateKey,
                },
            });
            this.stopTimer(session);
            session.status = 'completed';
            session.accountId = account.id;
            session._internal = undefined;
            void this.browserManager.close(loginId, 'Trae 登录成功');
            this.onAccountCreated?.('trae', account.id);
            return { session: this.publicSession(session), account };
        }
        if (channelId === 'raccoon') {
            let parsed;
            try {
                parsed = new URL(trimmed);
            }
            catch {
                throw new Error('小浣熊回调地址无效，需要 office-raccoon://auth/callback?code=...&state=...');
            }
            if (parsed.protocol !== 'office-raccoon:' || parsed.hostname.toLowerCase() !== 'auth' || parsed.pathname !== '/callback') {
                throw new Error('回调地址协议不匹配，必须是 office-raccoon://auth/callback');
            }
            const code = (parsed.searchParams.get('code') || '').trim();
            const state = (parsed.searchParams.get('state') || '').trim();
            if (!code)
                throw new Error('回调地址缺少授权码 code');
            if (state && session.state && state !== session.state) {
                throw new Error('回调 state 校验不匹配，拒绝写入凭证（防止跨会话注入）');
            }
            const deviceId = crypto.randomUUID();
            const exRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                method: 'POST',
                url: `${RACCOON_ORIGIN}/api/web/auth/v1/login_with_authorization_code`,
                headers: buildRaccoonNodeFetchHeaders({ 'Content-Type': 'application/json' }),
                body: { authorization_code: code },
                timeoutMs: 20_000,
            });
            if (Number(exRes.data?.code) === 200035) {
                throw new Error('授权码已失效 (code=200035)，请重新发起小浣熊网页登录');
            }
            const d = exRes.data?.data ?? {};
            const accessToken = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
            if (!accessToken) {
                throw new Error(`小浣熊换证失败 (HTTP ${exRes.status}): ${exRes.rawText.slice(0, 160)}`);
            }
            const claims = decodeRaccoonJwtClaims(accessToken);
            if (session.status !== 'pending') {
                throw new Error('小浣熊登录会话已结束，拒绝重复写入账号');
            }
            const account = this.upsertAccountByIdentity('raccoon', {
                name: session.accountName.startsWith('raccoon-') && claims.displayName ? claims.displayName : session.accountName,
                proxyMode: session.proxyMode,
                proxyId: session.proxyId,
                credentials: {
                    accessToken,
                    refreshToken: stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')),
                    userId: String(d.user_id || d.userId || claims.userId || ''),
                    ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
                },
                fingerprint: { deviceId },
            });
            session.status = 'completed';
            session.accountId = account.id;
            session._internal = undefined;
            void this.browserManager.close(loginId, '小浣熊登录成功');
            this.onAccountCreated?.('raccoon', account.id);
            return { session: this.publicSession(session), account };
        }
        if (channelId === 'aws-quick') {
            return this.completeAwsQuickCallback(loginId, session, proxy, trimmed);
        }
        if (channelId === 'phanthy-work') {
            return this.completePhanthyWorkCallback(loginId, session, proxy, trimmed);
        }
        if (channelId === 'codex') {
            return this.completeCodexCallback(loginId, session, proxy, trimmed);
        }
        throw new Error(`专区 ${channelId} 不需要回调 URL 粘贴`);
    }
    extractCookieHeaderFromResponse(resHeaders, existingJar = new Map()) {
        const rawSet = resHeaders?.['set-cookie'];
        const list = Array.isArray(rawSet) ? rawSet : (typeof rawSet === 'string' && rawSet ? [rawSet] : []);
        for (const item of list) {
            const pair = String(item || '').split(';')[0] || '';
            const eq = pair.indexOf('=');
            if (eq > 0) {
                existingJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }
        }
        return Array.from(existingJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    listenLoopbackCallback(onRequest) {
        return new Promise((resolve, reject) => {
            const server = http.createServer(onRequest);
            server.unref();
            const tryListen = (port, attempt) => {
                const onErr = (err) => {
                    if (attempt < 6) {
                        const nextPort = LOOPBACK_MIN_CALLBACK_PORT + crypto.randomInt(0, 55_000);
                        tryListen(nextPort, attempt + 1);
                        return;
                    }
                    reject(err);
                };
                server.once('error', onErr);
                server.listen(port, '127.0.0.1', () => {
                    server.off('error', onErr);
                    const addr = server.address();
                    const assigned = typeof addr === 'object' && addr ? addr.port : 0;
                    if (assigned >= LOOPBACK_MIN_CALLBACK_PORT) {
                        resolve({ server, port: assigned });
                        return;
                    }
                    server.close(() => {
                        const nextPort = LOOPBACK_MIN_CALLBACK_PORT + crypto.randomInt(0, 55_000);
                        tryListen(nextPort, attempt + 1);
                    });
                });
            };
            tryListen(0, 0);
        });
    }
    async startAwsQuickOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        const quickProvider = String(input.quickProvider || 'social').trim().toLowerCase() === 'enterprise' ? 'enterprise' : 'social';
        const region = String(input.region || 'us-east-1').trim() || 'us-east-1';
        let callbackServer = null;
        let port = LOOPBACK_MIN_CALLBACK_PORT + crypto.randomInt(0, 50_000);
        let flow = null;
        const reqFn = (req) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, req);

        try {
            const bound = await this.listenLoopbackCallback(async (req, res) => {
                const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
                const cors = {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                };
                if (req.method === 'OPTIONS') {
                    res.writeHead(204, cors).end();
                    return;
                }
                const q = reqUrl.searchParams;
                if (reqUrl.pathname === '/callback' && (q.get('nonce') || q.get('error'))) {
                    try {
                        const authorizeUrl = await flow.processDiscovery(q, reqFn);
                        res.writeHead(302, { ...cors, Location: authorizeUrl, 'Cache-Control': 'no-store' }).end();
                    }
                    catch (err) {
                        res.writeHead(400, { ...cors, 'Content-Type': 'text/html; charset=utf-8' })
                            .end(`<h3>Amazon Quick 发现回调失败</h3><p>${String(err?.message || err)}</p>`);
                    }
                    return;
                }
                if ((reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') && (q.get('code') || q.get('error')) && q.get('state')) {
                    res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
                        .end('<!doctype html><html><body style="font-family:system-ui;max-width:460px;margin:60px auto;text-align:center"><h2>Amazon Quick 登录已授权</h2><p>正在完成换证并入库，您可关闭此标签页。</p></body></html>');
                    const curPre = this.sessions.get(loginId);
                    if (!curPre || curPre.status !== 'pending' || curPre._internal?.submitting)
                        return;
                    void this.submitCallback('aws-quick', loginId, reqUrl.toString()).catch((err) => {
                        const cur = this.sessions.get(loginId);
                        const msg = String(err?.message || '');
                        if (!cur || cur.status !== 'pending' || cur._internal?.submitting || /正在处理|已结束|无法重复提交/.test(msg))
                            return;
                        cur.status = 'failed';
                        cur.error = msg || 'AWS Quick 回调换证失败';
                        this.stopTimer(cur);
                        cur._internal = undefined;
                        void this.browserManager.close(loginId, '回调换证失败');
                    });
                    return;
                }
                res.writeHead(404).end('Not found');
            });
            callbackServer = bound.server;
            port = bound.port;
        }
        catch {
            callbackServer = null;
        }

        flow = new QuickLoginFlow({ provider: quickProvider, stage: 'prod', region, port });
        const session = {
            loginId,
            channelId: 'aws-quick',
            mode: 'paste_callback',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: flow.loginUrl,
            state: flow.state,
            exitLabel,
            hint: `推荐点击「云端同代理浏览器」完成 Amazon Quick 登录（将自动处理两跳回调并入库）；若使用本地无痕浏览器，跳转到 http://127.0.0.1:${port}... 失败页后复制地址栏完整 URL 粘贴到下方即可。`,
            createdAt: now,
            expiresAt,
            _internal: {
                quickFlow: flow,
                port,
                callbackServer,
            },
        };
        this.sessions.set(loginId, session);
        await this.maybeLaunchCloudBrowser(input, session);
        return this.publicSession(session);
    }
    async completeAwsQuickCallback(loginId, session, proxy, rawCallbackUrl) {
        const flow = session._internal?.quickFlow;
        const port = Number(session._internal?.port || 0);
        if (!flow || !port) {
            throw new Error('AWS Quick 登录会话上下文已丢失，请重新发起登录');
        }
        let raw = String(rawCallbackUrl || '').trim();
        if (!raw) throw new Error('回调 URL 不能为空');
        if (!raw.includes('://') && (raw.includes('nonce=') || raw.includes('code='))) {
            const pathHint = raw.includes('nonce=') ? '/callback' : '/';
            raw = `http://127.0.0.1:${port}${pathHint}?${raw.replace(/^\?/, '')}`;
        }
        let parsed;
        try {
            parsed = new URL(raw);
        }
        catch {
            throw new Error('回调 URL 格式无效，请粘贴浏览器跳转的完整地址');
        }
        const q = parsed.searchParams;
        const reqFn = (req) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, req);
        /* zyapi:quick-callback-diag */
        // Precise diagnostics: the most common failure is pasting the bare
        // http://127.0.0.1:port/ error page (query string dropped) or an AWS SPA
        // URL, which carries neither nonce nor code.
        const hasNonce = Boolean(q.get('nonce'));
        const hasCode = Boolean(q.get('code'));
        if (!hasNonce && !hasCode) {
            const looksLocal = /^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname);
            const looksAws = /(^|\.)aws\.amazon\.com$|(^|\.)aws\.dev$/i.test(parsed.hostname);
            throw new Error(
                (looksAws
                    ? '你粘贴的是 AWS 登录页地址，不是回调地址。请在本机浏览器完成 AWS 登录、页面自动跳到 127.0.0.1 后，复制【地址栏里带 ?code=...&state=... 或 ?nonce=...&issuerUrl=... 的完整 URL】。'
                    : looksLocal
                        ? '回调 URL 缺少 nonce/code 参数——很可能只复制了 http://127.0.0.1:端口/ 这个失败页地址。请完整复制地址栏（必须包含 ?nonce=...&issuerUrl=...&tenantUrl=... 或 ?code=...&state=...）。'
                        : '回调 URL 缺少 nonce/code 参数。请粘贴浏览器地址栏里带 ?nonce=...&issuerUrl=...（第 1 步）或 ?code=...&state=...（第 2 步）的完整地址。')
            );
        }
        if (hasNonce && !hasCode) {
            const miss = [];
            if (!q.get('issuerUrl') && !q.get('issuer_url') && !q.get('issuer')) miss.push('issuerUrl');
            if (!q.get('tenantUrl') && !q.get('tenant_url')) miss.push('tenantUrl');
            if (miss.length > 0) {
                throw new Error(`discovery 回调缺少 ${miss.join(' / ')} 参数——只复制了部分地址。请在浏览器完成登录后，复制【地址栏完整的】127.0.0.1 回调 URL（应包含 nonce、issuerUrl、tenantUrl、state 等全部参数）。`);
            }
            const authorizeUrl = await flow.processDiscovery(q, reqFn);
            session.authUrl = authorizeUrl;
            session.hint = '已完成第 1 步发现回调！请继续打开上方更新后的授权链接完成登录，再把包含 code= 的最终回调网址粘贴提交。';
            return { session: this.publicSession(session), account: null };
        }
        const creds = await flow.complete(q, reqFn);
        const label = creds.email || creds.userName || creds.displayName || '';
        const accountName = (!session.accountName || session.accountName.startsWith('aws-quick-')) && label
            ? label
            : session.accountName;
        const account = this.upsertAccountByIdentity('aws-quick', {
            name: accountName,
            proxyMode: session.proxyMode,
            proxyId: session.proxyId,
            maxConcurrency: 2,
            credentials: creds,
            fingerprint: { deviceId: creds.deviceId },
        });
        this.stopTimer(session);
        session.status = 'completed';
        session.accountId = account.id;
        session._internal = undefined;
        void this.browserManager.close(loginId, 'AWS Quick 登录成功');
        this.onAccountCreated?.('aws-quick', account.id);
        return { session: this.publicSession(session), account };
    }
    async startPhanthyWorkOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        const pkce = generatePhanthyPkcePair();
        const baseUrl = resolvePhanthyBaseUrl({
            baseUrl: sanitizeForeignBaseUrl(input.baseUrl || input.endpoint || '', 'phanthy-work'),
        });
        // Always use official first-party `${baseUrl}/oauth/code/success` (https://code.phanthy.com/oauth/code/success):
        //  1) Avoids code.phanthy.com normalizing 127.0.0.1 -> localhost (which breaks PKCE redirect_uri match)
        //  2) In Cloud Browser, callbackMatcher auto-intercepts `/oauth/code/success?code=...&state=...` seamlessly
        //  3) In Local Browser, renders the official PhanthyCode Chinese code-copy page (`code#state`) instead of a broken 127.0.0.1 error page
        const redirectUri = `${baseUrl}/oauth/code/success`;
        const authUrl = appendInviteQueryParam(buildPhanthyAuthorizeUrl({
            baseUrl,
            redirectUri,
            state: pkce.state,
            codeChallenge: pkce.codeChallenge,
        }), 'inviteCode', input.inviteCode);
        const session = {
            loginId,
            channelId: 'phanthy-work',
            mode: 'paste_callback',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl,
            state: pkce.state,
            exitLabel,
            hint: input.useCloudBrowser !== false
                ? `推荐在下方云端同代理浏览器中完成 PhanthyWork 登录（跳转到 code.phanthy.com/oauth/code/success 后将自动拦截授权码、完成 PKCE 换证并自动注册桌面设备领取免费月度 3,000 积分）；若改用本地浏览器打开，将页面显示的 code#state 或完整回调 URL 粘贴到下方即可。`
                : `请在浏览器打开官方 PhanthyWork 授权链接（code.phanthy.com）完成登录，将页面显示的授权代码（code#state 或完整回调 URL）粘贴到下方即可完成入库。`,
            createdAt: now,
            expiresAt,
            _internal: {
                pkce,
                redirectUri,
                baseUrl,
            },
        };
        this.sessions.set(loginId, session);
        await this.maybeLaunchCloudBrowser(input, session);
        return this.publicSession(session);
    }
    async resolvePhanthyWorkLoginConfig(proxyMode, proxy, baseUrlOverride = '', forceRefresh = false) {
        const baseUrl = resolvePhanthyBaseUrl({
            baseUrl: sanitizeForeignBaseUrl(baseUrlOverride || '', 'phanthy-work'),
        });
        const cached = this.phanthyLoginConfigCache.get(baseUrl);
        if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
            return { ...cached.cfg, cookies: new Map(cached.cfg.cookies || []) };
        }
        const doReq = (req) => this.transport.requestWithExplicitProxy(proxyMode, proxy, req);
        const cfg = await discoverPhanthyLoginConfig(doReq, { baseUrl });
        this.phanthyLoginConfigCache.set(baseUrl, {
            cfg: { ...cfg, cookies: new Map(cfg.cookies || []) },
            expiresAt: Date.now() + 10 * 60_000,
        });
        return cfg;
    }
    async getPhanthyWorkCaptchaConfig(proxyMode, proxyId, baseUrlOverride = '') {
        const proxy = this.resolveProxyStrict('phanthy-work', proxyMode, proxyId);
        const cfg = await this.resolvePhanthyWorkLoginConfig(proxyMode, proxy, baseUrlOverride, false);
        return {
            enabled: Boolean(cfg.captchaAppId),
            captchaAppId: cfg.captchaAppId || '',
            baseUrl: cfg.baseUrl,
            discovered: Boolean(cfg.discovered),
        };
    }
    async sendPhanthyWorkSms(input) {
        this.pruneOldSessions();
        const proxy = this.resolveProxyStrict('phanthy-work', input.proxyMode, input.proxyId);
        const phone = normalizePhanthyPhone(input.phone || '');
        const baseUrl = resolvePhanthyBaseUrl({
            baseUrl: sanitizeForeignBaseUrl(input.baseUrl || input.endpoint || '', 'phanthy-work'),
        });
        const captchaTicket = String(input.captchaTicket || '').trim();
        const captchaRandstr = String(input.captchaRandstr || '').trim();
        const inviteCode = extractInviteCodeInput(input.inviteCode || '').toUpperCase().slice(0, 32);

        let cfg = await this.resolvePhanthyWorkLoginConfig(input.proxyMode, proxy, baseUrl, false);
        if (cfg.captchaAppId && (!captchaTicket || !captchaRandstr)) {
            const err = new Error('请先在弹出的腾讯安全滑块中完成人机验证');
            err.captchaFailed = true;
            throw err;
        }

        const cookies = new Map(cfg.cookies || []);
        const postSend = async (actionId) => {
            const mp = buildNextActionMultipartBody({
                phone,
                ...(captchaTicket ? { captchaTicket } : {}),
                ...(captchaRandstr ? { captchaRandstr } : {}),
            });
            const cookieStr = formatCookieHeader(cookies);
            const res = await this.transport.requestWithExplicitProxy(input.proxyMode, proxy, {
                method: 'POST',
                url: `${baseUrl}/login`,
                headers: {
                    Accept: 'text/x-component',
                    'Content-Type': mp.contentType,
                    'Next-Action': actionId,
                    Origin: baseUrl,
                    Referer: `${baseUrl}/login`,
                    'User-Agent': getPhanthyWebLoginUa(),
                    ...(cookieStr ? { Cookie: cookieStr } : {}),
                },
                body: mp.body,
                timeoutMs: 20_000,
            });
            mergeSetCookieHeader(cookies, res.headers?.['set-cookie']);
            return res;
        };

        let res = await postSend(cfg.sendSmsAction);
        if (String(res.headers?.['x-nextjs-action-not-found'] || '') === '1' || res.status === 404) {
            cfg = await this.resolvePhanthyWorkLoginConfig(input.proxyMode, proxy, baseUrl, true);
            res = await postSend(cfg.sendSmsAction);
        }

        const flight = parseNextActionFlightPayload(res.rawText, res.headers);
        const errMsg = flight.error || '';
        if (res.status < 200 || res.status >= 300 || errMsg || !flight.ok) {
            if (/安全验证|captcha|滑块|ticket|人机/i.test(errMsg)) {
                const err = new Error(errMsg || '人机安全验证未通过，请重新滑动验证');
                err.captchaFailed = true;
                throw err;
            }
            if (res.status === 429 || /频繁|稍后|limit|too many/i.test(errMsg)) {
                throw new Error(errMsg || '短信发送过于频繁，请稍后再试');
            }
            throw new Error(errMsg || `发送 PhanthyWork 短信验证码失败 (HTTP ${res.status})`);
        }

        const loginId = `login-phanthy-work-${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const exitLabel = formatExitLabel(input.proxyMode, proxy);
        const phoneMasked = maskPhanthyPhone(phone);
        const session = {
            loginId,
            channelId: 'phanthy-work',
            mode: 'sms',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: (input.accountName || '').trim() || `PhanthyWork-${phone.slice(-4)}`,
            status: 'pending',
            state: loginId,
            exitLabel,
            hint: `验证码已通过 ${exitLabel} 发送至 ${phoneMasked}，请输入 6 位短信验证码完成登录`,
            createdAt: now,
            expiresAt: now + 10 * 60_000,
            _internal: {
                phone,
                inviteCode,
                baseUrl,
                phoneLoginAction: cfg.phoneLoginAction,
                cookies,
                submitting: false,
            },
        };
        this.sessions.set(loginId, session);
        return { loginId, phoneMasked, exitLabel };
    }
    async verifyPhanthyWorkSms(input) {
        const session = this.sessions.get(input.loginId);
        if (!session || session.channelId !== 'phanthy-work' || session.mode !== 'sms') {
            throw new Error('PhanthyWork 短信登录会话不存在或已失效，请重新获取验证码');
        }
        if (session.status !== 'pending' || Date.now() > session.expiresAt) {
            session.status = 'failed';
            session._internal = undefined;
            throw new Error('PhanthyWork 短信登录会话已过期，请重新获取验证码');
        }
        if (session._internal?.submitting) {
            throw new Error('验证码正在核验中，请勿重复提交');
        }
        const cleanCode = String(input.code || '').trim();
        if (!/^\d{4,8}$/.test(cleanCode)) {
            throw new Error('请输入有效的 6 位数字短信验证码');
        }
        session._internal.submitting = true;
        try {
            const proxy = this.resolveProxyStrict('phanthy-work', session.proxyMode, session.proxyId);
            const baseUrl = session._internal?.baseUrl || PHANTHY_BASE_URL;
            const phone = session._internal?.phone || '';
            const inviteCode = extractInviteCodeInput(input.inviteCode ?? session._internal?.inviteCode ?? '').toUpperCase().slice(0, 32);
            const cookies = session._internal?.cookies instanceof Map ? session._internal.cookies : new Map();
            let phoneLoginAction = session._internal?.phoneLoginAction || '';

            const pkce = generatePhanthyPkcePair();
            const redirectUri = `${baseUrl}/oauth/code/success`;
            const authUrlFull = buildPhanthyAuthorizeUrl({
                baseUrl,
                redirectUri,
                state: pkce.state,
                codeChallenge: pkce.codeChallenge,
            });
            const authUrlObj = new URL(authUrlFull);
            const nextPath = `${authUrlObj.pathname}${authUrlObj.search}`;

            if (!phoneLoginAction) {
                const cfg = await this.resolvePhanthyWorkLoginConfig(session.proxyMode, proxy, baseUrl, false);
                phoneLoginAction = cfg.phoneLoginAction;
            }

            const postVerify = async (actionId) => {
                const mp = buildNextActionMultipartBody({
                    next: nextPath,
                    phone,
                    code: cleanCode,
                    ...(inviteCode ? { inviteCode } : {}),
                });
                const cookieStr = formatCookieHeader(cookies);
                const res = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                    method: 'POST',
                    url: `${baseUrl}/login`,
                    headers: {
                        Accept: 'text/x-component',
                        'Content-Type': mp.contentType,
                        'Next-Action': actionId,
                        Origin: baseUrl,
                        Referer: `${baseUrl}/login?next=${encodeURIComponent(nextPath)}`,
                        'User-Agent': getPhanthyWebLoginUa(),
                        ...(cookieStr ? { Cookie: cookieStr } : {}),
                    },
                    body: mp.body,
                    timeoutMs: 20_000,
                });
                mergeSetCookieHeader(cookies, res.headers?.['set-cookie']);
                return res;
            };

            let loginRes = await postVerify(phoneLoginAction);
            if (String(loginRes.headers?.['x-nextjs-action-not-found'] || '') === '1' || loginRes.status === 404) {
                const cfg = await this.resolvePhanthyWorkLoginConfig(session.proxyMode, proxy, baseUrl, true);
                phoneLoginAction = cfg.phoneLoginAction;
                loginRes = await postVerify(phoneLoginAction);
            }

            const flight = parseNextActionFlightPayload(loginRes.rawText, loginRes.headers);
            if (flight.error) {
                throw new Error(flight.error);
            }
            if (loginRes.status >= 400) {
                throw new Error(`PhanthyWork 短信验证登录失败 (HTTP ${loginRes.status})`);
            }

            // Follow authenticated OAuth authorize redirect chain to obtain PKCE authorization code
            let caughtCode = '';
            let caughtState = '';
            let nextHop = flight.redirect || nextPath;

            const tryExtractCodeFromUrl = (rawUrl) => {
                if (!rawUrl) return false;
                try {
                    const resolved = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
                        ? new URL(rawUrl)
                        : new URL(rawUrl, baseUrl);
                    const p = String(resolved.pathname || '').toLowerCase();
                    if (p === '/oauth/authorize' || p === '/login' || resolved.searchParams.get('response_type') === 'code') {
                        return false;
                    }
                    const parsedCb = parsePhanthyCallbackInput(resolved.toString());
                    if (parsedCb.error) {
                        throw new Error(`PhanthyWork OAuth 授权失败: ${parsedCb.error}`);
                    }
                    if (parsedCb.code && parsedCb.code !== 'true' && parsedCb.code !== 'false') {
                        caughtCode = parsedCb.code;
                        caughtState = parsedCb.state || '';
                        return true;
                    }
                } catch (e) {
                    if (/授权失败/.test(String(e?.message || ''))) throw e;
                }
                return false;
            };

            if (!tryExtractCodeFromUrl(nextHop)) {
                // Ensure we hit the exact PKCE /oauth/authorize URL if login redirected to /account
                let curUrl = nextHop.startsWith('http://') || nextHop.startsWith('https://')
                    ? nextHop
                    : `${baseUrl}${nextHop.startsWith('/') ? '' : '/'}${nextHop}`;
                if (!curUrl.includes('/oauth/authorize')) {
                    curUrl = authUrlFull;
                }
                for (let hop = 0; hop < 6; hop++) {
                    const cookieStr = formatCookieHeader(cookies);
                    const authRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                        method: 'GET',
                        url: curUrl,
                        headers: {
                            Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
                            Referer: `${baseUrl}/login`,
                            'User-Agent': getPhanthyWebLoginUa(),
                            ...(cookieStr ? { Cookie: cookieStr } : {}),
                        },
                        timeoutMs: 15_000,
                    });
                    mergeSetCookieHeader(cookies, authRes.headers?.['set-cookie']);
                    const loc = String(authRes.headers?.location || '').trim();
                    if (loc) {
                        const resolvedLoc = loc.startsWith('http://') || loc.startsWith('https://')
                            ? loc
                            : new URL(loc, curUrl).toString();
                        if (tryExtractCodeFromUrl(resolvedLoc)) break;
                        if (/\/login(?:\?|$)/i.test(resolvedLoc)) {
                            throw new Error('短信登录未获得有效会话 Cookie，请重新获取验证码后重试');
                        }
                        curUrl = resolvedLoc;
                        continue;
                    }
                    // Fallback: check if 200 HTML page embeds code#state (e.g. direct /oauth/code/success body)
                    if (authRes.status >= 200 && authRes.status < 300 && authRes.rawText) {
                        const csMatch = authRes.rawText.match(new RegExp(`([A-Za-z0-9._-]{10,256})#${pkce.state}`));
                        if (csMatch?.[1]) {
                            caughtCode = csMatch[1];
                            caughtState = pkce.state;
                            break;
                        }
                    }
                    break;
                }
            }

            if (!caughtCode) {
                throw new Error('短信验证已通过但未能换取 OAuth 授权码，请重试或改用 OAuth 浏览器登录');
            }
            if (caughtState && caughtState !== pkce.state) {
                throw new Error('PhanthyWork OAuth state 校验不匹配，请重新获取验证码登录');
            }

            return await this.finalizePhanthyWorkLogin({
                loginId: input.loginId,
                session,
                proxy,
                code: caughtCode,
                redirectUri,
                pkce,
                baseUrl,
                phone,
                accountNameOverride: input.accountName,
                loginMethodLabel: '短信验证码直登',
            });
        }
        finally {
            if (session._internal) {
                session._internal.submitting = false;
            }
        }
    }
    async finalizePhanthyWorkLogin({ loginId, session, proxy, code, redirectUri, pkce, baseUrl, phone = '', accountNameOverride = '', loginMethodLabel = 'OAuth 登录' }) {
        const doReq = (req) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, req);
        const tokenRes = await exchangePhanthyAuthCode(doReq, {
            code,
            redirectUri,
            codeVerifier: pkce.codeVerifier,
            state: pkce.state,
            baseUrl,
        });
        let creds = {
            ...tokenRes,
            baseUrl,
            upstreamProtocol: 'auto',
            platform: 'windows',
            ...(phone ? { phone } : {}),
        };
        const ensured = ensurePhanthyDesktopIdentity(creds);
        creds = ensured.credentials;
        let profile = null;
        try {
            profile = await fetchPhanthyProfile(doReq, { accessToken: creds.accessToken, baseUrl, accountId: ensured.identity.deviceId });
            if (profile.accountUuid) creds.accountUuid = profile.accountUuid;
            if (profile.email) creds.email = profile.email;
            if (profile.displayName) creds.displayName = profile.displayName;
            if (profile.orgUuid) creds.orgUuid = profile.orgUuid;
            if (profile.orgName) creds.orgName = profile.orgName;
        } catch {
            // optional
        }
        // Best-effort automatic Ed25519 desktop installation registration + desktop_inference_token acquisition
        let desktopAtst = false;
        try {
            const regRes = await registerPhanthyDesktopInstallation(doReq, {
                accessToken: creds.accessToken,
                accountUuid: creds.accountUuid || '',
                identity: ensured.identity,
                baseUrl,
            });
            creds.desktopRegisteredAt = Date.now();
            if (regRes?.reward_status) creds.rewardStatus = String(regRes.reward_status);
            const sumRes = await fetchPhanthyActivitySummary(doReq, {
                accessToken: creds.accessToken,
                identity: ensured.identity,
                baseUrl,
            });
            if (sumRes.desktopInferenceToken) {
                creds.desktopInferenceToken = sumRes.desktopInferenceToken;
                if (sumRes.desktopInferenceExpiresAt) creds.desktopInferenceExpiresAt = sumRes.desktopInferenceExpiresAt;
                creds.clockSkewMs = sumRes.clockSkewMs || 0;
                desktopAtst = true;
            }
        } catch {
            // Can also be triggered later via desktop_register / daily_checkin
        }
        const label = creds.displayName || creds.email || (phone ? `PhanthyWork-${phone.slice(-4)}` : (creds.accountUuid ? `Phanthy-${creds.accountUuid.slice(0, 6)}` : ''));
        const explicitName = String(accountNameOverride || '').trim();
        const accountName = explicitName
            || ((!session.accountName || session.accountName.startsWith('phanthy-work-') || session.accountName.startsWith('PhanthyWork-')) && label
                ? label
                : session.accountName);
        const account = this.upsertAccountByIdentity('phanthy-work', {
            name: accountName,
            proxyMode: session.proxyMode,
            proxyId: session.proxyId,
            maxConcurrency: 3,
            credentials: creds,
            fingerprint: { deviceId: ensured.identity.deviceId },
        });
        this.stopTimer(session);
        session.status = 'completed';
        session.accountId = account.id;
        session.hint = desktopAtst
            ? `PhanthyWork ${loginMethodLabel}成功，已完成 Ed25519 桌面核验与 desktop-v2 推理证明签发！`
            : `PhanthyWork ${loginMethodLabel}成功并已入库（可在「签到与活动」点击每日开工签到或桌面核验激活礼包）。`;
        session._internal = undefined;
        void this.browserManager.close(loginId, 'PhanthyWork 登录成功');
        this.onAccountCreated?.('phanthy-work', account.id);
        return { session: this.publicSession(session), account };
    }
    async completePhanthyWorkCallback(loginId, session, proxy, rawCallbackInput) {
        const pkce = session._internal?.pkce;
        const redirectUri = session._internal?.redirectUri || PHANTHY_HEADLESS_REDIRECT_URI;
        const baseUrl = session._internal?.baseUrl || PHANTHY_BASE_URL;
        if (!pkce) {
            throw new Error('PhanthyWork 登录会话上下文已丢失，请重新发起登录');
        }
        const parsed = parsePhanthyCallbackInput(rawCallbackInput);
        if (parsed.error) {
            throw new Error(`PhanthyWork 授权被拒绝: ${parsed.error}`);
        }
        if (!parsed.code) {
            throw new Error('未识别到有效的授权码 code，请粘贴完整回调 URL 或页面提供的 code#state');
        }
        if (parsed.state && parsed.state !== pkce.state) {
            throw new Error('PhanthyWork OAuth state 校验不匹配，请使用本次会话生成的授权链接');
        }
        return this.finalizePhanthyWorkLogin({
            loginId,
            session,
            proxy,
            code: parsed.code,
            redirectUri,
            pkce,
            baseUrl,
            loginMethodLabel: 'OAuth 登录',
        });
    }
    startWorkBuddyPolling(session, proxy) {
        const endpoint = session._internal.endpoint;
        const wbChannelId = session.channelId;
        const endpointHost = (() => {
            try {
                return new URL(endpoint).host;
            }
            catch {
                return wbChannelId === 'workbuddy-intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com';
            }
        })();
        const timer = setInterval(async () => {
            if (session._internal?.polling)
                return;
            if (session.status !== 'pending' || Date.now() > session.expiresAt) {
                this.stopTimer(session);
                if (session.status === 'pending') {
                    session.status = 'failed';
                    session.error = 'WorkBuddy 远程登录超时';
                }
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'WorkBuddy 轮询结束');
                return;
            }
            session._internal.polling = true;
            let stopped = false;
            try {
                const pollRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                    method: 'GET',
                    url: `${endpoint}/v2/plugin/auth/token?state=${encodeURIComponent(session.state)}`,
                    headers: buildWorkBuddyLoginHeaders(wbChannelId, endpointHost),
                    timeoutMs: 15_000,
                });
                if (session.status !== 'pending')
                    return;
                const code = Number(pollRes.data?.code ?? 0);
                if (code === 11217)
                    return; // RetryFetchToken
                const d = pollRes.data?.data ?? pollRes.data ?? {};
                const accessToken = String(d.accessToken || d.access_token || '').trim();
                if (!accessToken)
                    return;
                this.stopTimer(session);
                stopped = true;
                const domain = String(d.domain || '').trim() || endpointHost;
                let uid = String(d.uid || d.userId || '').trim();
                let nickname = '';
                let enterpriseId = '';
                // 1. Primary: GET /v2/plugin/login/account?state=... (handles retryCode 12151 gracefully)
                try {
                    const accRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                        method: 'GET',
                        url: `${endpoint}/v2/plugin/login/account?state=${encodeURIComponent(session.state)}`,
                        headers: {
                            ...buildWorkBuddyLoginHeaders(wbChannelId, domain, accessToken),
                            'X-No-User-Id': 'true',
                            'X-No-Enterprise-Id': 'true',
                            'X-No-Department-Info': 'true',
                        },
                        timeoutMs: 15_000,
                    });
                    if (accRes.status >= 200 && accRes.status < 300 && Number(accRes.data?.code ?? 0) === 0) {
                        const ad = accRes.data?.data ?? {};
                        if (ad.uid)
                            uid = String(ad.uid).trim();
                        if (ad.nickname)
                            nickname = String(ad.nickname).trim();
                        if (ad.enterpriseId)
                            enterpriseId = String(ad.enterpriseId).trim();
                    }
                }
                catch {
                    // Fall through to /accounts & JWT fallback
                }
                // 2. Secondary: GET /v2/plugin/accounts
                if (!uid) {
                    try {
                        const listRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                            method: 'GET',
                            url: `${endpoint}/v2/plugin/accounts`,
                            headers: buildWorkBuddyLoginHeaders(wbChannelId, domain, accessToken),
                            timeoutMs: 15_000,
                        });
                        const accs = Array.isArray(listRes.data?.data?.accounts)
                            ? listRes.data.data.accounts
                            : [];
                        const chosen = accs.find((a) => a.lastLogin != null) ?? accs[0];
                        if (chosen?.uid)
                            uid = String(chosen.uid).trim();
                        if (!nickname && chosen?.nickname)
                            nickname = String(chosen.nickname).trim();
                        if (!enterpriseId && chosen?.enterpriseId)
                            enterpriseId = String(chosen.enterpriseId).trim();
                    }
                    catch {
                        // Fall through to JWT offline decode
                    }
                }
                // 3. Tertiary: offline JWT decode fallback
                const jwtMeta = decodeWorkBuddyJwtMeta(accessToken);
                if (!uid && jwtMeta.uid)
                    uid = jwtMeta.uid;
                if (!nickname && jwtMeta.nickname)
                    nickname = jwtMeta.nickname;
                const expiresAt = parseWorkBuddyTime(d.expiresAt ?? d.expires_at) ||
                    (Number(d.expiresIn ?? d.expires_in ?? 0) > 0 ? Date.now() + Number(d.expiresIn ?? d.expires_in) * 1000 : undefined);
                const refreshExpiresAt = parseWorkBuddyTime(d.refreshExpiresAt ?? d.refresh_expires_at) ||
                    (Number(d.refreshExpiresIn ?? d.refresh_expires_in ?? 0) > 0 ? Date.now() + Number(d.refreshExpiresIn ?? d.refresh_expires_in) * 1000 : undefined);
                if (session.status !== 'pending')
                    return;
                session.status = 'completed';
                const account = this.upsertAccountByIdentity(session.channelId, {
                    name: session.accountName.startsWith(session.channelId) && nickname ? nickname : session.accountName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    credentials: {
                        accessToken,
                        refreshToken: String(d.refreshToken || d.refresh_token || ''),
                        uid,
                        domain,
                        endpoint,
                        ...(enterpriseId ? { enterpriseId } : {}),
                        ...(expiresAt ? { expiresAt } : {}),
                        ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
                    },
                });
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'WorkBuddy 登录成功');
                this.onAccountCreated?.(session.channelId, account.id);
            }
            catch (err) {
                if (stopped || err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    if (session.status === 'pending') {
                        session.status = 'failed';
                        session.error = err?.message || String(err);
                    }
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, stopped ? 'WorkBuddy 建号异常' : '代理不可达');
                }
            }
            finally {
                if (session._internal)
                    session._internal.polling = false;
            }
        }, 3000);
        session._internal.timer = timer;
    }
    startZCodePolling(session, region, intervalMs, proxy) {
        const cfg = ZCODE_REGIONS[region];
        const flowId = session._internal.flowId;
        const pollToken = session._internal.pollToken;
        const timer = setInterval(async () => {
            if (session._internal?.polling)
                return;
            if (session.status !== 'pending' || Date.now() > session.expiresAt) {
                this.stopTimer(session);
                if (session.status === 'pending') {
                    session.status = 'failed';
                    session.error = 'ZCode 远程登录超时';
                }
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'ZCode 轮询结束');
                return;
            }
            session._internal.polling = true;
            let stopped = false;
            try {
                const pollRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                    method: 'GET',
                    url: `${cfg.zcodeOrigin}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`,
                    headers: {
                        Authorization: `Bearer ${pollToken}`,
                        Accept: 'application/json',
                        'User-Agent': `ZCode/${getEffectiveZCodeAppVersion()}`,
                        'HTTP-Referer': cfg.zcodeOrigin,
                    },
                    timeoutMs: 15_000,
                });
                if (session.status !== 'pending')
                    return;
                if (pollRes.status >= 400 && pollRes.status < 500 && pollRes.status !== 408 && pollRes.status !== 429) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = (pollRes.status === 404 || pollRes.status === 410)
                        ? 'ZCode 上游授权会话已过期（约 5 分钟有效），请重新发起登录'
                        : `ZCode 轮询被拒绝 (HTTP ${pollRes.status})`;
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, 'ZCode 轮询被拒绝');
                    return;
                }
                if (pollRes.data?.code !== undefined && Number(pollRes.data.code) !== 0) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = String(pollRes.data?.msg || `code=${pollRes.data.code}`);
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, 'ZCode 返回错误');
                    return;
                }
                const d = pollRes.data?.data ?? {};
                if (d.status === 'failed') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = String(d.error || 'ZCode 登录被取消或失败');
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, 'ZCode 登录失败');
                    return;
                }
                if (d.status !== 'ready')
                    return;
                this.stopTimer(session);
                stopped = true;
                const jwt = String(d.token || d.jwt || '').trim();
                const providerBlock = d[cfg.upstreamProvider] ?? {};
                const oauthAccessToken = String(providerBlock.access_token || '').trim();
                let apiKey = String(d.api_key || '').trim();
                // Exact 1:1 coding_key.rs exchange (Intl: POST /api/auth/z/login -> org/proj -> zcode-api-key -> copy secret)
                if (oauthAccessToken) {
                    try {
                        apiKey = await resolveZCodeCodingKey(this.transport, region, session.proxyMode, proxy, oauthAccessToken);
                    }
                    catch (err) {
                        if (!jwt && !apiKey) {
                            session.status = 'failed';
                            session.error = err?.message || `换取 ZCode ${cfg.label} coding_key 失败`;
                            session._internal = undefined;
                            void this.browserManager.close(session.loginId, '换取 coding_key 失败');
                            return;
                        }
                        // Leave apiKey empty so start-plan uses JWT rather than broken OAuth token as coding_key
                    }
                }
                if (!apiKey && !jwt) {
                    session.status = 'failed';
                    session.error = 'ZCode 登录完成但未返回有效 JWT 或 coding_key';
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, '缺少有效凭证');
                    return;
                }
                if (session.status !== 'pending')
                    return;
                let effectiveZCodePlan = apiKey ? 'coding-plan' : 'start-plan';
                if (apiKey && jwt) {
                    try {
                        const monRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                            method: 'GET',
                            url: `${cfg.monitorBase}/api/monitor/usage/quota/limit`,
                            headers: {
                                Accept: 'application/json',
                                'User-Agent': `ZCode/${getEffectiveZCodeAppVersion()}`,
                                'HTTP-Referer': 'https://zcode.z.ai',
                                Authorization: `Bearer ${apiKey}`,
                            },
                            timeoutMs: 6_000,
                        });
                        const hasPaidLimits = monRes.status >= 200 &&
                            monRes.status < 300 &&
                            monRes.data?.success !== false &&
                            Array.isArray(monRes.data?.data?.limits) &&
                            monRes.data.data.limits.length > 0;
                        if (!hasPaidLimits) {
                            effectiveZCodePlan = 'start-plan';
                        }
                    }
                    catch {
                        // keep coding-plan default if probe timed out
                    }
                }
                const userId = String(d.user?.user_id || d.user?.id || decodeJwtUserId(jwt) || '').trim();
                const displayName = String(d.user?.nickname || d.user?.name || d.user?.email || '').trim();
                const account = this.upsertAccountByIdentity(session.channelId, {
                    name: session.accountName.startsWith(session.channelId) && displayName ? displayName : session.accountName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: 3,
                    credentials: {
                        apiKey,
                        jwt,
                        userId,
                        oauthAccessToken,
                        zcodePlan: effectiveZCodePlan,
                    },
                    fingerprint: {
                        deviceMid: crypto.randomUUID(),
                    },
                });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'ZCode 登录成功');
                this.onAccountCreated?.(session.channelId, account.id);
            }
            catch (err) {
                if (stopped || err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    if (session.status === 'pending') {
                        session.status = 'failed';
                        session.error = err?.message || String(err);
                    }
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, stopped ? 'ZCode 建号异常' : '代理不可达');
                }
            }
            finally {
                if (session._internal)
                    session._internal.polling = false;
            }
        }, Math.max(1500, intervalMs));
        session._internal.timer = timer;
    }
    async handleQoderTokenMode(input, loginId, defaultName, now, expiresAt, proxy) {
        const region = input.channelId === 'qoder-intl' ? 'intl' : 'cn';
        const cfg = getQoderRegionConfig(region);
        const rawTok = stripQoderBearer(input.personalToken || input.accessToken || input.apiKey || input.jwt || '');
        if (!rawTok) {
            throw new Error('请输入有效的 Qoder Access Token 或 PAT (pt-...)');
        }
        const doReq = (req) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, req);
        const isPat = isQoderPatToken(rawTok) || isQoderPatToken(input.personalToken);
        if (!isPat) {
            return this.handleDirectTokenMode(input, loginId, defaultName, now, expiresAt);
        }
        const machineId = String(input.machineId || crypto.randomUUID()).trim();
        const exchanged = await exchangeQoderPat(doReq, region, rawTok, machineId);
        let profile = null;
        try {
            const info = await fetchQoderUserInfo(doReq, region, exchanged.accessToken);
            profile = info.profile || null;
        }
        catch {
            // best effort
        }
        const claims = decodeQoderJwt(exchanged.accessToken);
        const userId = String(profile?.uid || input.uid || claims.userId || '').trim();
        const email = String(profile?.email || input.email || claims.email || '').trim();
        const profileName = String(profile?.nickName || profile?.name || claims.userName || email || '').trim();
        const customName = (input.accountName || '').trim();
        const accountName = customName || profileName || defaultName;
        const account = this.upsertAccountByIdentity(input.channelId, {
            name: accountName,
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            maxConcurrency: 3,
            credentials: {
                authKind: 'job',
                accessToken: exchanged.accessToken,
                refreshToken: exchanged.refreshToken,
                personalToken: rawTok,
                expiresAt: exchanged.expiresAt,
                ...(exchanged.refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt: exchanged.refreshTokenExpiresAt } : {}),
                ...(userId ? { userId } : {}),
                ...(profileName ? { userName: profileName } : {}),
                ...(email ? { email } : {}),
                ...(profile?.organizationId ? { organizationId: profile.organizationId } : {}),
                ...(profile?.organizationName ? { organizationName: profile.organizationName } : {}),
                machineId,
                endpoint: (input.endpoint || '').trim() || cfg.gatewayBaseUrl,
                openApiBaseUrl: cfg.openApiBaseUrl,
            },
            fingerprint: { machineId },
        });
        const session = {
            loginId,
            channelId: input.channelId,
            mode: 'token',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: account.name,
            status: 'completed',
            state: loginId,
            hint: `${cfg.name} PAT (pt-) 已通过所选代理换取 JobToken 并启用自动续期`,
            accountId: account.id,
            createdAt: now,
            expiresAt,
        };
        this.sessions.set(loginId, session);
        this.onAccountCreated?.(input.channelId, account.id);
        return { ...this.publicSession(session), account };
    }
    startQoderPolling(session, region, proxy) {
        const cfg = getQoderRegionConfig(region);
        const { pkce, nonce } = session._internal;
        const timer = setInterval(async () => {
            if (session._internal?.polling)
                return;
            if (session.status !== 'pending' || Date.now() > session.expiresAt) {
                this.stopTimer(session);
                if (session.status === 'pending') {
                    session.status = 'failed';
                    session.error = `${cfg.name} 远程登录超时`;
                }
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'Qoder 轮询结束');
                return;
            }
            session._internal.polling = true;
            let stopped = false;
            try {
                const qs = new URLSearchParams({
                    nonce,
                    verifier: pkce.verifier,
                    challenge_method: 'S256',
                });
                const pollUrl = `${cfg.openApiBaseUrl}/api/v1/deviceToken/poll?${qs.toString()}`;
                const pollRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                    method: 'GET',
                    url: pollUrl,
                    headers: buildQoderIdentityHeaders(region, pollUrl, undefined, false),
                    timeoutMs: 15_000,
                });
                if (session.status !== 'pending')
                    return;
                if (pollRes.status === 404)
                    return;
                if (pollRes.status === 400 || pollRes.status === 401 || pollRes.status === 403) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = `${cfg.name} OAuth 授权被拒绝 (HTTP ${pollRes.status})`;
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, 'Qoder 登录拒绝');
                    return;
                }
                if (pollRes.status < 200 || pollRes.status >= 300 || !pollRes.data || typeof pollRes.data !== 'object') {
                    return;
                }
                const d = pollRes.data;
                const accessToken = stripQoderBearer(String(d.token || d.access_token || ''));
                if (!accessToken)
                    return;
                const refreshToken = stripQoderBearer(String(d.refresh_token || d.refreshToken || ''));
                this.stopTimer(session);
                stopped = true;
                const nowMs = Date.now();
                const claims = decodeQoderJwt(accessToken);
                const expiresAt = parseQoderTimestampMs(d.expires_at ?? d.expiresAt, d.expires_in ?? d.expiresIn, nowMs) ??
                    claims.expiresAt ??
                    nowMs + QODER_DEFAULT_TOKEN_TTL_MS;
                const refreshTokenExpiresAt = parseQoderTimestampMs(
                    d.refresh_token_expires_at ?? d.refreshTokenExpiresAt,
                    d.refresh_token_expires_in ?? d.refreshTokenExpiresIn,
                    nowMs
                );
                const doReq = (req) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, req);
                let profile = null;
                try {
                    const info = await fetchQoderUserInfo(doReq, region, accessToken);
                    profile = info.profile || null;
                }
                catch {
                    // best effort
                }
                if (session.status !== 'pending')
                    return;
                const userId = String(profile?.uid || d.user_id || d.userId || claims.userId || '').trim();
                const userName = String(profile?.nickName || profile?.name || d.user_name || d.userName || claims.userName || '').trim();
                const email = String(profile?.email || claims.email || '').trim();
                const displayName = userName || email || (userId ? `${cfg.shortName}-${userId.slice(-6)}` : '');
                const account = this.upsertAccountByIdentity(session.channelId, {
                    name: session.accountName.startsWith(session.channelId) && displayName ? displayName : session.accountName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: 3,
                    credentials: {
                        authKind: 'oauth',
                        accessToken,
                        refreshToken,
                        expiresAt,
                        ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
                        ...(userId ? { userId } : {}),
                        ...(userName ? { userName } : {}),
                        ...(email ? { email } : {}),
                        ...(profile?.organizationId ? { organizationId: profile.organizationId } : {}),
                        ...(profile?.organizationName ? { organizationName: profile.organizationName } : {}),
                        endpoint: cfg.gatewayBaseUrl,
                        openApiBaseUrl: cfg.openApiBaseUrl,
                    },
                });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, `${cfg.name} 登录成功`);
                this.onAccountCreated?.(session.channelId, account.id);
            }
            catch (err) {
                if (stopped || err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    if (session.status === 'pending') {
                        session.status = 'failed';
                        session.error = err?.message || String(err);
                    }
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, stopped ? 'Qoder 建号异常' : '代理不可达');
                }
            }
            finally {
                if (session._internal)
                    session._internal.polling = false;
            }
        }, 2000);
        session._internal.timer = timer;
    }
    async startDoubaoBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        if (!this.browserManager.isAvailable()) {
            throw new Error('当前服务器未检测到可用的 Chromium 环境，无法使用「云端官方页面登录」，请切换为「极速纯接口扫码登录」或「手动粘贴 Cookie」');
        }
        const isWork = input.channelId === 'doubao-work';
        const session = {
            loginId,
            channelId: input.channelId,
            mode: 'poll',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: `${DOUBAO_ORIGIN}/chat/`,
            exitLabel,
            hint: `正在通过 ${exitLabel} 打开豆包官方登录页并自动唤起登录弹窗…`,
            createdAt: now,
            expiresAt,
            _internal: {
                deviceId: String(input.deviceId || '').trim(),
                modalOpened: false,
                modalAttempts: 0,
                verifyFailures: 0,
                finalizing: false,
            },
        };
        this.sessions.set(loginId, session);
        try {
            await this.openCloudBrowser(session.channelId, session.loginId);
            session.hint = isWork
                ? `云端隔离浏览器已通过 ${exitLabel} 打开豆包官方登录页（自带完整防风控签名）：请在下方画面中扫码（豆包/抖音/飞书）或用手机验证码登录，成功后将自动采集全量 Cookie 并同步工作模式目录…`
                : `云端隔离浏览器已通过 ${exitLabel} 打开豆包官方登录页（自带完整防风控签名）：请在下方画面中扫码（豆包/抖音/飞书）或用手机验证码登录，成功后将自动采集全量 Cookie 与真实设备上下文入库…`;
        } catch (err) {
            this.sessions.delete(loginId);
            throw err;
        }
        this.startDoubaoBrowserPolling(session, proxy);
        return this.publicSession(session);
    }
    startDoubaoBrowserPolling(session, proxy) {
        const timer = setInterval(async () => {
            if (session.status !== 'pending') { this.stopTimer(session); return; }
            if (Date.now() > session.expiresAt) {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = '豆包云端官方页面登录已超时，请重新发起';
                session._internal = undefined;
                void this.browserManager.close(session.loginId, '登录超时');
                return;
            }
            const internal = session._internal;
            if (!internal || internal.polling || internal.finalizing) return;
            internal.polling = true;
            try {
                const browser = this.browserManager.get(session.loginId);
                if (!browser || browser.isClosed) {
                    internal.modalOpened = false;
                    internal.modalAttempts = 0;
                    session.hint = '云端浏览器窗口已关闭，如需继续请点击上方「改用云端同代理浏览器打开」重新打开，或取消后重新发起。';
                    return;
                }
                // Best-effort: click top "登录" button once to surface the official QR/SMS modal automatically
                if (!internal.modalOpened && internal.modalAttempts < 8) {
                    internal.modalAttempts += 1;
                    const clickRes = await browser.evaluate(`(() => {
                        const bodyText = document.body ? (document.body.innerText || '') : '';
                        if (/登录以解锁更多功能|打开\s*豆包.*扫码登录|手机号登录/.test(bodyText)) {
                            return { alreadyOpen: true };
                        }
                        const btns = [...document.querySelectorAll('button')].filter((el) => {
                            const t = (el.innerText || '').trim();
                            const r = el.getBoundingClientRect();
                            return t === '登录' && r.width > 20 && r.height > 18 && r.width < 260;
                        });
                        if (btns[0]) {
                            btns[0].click();
                            return { clicked: true };
                        }
                        return { clicked: false };
                    })()`, 2000);
                    if (clickRes?.alreadyOpen || clickRes?.clicked) {
                        internal.modalOpened = true;
                        if (clickRes?.clicked) {
                            setTimeout(() => { void browser.captureSingleFrame?.(); }, 700);
                        }
                    }
                }
                // Inspect all browser cookies on *.doubao.com (includes HttpOnly sessionid/sessionid_ss/ttwid)
                const rawCookies = await browser.getCookies();
                const doubaoCookies = (Array.isArray(rawCookies) ? rawCookies : []).filter((c) => {
                    const dom = String(c?.domain || '').trim().toLowerCase();
                    return (dom === 'doubao.com' || dom.endsWith('.doubao.com')) && String(c?.value || '').trim() !== '';
                });
                const hasAuthCookie = doubaoCookies.some((c) => {
                    const n = String(c?.name || '').trim().toLowerCase();
                    return n === 'sessionid' || n === 'sessionid_ss' || n === 'sid_tt';
                });
                if (!hasAuthCookie) return;

                const cookieHeader = normalizeDoubaoCookieString(doubaoCookies);
                const isWork = session.channelId === 'doubao-work';
                const hasExplicitDesktopDevice = Boolean(isWork && internal.deviceId);
                const parsed = parseDoubaoSessionInput({
                    cookieHeader,
                    deviceId: internal.deviceId || '',
                    clientProfile: hasExplicitDesktopDevice ? 'desktop' : 'web',
                }, { defaultProfile: hasExplicitDesktopDevice ? 'desktop' : 'web' });
                if (!parsed.hasSession) return;

                const doReq = (opts) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, opts);
                let identity = null;
                try {
                    identity = await fetchDoubaoIdentity(doReq, parsed.credentials);
                } catch (idErr) {
                    if (idErr?.name === 'EgressProxyUnreachableError' || idErr?.name === 'EgressProxyMissingError') {
                        throw idErr;
                    }
                    // Cookies may still be settling during post-login redirect; allow a few ticks before retrying cleanly
                    internal.verifyFailures = (internal.verifyFailures || 0) + 1;
                    if (internal.verifyFailures <= 4) {
                        session.hint = '已检测到豆包登录 Cookie，等待页面跳转完成并校验身份…';
                        return;
                    }
                }

                internal.finalizing = true;
                this.stopTimer(session);
                session.hint = identity?.name
                    ? `已检测到豆包登录成功（${identity.name}），正在同步设备上下文与模型目录…`
                    : '已检测到豆包登录 Cookie，正在同步设备上下文与模型目录…';

                // Extract live _ROUTER_DATA from the already-loaded official page as bonus context
                const pageCtx = await browser.evaluate(`(() => {
                    const layout = window._ROUTER_DATA?.loaderData?.chat_layout?.chat_layout || {};
                    return {
                        webId: String(layout?.launchCore?.web_id || '').trim(),
                        pcVersion: String(layout?.pc_version || '').trim(),
                        aid: String(layout?.aid || '').trim(),
                    };
                })()`, 2000);

                const seedCreds = {
                    ...parsed.credentials,
                    ...(identity?.userId ? { userId: identity.userId } : {}),
                    ...(pageCtx?.webId && !parsed.credentials.webId ? { webId: pageCtx.webId } : {}),
                    ...(pageCtx?.webId && !parsed.credentials.deviceId && !hasExplicitDesktopDevice ? { deviceId: pageCtx.webId } : {}),
                    ...(pageCtx?.pcVersion && !parsed.credentials.clientVersion ? { clientVersion: pageCtx.pcVersion } : {}),
                };
                const { credentials: synced } = await bootstrapDoubaoSession(doReq, seedCreds, { isWork });
                const displayName = identity?.name || session.accountName;
                const account = this.upsertAccountByIdentity(session.channelId, {
                    name: session.accountName.startsWith(`${session.channelId}-`) ? displayName : session.accountName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: isWork ? 1 : 2,
                    credentials: synced,
                });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, '豆包登录成功');
                this.onAccountCreated?.(session.channelId, account.id);
            } catch (err) {
                if (internal.finalizing || err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = err?.message || String(err);
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, '豆包登录失败');
                }
            } finally {
                if (session._internal) session._internal.polling = false;
            }
        }, 1500);
        session._internal.timer = timer;
    }
    async startDoubaoQrLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        const doReq = (opts) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, opts);
        const qrState = await initDoubaoQrLogin(doReq);
        const isWork = input.channelId === 'doubao-work';
        const session = {
            loginId,
            channelId: input.channelId,
            mode: 'qr',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: qrState.authUrl,
            qrDataUrl: qrState.qrDataUrl,
            exitLabel,
            hint: isWork
                ? '请使用手机「豆包」App 扫描下方二维码（约 60 秒有效）；若触发二次验证请改用「云端官方页面登录」…'
                : '请使用手机「豆包」App 扫描下方二维码（约 60 秒有效）；若触发二次验证请改用「云端官方页面登录」…',
            createdAt: now,
            expiresAt: Math.min(expiresAt, now + 180_000),
            _internal: { qrState, deviceId: String(input.deviceId || '').trim(), consecutiveErrors: 0 },
        };
        this.sessions.set(loginId, session);
        this.startDoubaoQrPolling(session, proxy);
        return this.publicSession(session);
    }
    startDoubaoQrPolling(session, proxy) {
        const timer = setInterval(async () => {
            if (session.status !== 'pending') { this.stopTimer(session); return; }
            if (Date.now() > session.expiresAt) {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = '豆包登录二维码已超时过期，请重新发起或切换「云端官方页面登录」';
                session._internal = undefined;
                return;
            }
            const internal = session._internal;
            if (!internal || internal.polling) return;
            internal.polling = true;
            let confirmed = false;
            try {
                const doReq = (opts) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, opts);
                const r = await pollDoubaoQrLogin(doReq, internal.qrState);
                internal.consecutiveErrors = 0;
                if (r.state === 'scanned' && r.hint) {
                    session.hint = r.hint;
                    return;
                }
                if (r.state === 'expired' || r.state === 'failed') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = r.error || '豆包二维码登录未完成，请重试或切换「云端官方页面登录」';
                    session._internal = undefined;
                    return;
                }
                if (r.state !== 'confirmed') return;
                confirmed = true;
                this.stopTimer(session);
                session.hint = '扫码已确认，正在校验豆包账号身份并同步设备上下文…';
                const isWork = session.channelId === 'doubao-work';
                const hasExplicitDesktopDevice = Boolean(isWork && internal.deviceId);
                const parsed = parseDoubaoSessionInput({
                    cookieHeader: r.cookieHeader,
                    deviceId: internal.deviceId || '',
                    ...(internal.qrState?.webId ? { webId: internal.qrState.webId } : {}),
                    clientProfile: hasExplicitDesktopDevice ? 'desktop' : 'web',
                }, { defaultProfile: hasExplicitDesktopDevice ? 'desktop' : 'web' });
                if (!parsed.hasSession) {
                    throw new Error('扫码已确认但未提取到有效 sessionid Cookie，请切换为「云端官方页面登录」');
                }
                let identity = null;
                try { identity = await fetchDoubaoIdentity(doReq, parsed.credentials); } catch {}
                const { credentials: synced } = await bootstrapDoubaoSession(doReq, {
                    ...parsed.credentials,
                    ...(identity?.userId ? { userId: identity.userId } : {}),
                }, { isWork });
                const displayName = identity?.name || session.accountName;
                const account = this.upsertAccountByIdentity(session.channelId, {
                    name: session.accountName.startsWith(`${session.channelId}-`) ? displayName : session.accountName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: isWork ? 1 : 2,
                    credentials: synced,
                });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                this.onAccountCreated?.(session.channelId, account.id);
            } catch (err) {
                if (confirmed || err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = err?.message || String(err);
                    session._internal = undefined;
                    return;
                }
                internal.consecutiveErrors = (internal.consecutiveErrors || 0) + 1;
                if (internal.consecutiveErrors >= 6) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = `豆包扫码状态轮询连续失败: ${err?.message || String(err)}（建议切换为「云端官方页面登录」）`;
                    session._internal = undefined;
                }
            } finally {
                if (session._internal) session._internal.polling = false;
            }
        }, 2000);
        session._internal.timer = timer;
    }
    async startMuseAiBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        if (!this.browserManager.isAvailable()) {
            throw new Error('当前服务器未检测到可用的 Chromium 环境，请切换为「粘贴 muse.ai Cookie / wss:// 链接入库」');
        }
        // https://muse.ai/login returns HTTP 401 JSON; the live Meta OIDC / email / SMS login UI starts at https://muse.ai/
        const loginUrl = `${MUSE_AI_ORIGIN}/`;
        const session = {
            loginId,
            channelId: 'muse-ai',
            mode: 'poll',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: loginUrl,
            exitLabel,
            hint: `正在通过 ${exitLabel} 打开 Muse.ai (${loginUrl})…`,
            createdAt: now,
            expiresAt,
            _internal: {
                polling: false,
                finalizing: false,
                firstSessAt: 0,
                verifyFailures: 0,
                transientFailures: 0,
                baseUrl: String(input.baseUrl || '').trim() || MUSE_AI_ORIGIN,
            },
        };
        this.sessions.set(loginId, session);
        try {
            await this.openCloudBrowser('muse-ai', loginId, { allowGoogleOAuth: Boolean(input.allowGoogleOAuth) });
            session.hint = `云端隔离浏览器已通过 ${exitLabel} 打开 Muse.ai：请完成手机号/邮箱或 Meta 登录，进入对话页后将自动校验会话并捕获 hatch_sess 与 One-Tap 续签凭据入库…`;
        } catch (err) {
            this.sessions.delete(loginId);
            void this.browserManager.close(loginId, '启动失败清理');
            throw err;
        }
        this.startMuseAiBrowserPolling(session, proxy);
        return this.publicSession(session);
    }
    startMuseAiBrowserPolling(session, proxy) {
        const pollIntervalMs = (process.env.NODE_ENV === 'test' || process.env.VITEST) ? 50 : 2000;
        const oneTapGraceMs = (process.env.NODE_ENV === 'test' || process.env.VITEST) ? 60 : 2500;
        const timer = setInterval(async () => {
            if (session.status !== 'pending') { this.stopTimer(session); return; }
            if (Date.now() > session.expiresAt) {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = 'Muse.ai 云端浏览器登录已超时，请重新发起';
                session._internal = undefined;
                void this.browserManager.close(session.loginId, '登录超时');
                return;
            }
            const internal = session._internal;
            if (!internal || internal.polling || internal.finalizing) return;
            internal.polling = true;
            try {
                const browser = this.browserManager.get(session.loginId);
                if (!browser || browser.isClosed) {
                    session.hint = '云端浏览器窗口已关闭，如需继续请点击上方「改用云端同代理浏览器打开」重新打开，或取消后重新发起。';
                    return;
                }
                const rawCookies = await browser.getCookies();
                const museCookies = (Array.isArray(rawCookies) ? rawCookies : []).filter((c) => {
                    const normDom = String(c?.domain || '').trim().toLowerCase().replace(/^\./, '');
                    return (normDom === 'muse.ai' || normDom.endsWith('.muse.ai')) && String(c?.value || '').trim() !== '';
                });
                const sessCookie = museCookies.find((c) => c.name === 'hatch_sess');
                if (!sessCookie?.value) return;

                const hasOneTap = museCookies.some((c) => c.name === '__Host-hatch_one_tap' && String(c.value || '').trim() !== '');
                if (!hasOneTap) {
                    if (!internal.firstSessAt) {
                        internal.firstSessAt = Date.now();
                        session.hint = '已检测到 hatch_sess 登录态，等待页面写入 One-Tap 续签 Cookie 并校验会话…';
                        return;
                    }
                    if (Date.now() - internal.firstSessAt < oneTapGraceMs) {
                        return;
                    }
                }

                const parsed = parseMuseAiAuthInput(JSON.stringify(museCookies));
                if (!parsed.hasCredential) return;
                let finalCreds = {
                    ...parsed.credentials,
                    ...(internal.baseUrl && internal.baseUrl !== MUSE_AI_ORIGIN ? { baseUrl: internal.baseUrl } : {}),
                };
                let sessionStatus = '';
                let vmState = '';
                let issueText = '';
                if (typeof this.transport?.requestWithExplicitProxy === 'function') {
                    try {
                        const proxyTransport = {
                            requestJson: (_acc, opts) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, opts),
                        };
                        const info = await renewMuseAiSessionHttp(proxyTransport, null, finalCreds, { wakeVm: false });
                        sessionStatus = String(info.session?.status || '').trim();
                        vmState = String(info.vmState || '').trim();
                        issueText = String(info.issueText || '').trim();
                        finalCreds = {
                            ...finalCreds,
                            ...(info.cookieHeader ? { cookieHeader: info.cookieHeader } : {}),
                            ...(info.hatchSess ? { hatchSess: info.hatchSess } : {}),
                            ...(info.vmId ? { vmId: info.vmId } : {}),
                            ...(info.cookieHeader?.includes('__Host-hatch_one_tap=') ? { hasOneTap: true } : {}),
                            refreshedAt: Date.now(),
                        };
                    } catch (verifyErr) {
                        if (verifyErr?.name === 'EgressProxyUnreachableError' || verifyErr?.name === 'EgressProxyMissingError') {
                            session.hint = `已捕获 hatch_sess，但代理不可达：${verifyErr.message}`;
                            return;
                        }
                        if (verifyErr?.status === 401 || verifyErr?.status === 403 || verifyErr?.code === 'MUSE_AUTH_EXPIRED') {
                            internal.verifyFailures = (internal.verifyFailures || 0) + 1;
                            if (internal.verifyFailures <= 5) {
                                session.hint = '已检测到 hatch_sess，等待登录跳转完成并校验会话…';
                                return;
                            }
                            internal.verifyFailures = 0;
                            internal.firstSessAt = 0;
                            session.hint = '检测到的 Cookie 尚未通过 /api/session 校验，请确认已在页面内完成登录…';
                            return;
                        }
                        internal.transientFailures = (internal.transientFailures || 0) + 1;
                        if (internal.transientFailures <= 2) {
                            session.hint = '已检测到 hatch_sess，正在重试校验 Muse.ai 会话状态…';
                            return;
                        }
                    }
                }

                internal.finalizing = true;
                this.stopTimer(session);
                const idSuffix = String(finalCreds.vmId || finalCreds.hatchSess || 'web').slice(-6);
                const derivedName = session.accountName.startsWith('muse-ai-')
                    ? `Muse.ai-${idSuffix}`
                    : session.accountName;
                const account = this.upsertAccountByIdentity('muse-ai', {
                    name: derivedName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: 2,
                    credentials: finalCreds,
                });
                const okParts = [
                    finalCreds.hasOneTap ? '已含 One-Tap 免密续签' : '已捕获 hatch_sess',
                    sessionStatus === 'assigned'
                        ? `工作区已分配${vmState ? ` (${vmState})` : ''}`
                        : (issueText ? `无访问权限：${issueText}` : (sessionStatus ? `状态=${sessionStatus}` : '')),
                ].filter(Boolean);
                session.hint = `Muse.ai 云端浏览器登录成功：${okParts.join(' · ')}`;
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'Muse.ai 登录成功');
                this.onAccountCreated?.('muse-ai', account.id);
            } catch (err) {
                if (internal.finalizing) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = err?.message || 'Muse.ai Cookie 解析失败';
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, '登录失败');
                }
            } finally {
                if (session._internal) session._internal.polling = false;
            }
        }, pollIntervalMs);
        session._internal.timer = timer;
    }
    async startModelScopeBrowserLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        if (!this.browserManager.isAvailable()) {
            throw new Error('当前服务器未检测到可用的 Chromium 环境，请切换为「ms- 令牌 / m_session_id 粘贴导入」');
        }
        const region = 'cn';
        const site = MODELSCOPE_SITES[region];
        const loginUrl = appendInviteQueryParam(`${site.webOrigin}/login`, 'inviteCode', input.inviteCode);
        const session = {
            loginId,
            channelId: input.channelId,
            mode: 'poll',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: loginUrl,
            exitLabel,
            hint: `正在通过 ${exitLabel} 打开 ${site.name} 登录页…`,
            createdAt: now,
            expiresAt,
            _internal: { region, site, polling: false, finalizing: false },
        };
        this.sessions.set(loginId, session);
        try {
            await this.openCloudBrowser(input.channelId, loginId);
            session.hint = `云端隔离浏览器已通过 ${exitLabel} 打开 ${site.badge}：请在下方画面完成登录，成功后将自动捕获 m_session_id Cookie 并同步魔粒余额入库…`;
        } catch (err) {
            this.sessions.delete(loginId);
            throw err;
        }
        this.startModelScopeBrowserPolling(session, proxy);
        return this.publicSession(session);
    }
    startModelScopeBrowserPolling(session, proxy) {
        const timer = setInterval(async () => {
            if (session.status !== 'pending') { this.stopTimer(session); return; }
            if (Date.now() > session.expiresAt) {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = '魔搭云端浏览器登录已超时，请重新发起';
                session._internal = undefined;
                void this.browserManager.close(session.loginId, '登录超时');
                return;
            }
            const internal = session._internal;
            if (!internal || internal.polling || internal.finalizing) return;
            internal.polling = true;
            try {
                const browser = this.browserManager.get(session.loginId);
                if (!browser || browser.isClosed) {
                    session.hint = '云端浏览器窗口已关闭，如需继续请重新打开或取消后重新发起。';
                    return;
                }
                const rawCookies = await browser.getCookies();
                let mSessionId = '';
                for (const c of (Array.isArray(rawCookies) ? rawCookies : [])) {
                    const name = String(c?.name || '').trim();
                    const dom = String(c?.domain || '').trim().toLowerCase();
                    if (name === 'm_session_id' && (dom.includes('modelscope.cn') || dom.includes('modelscope.ai')) && String(c?.value || '').trim()) {
                        mSessionId = String(c.value).trim();
                        break;
                    }
                }
                if (!mSessionId) return;
                const { region, site } = internal;
                const cookieHeaders = {
                    Accept: 'application/json',
                    'User-Agent': getModelScopeWebUa(),
                    'Accept-Language': region === 'cn' ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
                    Cookie: `m_session_id=${mSessionId}`,
                    Origin: site.webOrigin,
                    Referer: `${site.webOrigin}/`,
                };
                const probeRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                    method: 'GET',
                    url: `${site.webOrigin}/api/v1/users/login/info`,
                    headers: cookieHeaders,
                    timeoutMs: 15_000,
                });
                const ok = probeRes.status >= 200 && probeRes.status < 300 && !isModelScopeEnvelopeFailed(probeRes.data);
                if (!ok) return;
                const extracted = extractModelScopeIdentity(probeRes.data);
                if (!extracted.havanaId) return;

                internal.finalizing = true;
                this.stopTimer(session);
                session.hint = '已捕获 ModelScope m_session_id，正在同步魔粒余额并入库…';
                let moli = null;
                try {
                    const bRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
                        method: 'GET',
                        url: `${site.webOrigin}/openapi/v1/magicubes/balance`,
                        headers: cookieHeaders,
                        timeoutMs: 10_000,
                    });
                    const bd = bRes.data?.Data ?? bRes.data?.data ?? {};
                    if (bd.available_balance != null && Number.isFinite(Number(bd.available_balance))) {
                        moli = Number(bd.available_balance);
                    }
                } catch {}
                const targetId = `${session.channelId}-${extracted.havanaId}`;
                const existingAcc = this.accountRepo.getById(session.channelId, targetId);
                const finalName = !session.accountName.startsWith(`${session.channelId}-`)
                    ? session.accountName
                    : (extracted.displayName || `${site.shortName}-${extracted.havanaId.slice(-6)}`);
                const account = existingAcc
                    ? this.accountRepo.update(session.channelId, existingAcc.id, {
                        name: finalName || existingAcc.name,
                        proxyMode: session.proxyMode,
                        proxyId: session.proxyId,
                        remainCredits: moli !== null ? moli : existingAcc.remainCredits,
                        cooldownUntil: null,
                        lastError: null,
                        credentials: { ...existingAcc.credentials, accessToken: mSessionId, userId: extracted.havanaId, authType: 'session' },
                    })
                    : this.accountRepo.create(session.channelId, {
                        id: targetId,
                        name: finalName,
                        proxyMode: session.proxyMode,
                        proxyId: session.proxyId,
                        remainCredits: moli,
                        credentials: { accessToken: mSessionId, userId: extracted.havanaId, authType: 'session' },
                    });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'ModelScope 登录成功');
                this.onAccountCreated?.(session.channelId, account.id);
            } catch (err) {
                if (internal.finalizing) {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = err?.message || String(err);
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, 'ModelScope 登录失败');
                }
            } finally {
                if (session._internal) session._internal.polling = false;
            }
        }, 1500);
        session._internal.timer = timer;
    }
    async startCodexOAuthLogin(input, loginId, defaultName, now, expiresAt, exitLabel, proxy) {
        const pkce = generatePkcePair();
        const state = crypto.randomBytes(24).toString('hex');
        const redirectPort = 1455;
        let callbackServer = null;
        try {
            const bound = await new Promise((resolve, reject) => {
                const srv = http.createServer((req, res) => {
                    const reqUrl = new URL(req.url || '/', `http://localhost:${redirectPort}`);
                    if (!reqUrl.pathname.startsWith('/auth/callback')) {
                        res.writeHead(404).end('Not found');
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
                        .end('<!doctype html><meta charset="utf-8"><title>Codex 授权成功</title><body style="font-family:sans-serif;padding:32px"><h3>OpenAI Codex 授权已收到</h3><p>正在自动换取 Token 并入库，请稍候…</p></body>');
                    const curPre = this.sessions.get(loginId);
                    if (!curPre || curPre.status !== 'pending' || curPre._internal?.submitting) return;
                    void this.submitCallback('codex', loginId, reqUrl.toString()).catch((err) => {
                        const cur = this.sessions.get(loginId);
                        const msg = String(err?.message || '');
                        if (!cur || cur.status !== 'pending' || cur._internal?.submitting || /正在处理|已结束|无法重复提交/.test(msg)) return;
                        cur.status = 'failed';
                        cur.error = msg || 'Codex 回调换证失败';
                        this.stopTimer(cur);
                        cur._internal = undefined;
                        void this.browserManager.close(loginId, '回调换证失败');
                    });
                });
                srv.unref();
                srv.once('error', reject);
                srv.listen(redirectPort, '127.0.0.1', () => resolve({ server: srv, port: redirectPort }));
            });
            callbackServer = bound.server;
        } catch {
            callbackServer = null;
        }
        const redirectUri = `http://localhost:${redirectPort}/auth/callback`;
        const authUrlObj = new URL('https://auth.openai.com/oauth/authorize');
        authUrlObj.searchParams.set('response_type', 'code');
        authUrlObj.searchParams.set('client_id', CODEX_OAUTH_CLIENT_ID);
        authUrlObj.searchParams.set('redirect_uri', redirectUri);
        authUrlObj.searchParams.set('scope', CODEX_SCOPE);
        authUrlObj.searchParams.set('code_challenge', pkce.challenge);
        authUrlObj.searchParams.set('code_challenge_method', 'S256');
        authUrlObj.searchParams.set('id_token_add_organizations', 'true');
        authUrlObj.searchParams.set('codex_cli_simplified_flow', 'true');
        authUrlObj.searchParams.set('state', state);
        const session = {
            loginId,
            channelId: 'codex',
            mode: 'paste_callback',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: authUrlObj.toString(),
            state,
            exitLabel,
            hint: '在云端隔离浏览器中登录 ChatGPT 账号并授权后将自动拦截回调换证；若使用本地无痕浏览器，跳转 localhost:1455 失败页后复制完整地址栏 URL 粘贴到下方即可。',
            createdAt: now,
            expiresAt,
            _internal: { codeVerifier: pkce.verifier, redirectUri, state, callbackServer, submitting: false },
        };
        this.sessions.set(loginId, session);
        await this.maybeLaunchCloudBrowser(input, session);
        return this.publicSession(session);
    }
    async completeCodexCallback(loginId, session, proxy, rawCallbackUrl) {
        const internal = session._internal;
        if (!internal) {
            throw new Error('Codex 登录会话上下文已失效，请重新发起登录');
        }
        let parsed;
        try {
            parsed = new URL(rawCallbackUrl);
        } catch {
            throw new Error('回调 URL 格式无效，请粘贴完整的 http://localhost:1455/auth/callback?code=... 地址');
        }
        const errCode = parsed.searchParams.get('error');
        if (errCode) {
            throw new Error(`OpenAI 授权被拒绝: ${parsed.searchParams.get('error_description') || errCode}`);
        }
        const code = String(parsed.searchParams.get('code') || '').trim();
        const cbState = String(parsed.searchParams.get('state') || '').trim();
        if (!code) throw new Error('回调 URL 缺少 code 参数');
        if (internal.state && cbState && cbState !== internal.state) {
            throw new Error('OAuth state 校验不匹配，请重新发起登录');
        }
        const form = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: CODEX_OAUTH_CLIENT_ID,
            code,
            redirect_uri: internal.redirectUri,
            code_verifier: internal.codeVerifier,
        });
        const tokRes = await this.transport.requestWithExplicitProxy(session.proxyMode, proxy, {
            method: 'POST',
            url: CODEX_TOKEN_URL,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: form.toString(),
            timeoutMs: 20_000,
        });
        const td = tokRes.data || {};
        if (tokRes.status < 200 || tokRes.status >= 300 || !td.access_token) {
            throw new Error(`Codex 换取 Token 失败 (HTTP ${tokRes.status}): ${td.error_description || td.error || tokRes.rawText.slice(0, 160)}`);
        }
        const built = buildCodexTokenCredentials({
            accessToken: td.access_token,
            refreshToken: td.refresh_token || '',
            idToken: td.id_token || '',
        });
        const tail = String(built.credentials.email || built.credentials.accountId || '').slice(-8);
        const finalName = session.accountName.startsWith('codex-')
            ? `Codex-${tail || Date.now().toString().slice(-4)}`
            : session.accountName;
        const account = this.upsertAccountByIdentity('codex', {
            name: finalName,
            proxyMode: session.proxyMode,
            proxyId: session.proxyId,
            maxConcurrency: 2,
            credentials: built.credentials,
        });
        this.stopTimer(session);
        session.status = 'completed';
        session.accountId = account.id;
        session._internal = undefined;
        void this.browserManager.close(loginId, 'Codex OAuth 登录成功');
        this.onAccountCreated?.('codex', account.id);
        return { session: this.publicSession(session), account };
    }
    async startMagpieDeviceLogin(input, loginId, defaultName, now, _expiresAt, exitLabel, proxy) {
        const cid = input.channelId;
        const doReq = (opts) => this.transport.requestWithExplicitProxy(input.proxyMode, proxy, opts);
        if (cid !== 'muse') {
            throw new Error(`不支持设备码授权的渠道: ${cid}`);
        }
        const flow = await initMuseDeviceLogin(doReq);
        const label = 'Meta Muse Code';
        const session = {
            loginId,
            channelId: cid,
            mode: 'poll',
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            accountName: defaultName,
            status: 'pending',
            authUrl: flow.authUrl,
            ...(flow.userCode ? { userCode: flow.userCode } : {}),
            exitLabel,
            hint: flow.userCode
                ? `请在浏览器打开授权链接并输入/确认设备码 ${flow.userCode}，授权通过后 ${label} 账号将自动入库…`
                : `请在浏览器打开授权链接并确认登录，授权通过后 ${label} 账号将自动入库…`,
            createdAt: now,
            expiresAt: flow.expiresAt || (now + 10 * 60_000),
            _internal: { flow, label },
        };
        this.sessions.set(loginId, session);
        this.startMagpieDevicePolling(session, proxy);
        await this.maybeLaunchCloudBrowser(input, session);
        return this.publicSession(session);
    }
    startMagpieDevicePolling(session, proxy) {
        const cid = session.channelId;
        const intervalMs = Math.max(2500, Number(session._internal?.flow?.intervalMs) || 5000);
        const timer = setInterval(async () => {
            if (session.status !== 'pending') { this.stopTimer(session); return; }
            if (Date.now() > session.expiresAt) {
                this.stopTimer(session);
                session.status = 'failed';
                session.error = `${session._internal?.label || cid} 设备码授权已超时，请重新发起`;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, '授权超时');
                return;
            }
            if (!session._internal || session._internal.polling) return;
            session._internal.polling = true;
            try {
                const doReq = (opts) => this.transport.requestWithExplicitProxy(session.proxyMode, proxy, opts);
                const flow = session._internal.flow;
                const pollRes = await pollMuseDeviceLogin(doReq, flow.deviceCode);
                if (pollRes.status === 'pending' || pollRes.status === 'slow_down') return;
                if (pollRes.status === 'failed' || pollRes.status === 'expired') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = pollRes.error || `${session._internal?.label || cid} 授权失败`;
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, '授权失败');
                    return;
                }
                if (pollRes.status !== 'approved') return;

                this.stopTimer(session);
                const minted = await mintMuseApiKey(doReq, pollRes.accessToken);
                const creds = {
                    accessToken: pollRes.accessToken,
                    apiKey: minted.apiKey,
                    baseUrl: minted.baseUrl,
                    ...(minted.email ? { email: minted.email } : {}),
                    ...(minted.fullName ? { fullName: minted.fullName } : {}),
                    ...(minted.tierName ? { tierName: minted.tierName } : {}),
                    refreshedAt: Date.now(),
                };
                let finalName = session.accountName;
                if (finalName.startsWith('muse-') && (minted.email || minted.fullName)) {
                    finalName = `Muse-${minted.email || minted.fullName}`;
                }
                const account = this.upsertAccountByIdentity('muse', {
                    name: finalName,
                    proxyMode: session.proxyMode,
                    proxyId: session.proxyId,
                    maxConcurrency: 8,
                    credentials: creds,
                });
                session.status = 'completed';
                session.accountId = account.id;
                session._internal = undefined;
                void this.browserManager.close(session.loginId, 'Meta Muse Code 授权登录成功');
                this.onAccountCreated?.('muse', account.id);
            } catch (err) {
                if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                    this.stopTimer(session);
                    session.status = 'failed';
                    session.error = err?.message || String(err);
                    session._internal = undefined;
                    void this.browserManager.close(session.loginId, '代理异常');
                }
            } finally {
                if (session._internal) session._internal.polling = false;
            }
        }, intervalMs);
        session._internal.timer = timer;
    }
    async shutdown() {
        for (const session of this.sessions.values()) {
            this.stopTimer(session);
            session._internal = undefined;
        }
        this.sessions.clear();
        await this.browserManager.shutdownAll();
    }
}
