// Shared core for MiniMax Code (CN & Global) channel pods.
// Auth: PKCE OAuth Device Code (account.minimax.{cn,io}/oauth2/device/code) + rotating refresh_token.
// Upstream LLM: Anthropic Messages API at agent.minimax.{cn,io}/mavis/api/v1/llm/v1/messages.
// Account & Daily Check-in: Signed MiniMax Cloud endpoints (yy + x-signature MD5).

import crypto from 'node:crypto';
import { openAiChatToAnthropicBody, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';

export function getMiniMaxVersionCode(region = 'cn') {
    return getDynamicRuntimeVersion(region === 'intl' ? 'minimaxCodeIntl' : 'minimaxCodeCn', 'version_code', '22201');
}

export const MINIMAX_CLIENT_ID = 'mcode-public';
export const MINIMAX_SCOPE = 'agent.default';
export const MINIMAX_AUDIENCE = 'agent-backend';
export const MINIMAX_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const MINIMAX_SIGN_SECRET = 'I*7Cf%WZ#S&%1RlZJ&C2';
export const MINIMAX_PLACEHOLDER_KEY = 'sk-xxx';

export const MINIMAX_SITES = Object.freeze({
    cn: {
        channelId: 'minimax-code-cn',
        name: 'MiniMax Code 国内版',
        edition: '国内版',
        region: 'cn',
        lang: 'zh',
        account: 'https://account.minimax.cn',
        llm: 'https://agent.minimax.cn',
        agent: 'https://agent.minimaxi.com',
        agentFallback: 'https://agent.minimax.cn',
        platform: 'https://www.minimaxi.com',
    },
    intl: {
        channelId: 'minimax-code-intl',
        name: 'MiniMax Code 国际版',
        edition: '国际版',
        region: 'intl',
        lang: 'en',
        account: 'https://account.minimax.io',
        llm: 'https://agent.minimax.io',
        agent: 'https://agent.minimax.io',
        agentFallback: 'https://agent.minimax.io',
        platform: 'https://platform.minimax.io',
    },
});

export function buildMiniMaxDefaultModels(channelId) {
    return [
        ['MiniMax-M4', 'MiniMax M4 (1M)', true, true, 1000000, 131072],
        ['MiniMax-M3.1-Flash', 'MiniMax M3.1 Flash', true, true, 1000000, 131072],
        ['MiniMax-M3', 'MiniMax M3 (1M)', true, true, 1000000, 131072],
        ['MiniMax-M2.7', 'MiniMax M2.7', true, false, 204800, 65536],
        ['MiniMax-M2.5', 'MiniMax M2.5', true, false, 204800, 65536],
    ].map(([id, displayName, reasoning, vision, maxInputTokens, maxOutputTokens]) => ({
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [`${channelId}/${id}`, `minimax-code/${id}`],
        capabilities: {
            chat: true,
            vision,
            tools: true,
            reasoning,
            protocols: ['chat', 'messages', 'responses'],
            maxInputTokens,
            maxOutputTokens,
        },
    }));
}

const md5 = (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex');

export function signMiniMaxAccountRequest(site, apiPath, { accessToken, userId = '0', body, origin, query = {}, now = Date.now() } = {}) {
    const base = origin || site.agent;
    const url = new URL(apiPath, base);
    const tz = new Date().getTimezoneOffset() * -60;
    url.search = new URLSearchParams({
        device_platform: 'mcode',
        biz_id: '3',
        app_id: '3001',
        version_code: getMiniMaxVersionCode(site.region),
        ...query,
        unix: String(now),
        timezone_offset: String(tz),
        sys_language: site.lang,
        lang: site.lang,
        device_id: '0',
        os_name: 'linux',
        browser_name: 'mcode',
        user_id: String(userId || '0').trim() || '0',
        client: 'mcode',
    }).toString();
    const at = url.pathname + url.search;
    const ts = Math.floor(now / 1000);
    const json = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'MiniMaxCode',
        Authorization: `Bearer ${accessToken}`,
        yy: json === undefined
            ? md5(`${encodeURIComponent(at)}_{}${md5(String(now))}ooui`)
            : md5(`${encodeURIComponent(at)}_${json}${md5(String(now))}ooui`),
        'x-timestamp': String(ts),
        'x-signature': json === undefined
            ? md5(`${ts}${MINIMAX_SIGN_SECRET}`)
            : md5(`${ts}${MINIMAX_SIGN_SECRET}${json}`),
    };
    return {
        method: json === undefined ? 'GET' : 'POST',
        url: url.toString(),
        headers,
        ...(json !== undefined ? { body } : {}),
    };
}

export function decodeMiniMaxJwt(token) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length !== 3) return {};
        return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) || {};
    } catch {
        return {};
    }
}

