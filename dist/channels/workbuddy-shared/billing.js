import crypto from 'node:crypto';
import { buildWorkBuddyBillingHeaders, getWorkBuddyConfigUa, getWorkBuddyDomain, getWorkBuddyEndpoint, getWorkBuddyToken, getWorkBuddyUid, } from './disguise.js';
const DAILY_PACKAGE_CODE = 'TCACA_code_001_PqouKr6QWV';
const PAID_PACKAGE_CODES = new Set([
    '002_AkiJS3ZHF5',
    '003_FAnt7lcmRT',
    '005_maRGyrHhw1',
    '009_0XmEQc2xOf',
    '023_4xbGhMrE6q',
    '026_BaESVICNoi',
    '027_0FCGVA6vSa',
    '036_lupO5WgNdG',
    '038_OhvqZtiPKr',
    '039_KRcQj7wUat',
    '040_mi9rCYg46x',
]);
const PACKAGE_CODE_LABELS = {
    TCACA_code_001_PqouKr6QWV: '每日免费额度',
    '002_AkiJS3ZHF5': 'Pro 月度套餐',
    '003_FAnt7lcmRT': 'Pro 年度套餐',
    '005_maRGyrHhw1': 'Pro Plus 月度套餐',
    '006_DbXS0lrypC': '赠送积分包',
    '007_nzdH5h4Nl0': '活动赠送积分',
    '008_cfWoLwvjU4': '免费月度额度',
    '009_0XmEQc2xOf': '加量积分包',
    '023_4xbGhMrE6q': '青春版套餐',
    '026_BaESVICNoi': '进阶版套餐',
    '027_0FCGVA6vSa': '旗舰版套餐',
    '028_NtpWi0jzXs': '活动奖励积分',
    '029_6wCGEWquYy': '活动奖励积分',
    '030_BjSt89qTvr': '活动奖励积分',
    '035_ArVxJcGDsm': 'Intl Free Monthly',
    '036_lupO5WgNdG': 'Intl Extra Pack',
    '037_WxOD3MpI2o': 'Intl Bonus Credits',
    '038_OhvqZtiPKr': '加量积分包',
    '039_KRcQj7wUat': 'Pro 试用月卡',
    '040_mi9rCYg46x': 'Pro 试用年卡',
};
const EXCLUDED_MODEL_PREFIXES = [
    'completion-',
    'codewise-',
    'hunyuan-image',
    'hunyuan-3b',
    'hunyuan-7b',
    'hunyuan-2.0',
    'hunyuan-chat',
    'deepseek-r1-0528',
    'deepseek-v3-0324',
    'kimi-k2-instruct',
    'default-1.',
    'wb-lite',
];
const NON_CHAT_MEDIA_TAGS = new Set([
    'text-to-video',
    'image-to-video',
    'text-to-image',
    'image-to-image',
]);
export function parseWorkBuddyTime(raw) {
    if (raw == null || raw === '')
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw > 1e11 ? Math.trunc(raw) : Math.trunc(raw * 1000);
    }
    const s = String(raw).trim();
    if (!s)
        return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (n <= 0)
            return null;
        return n > 1e11 ? n : n * 1000;
    }
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(s)) {
        const ms = Date.parse(s.replace(' ', 'T') + '+08:00');
        return Number.isNaN(ms) ? null : ms;
    }
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms;
}
/**
 * Exact 1:1 /v2/billing/meter/get-user-resource & /v2/billing/meter/get-enterprise-user-usage
 */
