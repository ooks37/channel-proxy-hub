import crypto from 'node:crypto';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
export const RACCOON_ORIGIN = (process.env.RACCOON_MAIN_SITE_URL || 'https://xiaohuanxiong.com').replace(/\/+$/, '');
export const RACCOON_AUTH_BASE = (process.env.RACCOON_AUTH_API_BASE || `${RACCOON_ORIGIN}/api/web/auth/v1`).replace(/\/+$/, '');
export const RACCOON_CHAT_ENDPOINT = (process.env.RACCOON_LLM_BASE_URL || `${RACCOON_ORIGIN}/api/web/llm/v2`).replace(/\/+$/, '');
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';
export const RACCOON_CLIENT_VERSION = '1.3.9';
export const RACCOON_CLIENT_OS_VERSION = (process.env.RACCOON_CLIENT_OS_VERSION || '10.0.26300').trim();
export function getRaccoonClientVersion() {
    return getDynamicClientVersion('raccoon', RACCOON_CLIENT_VERSION);
}
export function encodeUtf8HeaderValue(value) {
    return Buffer.from(String(value ?? ''), 'utf-8').toString('latin1');
}
export function getRaccoonDesktopUa() {
    const chromeVer = getDynamicRuntimeVersion('raccoon', 'chrome', '146.0.7680.72');
    const electronVer = getDynamicRuntimeVersion('raccoon', 'electron', '41.0.1');
    return encodeUtf8HeaderValue(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 商汤小浣熊/${getRaccoonClientVersion()} Chrome/${chromeVer} Electron/${electronVer} Safari/537.36`);
}
export function getRaccoonWebHeaders(account, page = 'background') {
    const fp = ensureAccountFingerprint(account);
    const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''));
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': getRaccoonDesktopUa(),
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'X-Client-Name': RACCOON_CLIENT_NAME,
        'X-Client-Platform': RACCOON_PLATFORM,
        'X-Client-Version': getRaccoonClientVersion(),
        'X-Client-Device-ID': fp.deviceId,
        'X-Client-Page': page,
        'X-Raccoon-Language': 'zh',
    };
}
export const RACCOON_CLIENT_NAME = 'raccoon-work';
// Official 商汤小浣熊 1.3.0 desktop: Electron 41.0.1 / Chrome 146.0.7680.72, app name
// rendered as 商汤小浣熊/<ver>. The old RaccoonWork/... UA was never sent by the client.
export const RACCOON_RENDERER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 商汤小浣熊/1.3.9 Chrome/146.0.7680.72 Electron/41.0.1 Safari/537.36';
export const RACCOON_MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/146.0.7680.72 Mobile Safari/537.36';
export const RACCOON_DESKTOP_UA = RACCOON_RENDERER_UA;
export const RACCOON_PLATFORM = 'desktop-windows';
export const RACCOON_PHONE_AES_KEY = 'senseraccoon2023';
export const RACCOON_CAPTCHA_DEFAULT = {
    enabled: true,
    region: 'cn',
    prefix: 'hk1r5l',
    sceneId: '1pkmy0x3',
    supplier: 'aliyun',
};
export function normalizeRaccoonNationCode(raw) {
    const digits = String(raw ?? '86').trim().replace(/^\+/, '').replace(/\D+/g, '');
    if (!digits) return '86';
    if (digits.length > 4) throw new Error(`国际区号格式无效: ${raw}`);
    return digits;
}
export function normalizeRaccoonPhone(raw, nationCode = '86') {
    let digits = String(raw || '').trim().replace(/[\s\-()]+/g, '');
    if (digits.startsWith(`+${nationCode}`)) digits = digits.slice(nationCode.length + 1);
    else if (nationCode === '86' && digits.startsWith('86') && digits.length === 13 && digits[2] === '1') digits = digits.slice(2);
    if (!/^\d{6,15}$/.test(digits)) throw new Error('请输入有效的手机号（中国大陆为 11 位数字）');
    if (nationCode === '86' && !/^1\d{10}$/.test(digits)) throw new Error('请输入 11 位中国大陆手机号');
    return digits;
}
export function maskRaccoonPhone(phone) {
    const clean = String(phone || '').trim();
    if (clean.length >= 7) return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
    return clean ? `****${clean.slice(-2)}` : '****';
}
export function stripBearerPrefix(token) {
    return token.trim().replace(/^bearer\s+/i, '').trim();
}
export function decodeRaccoonJwtClaims(accessToken) {
    const parts = stripBearerPrefix(accessToken).split('.');
    if (parts.length < 2)
        return {};
    try {
        const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        const exp = Number(p.exp ?? 0);
        const expiresAt = exp > 0 ? (exp < 1e11 ? exp * 1000 : exp) : undefined;
        let userId;
        const rawHex = String(p.sid || p.iss || '').trim();
        if (/^[0-9a-f]+$/i.test(rawHex)) {
            try {
                userId = BigInt(`0x${rawHex}`).toString(10);
            }
            catch {
                // fallback below
            }
        }
        if (!userId) {
            userId = String(p.sub || p.id || p.user_id || '').trim() || undefined;
        }
        const displayName = String(p.name || '').trim() || undefined;
        return { expiresAt, userId, displayName };
    }
    catch {
        return {};
    }
}
export function encryptRaccoonPhone(phone, key = RACCOON_PHONE_AES_KEY) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-128-cfb', Buffer.from(key, 'utf-8'), iv);
    const encrypted = Buffer.concat([cipher.update(phone.trim(), 'utf-8'), cipher.final()]);
    return Buffer.concat([iv, encrypted]).toString('base64');
}
export function buildRaccoonHeaders(account) {
    // The desktop renderer calls the web/office APIs with this fingerprint; the
    // bundled Python agent (AsyncOpenAI) is used only for chat and is modeled in
    // buildRaccoonAgentHeaders below.
    return getRaccoonWebHeaders(account, 'chat');
}
// Renderer login-page fingerprint (send_sms / login_with_*), UTF-8 bytes
// mapped 1:1 into latin1 because Node only accepts Latin-1 header values.
export function buildRaccoonAuthHeaders(extra = {}) {
    return {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'User-Agent': getRaccoonDesktopUa(),
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        ...extra,
    };
}
// Electron main-process (undici) fetch fingerprint for auth-code exchange.
export function buildRaccoonNodeFetchHeaders(extra = {}) {
    return {
        Accept: '*/*',
        'Accept-Language': '*',
        'Sec-Fetch-Mode': 'cors',
        'User-Agent': 'node',
        'Accept-Encoding': 'gzip, deflate',
        ...extra,
    };
}
export function buildRaccoonAgentHeaders(account, stream) {
    // Official Box Agent (openai-python 2.8.0 + httpx 0.28.1) fingerprint for
    // /api/web/llm/v2 chat traffic.
    const fp = ensureAccountFingerprint(account);
    const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''));
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'AsyncOpenAI/Python 2.8.0',
        'X-Stainless-Lang': 'python',
        'X-Stainless-Package-Version': '2.8.0',
        'X-Stainless-OS': 'Windows',
        'X-Stainless-Arch': 'x64',
        'X-Stainless-Runtime': 'CPython',
        'X-Stainless-Runtime-Version': '3.12.13',
        'x-stainless-retry-count': '0',
        'x-stainless-read-timeout': '1200.0',
        'x-client-name': '@raccoon/office-desktop',
        'x-client-platform': 'desktop-windows-x64',
        'x-client-version': `v${getRaccoonClientVersion()}`,
        'x-client-os-version': RACCOON_CLIENT_OS_VERSION,
        'x-client-channel': 'official',
        'X-RACCOON-Session-ID': String(fp.installationId || fp.deviceId),
        'X-RACCOON-Turn-ID': crypto.randomUUID(),
        'X-RACCOON-Call-Kind': 'main_chat',
        'Accept-Encoding': 'gzip, deflate',
    };
}
function beijingTodayStr() {
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}
function beijingDateFromValue(raw) {
    if (raw == null || raw === '')
        return '';
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        const ms = raw < 1e12 ? raw * 1000 : raw;
        return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
    }
    const s = String(raw).trim();
    if (!s)
        return '';
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0) {
            const ms = n < 1e12 ? n * 1000 : n;
            return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
        }
    }
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
        const ms = Date.parse(s);
        if (!Number.isNaN(ms)) {
            return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
        }
    }
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
}
function beijingEndOfTodayMs() {
    const today = beijingTodayStr();
    return new Date(`${today}T23:59:59+08:00`).getTime();
}
export function createRaccoonChannel(transport) {
    return {
        meta: {
            id: 'raccoon',
            name: '商汤小浣熊',
            shortName: '小浣熊',
            region: 'cn',
            badge: 'xiaohuanxiong.com',
            description: '商汤小浣熊桌面端 1.3.0 防封独立专区：官方 Box Agent (AsyncOpenAI/Python 2.8.0) 对话伪装、/points/v1/balance 四钱包读数、/points/v2/bills 账单、双端首登 3000+3000 积分礼包、自动续期与 setting_info 隐形日活签到',
            defaultEndpoint: RACCOON_CHAT_ENDPOINT,
            defaultMaxConcurrency: 2,
            defaultCheckinCron: '15 9 * * *',
            defaultClaimCron: '20 9 * * *',
            loginModes: [
                { id: 'sms', label: '手机号 + 短信验证码直登（推荐，本机原生滑块）', description: '在您本机浏览器完成官方阿里云滑块后，由后端通过所选代理发码并同设备指纹换证入库' },
                { id: 'phone', label: '手机号 + 密码面板直登', description: 'Linux 后端使用 AES-128-CFB 官方密钥加密手机号与密码并通过所选代理直登' },
                { id: 'paste_callback', label: '网页授权链接粘贴换证 / 云端浏览器', description: '云端隔离浏览器或本地浏览器登录后将 office-raccoon://auth/callback?... 粘回面板由后端走代理换证' },
                { id: 'token', label: '手动粘贴 Access Token', description: '录入小浣熊 Bearer Token 与 refreshToken' },
            ],
            authFields: [
                { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: '小浣熊 Bearer Token' },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
                { key: 'phone', label: '绑定手机号 (可选)', type: 'text', required: false },
                { key: 'endpoint', label: '接口地址 (可选)', type: 'text', required: false, default: RACCOON_CHAT_ENDPOINT },
            ],
            activities: [
                { id: 'checkin', name: '每日积分签到 (+500 积分 · 含滑块核验)', description: '查询 setting_info 每日积分领取资格；支持通过面板官方阿里云滑块核验调用 /points/v2/daily-claim 领取 +500 积分并核验账单与四钱包余额', category: 'checkin', supportsBatch: true },
                { id: 'first_login_grant', name: '新手双端首登礼包 (3000+3000 积分)', description: '一次性幂等领取桌面端 (desktop-windows) + 移动端 (app-android) 各 3000 积分', category: 'claim', supportsBatch: true },
                { id: 'get_quota', name: '查询积分余额（四钱包明细）', description: '调用真实 GET /api/web/points/v1/balance 读取可用积分与每日/月度/奖励/充值四钱包', category: 'quota', supportsBatch: true },
                { id: 'get_bills', name: '查看积分账单流水', description: '拉取最近 20 条积分入账/消耗明细', category: 'quota', supportsBatch: false },
            ],
            defaultModels: [
                {
                    modelId: 'deepseek-v4-flash-1017',
                    upstreamId: 'sn-deepseek-v4-1-flash-1017-p',
                    displayName: 'DeepSeek V4 Flash 1017 (商汤小浣熊)',
                    aliases: ['deepseek-v4.1-flash', 'deepseek-v4-flash', 'raccoon/deepseek-v4-flash-1017', 'sn-deepseek-v4-1-flash-1017', 'sn-deepseek-v4-1-flash-1017-p'],
                },
            ],
        },
        prepareChatRequest(account, req) {
            const headers = buildRaccoonAgentHeaders(account, req.stream);
            let canonicalModel = req.upstreamModel;
            if (canonicalModel.startsWith('raccoon/')) {
                canonicalModel = canonicalModel.slice('raccoon/'.length);
            }
            const lowerCanonical = canonicalModel.toLowerCase();
            if (['deepseek-v4-flash-1017', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek v4 flash 1017', 'sn-deepseek-v4-1-flash-1017'].includes(lowerCanonical)) {
                canonicalModel = 'sn-deepseek-v4-1-flash-1017-p';
            }
            else if (['sn-deepseek-v4-1-flash-1214', 'sn-kimi-k3-2-flash', 'sn-sensenova-6-8-flash-lite', 'sn-sensenova-6-9-flash'].includes(lowerCanonical)) {
                canonicalModel = `${lowerCanonical}-p`;
            }
            else if (['glm-5.3', 'zaicoding_glm-5.3', 'glm-5-3', 'sn-glm-5-3'].includes(lowerCanonical)) {
                canonicalModel = 'sn-glm-5-3-p';
            }
            else if (['glm-5.3-flash', 'zai_glm-5.3-flash', 'glm-5-3-flash', 'sn-glm-5-3-flash'].includes(lowerCanonical)) {
                canonicalModel = 'sn-glm-5-3-flash-p';
            }
            else if (['glm-5.4', 'zai_glm-5.4', 'glm-5-4', 'sn-glm-5-4'].includes(lowerCanonical)) {
                canonicalModel = 'sn-glm-5-4-p';
            }
            else if (['kimi-k3.1-pro', 'kimi-k3-1-pro', 'sn-kimi-k3-1-pro'].includes(lowerCanonical)) {
                canonicalModel = 'sn-kimi-k3-1-pro-p';
            }
            else if (['minimax-m4', 'sn-minimax-m4'].includes(lowerCanonical)) {
                canonicalModel = 'sn-minimax-m4-p';
            }
            else if (['qwen4-max', 'sn-qwen4-max'].includes(lowerCanonical)) {
                canonicalModel = 'sn-qwen4-max-p';
            }
            const body = { ...req.body, model: canonicalModel, stream: req.stream };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            if (Array.isArray(body.messages)) {
                const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                body.messages = sanitizeToolHistory(roleFixed).messages;
            }
            for (const drop of [
                'user_id',
                'upstream_model',
                'channel',
                'account_id',
                'metadata',
                'prompt_cache_key',
                'max_completion_tokens',
                'reasoning_effort',
                'reasoning',
                'thinking',
                'text',
                'output_config',
                'context_management',
            ]) {
                delete body[drop];
            }
            if (/\bkimi\b|sn-kimi/i.test(canonicalModel)) {
                body.temperature = 1;
                delete body.top_p;
            }
            if (req.stream) {
                body.stream_options = {
                    ...(typeof body.stream_options === 'object' && body.stream_options ? body.stream_options : {}),
                    include_usage: true,
                };
            }
            else {
                delete body.stream_options;
            }
            const base = String(account.credentials.endpoint || RACCOON_CHAT_ENDPOINT).replace(/\/+$/, '');
            const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
            return {
                url,
                method: 'POST',
                headers,
                body,
                disguiseReport: `AsyncOpenAI/Python 2.8.0 · agent v${getRaccoonClientVersion()} (desktop-windows-x64)`,
            };
        },
        classifyUpstreamError(status, body) {
            const rawCode = Number(body?.code ?? body?.error?.code ?? 0);
            if (rawCode === 100004)
                return 'fatal';
            if (rawCode === 100041)
                return 'content_blocked';
            if (rawCode === 200109)
                return 'quota_limited';
            if (status === 529)
                return 'concurrency_limited';
            if (status === 429 || status === 402)
                return 'quota_limited';
            if (status === 401 || rawCode === 200003)
                return 'token_expired';
            const msg = typeof body === 'string' ? body.toLowerCase() : JSON.stringify(body ?? '').toLowerCase();
            if (msg.includes('param model unsupport') || msg.includes('model unsupport')) {
                return 'fatal';
            }
            if (msg.includes('100041') || /inappropriate input\/output|rejected for security reasons|content.?filter|content.?policy|safety|guardrail|违规|敏感/i.test(msg)) {
                return 'content_blocked';
            }
            if (msg.includes('200109') || msg.includes('临时限制使用') || msg.includes('非官方客户端')) {
                return 'quota_limited';
            }
            if (!isContextLengthError(status, msg) &&
                (msg.includes('quota') ||
                    msg.includes('insufficient') ||
                    msg.includes('balance') ||
                    msg.includes('积分不足') ||
                    msg.includes('余额不足') ||
                    msg.includes('额度') ||
                    /insufficient\s+points|points?\s+(?:exhausted|not\s+enough|insufficient)/i.test(msg))) {
                return 'quota_limited';
            }
            if (status === 403)
                return 'token_expired';
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs(status, body, headers) {
            const rawCode = Number(body?.code ?? body?.error?.code ?? 0);
            const msg = typeof body === 'string' ? body : JSON.stringify(body ?? '');
            // Respect upstream 200109 multi-hour restriction instead of retrying every few minutes
            if (rawCode === 200109 || /200109|临时限制使用|非官方客户端/.test(msg)) {
                return 3 * 3600_000;
            }
            return parseUpstreamQuotaCooldownMs(status, body, headers);
        },
        async executeActivity(activityId, account, params = {}) {
            const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''));
            if (!token)
                return { success: false, message: '账号缺少 accessToken' };
            const fp = ensureAccountFingerprint(account);
            const origin = RACCOON_ORIGIN;
            const officeHeaders = getRaccoonWebHeaders(account, 'setting');
            const bearerHeaders = officeHeaders;
            const fetchBalance = async () => {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${origin}/api/web/points/v1/balance`,
                    headers: bearerHeaders,
                    timeoutMs: 20_000,
                });
                const ok = res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0);
                const d = res.data?.data ?? res.data ?? {};
                const floorNum = (v) => {
                    const n = Number(v);
                    return Number.isFinite(n) ? Math.floor(n) : 0;
                };
                const available = d.available_points != null ? floorNum(d.available_points) : null;
                const daily = floorNum(d.daily_points);
                const monthly = floorNum(d.monthly_points);
                const reward = floorNum(d.reward_points);
                const topup = floorNum(d.topup_points);
                const packages = [
                    { id: 'daily_points', name: '每日积分', total: daily, remain: daily, used: 0, unit: '积分', expiresAt: daily > 0 ? beijingEndOfTodayMs() : null },
                    { id: 'monthly_points', name: '每月会员积分', total: monthly, remain: monthly, used: 0, unit: '积分', expiresAt: null, isPaid: true },
                    { id: 'reward_points', name: '奖励积分', total: reward, remain: reward, used: 0, unit: '积分', expiresAt: null },
                    { id: 'topup_points', name: '充值积分', total: topup, remain: topup, used: 0, unit: '积分', expiresAt: null, isPaid: true },
                ].filter((p) => p.remain > 0);
                const errorDetail = String(res.data?.details || res.data?.msg || res.data?.message || '').trim();
                return { ok, status: res.status, code: res.data?.code, errorDetail, available, daily, monthly, reward, topup, packages, raw: d };
            };
            const fetchBills = async (limit = 20) => {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${origin}/api/web/points/v2/bills?paging.limit=${limit}&type=all`,
                    headers: officeHeaders,
                    timeoutMs: 25_000,
                });
                const ok = res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0);
                const items = ok ? (res.data?.data?.items ?? res.data?.data?.list ?? (Array.isArray(res.data?.data) ? res.data.data : [])) : [];
                return { ok, items, status: res.status };
            };
            if (activityId === 'checkin') {
                let settingErr = '';
                const setRes = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${origin}/api/web/office/v3/setting_info`,
                    headers: officeHeaders,
                    timeoutMs: 20_000,
                });
                if (setRes.status >= 400 || (setRes.data?.code !== undefined && Number(setRes.data.code) !== 0)) {
                    const rawMsg = String(setRes.data?.details || setRes.data?.msg || setRes.data?.message || '').trim();
                    const codeTag = setRes.data?.code !== undefined && Number(setRes.data.code) !== 0 ? `, code=${setRes.data.code}` : '';
                    settingErr = rawMsg ? `HTTP ${setRes.status}${codeTag}: ${rawMsg}` : `HTTP ${setRes.status}${codeTag}`;
                }
                const dpc = !settingErr && setRes.data?.data?.daily_point_claim && typeof setRes.data.data.daily_point_claim === 'object'
                    ? setRes.data.data.daily_point_claim
                    : null;
                const dpcPoints = Number(dpc?.points ?? 500) || 500;
                const captchaParam = String(params?.captchaVerifyParam || params?.captcha_param || '').trim();

                // New Raccoon v2 daily point claim flow (enabled + claimable -> POST /points/v2/daily-claim/prepare + /points/v2/daily-claim)
                if (dpc?.enabled === true && dpc.status === 'claimable') {
                    if (captchaParam) {
                        const prepRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${origin}/api/web/points/v2/daily-claim/prepare`,
                            headers: officeHeaders,
                            body: {},
                            timeoutMs: 20_000,
                        });
                        const prepCode = Number(prepRes.data?.code ?? 0);
                        if (prepCode === 1000204) {
                            const bal = await fetchBalance().catch(() => null);
                            const avail = bal?.ok && bal.available !== null ? bal.available : null;
                            return {
                                success: true,
                                alreadyCompleted: true,
                                message: `小浣熊今日每日积分已领取${avail !== null ? `（当前余额 ${avail}）` : ''}`,
                                rewardSummary: '今日已领',
                                quotaUpdate: avail !== null ? { remain: avail, remainKnown: true, remainCredits: avail, packages: bal?.packages?.length ? bal.packages : undefined, nearestExpiryAt: (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : null, expiringRemain: bal?.daily ?? 0, updatedAt: Date.now() } : undefined,
                                data: { dailyPointClaim: dpc, latestBalance: avail },
                            };
                        }
                        const claimToken = String(prepRes.data?.data?.claim_token || '').trim();
                        if (prepRes.status < 200 || prepRes.status >= 300 || prepCode !== 0 || !claimToken) {
                            const pMsg = String(prepRes.data?.message || prepRes.data?.msg || `HTTP ${prepRes.status}`);
                            return {
                                success: false,
                                message: `小浣熊每日积分准备领取失败 (code=${prepCode}): ${pMsg}`,
                                data: { code: prepCode, dailyPointClaim: dpc },
                            };
                        }
                        const claimRes = await transport.requestJson(account, {
                            method: 'POST',
                            url: `${origin}/api/web/points/v2/daily-claim`,
                            headers: officeHeaders,
                            body: { claim_token: claimToken, captcha_param: captchaParam },
                            timeoutMs: 20_000,
                        });
                        const claimCode = Number(claimRes.data?.code ?? 0);
                        const claimData = claimRes.data?.data ?? {};
                        if (claimCode === 1000204) {
                            const bal = await fetchBalance().catch(() => null);
                            const avail = bal?.ok && bal.available !== null ? bal.available : null;
                            return {
                                success: true,
                                alreadyCompleted: true,
                                message: `小浣熊今日每日积分已领取${avail !== null ? `（当前余额 ${avail}）` : ''}`,
                                rewardSummary: '今日已领',
                                quotaUpdate: avail !== null ? { remain: avail, remainKnown: true, remainCredits: avail, packages: bal?.packages?.length ? bal.packages : undefined, nearestExpiryAt: (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : null, expiringRemain: bal?.daily ?? 0, updatedAt: Date.now() } : undefined,
                                data: { dailyPointClaim: dpc, latestBalance: avail },
                            };
                        }
                        if (claimRes.status >= 200 && claimRes.status < 300 && claimCode === 0 && claimData.status === 'claimed') {
                            const granted = Number(claimData.granted_points ?? dpcPoints) || dpcPoints;
                            const avail = Number.isFinite(Number(claimData.available_points)) ? Math.floor(Number(claimData.available_points)) : null;
                            const expMs = claimData.expire_at ? Date.parse(String(claimData.expire_at)) : NaN;
                            const bal = await fetchBalance().catch(() => null);
                            const finalAvail = avail ?? (bal?.ok && bal.available !== null ? bal.available : null);
                            return {
                                success: true,
                                alreadyCompleted: false,
                                message: `小浣熊每日积分领取成功 +${granted} 积分${finalAvail !== null ? `（当前余额 ${finalAvail}）` : ''}`,
                                rewardSummary: `+${granted} 积分`,
                                quotaUpdate: finalAvail !== null ? {
                                    remain: finalAvail,
                                    remainKnown: true,
                                    remainCredits: finalAvail,
                                    packages: bal?.packages?.length ? bal.packages : undefined,
                                    nearestExpiryAt: Number.isFinite(expMs) && expMs > Date.now() ? expMs : beijingEndOfTodayMs(),
                                    expiringRemain: bal?.daily ?? granted,
                                    updatedAt: Date.now(),
                                } : undefined,
                                data: { grantedToday: granted, latestBalance: finalAvail, claimResult: claimData, dailyPointClaim: dpc },
                            };
                        }
                        const cMsg = String(claimRes.data?.message || claimRes.data?.msg || `HTTP ${claimRes.status}`);
                        const isCaptchaInvalid = claimCode === 1000201;
                        return {
                            success: false,
                            message: isCaptchaInvalid
                                ? `小浣熊阿里云滑块核验未通过 (code=1000201)，请重新完成滑块领取 +${dpcPoints} 积分`
                                : `小浣熊每日积分领取失败 (HTTP ${claimRes.status}, code=${claimCode}): ${cMsg}`,
                            data: {
                                ...(isCaptchaInvalid ? { captchaRequired: true, captchaConfig: RACCOON_CAPTCHA_DEFAULT } : {}),
                                code: claimCode,
                                points: dpcPoints,
                                dailyPointClaim: dpc,
                            },
                        };
                    }
                    // No captchaParam supplied (scheduled/automated run): report honestly instead of faking success
                    const bal = await fetchBalance().catch(() => null);
                    const avail = bal?.ok && bal.available !== null ? bal.available : null;
                    return {
                        success: false,
                        alreadyCompleted: false,
                        message: `小浣熊每日 +${dpcPoints} 积分已升级为官方阿里云滑块核验领取，请在活动面板点击执行完成滑块验证${avail !== null ? `（当前余额 ${avail}）` : ''}`,
                        quotaUpdate: avail !== null ? {
                            remain: avail,
                            remainKnown: true,
                            remainCredits: avail,
                            packages: bal?.packages?.length ? bal.packages : undefined,
                            nearestExpiryAt: (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : null,
                            expiringRemain: bal?.daily ?? 0,
                            updatedAt: Date.now(),
                        } : undefined,
                        data: {
                            captchaRequired: true,
                            code: 1000201,
                            points: dpcPoints,
                            captchaConfig: RACCOON_CAPTCHA_DEFAULT,
                            dailyPointClaim: dpc,
                            latestBalance: avail,
                        },
                    };
                }
                if (dpc?.enabled === true && dpc.status === 'claimed') {
                    const [bills, bal] = await Promise.all([
                        fetchBills(20),
                        fetchBalance().catch(() => null),
                    ]);
                    const today = beijingTodayStr();
                    let grantedToday = 0;
                    for (const item of bills.items || []) {
                        const pts = Number(item.points ?? 0);
                        if (pts > 0 && beijingDateFromValue(item.created_at) === today)
                            grantedToday += pts;
                    }
                    const latestBalance = bal?.ok && bal.available !== null ? bal.available : (bills.items[0]?.balance != null ? Number(bills.items[0].balance) : null);
                    return {
                        success: true,
                        alreadyCompleted: true,
                        message: `小浣熊今日每日积分已领取${grantedToday > 0 ? ` (+${grantedToday})` : ''}${latestBalance !== null ? `（当前余额 ${latestBalance}）` : ''}`,
                        rewardSummary: grantedToday > 0 ? `+${grantedToday} 积分` : '今日已领',
                        quotaUpdate: latestBalance !== null ? {
                            remain: latestBalance,
                            remainKnown: true,
                            remainCredits: latestBalance,
                            packages: bal?.packages?.length ? bal.packages : undefined,
                            nearestExpiryAt: grantedToday > 0 || (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : null,
                            expiringRemain: bal?.daily ?? 0,
                            updatedAt: Date.now(),
                        } : undefined,
                        data: { grantedToday, latestBalance, billsCount: bills.items.length, dailyPointClaim: dpc, wallets: bal?.raw },
                    };
                }

                let [bills, bal] = await Promise.all([
                    fetchBills(20),
                    fetchBalance().catch(() => null),
                ]);
                const today = beijingTodayStr();
                const sumToday = (list) => {
                    let sum = 0;
                    for (const item of list || []) {
                        const pts = Number(item.points ?? 0);
                        if (pts > 0 && beijingDateFromValue(item.created_at) === today)
                            sum += pts;
                    }
                    return sum;
                };
                let grantedToday = sumToday(bills.items);
                if (!settingErr && grantedToday === 0 && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
                    await new Promise((r) => setTimeout(r, 1500));
                    [bills, bal] = await Promise.all([
                        fetchBills(20),
                        fetchBalance().catch(() => null),
                    ]);
                    grantedToday = sumToday(bills.items);
                }
                const latestBalance = bal?.ok && bal.available !== null
                    ? bal.available
                    : bills.items[0]?.balance != null
                        ? Number(bills.items[0].balance)
                        : null;
                const ok = grantedToday > 0 || (bills.ok && !settingErr);
                return {
                    success: ok,
                    alreadyCompleted: false,
                    message: grantedToday > 0
                        ? `今日积分入账 +${grantedToday}${latestBalance !== null ? `（当前余额 ${latestBalance}）` : ''}`
                        : settingErr
                            ? `触发日活异常: ${settingErr}`
                            : `已触发日活，今日账单暂无新积分入账${latestBalance !== null ? `（当前余额 ${latestBalance}）` : ''}`,
                    rewardSummary: grantedToday > 0 ? `+${grantedToday} 积分` : undefined,
                    quotaUpdate: latestBalance !== null
                        ? {
                            remain: latestBalance,
                            remainKnown: true,
                            remainCredits: latestBalance,
                            packages: bal?.packages?.length ? bal.packages : undefined,
                            nearestExpiryAt: grantedToday > 0 || (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : null,
                            expiringRemain: bal?.daily ?? 0,
                            updatedAt: Date.now(),
                        }
                        : undefined,
                    data: { grantedToday, latestBalance, billsCount: bills.items.length, wallets: bal?.raw },
                };
            }
            if (activityId === 'first_login_grant') {
                const grants = [
                    {
                        key: 'desktop',
                        label: '桌面端首登礼包',
                        url: `${origin}/api/web/desktop/v1/login/points/grant`,
                        headers: {
                            ...getRaccoonWebHeaders(account, 'home'),
                            'X-Client-Platform': 'desktop-windows',
                            'X-Client-Version': `v${getRaccoonClientVersion()}`,
                        },
                    },
                    {
                        key: 'mobile',
                        label: '移动端首登礼包',
                        url: `${origin}/api/web/mobile/v1/login/points/grant`,
                        headers: {
                            ...getRaccoonWebHeaders(account, 'home'),
                            'User-Agent': encodeUtf8HeaderValue(RACCOON_MOBILE_UA),
                            'X-Client-Platform': 'app-android',
                            'X-Client-Version': 'v1.0.3',
                        },
                    },
                ];
                let totalPoints = 0;
                let newlyGranted = 0;
                let okCount = 0;
                const details = {};
                const notes = [];
                for (const g of grants) {
                    const res = await transport.requestJson(account, {
                        method: 'POST',
                        url: g.url,
                        headers: g.headers,
                        body: {},
                        timeoutMs: 20_000,
                    });
                    const d = res.data?.data ?? res.data ?? {};
                    details[g.key] = { status: res.status, data: res.data };
                    if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
                        okCount++;
                        if (d.granted === true) {
                            newlyGranted++;
                            const pts = Number(d.popup?.points ?? 0) > 0 ? Number(d.popup.points) : 3000;
                            totalPoints += pts;
                            notes.push(`${g.label}+${pts}`);
                        }
                        else {
                            notes.push(`${g.label}已领过`);
                        }
                    }
                    else {
                        notes.push(`${g.label}失败(HTTP ${res.status})`);
                    }
                }
                let quotaUpdate;
                if (newlyGranted > 0) {
                    const bal = await fetchBalance().catch(() => null);
                    if (bal?.ok && bal.available !== null) {
                        quotaUpdate = {
                            remain: bal.available,
                            remainKnown: true,
                            remainCredits: bal.available,
                            packages: bal.packages,
                            nearestExpiryAt: bal.daily > 0 ? beijingEndOfTodayMs() : null,
                            updatedAt: Date.now(),
                        };
                    }
                }
                return {
                    success: okCount > 0,
                    alreadyCompleted: okCount === grants.length && newlyGranted === 0,
                    message: `双端首登礼包：${notes.join('，')}`,
                    rewardSummary: totalPoints > 0 ? `+${totalPoints} 积分` : newlyGranted === 0 && okCount > 0 ? '已领取' : undefined,
                    ...(quotaUpdate ? { quotaUpdate } : {}),
                    data: { totalPoints, newlyGranted, details },
                };
            }
            if (activityId === 'get_bills') {
                const bills = await fetchBills(20);
                return {
                    success: bills.ok,
                    message: bills.ok ? `获取到 ${bills.items.length} 条积分账单流水` : `账单查询失败 (HTTP ${bills.status})`,
                    data: { items: bills.items },
                };
            }
            if (activityId === 'get_quota') {
                const bal = await fetchBalance();
                if (!bal.ok || bal.available === null) {
                    const codeTag = bal.code !== undefined && Number(bal.code) !== 0 ? `, code=${bal.code}` : '';
                    return { success: false, message: `积分余额查询失败 (HTTP ${bal.status}${codeTag})${bal.errorDetail ? `: ${bal.errorDetail}` : ''}` };
                }
                return {
                    success: true,
                    message: `可用积分 ${bal.available}（每日 ${bal.daily} / 月度 ${bal.monthly} / 奖励 ${bal.reward} / 充值 ${bal.topup}）`,
                    rewardSummary: `剩余 ${bal.available}`,
                    quotaUpdate: {
                        remain: bal.available,
                        remainKnown: true,
                        total: bal.available,
                        used: 0,
                        remainCredits: bal.available,
                        nearestExpiryAt: bal.daily > 0 ? beijingEndOfTodayMs() : null,
                        expiringRemain: bal.daily,
                        packages: bal.packages,
                        updatedAt: Date.now(),
                    },
                    data: {
                        available_points: bal.available,
                        daily_points: bal.daily,
                        monthly_points: bal.monthly,
                        reward_points: bal.reward,
                        topup_points: bal.topup,
                    },
                };
            }
            return { success: false, message: `小浣熊不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''));
            if (!token)
                return {};
            const officeHeaders = getRaccoonWebHeaders(account, 'setting');
            try {
                const [setRes, res] = await Promise.all([
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${RACCOON_ORIGIN}/api/web/office/v3/setting_info`,
                        headers: officeHeaders,
                        timeoutMs: 15_000,
                    }).catch(() => null),
                    transport.requestJson(account, {
                        method: 'GET',
                        url: `${RACCOON_ORIGIN}/api/web/points/v2/bills?paging.limit=20&type=all`,
                        headers: officeHeaders,
                        timeoutMs: 15_000,
                    }).catch(() => null),
                ]);
                const dpc = setRes && setRes.status >= 200 && setRes.status < 300 && (setRes.data?.code === undefined || Number(setRes.data.code) === 0)
                    ? setRes.data?.data?.daily_point_claim
                    : null;
                if (dpc && dpc.enabled === true) {
                    const pts = Number(dpc.points ?? 500) || 500;
                    if (dpc.status === 'claimed') {
                        return {
                            checkin: {
                                activityId: 'checkin',
                                status: 'completed',
                                label: `今日已领 +${pts} 积分`,
                                detail: '今日每日积分已完成领取',
                                checkedAt: Date.now(),
                            },
                        };
                    }
                    if (dpc.status === 'claimable') {
                        return {
                            checkin: {
                                activityId: 'checkin',
                                status: 'claimable',
                                label: `可领 +${pts} 积分（需滑块）`,
                                detail: '上游已开放每日积分手动领取，点击执行将弹出官方阿里云滑块核验并领取',
                                rewardHint: `+${pts} 积分`,
                                checkedAt: Date.now(),
                            },
                        };
                    }
                }
                if (!res || res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
                    const st = res?.status ?? setRes?.status ?? 0;
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: st === 401 || st === 403 ? '凭证已失效' : `探测失败(${st})`,
                            detail: String(res?.data?.msg || res?.data?.message || setRes?.data?.message || `HTTP ${st}`),
                            checkedAt: Date.now(),
                        },
                    };
                }
                const items = res.data?.data?.items ?? res.data?.data?.list ?? (Array.isArray(res.data?.data) ? res.data.data : []);
                const today = beijingTodayStr();
                let grantedToday = 0;
                for (const it of items) {
                    const pts = Number(it.points ?? 0);
                    if (pts > 0 && beijingDateFromValue(it.created_at) === today) {
                        grantedToday += pts;
                    }
                }
                return {
                    checkin: grantedToday > 0
                        ? {
                            activityId: 'checkin',
                            status: 'completed',
                            label: `今日已到账 +${grantedToday}`,
                            detail: `账单中已查到今日入账 +${grantedToday} 积分`,
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'checkin',
                            status: 'claimable',
                            label: '今日未到账 · 可签到',
                            detail: '账单中暂未见今日日活入账，可点击执行日活签到',
                            checkedAt: Date.now(),
                        },
                };
            }
            catch (err) {
                return {
                    checkin: {
                        activityId: 'checkin',
                        status: 'error',
                        label: '探测异常',
                        detail: err?.message || String(err),
                        checkedAt: Date.now(),
                    },
                };
            }
        },
        /** Exact 1:1 POST https://xiaohuanxiong.com/api/web/auth/v1/refresh */
        async refreshCredentials(account) {
            const refreshToken = stripBearerPrefix(String(account.credentials.refreshToken || account.credentials.refresh_token || ''));
            if (!refreshToken)
                return null;
            // The Box Agent refreshes through python-httpx (auth.py), not the renderer.
            const res = await transport.requestJson(account, {
                method: 'POST',
                url: `${RACCOON_AUTH_BASE}/refresh`,
                headers: {
                    Accept: '*/*',
                    'Content-Type': 'application/json',
                    'User-Agent': 'python-httpx/0.28.1',
                    'Accept-Encoding': 'gzip, deflate',
                },
                body: { refresh_token: refreshToken },
                timeoutMs: 30_000,
            });
            if (res.status >= 500 || res.status === 429 || res.status === 408) {
                throw new Error(`小浣熊续期暂遇上游波动 (HTTP ${res.status})，已保留原凭据`);
            }
            const bizCode = res.data?.code !== undefined ? Number(res.data.code) : 0;
            if (res.status === 401 || res.status === 403 || bizCode === 200003) {
                throw new Error(`小浣熊 refresh token invalid/expired (HTTP ${res.status}${bizCode ? `, code=${bizCode}` : ''})`);
            }
            if (res.status < 200 || res.status >= 300 || bizCode !== 0) {
                throw new Error(`小浣熊续期未确认 (HTTP ${res.status}${bizCode ? `, code=${bizCode}` : ''})，已保留原凭据`);
            }
            const d = res.data?.data ?? res.data ?? {};
            const nextAccess = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
            if (!nextAccess)
                return null;
            const nextRefresh = stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')) || refreshToken;
            const claims = decodeRaccoonJwtClaims(nextAccess);
            return {
                credentials: {
                    ...account.credentials,
                    accessToken: nextAccess,
                    refreshToken: nextRefresh,
                    refreshedAt: Date.now(),
                    ...(claims.userId ? { userId: claims.userId } : {}),
                    ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
                },
                expiresAt: claims.expiresAt,
            };
        },
        /** Exact 1:1 GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog */
        async syncModels(account) {
            const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''));
            const fp = ensureAccountFingerprint(account);
            // Model catalog is fetched by the Electron main process (undici/node fetch).
            const headers = {
                Accept: '*/*',
                'Accept-Language': '*',
                'Sec-Fetch-Mode': 'cors',
                'User-Agent': 'node',
                'Accept-Encoding': 'gzip, deflate',
            };
            if (token)
                headers.Authorization = `Bearer ${token}`;
            const base = String(account.credentials.endpoint || RACCOON_CHAT_ENDPOINT)
                .replace(/\/+$/, '')
                .replace(/\/chat\/completions$/i, '');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url: `${base}/model_catalog`,
                headers,
                timeoutMs: 15_000,
            });
            if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
                const error = new Error(`同步小浣熊模型目录失败 (HTTP ${res.status}${res.data?.code !== undefined ? `, code=${res.data.code}` : ''})`);
                if (Number(res.data?.code) === 200003) error.code = 'TOKEN_EXPIRED';
                throw error;
            }
            const root = res.data?.data && typeof res.data.data === 'object' ? res.data.data : res.data ?? {};
            const allCategories = Array.isArray(root.categories) ? root.categories : [];
            // The desktop catalog normalizer only reads the chat category.
            const chatCategories = allCategories.filter((cat) => !cat?.type || cat.type === 'chat');
            const categories = chatCategories.length ? chatCategories : allCategories;
            const seen = new Set();
            const out = [];
            for (const cat of categories) {
                const models = Array.isArray(cat?.models) ? cat.models : [];
                for (const entry of models) {
                    const id = String(entry?.model_name || entry?.name || '').trim();
                    if (!id || seen.has(id))
                        continue;
                    if (entry?.visible === false)
                        continue;
                    seen.add(id);
                    const descCandidate = String(entry.description || '').trim();
                    const displayName = String(entry.display_name || '').trim() ||
                        (descCandidate && descCandidate.length <= 64 ? descCandidate : '') ||
                        id;
                    const tags = Array.isArray(entry.tags)
                        ? entry.tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
                        : [];
                    const supportsImages = tags.some((t) => ['vision', 'image', 'image-understanding'].includes(t));
                    const hasReasoningEfforts = Array.isArray(entry.reasoning_efforts) && entry.reasoning_efforts.length > 0;
                    const supportsReasoning = hasReasoningEfforts || Boolean(entry.params?.raccoon_thinking) ||
                        tags.some((t) => ['reasoning', 'thinking', 'think', 'r1'].includes(t)) || /r1|reason|think|v4/i.test(id);
                    const maxInput = Number(entry.context_window ?? entry.params?.context_window ?? entry.contextWindow ?? entry.params?.contextWindow ?? 0);
                    const maxOutput = Number(entry.max_tokens ?? entry.params?.max_tokens ?? entry.maxTokens ?? entry.params?.maxTokens ?? 0);
                    const abilityLevel = Number(entry.ability_level ?? entry.abilityLevel ?? 0);
                    const effMult = entry.billing_effective_multiplier ?? entry.billing_multiplier;
                    const billingStatus = String(entry.billing_status || '').trim().toLowerCase();
                    const billingNote = String(entry.billing_status_note || '').trim();
                    const rawCredits = entry.credits ??
                        entry.credit_cost ??
                        entry.points_per_call ??
                        entry.multiplier ??
                        entry.cost_ratio;
                    let credits;
                    if (billingStatus === 'limited_free' || (typeof effMult === 'number' && Number.isFinite(effMult) && effMult === 0)) {
                        credits = billingNote ? `免费 (${billingNote})` : '免费 (限免)';
                    } else if (typeof effMult === 'number' && Number.isFinite(effMult) && effMult > 0) {
                        credits = `x${effMult}`;
                    } else if (typeof rawCredits === 'string' && rawCredits.trim()) {
                        credits = rawCredits.trim();
                    } else if (typeof rawCredits === 'number' && Number.isFinite(rawCredits)) {
                        credits = rawCredits === 0 ? 'Free' : `x${rawCredits}`;
                    }
                    out.push({
                        modelId: id,
                        upstreamId: id,
                        displayName,
                        aliases: [],
                        capabilities: {
                            chat: true,
                            vision: supportsImages,
                            reasoning: supportsReasoning,
                            maxInputTokens: Number.isFinite(maxInput) && maxInput > 0 ? Math.floor(maxInput) : undefined,
                            maxOutputTokens: Number.isFinite(maxOutput) && maxOutput > 0 ? Math.floor(maxOutput) : undefined,
                            ...(Number.isFinite(abilityLevel) && abilityLevel > 0 ? { abilityLevel } : {}),
                            ...(credits ? { credits } : {}),
                            ...(descCandidate ? { description: descCandidate } : {}),
                            ...(tags.length ? { tags } : {}),
                            syncedAt: Date.now(),
                        },
                    });
                }
            }
            return out;
        },
    };
}