export function parseMiniMaxAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let accessToken = String(src.accessToken || src.access_token || src.token || '').trim();
    let refreshToken = String(src.refreshToken || src.refresh_token || '').trim();
    let userId = String(src.userId || src.uid || src.realUserID || '').trim();
    let email = String(src.email || '').trim();
    let expiresAt = Number(src.expiresAt || src.expires || 0) || 0;

    const jsonText = [src.sessionJson, src.session_json, src.token, src.accessToken].find((x) => typeof x === 'string' && x.trim().startsWith('{'));
    if (jsonText) {
        try {
            const p = JSON.parse(jsonText.trim());
            accessToken = String(p.access || p.accessToken || p.access_token || accessToken || '').trim();
            refreshToken = String(p.refresh || p.refreshToken || p.refresh_token || refreshToken || '').trim();
            userId = String(p.userId || p.uid || p.realUserID || p.accountID || userId || '').trim();
            email = String(p.email || email || '').trim();
            if (Number(p.expires || p.expiresAt) > 0) expiresAt = Number(p.expires || p.expiresAt);
        } catch {}
    }
    accessToken = accessToken.replace(/^bearer\s+/i, '').trim();
    const claims = accessToken ? decodeMiniMaxJwt(accessToken) : {};
    if (!userId && (claims.account_id || claims.sub)) userId = String(claims.account_id || claims.sub);
    if (!expiresAt && Number(claims.exp) > 0) expiresAt = Number(claims.exp) * 1000;
    return {
        hasCredential: Boolean(accessToken || refreshToken),
        credentials: {
            ...(accessToken ? { accessToken } : {}),
            ...(refreshToken ? { refreshToken } : {}),
            ...(userId ? { uid: userId, userId } : {}),
            ...(email ? { email } : {}),
            ...(expiresAt > 0 ? { expiresAt } : {}),
        },
        userId,
        email,
    };
}

export async function initMiniMaxDeviceLogin(doRequest, edition = 'cn') {
    const site = MINIMAX_SITES[edition] || MINIMAX_SITES.cn;
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const res = await doRequest({
        method: 'POST',
        url: `${site.account}/oauth2/device/code`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'MiniMaxCode',
        },
        body: new URLSearchParams({
            client_id: MINIMAX_CLIENT_ID,
            scope: MINIMAX_SCOPE,
            audience: MINIMAX_AUDIENCE,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
        }).toString(),
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`${site.name} 发起设备授权失败 (HTTP ${res.status}): ${String(res.rawText || '').slice(0, 180)}`);
    }
    const b = res.data || {};
    const userCode = String(b.user_code || '').trim();
    const deviceCode = String(b.device_code || '').trim();
    const authUrl = String(b.verification_uri_complete || b.verification_uri || b.verification_url || '').trim();
    const byUser = !deviceCode && Boolean(userCode) && b.expired_in !== undefined;
    if ((!deviceCode && !byUser) || !userCode || !authUrl) {
        throw new Error(`${site.name} 设备授权响应缺少必要字段`);
    }
    const rawInt = Number(b.interval);
    const intervalMs = byUser && rawInt > 100 ? rawInt : Math.max(3, rawInt || 5) * 1000;
    const rawExp = Number(b.expires_in || b.expired_in || 600);
    const expiresAt = rawExp > 1e12 ? rawExp : Date.now() + Math.min(1800, Math.max(60, rawExp)) * 1000;
    return {
        deviceCode: deviceCode || userCode,
        byUser,
        userCode,
        codeVerifier,
        authUrl,
        intervalMs,
        expiresAt,
    };
}

