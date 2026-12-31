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

    if (channelId === 'loomy') {
        const webCookie = str('webSessionCookie', 'web_session_cookie', 'cookie', 'loomyWebSession');
        if (webCookie) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·Cookie',
                method: 'Workspace Cookie 换证',
                detail: '已保存 loomy_web_session 会话 Cookie，短效 Core 推理凭证临期自动续期（每 15 分钟巡检 + 401 单飞刷新）',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺Web Cookie',
            method: '仅 Core Token',
            detail: '仅保存了推理 Session Token，缺少 loomy_web_session Cookie；建议使用手机号短信验证码重新登录以支持自动续期',
            tokenExpiresAt,
        };
    }
    if (channelId === 'opencode') {
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: 'permanent',
            badge: '官方Key',
            method: 'OpenCode Zen API Key',
            detail: 'OpenCode Console 官方静态 API Key，长期有效无需续期',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'custom-api') {
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: 'permanent',
            badge: '固定Key',
            method: '静态 API Key',
            detail: '自定义上游静态 API Key，长期有效无需续期',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'zcode-cn' || channelId === 'zcode-intl') {
        if (apiKey) {
            return {
                channelSupportsRefresh: false,
                renewable: false,
                status: 'permanent',
                badge: '固定Key',
                method: 'Coding Plan Key',
                detail: '智谱 Coding Plan 固定 API Key，长期有效无需续期',
                tokenExpiresAt: null,
            };
        }
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: 'manual',
            badge: '需手动换证',
            method: 'Start-Plan JWT',
            detail: 'ZCode JWT 暂不支持后台自动续期，过期后需重新登录或改填 Coding Plan API Key',
            tokenExpiresAt,
        };
    }
    if (channelId === 'modelscope-cn' || channelId === 'modelscope-intl') {
        const isSdk = str('authType') === 'api-token' || /^ms-/i.test(accessToken);
        if (isSdk) {
            return {
                channelSupportsRefresh: false,
                renewable: false,
                status: 'permanent',
                badge: '固定令牌',
                method: 'SDK Token',
                detail: 'ModelScope SDK 推理令牌 (ms-...)，长期有效无需续期',
                tokenExpiresAt: null,
            };
        }
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: 'manual',
            badge: '需手动换证',
            method: 'Web Cookie',
            detail: '网页 m_session_id Cookie 不支持自动续期，失效后需重新粘贴',
            tokenExpiresAt,
        };
    }
    if (channelId === 'officeace') {
        const hasDpop = Boolean(c.dpopPrivateKeyJwk || c.dpop_private_key_jwk || c.dpopPrivateJwk || c.dpop_private_jwk);
        const hasBasic = Boolean((c.modelAppKey || c.model_app_key) && (c.modelAppSecret || c.model_app_secret));
        if (refreshToken && hasDpop) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·DPoP',
                method: 'OAuth DPoP+STS',
                detail: '已含一次性 RefreshToken + DPoP 私钥，STS 与 MaaS 密钥临期单飞自动续期（每 15 分钟巡检 + 401 刷新）',
                tokenExpiresAt,
            };
        }
        if (hasBasic) {
            return {
                channelSupportsRefresh: true,
                renewable: false,
                status: 'permanent',
                badge: 'MaaS Basic',
                method: 'MaaS AppKey/Secret',
                detail: '使用 MaaS 推理密钥直连（如需每日签到与 STS 续期，建议通过华为云 OAuth 登录）',
                tokenExpiresAt: null,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺DPoP/RT',
            method: 'STS 临时凭据',
            detail: '当前凭据缺少 RefreshToken 或 DPoP 私钥，请重新通过果办 OAuth 登录',
            tokenExpiresAt,
        };
    }
    if (channelId === 'doubao' || channelId === 'doubao-work') {
        const hasCookie = Boolean(str('cookieHeader', 'cookie', 'sessionid'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: hasCookie ? 'cookie_session' : 'missing_material',
            badge: hasCookie ? 'Cookie 会话' : '缺 Cookie',
            method: '豆包官方 Cookie',
            detail: hasCookie
                ? '豆包会话 Cookie（支持扫码一键更新；触发 710022004 时请在官网完成验证或重新扫码）'
                : '缺少有效 sessionid Cookie，请使用扫码登录或粘贴 Cookie',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'stepcode') {
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: 'permanent',
            badge: '长期 API Key',
            method: 'StepFun CLI Key',
            detail: 'StepCode 官方 API Key 长期有效（x-step-client: stepcode-desktop 伪装自动放行活动额度）',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'codex') {
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·Codex',
                method: 'ChatGPT OAuth RefreshToken',
                detail: '已含 ChatGPT refresh_token，临期单飞自动续期（每 15 分钟巡检 + 401 无感刷新）；refresh_token 会轮换，请勿在原机器同时使用同一账号',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅 AccessToken',
            detail: '当前 Codex 账号只保存了 AccessToken（约 1 小时过期）；请补充 refresh_token 以启用自动续期',
            tokenExpiresAt,
        };
    }
    if (channelId === 'antigravity') {
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·Google',
                method: 'Antigravity Google OAuth RefreshToken',
                detail: '已含 Google refresh_token，临期单飞自动续期（每 15 分钟巡检 + 401 无感刷新）；project / tier 自动从 loadCodeAssist 获取',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅 AccessToken',
            detail: '当前 Antigravity 账号只保存了 AccessToken（约 1 小时过期）；请粘贴 antigravity-oauth-token / oauth_creds.json 或 refresh_token 以启用自动续期',
            tokenExpiresAt,
        };
    }
    if (channelId === 'gemini') {
        const hasCookie = Boolean(str('cookieHeader', 'cookie', 'cookies', 'sessionJson', 'psid'));
        return {
            channelSupportsRefresh: hasCookie,
            renewable: false,
            status: hasCookie ? 'cookie_session' : 'missing_material',
            badge: hasCookie ? 'Cookie 会话' : '缺 Cookie',
            method: 'Gemini Web Cookie',
            detail: hasCookie
                ? 'Gemini Web 网页会话 Cookie（__Secure-1PSID / __Secure-1PSIDTS）；后台每 15 分钟自动轮换 __Secure-1PSIDTS 并刷新页面令牌，失效时需重新登录 gemini.google.com 粘贴 Cookie'
                : '缺少有效 __Secure-1PSID Cookie，请登录 gemini.google.com 后粘贴 Cookie 或 Cookie JSON',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'kiro') {
        const hasOidc = Boolean(str('clientId', 'client_id') && str('clientSecret', 'client_secret'));
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: hasOidc ? '可续期·SSO' : '可续期·Kiro',
                method: hasOidc ? 'AWS SSO OIDC RefreshToken' : 'Kiro Desktop RefreshToken',
                detail: hasOidc
                    ? '已含 AWS SSO clientId/clientSecret + RefreshToken，临期单飞自动续期（每 15 分钟巡检 + 401 无感刷新）'
                    : '已含 Kiro Desktop RefreshToken，临期单飞自动续期（每 15 分钟巡检 + 401 无感刷新）',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅 AccessToken',
            detail: '当前 Kiro 账号只保存了 AccessToken（约 1 小时过期）；请补充 RefreshToken 以启用自动续期',
            tokenExpiresAt,
        };
    }
    if (channelId === 'aws-quick') {
        const prov = str('quickProvider', 'provider').toLowerCase();
        const isEnt = prov === 'enterprise' || prov === 'gateway';
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: isEnt ? '可续期·SSO' : '可续期·AWS',
                method: isEnt ? 'Amazon Quick Enterprise OAuth' : 'Amazon Quick OIDC PKCE',
                detail: isEnt
                    ? '已保存企业 SSO RefreshToken，临期单飞自动续期（每 15 分钟巡检 + 401 自动刷新）'
                    : '已保存个人账号 OIDC RefreshToken，临期单飞自动续期（每 15 分钟巡检 + 401 自动刷新）',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺RefreshToken',
            method: '仅短期 Token',
            detail: '当前仅保存了短期 idToken/accessToken，缺少 refreshToken；建议重新通过 OAuth 登录以启用自动续期',
            tokenExpiresAt,
        };
    }
    if (channelId === 'kimi-work') {
        const hasWebRt = Boolean(str('webRefreshToken', 'web_refresh_token', 'refreshToken'));
        return {
            channelSupportsRefresh: true,
            renewable: hasWebRt,
            status: hasWebRt ? 'renewable' : 'permanent',
            badge: hasWebRt ? '可续期·会员' : 'Work Key',
            method: hasWebRt ? 'Work Key + Web RT' : 'Kimi Work Key',
            detail: hasWebRt
                ? 'Work Key 直连推理网关 + Web 会员票据自动续期以持续读取共享额度'
                : '仅保存 Work Key（推理正常；粘贴桌面 config.json 可同步开启月度共享额度自动续期）',
            tokenExpiresAt: Number(c.webExpiresAt) || null,
        };
    }
    if (channelId === 'phanthy-work') {
        const hasRt = Boolean(refreshToken);
        const hasDesktopProof = Boolean(str('desktopInferenceToken'));
        return {
            channelSupportsRefresh: true,
            renewable: hasRt,
            status: hasRt ? 'renewable' : 'missing_refresh',
            badge: hasRt ? (hasDesktopProof ? '可续期·桌面v2' : '可续期·OAuth') : '仅访问Token',
            method: hasRt ? 'OAuth2 RT + Ed25519' : '仅 AccessToken',
            detail: hasRt
                ? '已配置 RefreshToken + Ed25519 桌面端密钥，AccessToken 与桌面推理证明均自动续期'
                : '仅保存了 AccessToken，过期后需重新登录或补填 RefreshToken（支持直接粘贴 credentials.json）',
            tokenExpiresAt,
        };
    }
    if (channelId === 'bohrium') {
        const brm = str('brmToken', 'brm_token', 'refresh');
        const key = str('apiKey', 'api_key', 'access');
        const hasBrm = Boolean(brm);
        const hasKey = Boolean(key);
        return {
            channelSupportsRefresh: true,
            renewable: hasBrm,
            status: hasBrm ? 'renewable' : (hasKey ? 'permanent' : 'missing_refresh'),
            badge: hasBrm ? (hasKey ? '可续期·Key+JWT' : '可续期·JWT') : (hasKey ? '纯 API Key' : '缺少凭据'),
            method: hasBrm ? 'brmToken 自动续期 + 仅光子 Key' : '模型网关 API Key',
            detail: hasBrm
                ? '已配置 brmToken（到期前 7 天自动调用 refresh_token 续期），支持每日 5 项任务、学术写作/桌面/新手礼包与光子余额查询'
                : '纯 cpa_ API Key 模式：模型调用长期有效，但无法读取光子余额或领取每日任务与礼包（补填 brmToken 即可开启）',
            tokenExpiresAt: hasBrm ? tokenExpiresAt : null,
        };
    }
    if (channelId === 'muse') {
        const hasDca = Boolean(str('accessToken'));
        const hasKey = Boolean(str('apiKey'));
        return {
            channelSupportsRefresh: true,
            renewable: hasDca,
            status: hasDca ? 'renewable' : (hasKey ? 'permanent' : 'missing_material'),
            badge: hasDca ? '可重签·Muse' : (hasKey ? '静态 LLM Key' : '缺少凭据'),
            method: hasDca ? 'Meta OIDC + 自动签发 LLM Key' : '静态 Model API Key',
            detail: hasDca
                ? '已含 Meta dca: 令牌，401/403 时自动调用 /muse-code/key 重新签发 LLM| Key 并读取 5h/7d 额度'
                : '仅保存静态 LLM| Key（对话正常；使用 OIDC 设备码登录可解锁 5h/7d 额度与自动重签）',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'github-copilot') {
        return {
            channelSupportsRefresh: true,
            renewable: Boolean(refreshToken),
            status: refreshToken ? 'renewable' : 'missing_material',
            badge: refreshToken ? '可续期·GitHub' : '仅短期令牌',
            method: refreshToken ? 'GitHub OAuth -> Copilot 短令牌' : 'Copilot 短期令牌',
            detail: refreshToken
                ? '已含 GitHub OAuth Token，后台自动换取 Copilot 推理短令牌并查询月度 Premium 请求配额'
                : '缺少 GitHub OAuth Token，无法自动续期短令牌',
            tokenExpiresAt,
        };
    }
    if (channelId === 'minimax-code-cn' || channelId === 'minimax-code-intl') {
        return {
            channelSupportsRefresh: true,
            renewable: Boolean(refreshToken),
            status: refreshToken ? 'renewable' : 'missing_material',
            badge: refreshToken ? '可续期·OAuth' : '仅访问Token',
            method: 'MiniMax Code PKCE OAuth',
            detail: refreshToken
                ? '已含 refresh_token，到期前自动轮换刷新并支持每日签到与积分查询'
                : '缺少 refresh_token，过期后需重新设备码登录',
            tokenExpiresAt,
        };
    }
    if (channelId === 'mobook') {
        const hasTk = Boolean(str('tk'));
        const hasKey = Boolean(str('apiKey'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: (hasTk || hasKey) ? 'permanent' : 'missing_material',
            badge: hasTk ? '会话+Key' : (hasKey ? '纯 API Key' : '缺少凭据'),
            method: hasTk ? 'MoBook _tk 会话 + 网关 Key' : 'MoBook 网关 Key',
            detail: hasTk
                ? '已含 _tk 会话，支持自动换取 dcg- Key、每日签到领墨滴与余额查询'
                : '纯 dcg- API Key 模式：模型推理与生图正常，配置 _tk/_uid Cookie 可开启签到与余额查询',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'jimeng') {
        const hasSess = Boolean(str('sessionid') || str('cookieHeader'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: hasSess ? 'permanent' : 'missing_material',
            badge: hasSess ? 'sessionid Cookie' : '缺少凭据',
            method: '即梦网页 sessionid Cookie',
            detail: hasSess
                ? '已配置即梦 sessionid，支持 Seedream 文生图、Seedance 生视频、每日免费积分领取与余额查询'
                : '缺少 sessionid Cookie，请粘贴 sessionid 或使用云端浏览器登录 jimeng.jianying.com',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'muse-ai') {
        const hasCookie = Boolean(str('hatchSess') || str('cookieHeader'));
        const hasWss = Boolean(str('wsUrl'));
        const hasOneTap = Boolean(c.hasOneTap || str('cookieHeader').includes('__Host-hatch_one_tap='));
        return {
            channelSupportsRefresh: hasCookie,
            renewable: hasCookie,
            status: (hasCookie || hasWss) ? (hasOneTap ? 'renewable' : 'permanent') : 'missing_material',
            badge: hasOneTap ? 'Cookie+One-Tap' : (hasCookie ? 'hatch_sess Cookie' : (hasWss ? '直连 wss://' : '缺少凭据')),
            method: hasOneTap ? 'Muse.ai Cookie + One-Tap 30/90d 自动续签' : (hasCookie ? 'Muse.ai hatch_sess Cookie' : 'Muse.ai 直连 Noise WebSocket'),
            detail: hasOneTap
                ? '已含 hatch_sess 与 __Host-hatch_one_tap，支持纯协议 Noise 对话/生图/生视频、VM 唤醒与 30/90 天静默续签'
                : hasCookie
                    ? '已配 hatch_sess Cookie，支持纯协议 Noise 对话/生图/生视频与定时 VM 保活'
                    : hasWss
                        ? '直连 wss:// 链接模式（约 20 小时有效，建议补充 hatch_sess Cookie 以自动续期）'
                        : '缺少凭据，请粘贴 muse.ai Cookie (hatch_sess=...) 或使用云端浏览器登录',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'meoo') {
        const hasAk = Boolean(str('apiKey'));
        const hasPak = Boolean(str('projectAk'));
        const hasCookie = Boolean(str('cookieHeader'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: (hasAk || hasPak) ? 'permanent' : 'missing_material',
            badge: hasCookie ? 'AK+Cookie' : (hasAk ? '个人 AK' : (hasPak ? '项目 AK' : '缺少凭据')),
            method: 'Meoo CLI 个人/项目 AK',
            detail: hasCookie
                ? '已配 AK + 网页 Cookie，支持模型推理、积分批次与每日登录积分签到'
                : '已配 AK，支持模型推理与积分查询（补充网页 Cookie 可开启每日登录积分签到）',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'bailucode') {
        const hasCookie = Boolean(str('cookieHeader'));
        const hasKey = Boolean(str('apiKey'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: (hasKey || hasCookie) ? 'permanent' : 'missing_material',
            badge: hasCookie ? 'Key+通行证' : (hasKey ? 'API Key' : '缺少凭据'),
            method: 'BAILU API Key',
            detail: hasCookie
                ? '已配 API Key 与白鹿通行证 Cookie，支持多协议推理、额度查询与签到'
                : '纯 API Key 模式：支持 Chat/Messages/Responses/Embeddings（补充通行证 Cookie 可查额度）',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'opendesign') {
        const hasCtrl = Boolean(str('controlKey'));
        const hasRt = Boolean(str('runtimeKey'));
        return {
            channelSupportsRefresh: false,
            renewable: false,
            status: (hasCtrl || hasRt) ? 'permanent' : 'missing_material',
            badge: hasCtrl ? 'CLI 双键' : (hasRt ? 'Runtime Key' : '缺少凭据'),
            method: 'Open Design CLI Key',
            detail: hasCtrl
                ? '已配 controlKey + runtimeKey，长期有效并支持 5h/7d Design Plan 额度查询'
                : '仅配置 runtimeKey（推理正常；设备码登录可同时读取 5h/7d 额度）',
            tokenExpiresAt: null,
        };
    }
    if (channelId === 'cline' || channelId === 'factory' || channelId === 'nous') {
        const hasKey = Boolean(str('apiKey'));
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·OAuth',
                method: `${channelId} OAuth RefreshToken`,
                detail: '已含 OAuth refresh_token，到期前后台单飞自动续期',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: !hasKey,
            renewable: false,
            status: hasKey ? 'permanent' : 'missing_material',
            badge: hasKey ? 'API Key' : '缺RefreshToken',
            method: hasKey ? '静态 API Key' : '仅短期 Token',
            detail: hasKey ? '静态 API Key 长期有效' : '缺少 refresh_token，请通过设备码重新登录以启用自动续期',
            tokenExpiresAt: hasKey ? null : tokenExpiresAt,
        };
    }
    if (channelId === 'codearts') {
        const securityToken = str('securityToken', 'security_token', 'securitytoken');
        const explicitKind = str('credentialKind', 'credential_kind').toLowerCase();
        const isAkSk = explicitKind === 'aksk' || (!securityToken && !refreshToken);
        if (isAkSk) {
            return {
                channelSupportsRefresh: true,
                renewable: false,
                status: 'permanent',
                badge: '永久AK/SK',
                method: 'IAM 永久 AK/SK',
                detail: '华为云永久 AK/SK 凭据，长期有效无需续期',
                tokenExpiresAt: null,
            };
        }
        const codeVerifier = str('codeVerifier', 'code_verifier');
        const hasDpop = Boolean(c.dpopPrivateKeyJwk || c.dpop_private_key_jwk || c.dpopPrivateJwk || c.dpop_private_jwk);
        if (refreshToken && codeVerifier && hasDpop) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期·DPoP',
                method: 'OAuth DPoP+STS',
                detail: '已含 RefreshToken + DPoP 私钥 + PKCE，STS 临时凭据临期自动续期（每 15 分钟巡检 + 401 单飞刷新）',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺DPoP/RT',
            method: 'STS 临时凭据',
            detail: '当前 STS 凭据缺少 RefreshToken/DPoP 私钥，约 2 小时过期后需重新 OAuth 登录或导入完整 Session JSON',
            tokenExpiresAt,
        };
    }
    if (channelId === 'qoder-cn' || channelId === 'qoder-intl') {
        const isPat = /^pt-/i.test(personalToken) || /^pt-/i.test(accessToken);
        if (refreshToken || isPat) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: isPat && !refreshToken ? '可续期·PAT' : '可续期',
                method: isPat ? 'PAT / JobToken 换证' : 'OAuth RefreshToken',
                detail: isPat
                    ? '已含 pt- 个人访问令牌 / RefreshToken，支持自动换证与临期自动续期'
                    : '已含 OAuth RefreshToken，支持临期自动续期与 401 无感刷新',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺续期凭证',
            method: '仅 AccessToken',
            detail: '通道支持自动续期，但当前账号缺少 RefreshToken 或 pt- 个人令牌；请通过网页 OAuth 登录或补充凭据',
            tokenExpiresAt,
        };
    }
    if (channelId === 'workbuddy-cn' ||
        channelId === 'workbuddy-intl' ||
        channelId === 'autoclaw-cn' ||
        channelId === 'autoclaw-intl' ||
        channelId === 'raccoon' ||
        channelId === 'trae') {
        if (refreshToken) {
            return {
                channelSupportsRefresh: true,
                renewable: true,
                status: 'renewable',
                badge: '可续期',
                method: channelId === 'trae' ? 'ExchangeToken 轮换' : 'RefreshToken 自动续期',
                detail: channelId === 'trae'
                    ? '已含 RefreshToken，支持到期前 24h / 满 15 天自动轮换续期及 401 单飞刷新'
                    : '已含 RefreshToken，系统每 15 分钟临期自动续期（401 也会单飞无感刷新）',
                tokenExpiresAt,
            };
        }
        return {
            channelSupportsRefresh: true,
            renewable: false,
            status: 'missing_material',
            badge: '缺续期凭证',
            method: '仅 AccessToken',
            detail: '通道支持自动续期，但当前账号未保存 RefreshToken；请用远程登录或编辑补充 RefreshToken',
            tokenExpiresAt,
        };
    }
    return {
        channelSupportsRefresh: false,
        renewable: false,
        status: 'manual',
        badge: '需手动换证',
        method: '静态凭证',
        detail: '该凭证暂不支持后台自动续期',
        tokenExpiresAt,
    };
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