export async function fetchWorkBuddyQuota(transport, account, edition) {
    const endpoint = getWorkBuddyEndpoint(account, edition);
    const headers = buildWorkBuddyBillingHeaders(account, edition);
    const enterpriseId = String(account.credentials.enterpriseId || '').trim();
    const now = Date.now();
    if (enterpriseId) {
        const entRes = await transport.requestJson(account, {
            method: 'POST',
            url: `${endpoint}/v2/billing/meter/get-enterprise-user-usage`,
            headers,
            body: {},
            timeoutMs: 20_000,
        });
        if (entRes.status < 200 || entRes.status >= 300 || (entRes.data?.code !== undefined && Number(entRes.data.code) !== 0)) {
            return {
                success: false,
                message: `企业配额查询失败 (HTTP ${entRes.status}${entRes.data?.code !== undefined ? `, code=${entRes.data.code}` : ''}): ${entRes.data?.msg || entRes.data?.message || entRes.rawText.slice(0, 120)}`,
            };
        }
        const raw = entRes.data?.data?.data ?? entRes.data?.data ?? entRes.data ?? {};
        const hasEntUsageFields = raw && typeof raw === 'object' && ('limitNum' in raw || 'credit' in raw || 'editionType' in raw || 'cycleResetTime' in raw);
        if (!hasEntUsageFields) {
            return { success: false, message: '企业配额返回格式异常（缺少 limitNum/credit 字段）' };
        }
        const limitNum = Number(raw.limitNum ?? -1);
        const used = Number(raw.credit ?? 0);
        const unlimited = limitNum === -1;
        const remain = unlimited ? null : Math.max(0, limitNum - used);
        const refreshAt = parseWorkBuddyTime(raw.cycleResetTime);
        return {
            success: true,
            message: unlimited ? `企业版不限额度（已用 ${used}）` : `企业版剩余 ${remain} / ${limitNum}`,
            rewardSummary: unlimited ? '不限' : `剩余 ${remain} 点`,
            quotaUpdate: {
                remain,
                remainKnown: true,
                unlimited,
                total: unlimited ? null : limitNum,
                used,
                planName: String(raw.editionType || 'enterprise'),
                nearestExpiryAt: refreshAt,
                expiringRemain: remain ?? 0,
                packages: unlimited
                    ? []
                    : [
                        {
                            id: 'enterprise',
                            name: '企业周期额度',
                            total: limitNum,
                            remain: remain ?? 0,
                            used,
                            unit: '点',
                            expiresAt: refreshAt,
                            isPaid: true,
                        },
                    ],
                remainCredits: remain,
                updatedAt: now,
            },
            data: raw,
        };
    }
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: `${endpoint}/v2/billing/meter/get-user-resource`,
        headers,
        body: {
            PageNumber: 1,
            PageSize: 100,
            ProductCode: 'p_tcaca',
            Status: [0, 3],
            OnlyValidPeriod: true,
        },
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
        return {
            success: false,
            message: `配额查询失败 (HTTP ${res.status}): ${res.data?.msg || res.data?.message || res.rawText.slice(0, 140)}`,
        };
    }
    const rawAccounts = [];
    const extractAccounts = (data) => {
        if (Array.isArray(data?.data?.Response?.Data?.Accounts))
            return data.data.Response.Data.Accounts;
        if (Array.isArray(data?.Response?.Data?.Accounts))
            return data.Response.Data.Accounts;
        if (Array.isArray(data?.data?.Packages))
            return data.data.Packages;
        return [];
    };
    rawAccounts.push(...extractAccounts(res.data));
    const totalCount = Number(res.data?.data?.Response?.Data?.TotalCount ?? res.data?.Response?.Data?.TotalCount ?? rawAccounts.length);
    if (Number.isFinite(totalCount) && totalCount > rawAccounts.length && rawAccounts.length >= 100) {
        const maxPages = Math.min(5, Math.ceil(totalCount / 100));
        for (let page = 2; page <= maxPages; page++) {
            try {
                const nextRes = await transport.requestJson(account, {
                    method: 'POST',
                    url: `${endpoint}/v2/billing/meter/get-user-resource`,
                    headers,
                    body: {
                        PageNumber: page,
                        PageSize: 100,
                        ProductCode: 'p_tcaca',
                        Status: [0, 3],
                        OnlyValidPeriod: true,
                    },
                    timeoutMs: 20_000,
                });
                const nextList = extractAccounts(nextRes.data);
                if (nextList.length === 0)
                    break;
                rawAccounts.push(...nextList);
                if (nextList.length < 100)
                    break;
            }
            catch {
                break;
            }
        }
    }
    const pickNum = (...vals) => {
        for (const v of vals) {
            if (v === undefined || v === null || v === '')
                continue;
            const n = Number(v);
            if (Number.isFinite(n))
                return n;
        }
        return 0;
    };
    const pickTime = (...vals) => {
        for (const v of vals) {
            const parsed = parseWorkBuddyTime(v);
            if (parsed !== null)
                return parsed;
        }
        return null;
    };
    const packages = rawAccounts.map((item) => {
        const pkgCode = String(item.PackageCode ?? item.packageCode ?? '').trim();
        const shortCode = pkgCode.replace(/^TCACA_code_/i, '');
        const isDaily = pkgCode === DAILY_PACKAGE_CODE || shortCode === '001_PqouKr6QWV';
        const cycleSize = pickNum(item.CycleCapacitySizePrecise, item.CycleCapacitySize);
        const useCycle = cycleSize > 0;
        const total = useCycle
            ? pickNum(item.CycleCapacitySizePrecise, item.CycleCapacitySize, item.CapacitySizePrecise, item.CapacitySize, item.TotalQuantity, item.totalCredit)
            : pickNum(item.CapacitySizePrecise, item.CapacitySize, item.TotalQuantity, item.totalCredit, item.CycleCapacitySizePrecise, item.CycleCapacitySize);
        const remain = useCycle
            ? pickNum(item.CycleCapacityRemainPrecise, item.CycleCapacityRemain, item.CapacityRemainPrecise, item.CapacityRemain, item.RemainingQuantity, item.remainCredit)
            : pickNum(item.CapacityRemainPrecise, item.CapacityRemain, item.RemainingQuantity, item.remainCredit, item.CycleCapacityRemainPrecise, item.CycleCapacityRemain);
        const usedRaw = useCycle
            ? pickNum(item.CycleCapacityUsedPrecise, item.CycleCapacityUsed, item.CapacityUsedPrecise, item.CapacityUsed, item.UsedQuantity)
            : pickNum(item.CapacityUsedPrecise, item.CapacityUsed, item.UsedQuantity, item.CycleCapacityUsedPrecise, item.CycleCapacityUsed);
        const used = Math.max(0, usedRaw || Math.round((total - remain) * 100) / 100);
        const expiresAt = isDaily
            ? pickTime(item.CycleEndTime, item.DeductionEndTime, item.ExpiresAt)
            : pickTime(item.DeductionEndTime, item.CycleEndTime, item.ExpiresAt);
        const grantAttr = Array.isArray(item.AccountAttributes)
            ? item.AccountAttributes.find((a) => a?.Key === 'grantSource')?.Value
            : '';
        const baseName = String(item.PackageName ?? item.packageName ?? '').trim() ||
            PACKAGE_CODE_LABELS[pkgCode] ||
            PACKAGE_CODE_LABELS[shortCode] ||
            pkgCode ||
            'WorkBuddy 积分包';
        const name = grantAttr && !baseName.includes(String(grantAttr))
            ? `${baseName} (${String(grantAttr)})`
            : baseName;
        return {
            id: String(item.ResourceId ?? item.PackageId ?? pkgCode),
            name,
            total: Math.round(total * 100) / 100,
            remain: Math.round(remain * 100) / 100,
            used: Math.round(used * 100) / 100,
            unit: '点',
            expiresAt,
            isPaid: Boolean(item.IsPaid ?? (PAID_PACKAGE_CODES.has(pkgCode) || PAID_PACKAGE_CODES.has(shortCode))),
        };
    });
    const activePackages = packages.filter((p) => !p.expiresAt || p.expiresAt > now);
    const remain = Math.round(activePackages.reduce((s, p) => s + p.remain, 0) * 100) / 100;
    const total = Math.round(activePackages.reduce((s, p) => s + p.total, 0) * 100) / 100;
    const used = Math.round(activePackages.reduce((s, p) => s + p.used, 0) * 100) / 100;
    const expiring = packages
        .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
        .sort((a, b) => a.expiresAt - b.expiresAt);
    return {
        success: true,
        message: `剩余积分 ${remain} / ${total}（共 ${packages.length} 个积分包）`,
        rewardSummary: `剩余 ${remain} 点`,
        quotaUpdate: {
            remain,
            remainKnown: true,
            total,
            used,
            nearestExpiryAt: expiring[0]?.expiresAt ?? null,
            expiringRemain: expiring[0]?.remain ?? 0,
            packages,
            remainCredits: remain,
            updatedAt: now,
        },
        data: { remain, total, used, packages },
    };
}
/**
 * Exact 1:1 /v2/plugin/auth/token/refresh:
 * POST {endpoint}/v2/plugin/auth/token/refresh
 * Headers: X-Refresh-Token, X-Auth-Refresh-Source: plugin, X-Domain (+ X-Enterprise-Id/X-Tenant-Id)
 * Body: {}
 */
