import crypto from 'node:crypto';
import { randomDigits } from '../../core/disguise/fingerprint-store.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
export const TRAE_IDE_VERSION = '3.6.46';
export function getTraeIdeVersion() {
    return getDynamicClientVersion('trae', TRAE_IDE_VERSION);
}
export function getTraeClientUa() {
    return `Trae/${getTraeIdeVersion()}`;
}
export const TRAE_IDE_VERSION_CODE = '20261117';
export const TRAE_PLUGIN_VERSION = '1.0.0';
export const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
export const TRAE_DEVICE_BRAND = '83DG';
export const TRAE_DEVICE_NAME = 'DESKTOP-CPASOLO';
export const TRAE_OS_VERSION = 'Windows 11 Pro';
export const TRAE_CLIENT_UA = 'Trae/3.6.46';
export const TRAE_CHAT_HOST = 'https://trae-api-cn.mchost.guru';
export const TRAE_UG_HOST = 'https://api.trae.cn';
export const TRAE_SOLO_CLIENT_ID = 'en1oxy7wnw8j9n';
export const TRAE_IDE_CLIENT_ID = 'ono9krqynydwx5';
const DEAD_SOLO_AGENT_MODELS = new Set([
    'agnes-2.0-flash',
    'agnes-agent-x',
    'deepseek-v4-flash',
    'deepseek-v4-pro',
]);
/**
 * Exact 20260820 capture vector headers for Trae SOLO chat & model catalog:
 * - Same accessToken carried in 3 headers (Authorization: Cloud-IDE-JWT, X-Cloudide-Token, X-Ide-Token)
 * - X-Uid / X-Machine-Id / X-Device-Id OMITTED when empty (never send blank values)
 */
function unwrapTraeData(d) {
    if (d && typeof d === 'object' && d.data && typeof d.data === 'object' && !Array.isArray(d.data)) {
        return d.data;
    }
    return d && typeof d === 'object' ? d : {};
}
function isTraeTestEnv() {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}
export function buildTraeSoloHeaders(identity, stream) {
    const headers = {
        Accept: stream ? 'text/event-stream' : 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': getTraeClientUa(),
        Authorization: `Cloud-IDE-JWT ${identity.accessToken}`,
        'X-Cloudide-Token': identity.accessToken,
        'X-Ide-Token': identity.accessToken,
        'X-App-Id': TRAE_APP_ID,
        'X-App-Version': 'default',
        'X-Ide-Version': getTraeIdeVersion(),
        'X-Ide-Version-Code': TRAE_IDE_VERSION_CODE,
        'X-App-Version-Code': TRAE_IDE_VERSION_CODE,
        'X-Ide-Version-Type': 'stable',
        'X-Device-Type': 'windows',
        'X-OS-Version': TRAE_OS_VERSION,
        'X-Device-Brand': identity.deviceBrand?.trim() || TRAE_DEVICE_BRAND,
        'Request-Traffic-Type': 'prod',
    };
    if (identity.uid && identity.uid.trim()) {
        headers['X-Uid'] = identity.uid.trim();
    }
    if (identity.machineId && identity.machineId.trim()) {
        headers['X-Machine-Id'] = identity.machineId.trim();
    }
    if (identity.deviceId && identity.deviceId.trim()) {
        headers['X-Device-Id'] = identity.deviceId.trim();
    }
    return headers;
}
export function sanitizeTraeModelName(rawModel) {
    let m = rawModel.trim();
    if (m.toLowerCase().endsWith('-solo')) {
        m = m.slice(0, -5);
    }
    if (m.toLowerCase().endsWith('-intl')) {
        m = m.slice(0, -5);
    }
    m = m.trim();
    return m || 'glm-5.2';
}
/**
 * Exact 1:1 Trae SOLO strict whitelist payload builder (prevents 4001 & 4023 "model is unknown"):
 * - Reconstructs object with ONLY whitelisted keys
 * - Transforms developer -> system, string content -> text blocks, tool_calls[].function -> function_call,
 *   drops orphan tool messages, serializes tools[].function.parameters -> JSON string, normalizes tool_choice -> bare string.
 */