export async function pollMiniMaxDeviceLogin(doRequest, edition = 'cn', { deviceCode, userCode, byUser, codeVerifier }) {
    const site = MINIMAX_SITES[edition] || MINIMAX_SITES.cn;
    const form = new URLSearchParams({
        grant_type: MINIMAX_DEVICE_GRANT,
        ...(byUser ? { user_code: String(userCode || deviceCode) } : { device_code: String(deviceCode) }),
        client_id: MINIMAX_CLIENT_ID,
        code_verifier: String(codeVerifier || ''),
    });
    const res = await doRequest({
        method: 'POST',
        url: `${site.account}/oauth2/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'MiniMaxCode',
        },
        body: form.toString(),
        timeoutMs: 20_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    const status = String(b.status || '').trim();
    const err = String(b.error || '').trim();
    if (res.status >= 200 && res.status < 300) {
        if (status === 'pending') return { status: 'pending' };
        if (status === 'slow_down') return { status: 'slow_down' };
        if (status === 'denied' || status === 'access_denied') return { status: 'failed', error: '用户拒绝了 MiniMax Code 授权' };
        if (status === 'expired' || status === 'expired_token') return { status: 'expired', error: 'MiniMax Code 设备码已过期' };
        const accessToken = String(b.access_token || '').trim();
        if (!accessToken) return { status: 'failed', error: 'MiniMax 授权响应缺少 access_token' };
        const expIn = Number(b.expires_in) || 3600;
        const claims = decodeMiniMaxJwt(accessToken);
        return {
            status: 'approved',
            accessToken,
            refreshToken: String(b.refresh_token || '').trim(),
            expiresAt: Date.now() + expIn * 1000,
            uid: String(claims.account_id || claims.sub || '').trim(),
        };
    }
    if (err === 'authorization_pending') return { status: 'pending' };
    if (err === 'slow_down') return { status: 'slow_down' };
    if (err === 'access_denied') return { status: 'failed', error: '用户拒绝了 MiniMax Code 授权' };
    if (err === 'expired_token') return { status: 'expired', error: 'MiniMax Code 设备码已过期' };
    if (res.status >= 500 || res.status === 429) return { status: 'pending' };
    return { status: 'failed', error: `${site.name} 授权失败: ${err || `HTTP ${res.status}`}` };
}

export async function refreshMiniMaxCredentials(doRequest, edition = 'cn', creds = {}) {
    const site = MINIMAX_SITES[edition] || MINIMAX_SITES.cn;
    const refresh = String(creds.refreshToken || '').trim();
    if (!refresh) throw new Error(`${site.name} 缺少 refreshToken，无法续期`);
    const res = await doRequest({
        method: 'POST',
        url: `${site.account}/oauth2/token`,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'MiniMaxCode',
        },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refresh,
            client_id: MINIMAX_CLIENT_ID,
            scope: MINIMAX_SCOPE,
            audience: MINIMAX_AUDIENCE,
        }).toString(),
        timeoutMs: 20_000,
    });
    const b = res.data && typeof res.data === 'object' ? res.data : {};
    if (res.status < 200 || res.status >= 300 || !b.access_token) {
        const err = new Error(`${site.name} 刷新令牌失败 (HTTP ${res.status}): ${b.error_description || b.error || String(res.rawText || '').slice(0, 160)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const accessToken = String(b.access_token).trim();
    const claims = decodeMiniMaxJwt(accessToken);
    const expIn = Number(b.expires_in) || 3600;
    return {
        ...creds,
        accessToken,
        refreshToken: String(b.refresh_token || refresh).trim(),
        expiresAt: Date.now() + expIn * 1000,
        ...(claims.account_id || claims.sub ? { uid: String(claims.account_id || claims.sub) } : {}),
        lastRefreshAt: Date.now(),
    };
}

function classifyMiniMaxError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 || /1000048|invalid.?token|unauthorized|expired/.test(lower)) return 'token_expired';
    if (status === 429 || /\(2056\)|"code"\s*:\s*2056|insufficient|balance|credit|quota|limit|余额|积分|额度|上限/.test(lower)) return 'quota_limited';
    if (/content.?policy|safety|sensitive|违禁/.test(lower)) return 'content_blocked';
    if (isContextLengthError(status, lower)) return 'fatal';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'fatal';
    if (status >= 500) return 'upstream_error';
    return 'transient';
}

export function createMiniMaxCodeChannel(transport, edition = 'cn') {
    const site = MINIMAX_SITES[edition] || MINIMAX_SITES.cn;
    const defaultModels = buildMiniMaxDefaultModels(site.channelId);

    async function callSignedAccount(account, apiPath, opts = {}) {
        const creds = account.credentials || {};
        const reqOpts = signMiniMaxAccountRequest(site, apiPath, {
            accessToken: creds.accessToken,
            userId: creds.realUserId || creds.uid || '0',
            body: opts.body,
            origin: opts.origin || site.agent,
            query: opts.query,
        });
        let res = await transport.requestJson(account, { ...reqOpts, timeoutMs: 18_000 });
        if ((res.status >= 500 || res.status === 0) && site.agentFallback && site.agentFallback !== site.agent && !opts.origin) {
            const fbOpts = signMiniMaxAccountRequest(site, apiPath, {
                accessToken: creds.accessToken,
                userId: creds.realUserId || creds.uid || '0',
                body: opts.body,
                origin: site.agentFallback,
                query: opts.query,
            });
            res = await transport.requestJson(account, { ...fbOpts, timeoutMs: 18_000 });
        }
        return res;
    }

    async function resolveRealUserId(account) {
        const creds = account.credentials || {};
        if (creds.realUserId) return { realUserId: String(creds.realUserId), email: creds.email || '' };
        const res = await callSignedAccount(account, '/v1/api/user/info');
        const d = res.data?.data || res.data || {};
        const u = d.userInfo || d.user_info || d;
        const realUserId = String(u?.realUserID || u?.real_user_id || creds.uid || '').trim();
        const email = String(u?.userEmail || u?.email || u?.user_email || creds.email || '').trim();
        return { realUserId, email };
    }

    return {
        meta: {
            id: site.channelId,
            name: site.name,
            edition: site.edition,
            region: site.region,
            description: `${site.name} 官方 OAuth 设备码接入（${site.llm.replace(/^https?:\/\//, '')}）：原生 Anthropic Messages 协议，支持 MiniMax-M4/M3 与每日签到领积分`,
            defaultEndpoint: `${site.llm}/mavis/api/v1/llm/v1`,
            defaultMaxConcurrency: 4,
            defaultCheckinCron: edition === 'intl' ? '8 9 * * *' : '6 9 * * *',
            supportAutoRefresh: true,
            defaultModels,
            loginModes: [
                { id: 'poll', label: `${site.name} 设备码一键登录（推荐）`, description: '调用官方 PKCE OAuth 设备码授权，打开链接确认验证码后自动入库并支持自动续期与每日签到' },
                { id: 'token', label: '粘贴 accessToken / refreshToken JSON', description: '粘贴 MiniMax Code OAuth JSON 或 accessToken/refreshToken 直接入库' },
            ],
            authFields: [
                { key: 'accessToken', label: 'Access Token', type: 'password', required: true },
                { key: 'refreshToken', label: 'Refresh Token（用于自动续期）', type: 'password', required: false },
            ],
            activities: [
                {
                    id: 'checkin',
                    name: '每日签到领积分',
                    description: '查询 MiniMax Code 每日签到状态并自动领取当日免费积分',
                    category: 'checkin',
                    supportsBatch: true,
                },
                {
                    id: 'get_balance',
                    name: '查询积分与 M Plan 额度',
                    description: '查询 MiniMax Code 积分余额及 Token Plan / M Plan 周期余量',
                    category: 'balance',
                    supportsBatch: true,
                },
            ],
            loginSupport: {
                poll: true,
                token: true,
                tokenHint: `支持 ${site.name} OAuth 设备码一键登录，或直接粘贴 accessToken / refreshToken JSON`,
            },
        },

        async prepareChatRequest(account, req) {
            const creds = account.credentials || {};
            const accessToken = String(creds.accessToken || '').trim();
            if (!accessToken) throw new Error(`${site.name} 账号缺少 accessToken`);
            const upstreamModel = String(req.upstreamModel || req.model || 'MiniMax-M4').replace(/^(?:minimax-code(?:-cn|-intl|-global)?)\//i, '').trim();
            const rawAnthropic = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object'
                ? sanitizeThirdPartyAnthropicBody({ ...req.rawBody, model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true })
                : openAiChatToAnthropicBody({ ...(req.body || {}), model: upstreamModel, stream: req.stream !== undefined ? Boolean(req.stream) : true }, upstreamModel);
            const sessionId = String(req.stickyKey || crypto.randomUUID());
            return {
                method: 'POST',
                url: `${site.llm}/mavis/api/v1/llm/v1/messages`,
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                    'x-api-key': MINIMAX_PLACEHOLDER_KEY,
                    'User-Agent': 'MiniMaxAgent',
                    'X-Mavis-Agent-Id': 'main',
                    'X-Mavis-Session-Id': sessionId,
                    'X-Mavis-Timezone-Offset': String(new Date().getTimezoneOffset() * -60),
                    'anthropic-version': '2023-06-01',
                    'Accept-Encoding': 'identity',
                },
                body: rawAnthropic,
                upstreamProtocol: 'anthropic-messages',
            };
        },

        classifyUpstreamError: classifyMiniMaxError,

        getUpstreamCooldownMs(status, body, headers) {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            if (parsed != null) return Math.min(parsed, 86400_000);
            return status === 429 ? 10 * 60_000 : 60_000;
        },

        async refreshCredentials(account) {
            return refreshMiniMaxCredentials((o) => transport.requestJson(account, o), edition, account.credentials || {});
        },

        async syncModels(account) {
            const accessToken = String(account.credentials?.accessToken || '').trim();
            if (!accessToken) return defaultModels;
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${site.llm}/mavis/api/v1/models`,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                    'User-Agent': 'MiniMaxAgent',
                },
                timeoutMs: 18_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`${site.name} 模型同步失败 (HTTP ${res.status})`);
            }
            const list = Array.isArray(res.data?.data?.models)
                ? res.data.data.models
                : (Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data?.models) ? res.data.models : []));
            const models = [];
            for (const m of list) {
                if (!m || typeof m !== 'object') continue;
                const id = String(m.id || m.model_id || m.name || '').trim();
                if (!id) continue;
                const ctx = Number(m.context_window || m.max_context_length || m.context_length) || 204800;
                const outTok = Number(m.max_output_tokens || m.max_tokens) || 65536;
                models.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m.display_name || m.title || id),
                    aliases: [`${site.channelId}/${id}`, `minimax-code/${id}`],
                    capabilities: {
                        chat: true,
                        vision: Boolean(m.supports_vision || m.vision || (Array.isArray(m.input_modalities) && m.input_modalities.includes('image'))),
                        tools: m.supports_tools !== false,
                        reasoning: m.supports_reasoning !== false,
                        protocols: ['chat', 'messages', 'responses'],
                        maxInputTokens: ctx,
                        maxOutputTokens: outTok,
                    },
                });
            }
            return models.length > 0 ? models : defaultModels;
        },

        async executeActivity(account, activityId) {
            const creds = account.credentials || {};
            if (!creds.accessToken) return { ok: false, message: `${site.name} 缺少 accessToken` };

            if (activityId === 'checkin') {
                const ident = await resolveRealUserId(account);
                const query = { app_id: '3001', version_code: getMiniMaxVersionCode(site.region) };
                const stRes = await callSignedAccount(account, '/minimax-cloud/api/v1/signin/status', { query });
                const stCode = String(stRes.data?.base_resp?.status_code ?? stRes.data?.statusInfo?.code ?? '0');
                if (stCode === '1406011050' || stCode === '1406010471') {
                    return { ok: true, skipped: true, message: `${site.name} 当前账号不符合每日签到条件 (code ${stCode})` };
                }
                if (stRes.status < 200 || stRes.status >= 300) {
                    return { ok: false, message: `查询签到状态失败 (HTTP ${stRes.status})` };
                }
                const days = Array.isArray(stRes.data?.data?.days) ? stRes.data.data.days : [];
                const today = days.find((d) => d?.is_today);
                if (!today) return { ok: true, skipped: true, message: `${site.name} 今日暂无签到活动` };
                if (today.status === 3) {
                    return {
                        ok: true,
                        alreadyDone: true,
                        message: `${site.name} 今日已签到（+${Number(today.points) || 0} 积分）`,
                        ...(ident.realUserId ? { credentialPatch: { realUserId: ident.realUserId } } : {}),
                    };
                }
                if (today.status === 2) {
                    const clRes = await callSignedAccount(account, '/minimax-cloud/api/v1/signin/claim', { body: {}, query });
                    const clData = clRes.data?.data || {};
                    const credit = Number(clData.points) || Number(today.points) || 0;
                    if (clRes.status >= 200 && clRes.status < 300 && (clData.claim_result === 1 || clData.claim_result === 2)) {
                        return {
                            ok: true,
                            alreadyDone: clData.claim_result === 2,
                            message: clData.claim_result === 1
                                ? `${site.name} 签到成功！获得 +${credit} 积分`
                                : `${site.name} 今日已完成签到`,
                            ...(ident.realUserId ? { credentialPatch: { realUserId: ident.realUserId } } : {}),
                        };
                    }
                    return { ok: false, message: `${site.name} 签到领取失败 (HTTP ${clRes.status})` };
                }
                return { ok: true, skipped: true, message: `${site.name} 今日不可签到 (status=${today.status})` };
            }

            if (activityId === 'get_balance') {
                const ident = await resolveRealUserId(account);
                const memRes = await callSignedAccount(account, '/matrix/api/v1/user/get_user_extra_info', { body: {} }).catch(() => null);
                const workspaces = Array.isArray(memRes?.data?.workspaces) ? memRes.data.workspaces : (Array.isArray(memRes?.data?.data?.workspaces) ? memRes.data.data.workspaces : []);
                const ws0 = workspaces.find((w) => Number(w?.workspace_type) === 0) || workspaces[0] || {};
                const balRaw = ws0?.op_credit_summary?.total_remaining_amount ?? ws0?.opcredit_balance ?? memRes?.data?.opcredit_balance;
                const remainCredits = Number(balRaw);
                const planName = String(ws0?.token_plan_tier || (ws0?.has_token_plan ? 'M Plan' : 'Free Credits')).trim();

                const packages = [];
                const parts = [`套餐 ${planName}`];
                if (Number.isFinite(remainCredits)) {
                    parts.push(`积分余额 ${remainCredits}`);
                    packages.push({ name: 'Credits 积分', remain: remainCredits, total: remainCredits, used: 0 });
                }

                // Best-effort M Plan window query
                const planRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${site.platform}/v1/api/openplatform/coding_plan/remains`,
                    headers: {
                        Accept: 'application/json',
                        Authorization: `Bearer ${creds.accessToken}`,
                        ...(ws0?.op_group_id ? { 'X-Group-Id': String(ws0.op_group_id) } : {}),
                    },
                    timeoutMs: 10_000,
                }).catch(() => null);
                const modelRemains = Array.isArray(planRes?.data?.model_remains) ? planRes.data.model_remains : [];
                for (const item of modelRemains.slice(0, 4)) {
                    const remPct = Number(item?.current_interval_remaining_percent);
                    if (Number.isFinite(remPct)) {
                        const usedPct = Math.max(0, Math.min(100, Math.round(100 - remPct)));
                        parts.push(`${item.model_name || 'M Plan'} 剩余 ${Math.round(remPct)}%`);
                        packages.push({
                            name: String(item.model_name || 'M Plan 周期'),
                            remain: Math.round(remPct),
                            total: 100,
                            used: usedPct,
                            ...(Number(item.end_time) > 0 ? { expiryAt: Number(item.end_time) > 1e12 ? Number(item.end_time) : Number(item.end_time) * 1000 } : {}),
                        });
                    }
                }

                return {
                    ok: true,
                    message: `${site.name} 通道正常 · ${parts.join(' · ')}`,
                    quotaUpdate: {
                        remainKnown: Number.isFinite(remainCredits),
                        remain: Number.isFinite(remainCredits) ? remainCredits : null,
                        planName,
                        packages,
                    },
                    ...(ident.realUserId || ident.email ? {
                        credentialPatch: {
                            ...(ident.realUserId ? { realUserId: ident.realUserId } : {}),
                            ...(ident.email ? { email: ident.email } : {}),
                        },
                    } : {}),
                };
            }

            return { ok: false, message: `未知活动: ${activityId}` };
        },
    };
}