export async function refreshWorkBuddyCredentials(transport, account, edition) {
    const refreshToken = String(account.credentials.refreshToken || '').trim();
    if (!refreshToken)
        return null;
    const endpoint = getWorkBuddyEndpoint(account, edition);
    const domain = getWorkBuddyDomain(account, edition);
    const enterpriseId = String(account.credentials.enterpriseId || '').trim();
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': getWorkBuddyConfigUa(edition),
        'X-Product': 'SaaS',
        'X-Refresh-Token': refreshToken,
        'X-Auth-Refresh-Source': 'plugin',
        'X-Domain': domain,
    };
    if (enterpriseId) {
        headers['X-Enterprise-Id'] = enterpriseId;
        headers['X-Tenant-Id'] = enterpriseId;
    }
    const res = await transport.requestJson(account, {
        method: 'POST',
        url: `${endpoint}/v2/plugin/auth/token/refresh`,
        headers,
        body: {},
        timeoutMs: 30_000,
    });
    if (edition === 'cn') {
        const json = res.data && typeof res.data === 'object' ? res.data : {};
        const reason = [json.error, json.error_description, json.error?.message, json.message, json.msg, json.code, json.error?.code]
            .filter(v => typeof v === 'string').join(' ');
        if ([json.code, json.error?.code].some(v => String(v) === '12153') ||
            /\binvalid_grant\b|refresh token (?:has been )?revoked|offline user session not found/i.test(reason)) {
            throw Object.assign(new Error('WorkBuddy 国内版：refresh token revoked，需通过官方登录重新授权'), { code: 'WB_SESSION_REVOKED' });
        }
        if (res.status < 200 || res.status >= 300 || json.error || Number(json.code ?? 0) !== 0 ||
            !String((json.data ?? json).accessToken || (json.data ?? json).access_token || '').trim()) {
            throw Object.assign(new Error(`WorkBuddy 国内版续期未确认（HTTP ${res.status}），已保留原凭据`), { code: 'WB_REFRESH_UNCONFIRMED' });
        }
    }
    if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
        return null;
    }
    const d = res.data?.data ?? res.data ?? {};
    const nextToken = String(d.accessToken || d.access_token || '').trim();
    if (!nextToken)
        return null;
    const nextRefresh = String(d.refreshToken || d.refresh_token || '').trim() || refreshToken;
    const rawExpAt = parseWorkBuddyTime(d.expiresAt ?? d.expires_at);
    const expInSec = Number(d.expiresIn ?? d.expires_in ?? 0);
    const expiresAt = rawExpAt ??
        (expInSec > 0 ? Date.now() + expInSec * 1000 : undefined);
    const rawRefExpAt = parseWorkBuddyTime(d.refreshExpiresAt ?? d.refresh_expires_at);
    const refExpInSec = Number(d.refreshExpiresIn ?? d.refresh_expires_in ?? 0);
    const refreshExpiresAt = rawRefExpAt ??
        (refExpInSec > 0 ? Date.now() + refExpInSec * 1000 : undefined);
    return {
        credentials: {
            ...account.credentials,
            accessToken: nextToken,
            refreshToken: nextRefresh,
            ...(edition === 'cn' ? { expiresAt: expiresAt ?? null, expires_at: null } : expiresAt ? { expiresAt } : {}),
            ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
        },
        expiresAt,
    };
}
function isWorkBuddyChatModel(m) {
    const id = String(m.id || '').trim();
    if (!id)
        return false;
    if (m.disabled === true || m.deprecated === true || m.hidden === true || m.visible === false)
        return false;
    const lower = id.toLowerCase();
    if (EXCLUDED_MODEL_PREFIXES.some((p) => lower.startsWith(p)))
        return false;
    if (m.supportsExtra)
        return false;
    if (Array.isArray(m.tags) && m.tags.some((t) => NON_CHAT_MEDIA_TAGS.has(String(t || '').toLowerCase()))) {
        return false;
    }
    const maxOut = Number(m.maxOutputTokens ?? m.max_output_tokens ?? 0);
    if (maxOut > 0 && maxOut < 16000)
        return false;
    return true;
}
function extractWorkBuddyPickerOrder(dataRoot) {
    const agents = dataRoot?.agents;
    const list = Array.isArray(agents)
        ? agents
        : agents && typeof agents === 'object'
            ? Object.values(agents)
            : [];
    if (list.length === 0)
        return [];
    const preferred = list.find((a) => {
        const k = String(a?.id ?? a?.name ?? a?.type ?? '').toLowerCase();
        return k === 'cli' || k === 'craft' || k === 'workbuddy';
    });
    const sources = preferred && Array.isArray(preferred.models) && preferred.models.length > 0 ? [preferred] : list;
    const ordered = [];
    const seen = new Set();
    for (const agent of sources) {
        const models = Array.isArray(agent?.models) ? agent.models : [];
        for (const item of models) {
            const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
            const lower = id.toLowerCase();
            if (id && !seen.has(lower)) {
                seen.add(lower);
                ordered.push(lower);
            }
        }
    }
    return ordered;
}
/**
 * Exact 1:1 /v3/config (+ enterprise fallback /console/enterprises/{id}/config/models)
 * CRITICAL: UA must start with WorkBuddy/<version> (format: WorkBuddy/<app> <appName>/<app> CLI/<cli>) or upstream answers 10085 / incomplete list.
 */