export function buildTraeSoloBody(rawBody, upstreamModel) {
    const configName = sanitizeTraeModelName(upstreamModel || String(rawBody.model || ''));
    // 1-4. Normalize messages
    const rawMsgs = Array.isArray(rawBody.messages) ? sanitizeToolHistory(rawBody.messages).messages : [];
    const step1Msgs = [];
    const validToolCallIds = new Set();
    for (const rawMsg of rawMsgs) {
        if (!rawMsg || typeof rawMsg !== 'object')
            continue;
        const msg = { ...rawMsg };
        const role = String(msg.role || '').trim().toLowerCase();
        msg.role = role === 'developer' ? 'system' : role;
        // String content -> text block array (leave absent if undefined)
        if (typeof msg.content === 'string') {
            msg.content = [{ type: 'text', text: msg.content }];
        }
        else if (Array.isArray(msg.content)) {
            msg.content = msg.content.map((part) => {
                if (part && typeof part === 'object' && part.type === 'image_url' && typeof part.image_url === 'string') {
                    return { ...part, image_url: { url: part.image_url } };
                }
                return part;
            });
        }
        // Assistant tool_calls[].function -> function_call
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            const convertedCalls = [];
            for (const rawTc of msg.tool_calls) {
                if (!rawTc || typeof rawTc !== 'object')
                    continue;
                const fnObj = (rawTc.function_call ?? rawTc.function);
                const fnName = typeof fnObj?.name === 'string' ? fnObj.name.trim() : '';
                if (!fnName)
                    continue;
                const tcCopy = { ...rawTc };
                delete tcCopy.function;
                tcCopy.function_call = {
                    name: fnName,
                    arguments: typeof fnObj?.arguments === 'string'
                        ? fnObj.arguments
                        : JSON.stringify(fnObj?.arguments ?? {}),
                };
                if (typeof tcCopy.id === 'string' && tcCopy.id.trim()) {
                    validToolCallIds.add(tcCopy.id.trim());
                }
                convertedCalls.push(tcCopy);
            }
            if (convertedCalls.length > 0) {
                msg.tool_calls = convertedCalls;
            }
            else {
                delete msg.tool_calls;
                if (msg.content === undefined || msg.content === null) {
                    continue; // Drop empty tool-only assistant message
                }
            }
        }
        step1Msgs.push(msg);
    }
    // Drop orphan role === 'tool' messages whose tool_call_id is not present in surviving assistant.tool_calls
    const normalizedMessages = step1Msgs.filter((m) => {
        if (m.role !== 'tool')
            return true;
        const tcid = typeof m.tool_call_id === 'string' ? m.tool_call_id.trim() : '';
        return Boolean(tcid && validToolCallIds.has(tcid));
    });
    // 5-6. Normalize tool_choice & tools
    let stripTools = false;
    let normalizedToolChoice;
    const rawChoice = rawBody.tool_choice;
    if (typeof rawChoice === 'string') {
        const trimmed = rawChoice.trim();
        if (trimmed.toLowerCase() === 'none') {
            stripTools = true;
        }
        else if (trimmed) {
            normalizedToolChoice = trimmed;
        }
    }
    else if (rawChoice && typeof rawChoice === 'object') {
        const obj = rawChoice;
        const t = String(obj.type || '').trim().toLowerCase();
        if (t === 'none') {
            stripTools = true;
        }
        else if (t === 'auto' || t === 'required') {
            normalizedToolChoice = t;
        }
        else if (t === 'any') {
            normalizedToolChoice = 'required';
        }
        else if (t === 'function' || t === 'tool' || t === 'custom') {
            const fnName = String(obj.function?.name || obj.name || '').trim();
            normalizedToolChoice = fnName || 'auto';
        }
    }
    let normalizedTools;
    if (!stripTools && Array.isArray(rawBody.tools)) {
        const validTools = [];
        for (const rawTool of rawBody.tools) {
            if (!rawTool || typeof rawTool !== 'object')
                continue;
            if (!rawTool.function || typeof rawTool.function !== 'object')
                continue;
            const fn = { ...rawTool.function };
            if (fn.parameters && typeof fn.parameters === 'object') {
                fn.parameters = JSON.stringify(fn.parameters);
            }
            validTools.push({
                type: rawTool.type || 'function',
                function: fn,
            });
        }
        if (validTools.length > 0) {
            normalizedTools = validTools;
        }
    }
    // Reconstruct strictly whitelisted payload
    const out = {
        function: 'solo_work_lite',
        stream: true,
        config_name: configName,
        model: configName,
        messages: normalizedMessages,
    };
    if (normalizedTools) {
        out.tools = normalizedTools;
    }
    if (normalizedToolChoice) {
        out.tool_choice = normalizedToolChoice;
    }
    for (const numKey of [
        'temperature',
        'top_p',
        'max_tokens',
        'presence_penalty',
        'frequency_penalty',
        'seed',
        'n',
    ]) {
        const val = rawBody[numKey];
        if (typeof val === 'number' && Number.isFinite(val)) {
            out[numKey] = val;
        }
    }
    if (out.max_tokens === undefined) {
        const mct = rawBody.max_completion_tokens;
        out.max_tokens = typeof mct === 'number' && Number.isFinite(mct) ? mct : 1_000_000;
    }
    const rawEffort = typeof rawBody.reasoning_effort === 'string'
        ? rawBody.reasoning_effort
        : typeof rawBody.reasoning?.effort === 'string'
            ? rawBody.reasoning.effort
            : '';
    if (rawEffort) {
        const eff = rawEffort.trim().toLowerCase();
        if (eff && !['auto', 'none', 'off', 'disabled', 'default'].includes(eff)) {
            out.reasoning_effort = (eff === 'xhigh' || eff === 'max')
                ? 'high'
                : eff === 'minimal'
                    ? 'low'
                    : eff;
        }
    }
    if (typeof rawBody.stop === 'string' || Array.isArray(rawBody.stop)) {
        out.stop = rawBody.stop;
    }
    return out;
}
/**
 * Generates a fresh 16-digit uniform numeric device ID per check-in round
 * (rejection-sampled < 250 mod 10). Never reuse login hex32 deviceId or previous rounds.
 */
