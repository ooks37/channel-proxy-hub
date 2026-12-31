import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { randomDesktopDeviceName, randomDesktopModel, randomDigits, randomScreenResolution, } from '../../core/disguise/fingerprint-store.js';
import { getEffectiveNearestExpiryAt } from '../../core/router/account-selector.js';
import { decryptCredentialsJson, encryptCredentialsJson, isCredentialEncryptionEnabled, isEncryptedCredentialsString } from '../../core/security/credential-crypto.js';
function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim())
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function mapRow(row) {
    const quotaDetail = row.quota_detail_json
        ? safeJsonParse(row.quota_detail_json, null)
        : null;
    const rawNearestExpiry = row.nearest_expiry_at != null ? Number(row.nearest_expiry_at) : null;
    const effectiveNearestExpiry = getEffectiveNearestExpiryAt({
        nearestExpiryAt: Number.isFinite(rawNearestExpiry) ? rawNearestExpiry : null,
        quotaDetail,
    }, Date.now());
    const maxConc = Number(row.max_concurrency ?? 2);
    const prio = Number(row.priority ?? 100);
    const credsObj = decryptCredentialsJson(row.credentials_json);
    const rawWeight = row.weight != null ? Number(row.weight) : (row.channel_id === 'custom-api' && credsObj?.weight != null ? Number(credsObj.weight) : 10);
    const safeWeight = Number.isFinite(rawWeight) ? Math.min(100, Math.max(1, Math.round(rawWeight))) : 10;
    return {
        id: String(row.id),
        channelId: row.channel_id,
        name: String(row.name),
        enabled: Number(row.enabled) === 1,
        proxyMode: (row.proxy_mode === 'bound' ? 'bound' : 'direct'),
        proxyId: row.proxy_id != null ? String(row.proxy_id) : null,
        maxConcurrency: Number.isFinite(maxConc) ? Math.max(1, Math.round(maxConc)) : 2,
        priority: Number.isFinite(prio) ? prio : 100,
        weight: safeWeight,
        remainCredits: row.remain_credits != null && Number.isFinite(Number(row.remain_credits)) ? Number(row.remain_credits) : null,
        nearestExpiryAt: effectiveNearestExpiry,
        credentials: credsObj,
        fingerprint: safeJsonParse(row.fingerprint_json, {}),
        quotaDetail,
        checkinState: safeJsonParse(row.checkin_state_json, {}),
        cooldownUntil: row.cooldown_until != null ? Number(row.cooldown_until) : null,
        lastError: row.last_error != null ? String(row.last_error) : null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
function decodeJwtExpMsSafe(token) {
    const s = String(token || '').trim().replace(/^Bearer\s+/i, '').replace(/^Cloud-IDE-JWT\s+/i, '').trim();
    const parts = s.split('.');
    if (parts.length < 2)
        return null;
    try {
        const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        const exp = Number(p?.exp ?? 0);
        if (Number.isFinite(exp) && exp > 0) {
            return exp < 1e11 ? Math.trunc(exp * 1000) : Math.trunc(exp);
        }
    }
    catch {
        // ignore
    }
    return null;
}
function parseCredTimestampMs(raw) {
    if (raw === undefined || raw === null || raw === '')
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    const s = String(raw).trim();
    if (!s)
        return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0)
            return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
        return null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
/**
 * Evaluate exact per-account credential renewal capability across all 14 channels.
 * Status values:
 * - 'renewable': channel supports auto-refresh AND this account has complete renewal materials
 * - 'missing_material': channel supports auto-refresh, but this account lacks RefreshToken / DPoP / PAT
 * - 'permanent': static long-lived API Key / AK-SK / SDK Token (no renewal needed)
 * - 'manual': channel/credential type requires manual re-login or cookie paste upon expiry
 */
export function evaluateAccountRenewal(acc) {
    const channelId = String(acc?.channelId || '');
    const c = (acc && acc.credentials && typeof acc.credentials === 'object') ? acc.credentials : {};
    const str = (...keys) => {
        for (const k of keys) {
            const v = c[k];
            if (typeof v === 'string' && v.trim())
                return v.trim();
        }
        return '';
    };
    const accessToken = str('accessToken', 'access_token', 'token', 'jwt');
    const refreshToken = str('refreshToken', 'refresh_token');
    const personalToken = str('personalToken', 'personal_token');
    const apiKey = str('apiKey', 'api_key');
    const tokenExpiresAt = parseCredTimestampMs(c.expiresAt ?? c.expires_at ?? c.expiration) ??
        decodeJwtExpMsSafe(accessToken);
    const refreshTokenExpiresAt = parseCredTimestampMs(c.refreshExpiresAt ?? c.refreshTokenExpiresAt ?? c.refresh_expires_at) ??
        decodeJwtExpMsSafe(refreshToken);
    const nowMs = Date.now();
    const earliestExp = [tokenExpiresAt, refreshTokenExpiresAt].filter((t) => typeof t === 'number' && t > 0).sort((a, b) => a - b)[0] ?? null;
    const daysLeft = earliestExp ? Math.round(((earliestExp - nowMs) / 86400_000) * 10) / 10 : null;
    const expiringSoon = Boolean(earliestExp && earliestExp - nowMs <= 3 * 86400_000);
    const wrap = (obj) => ({
        ...obj,
        refreshTokenExpiresAt,
        daysLeft,
        expiringSoon,
    });

    if (channelId === 'custom-api') {
        return wrap({
            channelSupportsRefresh: false,
            renewable: false,
            status: 'permanent',
            badge: '固定Key',
            method: '静态 API Key',
            detail: '自定义上游静态 API Key，长期有效无需续期',
            tokenExpiresAt: null,
        });
    }
    if (channelId === 'zcode-cn' || channelId === 'zcode-intl') {
        if (apiKey) {
            return wrap({
                channelSupportsRefresh: false,
                renewable: false,
                status: 'permanent',
                badge: '固定Key',
                method: 'Coding Plan Key',
                detail: '智谱 Coding Plan 固定 API Key，长期有效无需续期',
                tokenExpiresAt: null,
            });
        }
        return wrap({
            channelSupportsRefresh: false,
            renewable: false,
            status: 'manual',
            badge: '静态JWT·不自动续',
            method: 'Start-Plan JWT',
            detail: 'ZCode JWT 无官方 refresh_token 接口，不支持后台自动续期；过期后需重新登录或改填 Coding Plan API Key',
            tokenExpiresAt,
        });
    }
    if (channelId === 'modelscope-cn') {
        const isSdk = str('authType') === 'api-token' || /^ms-/i.test(accessToken);
        if (isSdk) {
            return wrap({
                channelSupportsRefresh: false,
                renewable: false,
                status: 'permanent',
                badge: '固定令牌',
                method: 'SDK Token',
                detail: 'ModelScope SDK 推理令牌 (ms-...)，长期有效无需续期',
                tokenExpiresAt: null,
            });
        }
        return wrap({
            channelSupportsRefresh: false,
            renewable: false,
            status: 'manual',
            badge: 'Cookie·不自动续',
            method: 'Web Cookie',
            detail: '网页 m_session_id Cookie 不支持自动续期，失效后需重新粘贴',
            tokenExpiresAt,
        });
    }
    if (channelId === 'doubao' || channelId === 'doubao-work') {
        const hasCookie = Boolean(str('cookieHeader', 'cookie', 'sessionid'));
        return wrap({
            channelSupportsRefresh: false,
            renewable: false,
            status: hasCookie ? 'cookie_session' : 'missing_material',
            badge: hasCookie ? 'Cookie·不自动续' : '缺 Cookie',
            method: '豆包官方 Cookie',
            detail: hasCookie
                ? '豆包会话 Cookie 无后台自动续期（支持扫码一键更新；触发 710022004 时请在官网验证或重新扫码）'
                : '缺少有效 sessionid Cookie，请使用扫码登录或粘贴 Cookie',
            tokenExpiresAt: null,
        });
    }
    if (channelId === 'codex') {
        if (refreshToken) {
            return wrap({
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '滚动续期·Codex',
                method: 'ChatGPT OAuth RefreshToken',
                detail: '已含 ChatGPT refresh_token，提前 24h 及每 7 天自动滚动续期（+ 401 单飞刷新）；请勿在原机器同时使用同一账号',
                tokenExpiresAt,
            });
        }
        return wrap({
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅 AccessToken',
            detail: '当前 Codex 账号只保存了短期 AccessToken；请补充 refresh_token 以启用自动续期',
            tokenExpiresAt,
        });
    }
    if (channelId === 'aws-quick') {
        const prov = str('quickProvider', 'provider').toLowerCase();
        const isEnt = prov === 'enterprise' || prov === 'gateway';
        if (refreshToken) {
            return wrap({
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: isEnt ? '自动续期·SSO' : '自动续期·AWS',
                method: isEnt ? 'Amazon Quick Enterprise OAuth' : 'Amazon Quick OIDC PKCE',
                detail: '已保存 OIDC RefreshToken，临期提前 30 分钟自动续期（+ 401 自动刷新）',
                tokenExpiresAt,
            });
        }
        return wrap({
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅短期 Token',
            detail: '缺少 refreshToken；建议重新通过 OAuth 登录以启用自动续期',
            tokenExpiresAt,
        });
    }
    if (channelId === 'phanthy-work') {
        const hasRt = Boolean(refreshToken);
        const hasDesktopProof = Boolean(str('desktopInferenceToken'));
        return wrap({
            channelSupportsRefresh: true,
            renewable: hasRt,
            status: hasRt ? 'renewable' : 'missing_refresh',
            badge: hasRt ? (hasDesktopProof ? '自动续期·桌面v2' : '自动续期·OAuth') : '仅访问Token',
            method: hasRt ? 'OAuth2 RT + Ed25519' : '仅 AccessToken',
            detail: hasRt
                ? '已配置 RefreshToken + Ed25519 桌面端密钥，AccessToken 与桌面推理证明均提前自动续期'
                : '仅保存了 AccessToken，过期后需重新登录或补填 RefreshToken',
            tokenExpiresAt,
        });
    }
    if (channelId === 'muse') {
        const hasDca = Boolean(str('accessToken'));
        const hasKey = Boolean(str('apiKey'));
        return wrap({
            channelSupportsRefresh: true,
            renewable: hasDca,
            status: hasDca ? 'renewable' : (hasKey ? 'permanent' : 'missing_material'),
            badge: hasDca ? '自动重签·Muse' : (hasKey ? '静态 LLM Key' : '缺少凭据'),
            method: hasDca ? 'Meta OIDC + 自动签发 LLM Key' : '静态 Model API Key',
            detail: hasDca
                ? '已含 Meta dca: 令牌，定期与 401/403 时自动调用 /muse-code/key 重签 LLM| Key 并刷新 5h/7d 额度'
                : '仅保存静态 LLM| Key（对话正常；使用 OIDC 设备码登录可解锁 5h/7d 额度与自动重签）',
            tokenExpiresAt: null,
        });
    }
    if (channelId === 'muse-ai') {
        const hasCookie = Boolean(str('hatchSess') || str('cookieHeader'));
        const hasWss = Boolean(str('wsUrl'));
        const hasOneTap = Boolean(c.hasOneTap || str('cookieHeader').includes('__Host-hatch_one_tap='));
        return wrap({
            channelSupportsRefresh: hasCookie,
            renewable: hasCookie,
            status: hasOneTap ? 'renewable' : (hasCookie ? 'cookie_session' : (hasWss ? 'manual' : 'missing_material')),
            badge: hasOneTap ? '自动续签·One-Tap' : (hasCookie ? 'Cookie保活' : (hasWss ? '临时wss://' : '缺少凭据')),
            method: hasOneTap ? 'Muse.ai Cookie + One-Tap 30/90d 自动续签' : (hasCookie ? 'Muse.ai hatch_sess Cookie' : 'Muse.ai 直连 Noise WebSocket'),
            detail: hasOneTap
                ? '已含 hatch_sess 与 __Host-hatch_one_tap，每 12 小时自动保活并在 401 时静默续签'
                : hasCookie
                    ? '已配 hatch_sess Cookie，支持纯协议 Noise 对话/生图/生视频与定时 VM 保活（建议登录页勾选 One-Tap 以自动续签）'
                    : hasWss
                        ? '直连 wss:// 链接模式（约 20 小时有效，建议改粘贴含 hatch_sess 的 Cookie）'
                        : '缺少凭据，请粘贴 muse.ai Cookie (hatch_sess=...) 或使用云端浏览器登录',
            tokenExpiresAt: null,
        });
    }
    if (channelId === 'qoder-cn' || channelId === 'qoder-intl') {
        const isPat = /^pt-/i.test(personalToken) || /^pt-/i.test(accessToken);
        if (refreshToken || isPat) {
            return wrap({
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: isPat && !refreshToken ? '自动续期·PAT' : '滚动续期',
                method: isPat ? 'PAT / JobToken 换证' : 'OAuth RefreshToken',
                detail: isPat
                    ? '已含 pt- 个人访问令牌 / RefreshToken，提前 5 天及每 14 天自动换证续期'
                    : '已含 OAuth RefreshToken，提前 5 天及每 14 天自动滚动续期（+ 401 单飞刷新）',
                tokenExpiresAt,
            });
        }
        return wrap({
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺续期凭证',
            method: '仅 AccessToken',
            detail: '通道支持自动续期，但当前账号缺少 RefreshToken 或 pt- 个人令牌；请通过网页 OAuth 登录或补充凭据',
            tokenExpiresAt,
        });
    }
    if (channelId === 'workbuddy-cn' ||
        channelId === 'workbuddy-intl' ||
        channelId === 'raccoon' ||
        channelId === 'trae') {
        if (refreshToken) {
            const cadence = channelId === 'raccoon'
                ? '提前 7 天及每 10 天自动滚动续期（防 AT/RT 同秒过期）+ 401 单飞刷新'
                : channelId === 'trae'
                    ? '提前 24h 及每 15 天自动轮换续期 + 401 单飞刷新'
                    : '提前 5 天及每 14 天自动滚动续期（双保 AT 与 RT）+ 401 单飞刷新';
            return wrap({
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: expiringSoon ? '即将到期·续期中' : '滚动续期',
                method: channelId === 'trae' ? 'ExchangeToken 轮换' : 'RefreshToken 滚动续期',
                detail: `已含 RefreshToken，${cadence}`,
                tokenExpiresAt,
            });
        }
        return wrap({
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺续期凭证',
            method: '仅 AccessToken',
            detail: '通道支持自动续期，但当前账号未保存 RefreshToken；请用远程登录或编辑补充 RefreshToken',
            tokenExpiresAt,
        });
    }
    return wrap({
        channelSupportsRefresh: false,
        renewable: false,
        status: 'manual',
        badge: '需手动换证',
        method: '静态凭证',
        detail: '该凭证暂不支持后台自动续期',
        tokenExpiresAt,
    });
}
export class AccountRepo {
    db;
    channelCache = new Map();
    static CACHE_TTL_MS = 2_000;
    constructor(db, onConfigChange) {
        this.onConfigChange = onConfigChange;
        this.db = db;
    }
    invalidate(channelId = null) {
        if (channelId) {
            this.channelCache.delete(String(channelId));
        }
        else {
            this.channelCache.clear();
        }
    }
    listByChannel(channelId) {
        const key = String(channelId);
        const now = Date.now();
        const hit = this.channelCache.get(key);
        if (hit && now - hit.ts < AccountRepo.CACHE_TTL_MS) {
            return hit.list.map((a) => ({ ...a }));
        }
        const rows = this.db
            .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? ORDER BY priority ASC, created_at ASC')
            .all(key);
        const mapped = rows.map(mapRow);
        this.channelCache.set(key, { ts: now, list: mapped });
        return mapped.map((a) => ({ ...a }));
    }
    getById(channelId, accountId) {
        const key = String(channelId);
        const now = Date.now();
        const hit = this.channelCache.get(key);
        if (hit && now - hit.ts < AccountRepo.CACHE_TTL_MS) {
            const found = hit.list.find((a) => a.id === String(accountId));
            return found ? { ...found } : null;
        }
        const row = this.db
            .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? AND id = ?')
            .get(key, accountId);
        return row ? mapRow(row) : null;
    }
    create(channelId, input) {
        const prefix = `${channelId}-`;
        const rawId = (input.id || '').trim();
        const id = rawId
            ? rawId.startsWith(prefix)
                ? rawId
                : `${prefix}${rawId}`
            : `${prefix}${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const proxyMode = input.proxyMode ?? (input.proxyId ? 'bound' : 'direct');
        const proxyId = proxyMode === 'bound' ? input.proxyId ?? null : null;
        const creds = input.credentials ?? {};
        const fp = {
            ...(input.fingerprint ?? {}),
            deviceId: (typeof input.fingerprint?.deviceId === 'string' && input.fingerprint.deviceId.trim()) ||
                (typeof creds.deviceId === 'string' && creds.deviceId.trim()) ||
                (typeof creds.device_id === 'string' && creds.device_id.trim()) ||
                (channelId === 'trae' ? randomDigits(16) : crypto.randomUUID()),
            machineId: (typeof input.fingerprint?.machineId === 'string' && input.fingerprint.machineId.trim()) ||
                (typeof creds.machineId === 'string' && creds.machineId.trim()) ||
                crypto.randomUUID(),
            deviceMid: (typeof input.fingerprint?.deviceMid === 'string' && input.fingerprint.deviceMid.trim()) ||
                (typeof creds.device_mid === 'string' && creds.device_mid.trim()) ||
                (typeof creds.deviceMid === 'string' && creds.deviceMid.trim()) ||
                crypto.randomUUID(),
            installationId: (typeof input.fingerprint?.installationId === 'string' && input.fingerprint.installationId.trim()) ||
                crypto.randomUUID(),
            deviceName: (typeof input.fingerprint?.deviceName === 'string' && input.fingerprint.deviceName.trim()) ||
                randomDesktopDeviceName(),
            deviceModel: (typeof input.fingerprint?.deviceModel === 'string' && input.fingerprint.deviceModel.trim()) ||
                randomDesktopModel(),
            screenResolution: (typeof input.fingerprint?.screenResolution === 'string' && input.fingerprint.screenResolution.trim()) ||
                randomScreenResolution(),
        };
        const safeMaxConc = Number.isFinite(Number(input.maxConcurrency)) ? Math.max(1, Math.round(Number(input.maxConcurrency))) : 2;
        const safePrio = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100;
        const rawWeightInput = input.weight ?? (channelId === 'custom-api' ? creds?.weight : undefined);
        const safeWeight = rawWeightInput != null && Number.isFinite(Number(rawWeightInput))
            ? Math.min(100, Math.max(1, Math.round(Number(rawWeightInput))))
            : 10;
        this.db
            .prepare(`INSERT INTO channel_accounts
         (id, channel_id, name, enabled, proxy_mode, proxy_id, max_concurrency, priority, weight,
          remain_credits, nearest_expiry_at, credentials_json, fingerprint_json, quota_detail_json,
          checkin_state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, channelId, input.name.trim() || id, input.enabled === false ? 0 : 1, proxyMode, proxyId, safeMaxConc, safePrio, safeWeight, input.remainCredits ?? null, input.nearestExpiryAt ?? null, encryptCredentialsJson(creds), JSON.stringify(fp), input.quotaDetail ? JSON.stringify(input.quotaDetail) : null, '{}', now, now);
        this.invalidate(channelId);
        this.onConfigChange?.();
        return this.getById(channelId, id);
    }
    updateProxyBinding(channelId, accountId, proxyMode, proxyId) {
        this.db
            .prepare(`UPDATE channel_accounts
         SET proxy_mode = ?, proxy_id = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`)
            .run(proxyMode, proxyMode === 'bound' ? proxyId : null, Date.now(), channelId, accountId);
        this.invalidate(channelId);
        this.onConfigChange?.();
        return this.getById(channelId, accountId);
    }
    update(channelId, accountId, patch) {
        const existing = this.getById(channelId, accountId);
        if (!existing)
            return null;
        const nextProxyMode = patch.proxyMode ?? existing.proxyMode;
        const nextProxyId = patch.proxyId !== undefined
            ? patch.proxyId
            : nextProxyMode === 'direct'
                ? null
                : existing.proxyId;
        const safeMaxConc = patch.maxConcurrency != null && Number.isFinite(Number(patch.maxConcurrency))
            ? Math.max(1, Math.round(Number(patch.maxConcurrency)))
            : existing.maxConcurrency;
        const safePrio = patch.priority != null && Number.isFinite(Number(patch.priority))
            ? Number(patch.priority)
            : existing.priority;
        // Ordinary balance, proxy and error writes also advance updated_at. They are not a new login.
        const checkinState = { ...(patch.checkinState ?? existing.checkinState) };
        if (patch.credentials && !isDeepStrictEqual(patch.credentials, existing.credentials)) {
            checkinState.credentialsChangedAt = Date.now();
        } else if (existing.checkinState?.credentialsChangedAt) {
            checkinState.credentialsChangedAt = existing.checkinState.credentialsChangedAt;
        } else delete checkinState.credentialsChangedAt;
        const rawNextWeight = patch.weight !== undefined
            ? patch.weight
            : (channelId === 'custom-api' && patch.credentials?.weight !== undefined ? patch.credentials.weight : existing.weight);
        const safeWeight = rawNextWeight != null && Number.isFinite(Number(rawNextWeight))
            ? Math.min(100, Math.max(1, Math.round(Number(rawNextWeight))))
            : (existing.weight ?? 10);
        this.db
            .prepare(`UPDATE channel_accounts SET
          name = ?, enabled = ?, proxy_mode = ?, proxy_id = ?,
          max_concurrency = ?, priority = ?, weight = ?, remain_credits = ?, nearest_expiry_at = ?,
          credentials_json = ?, fingerprint_json = ?, quota_detail_json = ?,
          checkin_state_json = ?, cooldown_until = ?, last_error = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`)
            .run(patch.name ?? existing.name, (patch.enabled ?? existing.enabled) ? 1 : 0, nextProxyMode, nextProxyMode === 'bound' ? nextProxyId : null, safeMaxConc, safePrio, safeWeight, patch.remainCredits !== undefined ? patch.remainCredits : existing.remainCredits, patch.nearestExpiryAt !== undefined ? patch.nearestExpiryAt : existing.nearestExpiryAt, (() => {
            if (patch.credentials === undefined && existing.credentials?.__decryptionError) {
                const rawRow = this.db.prepare('SELECT credentials_json FROM channel_accounts WHERE channel_id = ? AND id = ?').get(channelId, accountId);
                if (rawRow?.credentials_json) return rawRow.credentials_json;
            }
            return encryptCredentialsJson(patch.credentials ?? existing.credentials);
        })(), JSON.stringify(patch.fingerprint ?? existing.fingerprint), patch.quotaDetail !== undefined
            ? patch.quotaDetail
                ? JSON.stringify(patch.quotaDetail)
                : null
            : existing.quotaDetail
                ? JSON.stringify(existing.quotaDetail)
                : null, JSON.stringify(checkinState), patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil, patch.lastError !== undefined ? patch.lastError : existing.lastError, Date.now(), channelId, accountId);
        this.invalidate(channelId);
        if (patch.credentials !== undefined || patch.enabled !== undefined || patch.proxyId !== undefined || patch.proxyMode !== undefined)
            this.onConfigChange?.();
        return this.getById(channelId, accountId);
    }
    delete(channelId, accountId) {
        const res = this.db
            .prepare('DELETE FROM channel_accounts WHERE channel_id = ? AND id = ?')
            .run(channelId, accountId);
        this.invalidate(channelId);
        this.onConfigChange?.();
        return Number(res.changes) > 0;
    }
    /** Startup one-time backfill so existing accounts never rotate random device IDs per request */
    backfillMissingFingerprints() {
        const rows = this.db.prepare('SELECT * FROM channel_accounts').all();
        let updated = 0;
        for (const row of rows) {
            const acc = mapRow(row);
            const fp = { ...(acc.fingerprint ?? {}) };
            let changed = false;
            if (!fp.deviceId) {
                fp.deviceId =
                    (typeof acc.credentials?.deviceId === 'string' && acc.credentials.deviceId.trim()) ||
                        (typeof acc.credentials?.device_id === 'string' && acc.credentials.device_id.trim()) ||
                        (acc.channelId === 'trae' ? randomDigits(16) : crypto.randomUUID());
                changed = true;
            }
            if (!fp.machineId) {
                fp.machineId =
                    (typeof acc.credentials?.machineId === 'string' && acc.credentials.machineId.trim()) ||
                        (typeof acc.credentials?.machine_id === 'string' && acc.credentials.machine_id.trim()) ||
                        crypto.randomUUID();
                changed = true;
            }
            if (!fp.deviceMid) {
                fp.deviceMid =
                    (typeof acc.credentials?.deviceMid === 'string' && acc.credentials.deviceMid.trim()) ||
                        (typeof acc.credentials?.device_mid === 'string' && acc.credentials.device_mid.trim()) ||
                        crypto.randomUUID();
                changed = true;
            }
            if (!fp.installationId) {
                fp.installationId = crypto.randomUUID();
                changed = true;
            }
            if (!fp.deviceName) {
                fp.deviceName = randomDesktopDeviceName();
                changed = true;
            }
            if (!fp.deviceModel) {
                fp.deviceModel = randomDesktopModel();
                changed = true;
            }
            if (!fp.screenResolution) {
                fp.screenResolution = randomScreenResolution();
                changed = true;
            }
            if (changed) {
                this.db
                    .prepare('UPDATE channel_accounts SET fingerprint_json = ? WHERE channel_id = ? AND id = ?')
                    .run(JSON.stringify(fp), acc.channelId, acc.id);
                updated++;
            }
        }
        if (updated > 0)
            this.invalidate();
        return updated;
    }
    toPublicAccount(acc) {
        const summary = {};
        const redactStr = (s) => (s.length <= 8 ? '****' : `${s.slice(0, 4)}****${s.slice(-4)}`);
        const redactUrlSecrets = (raw) => {
            const s = String(raw || '').trim();
            if (!s)
                return s;
            try {
                const u = new URL(s);
                if (u.username || u.password) {
                    u.username = '***';
                    u.password = '';
                }
                for (const [qk, qv] of Array.from(u.searchParams.entries())) {
                    if (/(key|token|secret|auth|pass|sig|credential)/i.test(qk) && qv) {
                        u.searchParams.set(qk, redactStr(qv));
                    }
                }
                return u.toString();
            }
            catch {
                return s
                    .replace(/\/\/[^/@\s]+@/g, '//***@')
                    .replace(/([?&](?:api_?key|key|token|access_token|secret|auth|password|sig|signature)=)[^&\s]+/gi, '$1***');
            }
        };
        for (const [k, v] of Object.entries(acc.credentials)) {
            if (v == null || v === '')
                continue;
            if (k === '_discoveredModels' && Array.isArray(v)) {
                summary._discoveredModels = v.map(String).filter(Boolean).slice(0, 500);
                continue;
            }
            if (k === 'login' && v && typeof v === 'object') {
                summary[k] = '[已保存会话]';
                continue;
            }
            if (k === 'modelCatalog' && v && typeof v === 'object' && !Array.isArray(v)) {
                summary[k] = `${Object.keys(v).length} 个目录模型`;
                continue;
            }
            if (k === '_keyProfiles' && v && typeof v === 'object' && !Array.isArray(v)) {
                summary._keyProfiles = v;
                continue;
            }
            if (k === 'keyStrategy' || k === 'stripFields' || k === 'extraBodyMode') {
                summary[k] = String(v);
                continue;
            }
            const lower = k.toLowerCase();
            const str = String(v);
            if (k === 'customHeaders' || k === 'extraBodyJson') {
                let parsedObj = null;
                try {
                    const obj = JSON.parse(str);
                    if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedObj = obj;
                } catch {
                    if (k === 'customHeaders') {
                        const tmp = {};
                        for (const line of str.split(/[\r\n]+/)) {
                            const t = line.trim();
                            const ci = t.indexOf(':');
                            if (ci > 0) {
                                const hk = t.slice(0, ci).trim();
                                const hv = t.slice(ci + 1).trim();
                                if (hk && hv && /^[A-Za-z0-9-]+$/.test(hk)) tmp[hk] = hv;
                            }
                        }
                        if (Object.keys(tmp).length > 0) parsedObj = tmp;
                    }
                }
                if (parsedObj) {
                    summary[k] = JSON.stringify(parsedObj, (key, value) => {
                        if (!/(auth|key|token|secret|pass|cookie|bearer|signature)/i.test(key)) return value;
                        return redactStr(value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value));
                    });
                    continue;
                }
                if (k === 'extraBodyJson') {
                    summary[k] = '****';
                    continue;
                }
            }
            if (lower === 'authstyle') {
                summary[k] = str;
                continue;
            }
            if (lower === 'baseurl' || lower === 'endpoint' || lower === 'balanceendpoint' || lower.endsWith('url')) {
                summary[k] = redactUrlSecrets(str);
            }
            else if (lower.includes('token') ||
                lower.includes('key') ||
                lower.includes('jwt') ||
                lower.includes('secret') ||
                lower.includes('password') ||
                lower.includes('cookie') ||
                lower.includes('session') ||
                lower.includes('header') ||
                lower.includes('auth') ||
                lower.includes('jwk') ||
                lower.includes('private') ||
                lower.includes('verifier') ||
                lower === 'ak' ||
                lower === 'sk') {
                summary[k] = redactStr(str);
            }
            else if (lower.includes('phone') && str.length >= 7) {
                summary[k] = `${str.slice(0, 3)}****${str.slice(-4)}`;
            }
            else {
                summary[k] = str;
            }
        }
        const { credentials: _ignored, fingerprint, ...rest } = acc;
        const { devicePrivateKey: _privKey, ...safeFingerprint } = fingerprint || {};
        const nearestExpiryAt = getEffectiveNearestExpiryAt(rest, Date.now());
        if (acc.channelId === 'custom-api') {
            const rawK = String(acc.credentials?.apiKey || acc.credentials?.accessToken || '').trim();
            const uniqKeys = rawK ? Array.from(new Set(rawK.split(/[\r\n,;]+/).map((x) => x.trim()).filter(Boolean))) : [];
            summary._keyCount = String(uniqKeys.length);
            summary._maskedKeys = uniqKeys.slice(0, 10).map((kk) => redactStr(kk));
        }
        const renewal = evaluateAccountRenewal(acc);
        return { ...rest, nearestExpiryAt, fingerprint: safeFingerprint, credentialsSummary: summary, renewal };
    }
    getCredentialEncryptionStats() {
        const rows = this.db.prepare('SELECT credentials_json FROM channel_accounts').all();
        let encryptedCount = 0;
        let plaintextCount = 0;
        for (const r of rows) {
            if (isEncryptedCredentialsString(r.credentials_json))
                encryptedCount++;
            else
                plaintextCount++;
        }
        return {
            enabled: isCredentialEncryptionEnabled(),
            algorithm: 'aes-256-gcm-v1',
            totalAccounts: rows.length,
            encryptedCount,
            plaintextCount,
        };
    }
    migrateCredentialsEncryption() {
        if (!isCredentialEncryptionEnabled()) {
            throw new Error('未配置环境变量 CREDENTIAL_MASTER_KEY，无法启用凭证静态加密');
        }
        const rows = this.db.prepare('SELECT id, channel_id, credentials_json FROM channel_accounts').all();
        let migrated = 0;
        let alreadyEncrypted = 0;
        const upd = this.db.prepare('UPDATE channel_accounts SET credentials_json = ?, updated_at = ? WHERE channel_id = ? AND id = ?');
        const now = Date.now();
        const tx = this.db.transaction(() => {
            for (const r of rows) {
                if (isEncryptedCredentialsString(r.credentials_json)) {
                    alreadyEncrypted++;
                    continue;
                }
                const plainObj = decryptCredentialsJson(r.credentials_json);
                if (plainObj && plainObj.__decryptionError)
                    continue;
                upd.run(encryptCredentialsJson(plainObj), now, r.channel_id, r.id);
                migrated++;
            }
        });
        if (typeof tx === 'function') tx();
        if (migrated > 0)
            this.invalidate();
        return { ok: true, migrated, alreadyEncrypted, total: rows.length };
    }

}