export async function syncWorkBuddyModels(transport, account, edition) {
    const endpoint = getWorkBuddyEndpoint(account, edition);
    const token = getWorkBuddyToken(account);
    const uid = getWorkBuddyUid(account);
    const domain = String(account.credentials.domain || '').trim();
    const enterpriseId = String(account.credentials.enterpriseId || '').trim();
    const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': getWorkBuddyConfigUa(edition),
    };
    if (uid)
        headers['X-User-Id'] = uid;
    if (domain)
        headers['X-Domain'] = domain;
    if (enterpriseId) {
        headers['X-Enterprise-Id'] = enterpriseId;
        headers['X-Tenant-Id'] = enterpriseId;
    }
    let rawModels = [];
    const res = await transport.requestJson(account, {
        method: 'GET',
        url: `${endpoint}/v3/config`,
        headers,
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300) {
        const detail = typeof res.data?.message === 'string'
            ? res.data.message
            : typeof res.data?.msg === 'string'
                ? res.data.msg
                : (res.rawText || '').slice(0, 160);
        throw new Error(`同步 WorkBuddy 模型目录失败 (HTTP ${res.status}${detail ? `: ${detail}` : ''})`);
    }
    const dataRoot = res.data?.data ?? res.data ?? {};
    if (Array.isArray(dataRoot?.models)) {
        rawModels = dataRoot.models;
    }
    else if (Array.isArray(res.data?.models)) {
        rawModels = res.data.models;
    }
    let filtered = rawModels.filter(isWorkBuddyChatModel);
    const pickerOrder = extractWorkBuddyPickerOrder(dataRoot);
    if (pickerOrder.length > 0) {
        const pickerRank = new Map(pickerOrder.map((id, idx) => [id, idx]));
        const visibleOnly = filtered.filter((m) => pickerRank.has(String(m.id || '').trim().toLowerCase()));
        if (visibleOnly.length > 0) {
            visibleOnly.sort((a, b) => (pickerRank.get(String(a.id || '').trim().toLowerCase()) ?? 9999) -
                (pickerRank.get(String(b.id || '').trim().toLowerCase()) ?? 9999));
            filtered = visibleOnly;
        }
    }
    if (filtered.length === 0 && enterpriseId) {
        const entRes = await transport.requestJson(account, {
            method: 'GET',
            url: `${endpoint}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`,
            headers,
            timeoutMs: 20_000,
        });
        const arr = Array.isArray(entRes.data?.data) ? entRes.data.data : [];
        filtered = arr.filter(isWorkBuddyChatModel);
    }
    const syncedAt = Date.now();
    return filtered.map((m) => {
        const id = String(m.id).trim();
        const credits = typeof m.credits === 'string'
            ? m.credits.trim()
            : typeof m.credits === 'number' && Number.isFinite(m.credits)
                ? `x${m.credits}`
                : undefined;
        const description = String(m.descriptionZh || m.descriptionEn || m.description || '').trim() || undefined;
        const reasoningEfforts = Array.isArray(m.reasoning?.supportedEfforts)
            ? m.reasoning.supportedEfforts.map(String).filter(Boolean)
            : undefined;
        const defaultEffort = typeof m.reasoning?.defaultEffort === 'string'
            ? m.reasoning.defaultEffort
            : typeof m.reasoning?.effort === 'string'
                ? m.reasoning.effort
                : undefined;
        const canDisableThinking = typeof m.reasoning?.canDisableThinking === 'boolean' ? m.reasoning.canDisableThinking : undefined;
        const tags = Array.isArray(m.tags) ? m.tags.map(String).filter(Boolean) : undefined;
        return {
            modelId: id,
            upstreamId: id,
            displayName: String(m.name || id),
            aliases: [],
            capabilities: {
                chat: true,
                vision: Boolean(m.supportsImages),
                reasoning: Boolean(m.supportsReasoning),
                tools: Boolean(m.supportsToolCall),
                maxOutputTokens: Number(m.maxOutputTokens ?? 0) || undefined,
                maxInputTokens: Number(m.maxInputTokens ?? m.contextWindow?.defaultLength ?? 0) || undefined,
                ...(credits ? { credits } : {}),
                ...(description ? { description } : {}),
                ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
                ...(defaultEffort ? { defaultEffort } : {}),
                ...(canDisableThinking !== undefined ? { canDisableThinking } : {}),
                ...(tags?.length ? { tags } : {}),
                ...(typeof m.vendor === 'string' && m.vendor ? { vendor: m.vendor } : {}),
                ...(m.isDefault ? { isDefault: true } : {}),
                syncedAt,
            },
        };
    });
}
/** Builds exact 35-field chat_request_send event for /v2/report */
export function buildWorkBuddyChatReportEvent(uid, modelId = 'deepseek-v4.1-flash', modelName = 'DeepSeek V4.1 Flash', mode = 'craft', extra) {
    const now = Date.now();
    const convId = crypto.randomUUID();
    return {
        eventCode: 'chat_request_send',
        timestamp: now,
        reportDelay: 0,
        mode,
        conversationId: convId,
        requestId: convId,
        inputLength: 12,
        requestModelId: modelId,
        requestModelName: modelName,
        isPlan: false,
        isAutoExecuteTerminal: false,
        isAutoModify: false,
        codebaseEnable: false,
        maxToken: 0,
        maxSteps: 0,
        temperature: 0,
        maxRetries: 0,
        mentionContexts: [],
        knowledgeId: [],
        knowledgeName: [],
        codebaseId: '',
        mentionContextCount: 0,
        command: '',
        expertId: '',
        recommendId: '',
        skillId: '',
        skillCount: 0,
        totalCount: 0,
        fileUri: '',
        presentAt: now,
        traceId: '',
        rootRequestId: convId,
        parentConversationId: convId,
        agentName: 'default',
        agentType: 'conversation',
        userId: uid,
        ...(extra ?? {}),
    };
}