export function generateTraeCheckinDeviceId() {
    return randomDigits(16);
}
/**
 * Separate VSCode extension UG headers for api.trae.cn (usage & checkin_credits).
 * MUST NOT include X-Uid / X-Machine-Id / X-Cloudide-Token / X-Ide-Token or upstream rejects with code 1001.
 */
export function buildTraeUgHeaders(accessToken, authScheme = 'jwt', checkinDeviceId) {
    const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Trae/${getTraeIdeVersion()} Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36`,
        Authorization: authScheme === 'jwt' ? `Cloud-IDE-JWT ${accessToken}` : `Bearer ${accessToken}`,
        'Package-Type': 'stable',
        'X-User-Region': 'CN',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
    };
    if (checkinDeviceId) {
        headers['X-Device-Id'] = checkinDeviceId;
    }
    return headers;
}
export function buildTraeDeviceProof(privateKeyPem, exchangePath, clientId, refreshToken) {
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString('hex');
    const payload = `POST\n${exchangePath}\n${clientId}\n${refreshToken}\n${timestamp}\n${nonce}`;
    const sig = crypto
        .sign('sha256', Buffer.from(payload, 'utf-8'), { key: privateKeyPem, dsaEncoding: 'der' })
        .toString('base64');
    return { Signature: sig, Timestamp: timestamp, Nonce: nonce };
}
function normalizeTraeApiOrigin(rawHost) {
    const trimmed = rawHost.trim().replace(/\/+$/, '');
    if (!trimmed)
        return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const u = new URL(withProto);
        if (u.hostname.toLowerCase().startsWith('www.')) {
            return `${u.protocol}//api.${u.hostname.slice(4)}`.replace(/\/+$/, '');
        }
        return `${u.protocol}//${u.host}`.replace(/\/+$/, '');
    }
    catch {
        return '';
    }
}
export function parseTraeExchangeResult(raw) {
    const r = raw?.Result ?? raw?.result ?? raw?.data?.Result ?? raw?.data?.result ?? raw?.data ?? raw ?? {};
    const accessToken = String(r.Token || r.token || r.AccessToken || r.accessToken || r.access_token || '').trim();
    const refreshToken = String(r.RefreshToken || r.refreshToken || r.refresh_token || '').trim();
    const rawExp = r.TokenExpireAt ?? r.tokenExpireAt ?? r.ExpiresAt ?? r.expiresAt;
    let expiresAt;
    if (rawExp != null && String(rawExp).trim() !== '') {
        const num = Number(rawExp);
        if (Number.isFinite(num) && num > 0) {
            expiresAt = num < 1e11 ? Math.trunc(num * 1000) : Math.trunc(num);
        }
    }
    if (!expiresAt && accessToken) {
        const parts = accessToken.split('.');
        if (parts.length >= 2) {
            try {
                const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
                const exp = Number(p.exp ?? 0);
                if (exp > 0)
                    expiresAt = exp < 1e11 ? exp * 1000 : exp;
            }
            catch {
                // ignore
            }
        }
    }
    const authClientId = String(r.ClientID || r.clientId || r.client_id || '').trim() || undefined;
    return { accessToken, refreshToken, expiresAt, authClientId };
}
export function createTraeChannel(transport) {
    return {
        meta: {
            id: 'trae',
            name: 'Trae',
            shortName: 'Trae',
            region: 'cn',
            badge: 'trae.cn',
            description: 'Trae SOLO 独立专区：真实 /api/agent/v3/llm_utils_chat 白名单载荷、trae-native SSE、20260820 三头 JWT 伪装、RefreshToken 单次轮换续期与防封三步签到',
            defaultEndpoint: TRAE_CHAT_HOST,
            defaultMaxConcurrency: 8,
            defaultCheckinCron: '20 9 * * *',
            defaultClaimCron: '25 9 * * *',
            loginModes: [
                { id: 'paste_callback', label: '远程网页 PKCE 授权 + 回调网址粘贴（推荐）', description: 'Linux 后端生成 EC P-256 密钥与 22 参 PKCE 链接，本地浏览器授权后复制地址栏 http://127.0.0.1:... 粘回面板由后端走代理换证' },
                { id: 'token', label: '手动粘贴 Session / Access Token', description: '直接录入 accessToken / refreshToken / uid / machineId' },
            ],
            authFields: [
                { key: 'accessToken', label: 'Access Token (Cloud-IDE-JWT)', type: 'password', required: true },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
                { key: 'uid', label: 'UID (可留空，留空不发头)', type: 'text', required: false },
                { key: 'machineId', label: 'Machine ID (可留空)', type: 'text', required: false },
                { key: 'deviceId', label: 'Device ID (可留空)', type: 'text', required: false },
            ],
            activities: [
                { id: 'checkin', name: 'SOLO 每日赠送点数签到（防封三步曲）', description: '生成一次性 16 位数字设备号：查状态 → 领取 → 同号回查确认翻转，撞 9074 立即止损不重试', category: 'checkin', supportsBatch: true },
                { id: 'usage', name: '双接口额度与积分包到期查询', description: '合并读取 ide_user_ent_usage (含 expire_time) 与 ide_user_pay_status 并同步至全局 FEFO 路由', category: 'quota', supportsBatch: true },
            ],
            defaultModels: [
                { modelId: 'glm-5.3-solo', upstreamId: 'glm-5.3', displayName: 'Trae GLM-5.3 SOLO', aliases: ['trae-glm-5.3', 'glm-5.3'] },
                { modelId: 'glm-5.2-solo', upstreamId: 'glm-5.2', displayName: 'Trae GLM-5.2 SOLO', aliases: ['trae-glm-5.2', 'glm-5.2'] },
                { modelId: 'deepseek-v4.1-flash-solo', upstreamId: 'deepseek-v4.1-flash', displayName: 'Trae DeepSeek V4.1 Flash', aliases: ['trae-deepseek-v4.1-flash', 'deepseek-v4.1-flash'] },
            ],
        },
        prepareChatRequest(account, req) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            const headers = buildTraeSoloHeaders({
                accessToken: token,
                uid: String(account.credentials.uid || ''),
                machineId: String(account.credentials.machineId || account.fingerprint?.machineId || ''),
                deviceId: String(account.credentials.deviceId || account.fingerprint?.deviceId || ''),
                deviceBrand: typeof account.fingerprint?.deviceModel === 'string' ? account.fingerprint.deviceModel : undefined,
            }, true);
            const base = TRAE_CHAT_HOST;
            const body = buildTraeSoloBody(req.body, req.upstreamModel);
            return {
                url: `${base}/api/agent/v3/llm_utils_chat`,
                method: 'POST',
                headers,
                body,
                disguiseReport: `Trae/${getTraeIdeVersion()} (${TRAE_IDE_VERSION_CODE}) llm_utils_chat 白名单原生伪装`,
                upstreamProtocol: 'trae-native',
                forceUpstreamStream: true,
            };
        },
        classifyUpstreamError(status, body) {
            const code = Number(body?.code ?? 0);
            const msg = JSON.stringify(body ?? '').toLowerCase();
            if (code === 4011 || msg.includes('access_rejected'))
                return 'risk_blocked';
            if (status === 529)
                return 'concurrency_limited';
            if (status === 429 || status === 402 || code === 1005 || code === 4008 || code === 9074)
                return 'quota_limited';
            if (status === 401 || code === 1001)
                return 'token_expired';
            if (status === 451)
                return 'content_blocked';
            if (!isContextLengthError(status, msg) && (msg.includes('quota') || msg.includes('额度') || msg.includes('点数不足') || msg.includes('积分不足')))
                return 'quota_limited';
            if (status === 403)
                return 'token_expired';
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs: parseUpstreamQuotaCooldownMs,
        async executeActivity(activityId, account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token)
                return { success: false, message: '账号缺少 accessToken' };
            if (activityId === 'checkin') {
                const roundDeviceId = generateTraeCheckinDeviceId();
                const ugHeaders = buildTraeUgHeaders(token, 'jwt', roundDeviceId);
                const status1 = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/status`,
                    headers: ugHeaders,
                    body: {},
                    timeoutMs: 20_000,
                });
                const code1 = Number(status1.data?.code ?? -1);
                if (code1 === 9074) {
                    return { success: false, message: '触发上游 9074 限流，按防封策略立即停止（不重试）' };
                }
                if (code1 === 1001 || status1.status === 401) {
                    return { success: false, message: '服务端已作废该 JWT (code=1001)，请先刷新令牌或重新登录' };
                }
                if (status1.status < 200 || status1.status >= 300 || (status1.data?.code !== undefined && code1 !== 0)) {
                    return {
                        success: false,
                        message: `签到状态探测失败 (HTTP ${status1.status}, code=${code1})，为防风控已中止领取`,
                    };
                }
                const st1 = unwrapTraeData(status1.data);
                const already1 = Boolean(st1.checked_in || st1.did_checked_in);
                if (already1) {
                    return { success: true, alreadyCompleted: true, message: 'Trae SOLO 今日已签到' };
                }
                if (st1.enable === false) {
                    return { success: false, message: 'Trae SOLO 当前账号未开启签到活动或暂不具备签到资格' };
                }
                if (!isTraeTestEnv()) {
                    await new Promise((r) => setTimeout(r, 700 + crypto.randomInt(0, 600)));
                }
                const claimRes = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/claim`,
                    headers: ugHeaders,
                    body: {},
                    timeoutMs: 20_000,
                });
                const claimCode = Number(claimRes.data?.code ?? -1);
                if (claimCode === 9074) {
                    return { success: false, message: '领取时触发上游 9074，按防封策略立即止损' };
                }
                if (claimRes.status === 401 || claimCode === 1001) {
                    return { success: false, message: `领取时服务端已作废该 JWT (HTTP ${claimRes.status}, code=${claimCode})，请刷新令牌或重新登录` };
                }
                if (!isTraeTestEnv()) {
                    await new Promise((r) => setTimeout(r, 700 + crypto.randomInt(0, 600)));
                }
                const status2 = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/status`,
                    headers: ugHeaders,
                    body: {},
                    timeoutMs: 20_000,
                });
                const st2 = unwrapTraeData(status2.data);
                const flipped = Boolean(st2.checked_in || st2.did_checked_in);
                if (!flipped) {
                    return {
                        success: false,
                        message: `claim 返回 HTTP ${claimRes.status} (code=${claimCode})，且同设备号回查未确认签到翻转（已拦截假成功）`,
                        data: { claim: claimRes.data, status2: status2.data },
                    };
                }
                const claimPayload = unwrapTraeData(claimRes.data);
                const checkinCredits = Number(claimPayload.checkin_credits ?? claimPayload.credits ?? st2.credits ?? st1.credits ?? 0);
                const extraCredits = Number(claimPayload.extra_credits ?? st2.extra_credits ?? st1.extra_credits ?? 0);
                return {
                    success: true,
                    message: `Trae SOLO 签到回查确认成功（名义奖励 ${checkinCredits}${extraCredits > 0 ? `+${extraCredits}` : ''} 点）`,
                    rewardSummary: checkinCredits > 0 ? `+${checkinCredits} 点` : 'SOLO 已签到',
                    data: { checkinCredits, extraCredits, roundDeviceId },
                };
            }
            if (activityId === 'usage') {
                const ugHeaders = buildTraeUgHeaders(token, 'jwt');
                const entRes = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${TRAE_UG_HOST}/trae/api/v2/pay/ide_user_ent_usage`,
                    headers: ugHeaders,
                    body: {},
                    timeoutMs: 20_000,
                });
                let payStatus = null;
                try {
                    const payRes = await transport.requestJson(account, {
                        method: 'POST',
                        url: `${TRAE_UG_HOST}/trae/api/v1/pay/ide_user_pay_status`,
                        headers: ugHeaders,
                        body: {},
                        timeoutMs: 20_000,
                    });
                    payStatus = payRes.data;
                }
                catch {
                    // best effort
                }
                if (entRes.status < 200 || entRes.status >= 300) {
                    return { success: false, message: `Trae 额度查询失败 (HTTP ${entRes.status})` };
                }
                const entCode = entRes.data?.code !== undefined && entRes.data?.code !== null ? Number(entRes.data.code) : 0;
                if (entCode === 1001) {
                    return { success: false, message: 'Trae JWT 已失效 (code=1001)，请刷新令牌或重新登录' };
                }
                if (entRes.data?.code !== undefined && entRes.data?.code !== null && entCode !== 0) {
                    const errMsg = String(entRes.data?.message || entRes.data?.msg || `code=${entCode}`);
                    return { success: false, message: `Trae 额度查询失败 (${errMsg})` };
                }
                const entPayload = unwrapTraeData(entRes.data);
                const packs = Array.isArray(entPayload.user_entitlement_pack_list)
                    ? entPayload.user_entitlement_pack_list
                    : [];
                const now = Date.now();
                let remainKnown = false;
                let unlimited = false;
                let remainSum = 0;
                let totalSum = 0;
                const packages = [];
                for (const p of packs) {
                    const rawLimit = p.entitlement_base_info?.quota?.credits_limit ??
                        p.entitlement_base_info?.product_extra?.package_extra?.quota?.credits_limit ??
                        p.quota?.credits_limit;
                    const rawUsed = p.usage?.credits_usage ?? 0;
                    const expireRaw = p.entitlement_base_info?.expire_time ?? p.expire_time;
                    const expNum = expireRaw !== null && expireRaw !== undefined && String(expireRaw).trim() !== ''
                        ? Number(expireRaw)
                        : NaN;
                    const expiresAt = Number.isFinite(expNum) && expNum > 0
                        ? expNum < 1e12
                            ? Math.trunc(expNum * 1000)
                            : Math.trunc(expNum)
                        : null;
                    const isExpired = Boolean(expiresAt && expiresAt <= now);
                    if (rawLimit !== undefined && rawLimit !== null) {
                        const limitNum = Math.trunc(Number(rawLimit));
                        if (limitNum === -1 && !isExpired) {
                            unlimited = true;
                            remainKnown = true;
                        }
                        else if (!Number.isNaN(limitNum)) {
                            const usedNum = Math.trunc(Number(rawUsed || 0));
                            const rem = isExpired ? 0 : Math.max(0, limitNum - usedNum);
                            remainKnown = true;
                            if (!isExpired) {
                                totalSum += limitNum;
                                remainSum += rem;
                                packages.push({
                                    id: String(p.entitlement_base_info?.entitlement_id ?? ''),
                                    name: String(p.entitlement_base_info?.product_name ??
                                        p.entitlement_base_info?.product_extra?.package_extra?.package_name ??
                                        p.group_name ??
                                        p.display_desc ??
                                        'Trae 积分包'),
                                    total: limitNum,
                                    remain: rem,
                                    used: usedNum,
                                    expiresAt,
                                });
                            }
                        }
                    }
                }
                if (!remainKnown && !unlimited && typeof entPayload.total_balance === 'number' && Number.isFinite(entPayload.total_balance)) {
                    remainKnown = true;
                    remainSum = Math.max(0, Math.trunc(entPayload.total_balance));
                    totalSum = Math.max(remainSum, Math.trunc(Number(entPayload.usage_summary?.total_amount ?? remainSum)));
                }
                const expiring = packages
                    .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
                    .sort((a, b) => a.expiresAt - b.expiresAt);
                return {
                    success: true,
                    message: unlimited
                        ? '当前额度：不限'
                        : remainKnown
                            ? `剩余积分 ${remainSum} / ${totalSum}（共 ${packages.length} 个权益包）`
                            : '查询成功（上游未返回显式积分上限，按未知处理不标 0）',
                    rewardSummary: unlimited ? '不限' : remainKnown ? `剩余 ${remainSum}` : '—',
                    quotaUpdate: {
                        remain: unlimited ? null : remainKnown ? remainSum : null,
                        remainKnown,
                        unlimited,
                        total: remainKnown ? totalSum : null,
                        used: remainKnown ? Math.max(0, totalSum - remainSum) : null,
                        nearestExpiryAt: expiring[0]?.expiresAt ?? null,
                        expiringRemain: expiring[0]?.remain ?? 0,
                        packages,
                        remainCredits: unlimited ? null : remainKnown ? remainSum : null,
                        updatedAt: now,
                    },
                    data: { packages, payStatus },
                };
            }
            return { success: false, message: `Trae 不支持动作: ${activityId}` };
        },
        async previewActivities(account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token)
                return {};
            const roundDeviceId = generateTraeCheckinDeviceId();
            const ugHeaders = buildTraeUgHeaders(token, 'jwt', roundDeviceId);
            try {
                const st = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/status`,
                    headers: ugHeaders,
                    body: {},
                    timeoutMs: 15_000,
                });
                const code = Number(st.data?.code ?? -1);
                if (code === 9074) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'ineligible',
                            label: '9074 限流暂停',
                            detail: '上游返回 9074 限流，按防封策略暂不可签',
                            checkedAt: Date.now(),
                        },
                    };
                }
                if (code === 1001 || st.status === 401) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: 'JWT 已失效',
                            detail: '服务端拒绝当前 JWT，请刷新令牌或重新登录',
                            checkedAt: Date.now(),
                        },
                    };
                }
                if (st.status < 200 || st.status >= 300 || (st.data?.code !== undefined && code !== 0)) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'error',
                            label: `探测失败(${st.status})`,
                            detail: String(st.data?.message || st.data?.msg || `HTTP ${st.status} / code=${code}`),
                            checkedAt: Date.now(),
                        },
                    };
                }
                const stPayload = unwrapTraeData(st.data);
                const already = Boolean(stPayload.checked_in || stPayload.did_checked_in);
                if (!already && stPayload.enable === false) {
                    return {
                        checkin: {
                            activityId: 'checkin',
                            status: 'ineligible',
                            label: '未开启签到',
                            detail: '上游返回 enable=false，当前账号暂不具备签到资格',
                            checkedAt: Date.now(),
                        },
                    };
                }
                return {
                    checkin: already
                        ? {
                            activityId: 'checkin',
                            status: 'completed',
                            label: '今日已签',
                            detail: 'Trae SOLO 今日签到已完成',
                            checkedAt: Date.now(),
                        }
                        : {
                            activityId: 'checkin',
                            status: 'claimable',
                            label: '今日可签',
                            detail: '今日尚未签到，可点击执行 SOLO 每日签到',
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
        /**
         * Exact 1:1 /cloudide/api/v3/trae/oauth/ExchangeToken refresh flow:
         * - Single-use rotating RefreshToken + ClientSecret: "-"
         * - Retries alternate ClientID ONLY on HTTP 400 containing "10101" / "not matched to the client"
         */
        async refreshCredentials(account) {
            const refreshToken = String(account.credentials.refreshToken || '').trim();
            if (!refreshToken)
                return null;
            const normalizedHost = normalizeTraeApiOrigin(String(account.credentials.apiHost || ''));
            const candidateHosts = Array.from(new Set([normalizedHost, 'https://api.trae.cn', 'https://api.trae.com.cn'].filter(Boolean)));
            const storedClientId = String(account.credentials.authClientId || '').trim();
            const clientIds = Array.from(new Set([storedClientId, TRAE_SOLO_CLIENT_ID, TRAE_IDE_CLIENT_ID].filter(Boolean)));
            const devicePrivateKey = typeof account.fingerprint?.devicePrivateKey === 'string'
                ? account.fingerprint.devicePrivateKey.trim()
                : '';
            const devicePublicKey = typeof account.fingerprint?.devicePublicKey === 'string'
                ? account.fingerprint.devicePublicKey.trim()
                : '';
            const tryExchange = async (host, clientId, useDeviceProof) => {
                const path = useDeviceProof
                    ? '/trae/api/v3/oauth/ExchangeToken'
                    : '/cloudide/api/v3/trae/oauth/ExchangeToken';
                const body = useDeviceProof
                    ? {
                        ClientID: clientId,
                        ClientSecret: '',
                        RefreshToken: refreshToken,
                        IDEVersion: getTraeIdeVersion(),
                        DeviceInfo: {
                            DeviceID: String(account.credentials.deviceId || account.fingerprint?.deviceId || ''),
                            MachineID: String(account.credentials.machineId || account.fingerprint?.machineId || ''),
                            PlatformCode: clientId === TRAE_SOLO_CLIENT_ID ? 'SOLO_PC' : 'IDE_PC',
                            DeviceType: 'PC',
                            DeviceName: String(account.fingerprint?.deviceName || TRAE_DEVICE_NAME),
                            DeviceModel: String(account.fingerprint?.deviceModel || TRAE_DEVICE_BRAND),
                            ClientVersion: getTraeIdeVersion(),
                            DevicePublicKey: devicePublicKey,
                            DeviceBrand: 'Microsoft',
                            DeviceCPU: '',
                            OSInfo: 'windows',
                            OSVersion: TRAE_OS_VERSION,
                        },
                        DeviceProof: buildTraeDeviceProof(devicePrivateKey, path, clientId, refreshToken),
                    }
                    : {
                        ClientID: clientId,
                        ClientSecret: '-',
                        RefreshToken: refreshToken,
                        UserID: '',
                    };
                return transport.requestJson(account, {
                    method: 'POST',
                    url: `${host}${path}`,
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                        ...(useDeviceProof ? { 'x-cloudide-token': '' } : {}),
                        'User-Agent': getTraeClientUa(),
                    },
                    body,
                    timeoutMs: 20_000,
                });
            };
            const modes = devicePrivateKey ? [true, false] : [false];
            let lastTransientStatus = 0;
            let lastTransientErr = '';
            let sawAuthRevoked = false;
            for (const clientId of clientIds) {
                let clientMismatch = false;
                for (const host of candidateHosts) {
                    for (const useDeviceProof of modes) {
                        let res;
                        try {
                            res = await tryExchange(host, clientId, useDeviceProof);
                        }
                        catch (err) {
                            if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
                                throw err;
                            }
                            lastTransientErr = err?.message || String(err);
                            continue;
                        }
                        if (res.status >= 200 && res.status < 300) {
                            const parsed = parseTraeExchangeResult(res.data);
                            if (parsed.accessToken) {
                                return {
                                    credentials: {
                                        ...account.credentials,
                                        accessToken: parsed.accessToken,
                                        refreshToken: parsed.refreshToken || refreshToken,
                                        authClientId: parsed.authClientId || clientId,
                                        apiHost: host,
                                        ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
                                        refreshedAt: Date.now(),
                                    },
                                    expiresAt: parsed.expiresAt,
                                };
                            }
                        }
                        const rawText = String(res.rawText || '');
                        if (res.status === 400 &&
                            (rawText.includes('10101') || rawText.toLowerCase().includes('not matched to the client'))) {
                            if (!useDeviceProof) {
                                clientMismatch = true;
                                break;
                            }
                            continue;
                        }
                        if (res.status === 401 || rawText.includes('20101')) {
                            sawAuthRevoked = true;
                            throw new Error(`Trae refresh token invalid/expired (HTTP ${res.status}${rawText.includes('20101') ? ', code=20101' : ''})`);
                        }
                        if (res.status >= 500 || res.status === 429 || res.status === 408) {
                            lastTransientStatus = res.status;
                        }
                    }
                    if (clientMismatch)
                        break;
                }
                if (!clientMismatch)
                    break;
            }
            if (!sawAuthRevoked && (lastTransientStatus > 0 || lastTransientErr)) {
                throw new Error(`Trae 续期暂遇上游波动 (${lastTransientStatus ? `HTTP ${lastTransientStatus}` : lastTransientErr})，已保留原凭据`);
            }
            return null;
        },
        /** Exact 1:1 POST https://trae-api-cn.mchost.guru/api/ide/v1/get_detail_param */
        async syncModels(account) {
            const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
            if (!token)
                throw new Error('Trae 账号缺少 accessToken，无法同步模型目录');
            const headers = buildTraeSoloHeaders({
                accessToken: token,
                uid: String(account.credentials.uid || ''),
                machineId: String(account.credentials.machineId || ''),
                deviceId: String(account.credentials.deviceId || ''),
                deviceBrand: typeof account.fingerprint?.deviceModel === 'string' ? account.fingerprint.deviceModel : undefined,
            }, false);
            const res = await transport.requestJson(account, {
                method: 'POST',
                url: `${TRAE_CHAT_HOST}/api/ide/v1/get_detail_param`,
                headers,
                body: {
                    function: 'solo_work_lite',
                    config_names: null,
                    need_prompt: false,
                    current_config_info: null,
                    poly_prompt: true,
                    mode_type: null,
                    agent_type: null,
                },
                timeoutMs: 20_000,
            });
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`同步 Trae 模型目录失败 (HTTP ${res.status})`);
            }
            if (res.data?.code !== undefined && res.data?.code !== null && Number(res.data.code) !== 0) {
                throw new Error(`同步 Trae 模型目录失败 (code=${res.data.code}: ${res.data?.message || res.data?.msg || '未知错误'})`);
            }
            if (res.data?.ResponseMetadata?.Error) {
                const err = res.data.ResponseMetadata.Error;
                throw new Error(`同步 Trae 模型目录失败 (${err.Code || 'Error'}: ${err.Message || ''})`);
            }
            const list = Array.isArray(res.data?.config_info_list)
                ? res.data.config_info_list
                : Array.isArray(res.data?.data?.config_info_list)
                    ? res.data.data.config_info_list
                    : [];
            const seen = new Set();
            const out = [];
            for (const item of list) {
                const cfgName = String(item?.config_name || '').trim();
                if (!cfgName)
                    continue;
                const lower = cfgName.toLowerCase();
                if (seen.has(lower))
                    continue;
                if (item.config_switch === false)
                    continue;
                if (item.is_invisible_to_user === true)
                    continue;
                const displayName = String(item?.display_config?.display_name || '').trim();
                if (!displayName)
                    continue;
                if (DEAD_SOLO_AGENT_MODELS.has(lower))
                    continue;
                seen.add(lower);
                const cap = String(item?.display_config?.model_capability || '');
                const detailList = Array.isArray(item.model_detail_list) ? item.model_detail_list : [];
                const maxOutVals = detailList
                    .map((d) => Number(d?.max_tokens ?? 0))
                    .filter((n) => Number.isFinite(n) && n > 0);
                const maxInputTokens = Number(item?.context_window_tokens?.dev ?? 0) || undefined;
                let supportsToolCall = true;
                if (typeof item.extra_config === 'string' && item.extra_config.trim()) {
                    try {
                        const parsed = JSON.parse(item.extra_config);
                        if (typeof parsed.native_function_call === 'boolean') {
                            supportsToolCall = parsed.native_function_call;
                        }
                    }
                    catch {
                        // default true
                    }
                }
                let dcc = null;
                if (typeof item.display_contact_config === 'string' && item.display_contact_config.trim()) {
                    try { dcc = JSON.parse(item.display_contact_config); } catch {}
                } else if (item.display_contact_config && typeof item.display_contact_config === 'object') {
                    dcc = item.display_contact_config;
                }
                const rawCredits = item?.display_config?.credits ??
                    item?.display_config?.credit_cost ??
                    item?.display_config?.multiplier ??
                    item?.display_config?.billing_tag ??
                    item?.credits ??
                    item?.credit_cost;
                let credits;
                if (dcc?.activity_free?.enable === true) {
                    credits = '免费 (限免)';
                } else if (dcc?.activity_discount?.enable === true && Number.isFinite(Number(dcc?.activity_discount?.data?.current?.consumption_rate))) {
                    const r = Number(dcc.activity_discount.data.current.consumption_rate);
                    credits = r === 0 ? 'Free' : `x${r}`;
                } else if (dcc?.consumption_rate?.enable !== false && Number.isFinite(Number(dcc?.consumption_rate?.data?.rate))) {
                    const r = Number(dcc.consumption_rate.data.rate);
                    credits = r === 0 ? 'Free' : `x${r}`;
                } else if (typeof rawCredits === 'string' && rawCredits.trim()) {
                    credits = rawCredits.trim();
                } else if (typeof rawCredits === 'number' && Number.isFinite(rawCredits)) {
                    credits = rawCredits === 0 ? 'Free' : `x${rawCredits}`;
                }
                const description = String(item?.display_config?.description || item?.display_config?.desc || '').trim() || undefined;
                out.push({
                    modelId: `${cfgName}-solo`,
                    upstreamId: cfgName,
                    displayName,
                    aliases: [cfgName],
                    capabilities: {
                        chat: true,
                        reasoning: cap === 'reasoning_model' ? true : cap === 'chat_model' ? false : undefined,
                        vision: typeof item?.display_config?.multimodal === 'boolean' ? item.display_config.multimodal : undefined,
                        tools: supportsToolCall,
                        maxInputTokens,
                        maxOutputTokens: maxOutVals.length ? Math.min(...maxOutVals) : undefined,
                        ...(credits ? { credits } : {}),
                        ...(description ? { description } : {}),
                        syncedAt: Date.now(),
                    },
                });
            }
            return out;
        },
    };
}
