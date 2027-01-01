import crypto from 'node:crypto';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import { applyZCodeEndpointMapping, buildZCodeBillingHeaders, buildZCodeIdentityHeaders, decodeJwtUserId, getEffectiveZCodeAppVersion, resolveZCodeJwtToken, setResolvedZCodeAppVersion, updateZCodeEndpointMapping, ZCODE_CLIENT_PLATFORM, ZCODE_LANGUAGE, ZCODE_OS_CATEGORY, ZCODE_OS_VERSION, ZCODE_REGIONS, ZCODE_TIMEZONE, } from './disguise.js';
import { zcodeCaptchaPool } from './captcha-pool.js';
const PLAN_FAIL_LABEL = {
    1001: '套餐不存在',
    1002: '活动已结束或暂不可领取',
    1003: '已经领取过',
    1004: '不符合领取条件（账号或客户端版本不达标）',
    1005: '今日名额已用完',
    1006: '登录状态已失效，请重新登录',
    3001: '参数错误（缺少有效 UUID 格式 X-Device-Mid）',
    3002: '请求过于频繁，请稍后重试',
    3007: '验证码校验未通过（请完成阿里云滑块验证后重试）',
    401: '请先登录（JWT 已失效）',
    429: '请求过于频繁，请稍后重试',
};
function parseTimestamp(raw) {
    if (typeof raw === 'number' && raw > 0)
        return raw < 1e12 ? raw * 1000 : raw;
    if (typeof raw === 'string' && raw.trim()) {
        const asNum = Number(raw);
        if (!Number.isNaN(asNum) && asNum > 0)
            return asNum < 1e12 ? asNum * 1000 : asNum;
        const ms = Date.parse(raw);
        if (!Number.isNaN(ms))
            return ms;
    }
    return null;
}
function classifyPlanPeriod(raw) {
    const text = `${raw.name || ''} ${raw.description || ''} ${raw.plan_id || raw.planId || ''} ${JSON.stringify(raw.entitlements || [])}`.toLowerCase();
    if (text.includes('weekly') || text.includes('weekend') || text.includes('每周') || text.includes('周末') || text.includes('周特惠') || text.includes('周套餐')) {
        return 'weekly';
    }
    if (text.includes('daily') ||
        text.includes('每日') ||
        text.includes('当日') ||
        text.includes('1亿') ||
        text.includes('start-plan') ||
        text.includes('start plan')) {
        return 'daily';
    }
    return 'other';
}
export function parseZCodePlan(raw, source = 'billing_preview') {
    const planId = String(raw.plan_id ?? raw.planId ?? '').trim();
    if (!planId)
        return null;
    const ents = Array.isArray(raw.entitlements) ? raw.entitlements : [];
    const totalUnits = ents.reduce((s, e) => s + Number(e.grant_units ?? e.grantUnits ?? 0), 0);
    let description = String(raw.description || '').trim();
    if (!description && ents.length > 0) {
        description = ents
            .map((e) => {
            const show = String(e.show_name ?? e.showName ?? '').trim();
            const units = Number(e.grant_units ?? e.grantUnits ?? 0);
            const period = String(e.period || '').trim();
            const unitStr = units > 0 ? `${units.toLocaleString()} ${String(e.unit_type ?? e.unitType ?? 'tokens')}` : '';
            return [show, unitStr, period ? `/${period}` : ''].filter(Boolean).join(' ');
        })
            .filter(Boolean)
            .join(' · ');
    }
    return {
        planId,
        name: String(raw.name || planId),
        description,
        priority: Number(raw.priority ?? 0),
        startsAt: parseTimestamp(raw.starts_at ?? raw.startsAt),
        endsAt: parseTimestamp(raw.ends_at ?? raw.endsAt),
        period: classifyPlanPeriod(raw),
        totalUnits,
        source,
    };
}
function isOwnedPlanActiveOrPending(plan, nowMs) {
    const status = String(plan.status || '').trim().toLowerCase();
    if (status === 'expired' || status === 'cancelled' || status === 'canceled' || status === 'revoked') {
        return false;
    }
    const endsAt = parseTimestamp(plan.ends_at ?? plan.endsAt);
    if (endsAt && endsAt <= nowMs)
        return false;
    return true;
}
const MARKETING_CLAIM_ACTION_RE = /^(?:claim|free_plan_claim|zcode_claim)(?:[_-]?(?:plan|zcode[_-]?plan|gift|pack|package|reward|benefit|activity|campaign))?$/i;
function extractPlanIdFromDeepLink(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s || (!s.includes('plan_id=') && !s.includes('planId=')))
        return '';
    if (!/zcode:\/\//i.test(s) && !/claim/i.test(s))
        return '';
    const m = /[?&](?:plan_id|planId)=([A-Za-z0-9._-]{3,96})/.exec(s);
    return m?.[1] ? m[1].trim() : '';
}
function extractMarketingClaimPlans(root) {
    const found = [];
    const seen = new Set();
    const addFound = (pid, title, desc, rawObj, campaignId = '') => {
        const cleanId = String(pid || '').trim();
        if (!cleanId || seen.has(cleanId))
            return;
        seen.add(cleanId);
        const parsed = parseZCodePlan({
            plan_id: cleanId,
            name: title || cleanId,
            description: desc || '营销弹窗可领取套餐',
            priority: Number(rawObj?.priority ?? 100),
            starts_at: rawObj?.starts_at ?? rawObj?.startsAt,
            ends_at: rawObj?.ends_at ?? rawObj?.endsAt,
            entitlements: Array.isArray(rawObj?.entitlements) ? rawObj.entitlements : undefined,
        }, 'marketing_touch');
        if (parsed) {
            if (campaignId) parsed.campaignId = String(campaignId).trim();
            found.push(parsed);
        }
    };
    const readTextField = (val) => {
        if (typeof val === 'string') return val.trim();
        if (val && typeof val === 'object' && typeof val.content === 'string') return val.content.trim();
        return '';
    };
    const walk = (node, titleHint = '', campaignIdHint = '') => {
        if (!node || typeof node !== 'object')
            return;
        if (Array.isArray(node)) {
            for (const item of node)
                walk(item, titleHint, campaignIdHint);
            return;
        }
        const obj = node;
        const nextCampaignId = String(obj.campaign_id ?? obj.campaignId ?? campaignIdHint ?? '').trim();
        const zcodePlanObj = obj.zcode_plan && typeof obj.zcode_plan === 'object' ? obj.zcode_plan : null;
        const nextTitle = readTextField(obj.title) || readTextField(obj.headline) || readTextField(obj.name) || readTextField(obj.label) || readTextField(zcodePlanObj?.name) || titleHint || '';
        const desc = readTextField(obj.subtitle) || readTextField(obj.description) || readTextField(obj.desc) || readTextField(zcodePlanObj?.description) || '';
        const actionType = String(obj.type || obj.action_type || obj.actionType || obj.action || '').trim().toLowerCase();
        const isClaimAction = actionType === 'claim_plan' ||
            actionType === 'claim_zcode_plan' ||
            MARKETING_CLAIM_ACTION_RE.test(actionType) ||
            (actionType.includes('claim') && /(plan|gift|pack|reward|benefit)/i.test(actionType));
        if (isClaimAction) {
            const pid = String(obj.planId ??
                obj.plan_id ??
                obj.args?.plan_id ??
                obj.args?.planId ??
                zcodePlanObj?.plan_id ??
                zcodePlanObj?.planId ??
                obj.params?.plan_id ??
                obj.params?.planId ??
                obj.payload?.plan_id ??
                obj.payload?.planId ??
                obj.data?.plan_id ??
                obj.data?.planId ??
                '').trim();
            if (pid) {
                const planMeta = zcodePlanObj || obj;
                addFound(pid, readTextField(zcodePlanObj?.name) || nextTitle, readTextField(zcodePlanObj?.description) || desc, planMeta, nextCampaignId);
            }
        }
        for (const linkField of ['url', 'link', 'deep_link', 'deepLink', 'href']) {
            const linkPid = extractPlanIdFromDeepLink(obj[linkField]);
            if (linkPid)
                addFound(linkPid, nextTitle, desc, obj, nextCampaignId);
        }
        for (const val of Object.values(obj)) {
            if (val && typeof val === 'object')
                walk(val, nextTitle, nextCampaignId);
        }
    };
    walk(root);
    return found;
}
function parseReasoningLevels(rawReasoning) {
    if (!rawReasoning || typeof rawReasoning !== 'object')
        return undefined;
    const levels = rawReasoning.levels;
    if (Array.isArray(levels)) {
        const list = levels.map(String).filter(Boolean);
        return list.length > 0 ? list : undefined;
    }
    if (levels && typeof levels === 'object') {
        const keys = Object.keys(levels).filter(Boolean);
        return keys.length > 0 ? keys : undefined;
    }
    return undefined;
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
const MANIFEST_VERSION_TTL_MS = 6 * 3600_000;
let lastManifestCheckAt = 0;
export class ZCodeActivityRunner {
    transport;
    region;
    constructor(transport, region) {
        this.transport = transport;
        this.region = region;
    }
    get bases() {
        return ZCODE_REGIONS[this.region];
    }
    get isTestEnv() {
        return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    }
    /**
     * Auto-discovers latest official ZCode desktop version from /api/v1/releases/electron/manifest
     * (cached 6h; env ZCODE_APP_VERSION or explicit override always takes precedence).
     */
    async resolveAppVersion(account, override) {
        const explicit = (override || '').trim();
        if (explicit && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(explicit))
            return explicit;
        if ((process.env.ZCODE_APP_VERSION || '').trim())
            return getEffectiveZCodeAppVersion();
        const now = Date.now();
        if (!this.isTestEnv && now - lastManifestCheckAt > MANIFEST_VERSION_TTL_MS) {
            lastManifestCheckAt = now;
            try {
                const fp = ensureAccountFingerprint(account);
                const url = `${this.bases.oauthBase}/releases/electron/manifest?platform=windows-x86_64&device_mid=${encodeURIComponent(fp.deviceMid || '')}&channel=1`;
                const res = await this.transport.requestJson(account, {
                    method: 'GET',
                    url: this.mapUrl(url),
                    headers: {
                        Accept: 'application/x-yaml,text/yaml,text/plain,*/*',
                        'X-Platform': 'windows-x86_64',
                        'X-Release-Channel': 'stable',
                        ...(fp.deviceMid ? { 'X-Device-Mid': fp.deviceMid } : {}),
                    },
                    timeoutMs: 8_000,
                });
                if (res.status >= 200 && res.status < 300 && res.rawText) {
                    const m = /^version:\s*([0-9][0-9A-Za-z._-]{0,31})/m.exec(res.rawText);
                    if (m?.[1]) {
                        setResolvedZCodeAppVersion(m[1]);
                    }
                }
            }
            catch {
                // Best-effort; keep default 4.0.0
            }
        }
        return getEffectiveZCodeAppVersion();
    }
    mapUrl(url) { return applyZCodeEndpointMapping(this.region, url); }
    async requestJsonWith429Retry(account, opts, allowRetry429 = true) {
        opts = { ...opts, url: this.mapUrl(opts.url) };
        let res = await this.transport.requestJson(account, opts);
        if (allowRetry429 && res.status === 429) {
            const waits = this.isTestEnv ? [15, 30] : [1500, 3200];
            for (const waitMs of waits) {
                await sleep(waitMs);
                res = await this.transport.requestJson(account, opts);
                if (res.status !== 429) break;
            }
        }
        return res;
    }
    /**
     * Exact 1:1 activation.rs: POST https://zcode.z.ai/api/v1/event/report
     * NO auth headers, NO X-Device-Mid header; fires app_launch then app_daily_active.
     */
    async reportActivation(account, appVersionOverride) {
        const jwt = resolveZCodeJwtToken(account);
        const userId = String(account.credentials.userId || decodeJwtUserId(jwt) || '').trim();
        if (!userId)
            return { ok: false, error: '账号缺少 userId（无法从 JWT 解出），无法上报设备日活' };
        const fp = ensureAccountFingerprint(account);
        const appVer = await this.resolveAppVersion(account, appVersionOverride);
        const url = `${this.bases.oauthBase}/event/report`;
        let lastErr;
        let anyOk = false;
        const clientTimezone = this.region === 'intl' ? 'America/Los_Angeles' : ZCODE_TIMEZONE;
        const clientLanguage = this.region === 'intl' ? 'en-US' : ZCODE_LANGUAGE;
        const screenResolution = typeof fp.screenResolution === 'string' && fp.screenResolution.trim()
            ? fp.screenResolution.trim()
            : '1920x1080';
        for (let idx = 0; idx < 2; idx++) {
            const ev = idx === 0 ? 'app_launch' : 'app_daily_active';
            if (idx > 0 && !this.isTestEnv) {
                await sleep(300 + crypto.randomInt(0, 500));
            }
            try {
                const res = await this.transport.requestJson(account, {
                    method: 'POST',
                    url: this.mapUrl(url),
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': `ZCode/${appVer}`,
                        'HTTP-Referer': 'https://zcode.z.ai',
                    },
                    body: {
                        event_id: crypto.randomUUID(),
                        client_timezone: clientTimezone,
                        client_language: clientLanguage,
                        element_name: ev,
                        event_region: 'app',
                        event_type: 'view',
                        event_text: '',
                        event_extra_detail: {},
                        user_id: userId,
                        screen_resolution: screenResolution,
                        app_version: appVer,
                        device_os_category: ZCODE_OS_CATEGORY,
                        device_os_version: ZCODE_OS_VERSION,
                        device_mid: fp.deviceMid,
                        mac_id: '',
                        marketing_params: '{}',
                    },
                    timeoutMs: 10_000,
                });
                if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
                    anyOk = true;
                }
                else {
                    lastErr = String(res.data?.msg || `HTTP ${res.status}`);
                }
            }
            catch (err) {
                lastErr = err?.message || String(err);
            }
        }
        return anyOk ? { ok: true } : { ok: false, error: lastErr || '日活上报失败' };
    }
    /** Raw fetch of GET https://zcode.z.ai/api/v1/client/configs (captcha, startPlanPreview, builtinModels, CDN provider config) */
    async fetchClientConfigsRaw(account, appVersionOverride) {
        const appVer = await this.resolveAppVersion(account, appVersionOverride);
        const url = `${this.bases.oauthBase}/client/configs?app_version=${encodeURIComponent(appVer)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
        const res = await this.requestJsonWith429Retry(account, {
            method: 'GET',
            url,
            headers: {
                Accept: 'application/json',
                'User-Agent': `ZCode/${appVer}`,
                'HTTP-Referer': 'https://zcode.z.ai',
                'X-ZCode-App-Version': appVer,
                'X-Platform': ZCODE_CLIENT_PLATFORM,
            },
            timeoutMs: 15_000,
        });
        const ok = res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0);
        const data = res.data?.data ?? {};
        if (ok && data?.configs?.captcha) {
            const raw = data.configs.captcha;
            const prefix = String(raw.prefix || '').trim();
            const sceneId = String(raw.sceneId || '').trim();
            const region = String(raw.region || (this.region === 'intl' ? 'ga' : 'cn')).trim() || 'ga';
            const skipModelRequest = Boolean(raw.skip_model_request);
            const enabled = Boolean(prefix && sceneId && raw.enabled !== false);
            if (prefix && sceneId) {
                zcodeCaptchaPool.setConfig({ enabled, prefix, sceneId, region, skipModelRequest }, this.region);
            }
            else {
                zcodeCaptchaPool.setConfig({ enabled: false, prefix: '', sceneId: '', region, skipModelRequest }, this.region);
            }
        }
        return { ok, status: res.status, data };
    }
    /** GET https://zcode.z.ai/api/v1/client/configs?app_version=...&platform=... (anonymous) */
    async getCaptchaConfig(account) {
        const cfgRes = await this.fetchClientConfigsRaw(account);
        const raw = cfgRes.data?.configs?.captcha ?? {};
        const prefix = String(raw.prefix || '').trim();
        const sceneId = String(raw.sceneId || '').trim();
        const region = String(raw.region || (this.region === 'intl' ? 'ga' : 'cn')).trim() || 'ga';
        const skipModelRequest = Boolean(raw.skip_model_request);
        const enabled = Boolean(prefix && sceneId && raw.enabled !== false);
        return {
            success: cfgRes.ok,
            message: enabled
                ? `验证码已开启 (prefix=${prefix}, sceneId=${sceneId}, region=${region}${skipModelRequest ? ', 对话免验' : ''})`
                : '当前区域无需验证码或未开启',
            data: {
                enabled,
                prefix,
                sceneId,
                region,
                skipModelRequest,
                poolStats: zcodeCaptchaPool.getStats(this.region),
            },
        };
    }
    /** Raw fetch of GET https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=... */
    async fetchBillingBalanceRaw(account, appVersionOverride) {
        const appVer = await this.resolveAppVersion(account, appVersionOverride);
        const url = `${this.bases.billingBase}/billing/balance?app_version=${encodeURIComponent(appVer)}`;
        const res = await this.requestJsonWith429Retry(account, {
            method: 'GET',
            url,
            headers: buildZCodeBillingHeaders(account, undefined, appVer),
            timeoutMs: 15_000,
        });
        if (res.status === 401 || res.status === 403) {
            return {
                ok: false,
                status: res.status,
                authFailed: true,
                serverTime: null,
                plans: [],
                balances: [],
                data: {},
                error: `JWT 登录态已失效 (HTTP ${res.status})，请重新登录`,
            };
        }
        const bizCode = res.data?.code !== undefined ? Number(res.data.code) : undefined;
        if (res.status < 200 || res.status >= 300 || (bizCode !== undefined && bizCode !== 0)) {
            const authFailed = bizCode === 401 || bizCode === 403 || bizCode === 1001 || bizCode === 1006;
            return {
                ok: false,
                status: res.status,
                code: bizCode,
                authFailed,
                serverTime: null,
                plans: [],
                balances: [],
                data: res.data?.data ?? {},
                error: authFailed
                    ? `JWT 登录态已失效 (code=${bizCode})，请重新登录`
                    : `查询 ZCode 额度失败 (HTTP ${res.status}${bizCode !== undefined ? `, code=${bizCode}` : ''}): ${res.data?.msg || res.data?.message || res.rawText.slice(0, 120)}`,
            };
        }
        const d = res.data?.data ?? {};
        return {
            ok: true,
            status: res.status,
            code: bizCode ?? 0,
            serverTime: parseTimestamp(d.server_time),
            plans: Array.isArray(d.plans) ? d.plans : [],
            balances: Array.isArray(d.balances) ? d.balances : [],
            data: d,
        };
    }
    /** Detailed probe of GET https://zcode.z.ai/api/v1/marketing/touch?seq=1 (official ZCode 4.2.4 format with 429 retry) */
    async fetchMarketingClaimPlansDetailed(account, appVersionOverride) {
        try {
            const appVer = await this.resolveAppVersion(account, appVersionOverride);
            const fp = ensureAccountFingerprint(account);
            const jwt = resolveZCodeJwtToken(account);
            const url = `${this.bases.oauthBase}/marketing/touch?seq=1`;
            const headers = {
                Accept: 'application/json',
                'User-Agent': `ZCode/${appVer}`,
                'X-Device-Mid': fp.deviceMid,
                'X-Client-Language': this.region === 'intl' ? 'en-US' : ZCODE_LANGUAGE,
                'X-ZCode-App-Version': appVer,
                'X-Platform': ZCODE_CLIENT_PLATFORM,
                ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
            };
            const res = await this.requestJsonWith429Retry(account, {
                method: 'GET',
                url,
                headers,
                timeoutMs: 12_000,
            });
            if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
                const root = res.data?.data;
                if (root && typeof root === 'object') {
                    const roots = [root.deliveries, root.campaigns, root.items, root.popups, root.cards].filter((x) => Array.isArray(x) && x.length > 0);
                    return { ok: true, status: res.status, rateLimited: false, error: null, plans: extractMarketingClaimPlans(roots.length > 0 ? roots : root) };
                }
                return { ok: true, status: res.status, rateLimited: false, error: null, plans: [] };
            }
            const errMsg = res.status === 429
                ? 'HTTP 429 (限流)'
                : `HTTP ${res.status}${res.data?.code !== undefined ? ` code=${res.data.code}` : ''}${res.data?.msg ? ` ${res.data.msg}` : ''}`;
            return { ok: false, status: res.status, rateLimited: res.status === 429, error: errMsg, plans: [] };
        }
        catch (err) {
            return { ok: false, status: 0, rateLimited: false, error: err?.message || String(err), plans: [] };
        }
    }
    /** Best-effort confirmation report to POST /api/v1/marketing/touch/action after claiming a marketing campaign plan */
    async reportMarketingAction(account, campaignId, actionType = 'confirm', appVersionOverride) {
        const cid = String(campaignId || '').trim();
        if (!cid) return { ok: false, skipped: true };
        try {
            const appVer = await this.resolveAppVersion(account, appVersionOverride);
            const fp = ensureAccountFingerprint(account);
            const jwt = resolveZCodeJwtToken(account);
            const res = await this.transport.requestJson(account, {
                method: 'POST',
                url: this.mapUrl(`${this.bases.oauthBase}/marketing/touch/action`),
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'User-Agent': `ZCode/${appVer}`,
                    'X-Device-Mid': fp.deviceMid,
                    'X-Client-Language': this.region === 'intl' ? 'en-US' : ZCODE_LANGUAGE,
                    'X-ZCode-App-Version': appVer,
                    ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
                },
                body: { campaign_id: cid, action_type: actionType },
                timeoutMs: 10_000,
            });
            return { ok: res.status >= 200 && res.status < 300 && Number(res.data?.code ?? 0) === 0 };
        }
        catch {
            return { ok: false };
        }
    }
    /** Query ZCode 4.2.4 Rewards Center (/api/v1/incentive/referral/summary + reward-records) */
    async fetchRewardsSummary(account) {
        const jwt = resolveZCodeJwtToken(account);
        if (!jwt) {
            return { success: false, message: '缺少 JWT 凭证，无法查询 ZCode 奖励中心' };
        }
        const appVer = await this.resolveAppVersion(account);
        const lang = this.region === 'intl' ? 'en-US' : 'zh-CN';
        const headers = {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/json',
            'X-Client-Language': lang,
            'User-Agent': `ZCode/${appVer}`,
        };
        const sumRes = await this.requestJsonWith429Retry(account, {
            method: 'GET',
            url: `${this.bases.oauthBase}/incentive/referral/summary`,
            headers,
            timeoutMs: 12_000,
        });
        if (sumRes.status === 401 || sumRes.status === 403) {
            return { success: false, message: `JWT 登录态已失效 (HTTP ${sumRes.status})，请重新登录` };
        }
        if (sumRes.status < 200 || sumRes.status >= 300 || Number(sumRes.data?.code ?? 0) !== 0) {
            return {
                success: false,
                message: `查询奖励中心失败 (HTTP ${sumRes.status}${sumRes.data?.code !== undefined ? `, code=${sumRes.data.code}` : ''}): ${sumRes.data?.msg || sumRes.rawText?.slice(0, 120) || ''}`,
            };
        }
        const summary = sumRes.data?.data ?? {};
        let records = [];
        try {
            const recRes = await this.requestJsonWith429Retry(account, {
                method: 'GET',
                url: `${this.bases.oauthBase}/incentive/reward-records?limit=10`,
                headers,
                timeoutMs: 10_000,
            });
            if (recRes.status >= 200 && recRes.status < 300 && Number(recRes.data?.code ?? 0) === 0) {
                records = Array.isArray(recRes.data?.data?.records) ? recRes.data.data.records : [];
            }
        }
        catch {
            // best-effort records fetch
        }
        const online = summary?.gameplay?.status === 'online';
        const inviteCode = String(summary?.inviter?.invite_code || '').trim();
        const inviteState = String(summary?.inviter?.state || '').trim();
        const inviteeRewards = Array.isArray(summary?.invitee?.rewards) ? summary.invitee.rewards : [];
        const inviterRewards = Array.isArray(summary?.inviter?.rewards) ? summary.inviter.rewards : [];
        const taskCount = inviteeRewards.length + inviterRewards.length;
        const msgParts = [online ? '奖励活动在线' : '当前暂无在线邀请奖励活动'];
        if (inviteCode) msgParts.push(`邀请码 ${inviteCode}`);
        else if (inviteState === 'locked') msgParts.push('邀请资格暂未解锁');
        if (taskCount > 0) msgParts.push(`任务 ${taskCount} 项`);
        msgParts.push(`累计奖励记录 ${records.length} 条`);
        return {
            success: true,
            message: `ZCode 奖励中心：${msgParts.join(' · ')}`,
            data: {
                online,
                inviteCode: inviteCode || null,
                inviteLink: inviteCode ? `${this.bases.zcodeOrigin}/r/${inviteCode}` : null,
                inviteState: inviteState || null,
                taskCount,
                recordsCount: records.length,
                summary,
                records,
            },
        };
    }
    /** Best-effort probe of GET https://zcode.z.ai/api/v1/marketing/touch for active campaign plan claims */
    async fetchMarketingClaimPlans(account, appVersionOverride) {
        const res = await this.fetchMarketingClaimPlansDetailed(account, appVersionOverride);
        return res.plans;
    }
    async previewPlans(account, opts) {
        const jwt = resolveZCodeJwtToken(account);
        if (!jwt)
            return { plans: [], ownedPlans: [], error: '缺少 JWT 凭证，无法探测套餐' };
        const appVer = await this.resolveAppVersion(account, opts?.appVersion);
        const nowMs = Date.now();
        // 1. Authoritative owned plans live on GET /api/v1/zcode-plan/billing/balance (data.plans)
        let ownedPlans = [];
        try {
            const bal = await this.fetchBillingBalanceRaw(account, appVer);
            if (bal.authFailed) {
                return { plans: [], ownedPlans: [], appVersion: appVer, error: bal.error };
            }
            if (bal.ok) {
                ownedPlans = bal.plans;
            }
        }
        catch {
            // Continue to preview/config probes
        }
        // Fallback: check GET /api/v1/zcode-plan/billing/current if balance returned no active plans
        if (ownedPlans.length === 0 && !this.isTestEnv) {
            try {
                const curRes = await this.transport.requestJson(account, {
                    method: 'GET',
                    url: this.mapUrl(`${this.bases.billingBase}/billing/current?app_version=${encodeURIComponent(appVer)}`),
                    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json', 'User-Agent': `ZCode/${appVer}` },
                    timeoutMs: 8_000,
                });
                const curPlan = curRes?.data?.data?.plan;
                if (curRes?.status >= 200 && curRes.status < 300 && curPlan && typeof curPlan === 'object') {
                    ownedPlans = [curPlan];
                }
            }
            catch {
                // best-effort
            }
        }
        // Official ZCode 4.2.4 getManualClaimPlanPreviews sends clean Authorization + UA headers (extra custom headers trigger 429 on intl)
        const previewHeaders = {
            Accept: 'application/json',
            'User-Agent': `ZCode/${appVer}`,
            Authorization: `Bearer ${jwt}`,
        };
        const url = `${this.bases.billingBase}/billing/preview?app_version=${encodeURIComponent(appVer)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
        const checkPreviewErr = (r) => {
            if (r.status === 404)
                return { notDeployed: true };
            if (r.status === 401 || r.status === 403) {
                return { error: `JWT 登录态已失效 (HTTP ${r.status})，请重新登录` };
            }
            if (r.status === 429) {
                return { rateLimited: true };
            }
            if (r.status < 200 || r.status >= 300) {
                return {
                    error: `探测套餐失败 (HTTP ${r.status}): ${r.data?.msg || r.data?.message || r.rawText.slice(0, 120)}`,
                };
            }
            if (r.data?.code !== undefined && Number(r.data.code) !== 0) {
                const c = Number(r.data.code);
                if (c === 401 || c === 403 || c === 1001 || c === 1006) {
                    return { error: `JWT 登录态已失效 (code=${c})，请重新登录` };
                }
                return { error: `探测套餐异常 (code=${c}): ${r.data?.msg || r.data?.message || ''}` };
            }
            return null;
        };
        const queryPreview = () => this.requestJsonWith429Retry(account, {
            method: 'GET',
            url,
            headers: previewHeaders,
            timeoutMs: 15_000,
        });
        let res = await queryPreview();
        const err1 = checkPreviewErr(res);
        if (err1?.error)
            return { plans: [], ownedPlans, appVersion: appVer, error: err1.error };
        const extractPreviewPlanArray = (payload) => {
            const d = payload?.data;
            if (!d || typeof d !== 'object')
                return [];
            const out = [];
            for (const key of ['plans', 'available_plans', 'claimable_plans', 'gift_plans', 'campaigns']) {
                if (Array.isArray(d[key]))
                    out.push(...d[key]);
            }
            return out;
        };
        let previewNotDeployed = Boolean(err1?.notDeployed);
        let rawPreviewPlans = extractPreviewPlanArray(res.data);
        if (Array.isArray(res.data?.data?.owned_plans) && res.data.data.owned_plans.length > 0 && ownedPlans.length === 0) {
            ownedPlans = res.data.data.owned_plans;
        }
        // 2. Also inspect ZCode 3.18+/4.0+ marketing/touch deliveries for real claim_plan campaigns
        // NOTE: Do NOT inject client/configs.startPlanPreview ("zcode-v3-start-plan") as a claimable plan:
        // upstream /billing/claim returns code=1001 ("套餐不存在或已下架") for zcode-v3-start-plan.
        const marketingRes = await this.fetchMarketingClaimPlansDetailed(account, appVer);
        const marketingPlans = marketingRes.plans;
        const activeOwnedIds = new Set(ownedPlans
            .filter((p) => isOwnedPlanActiveOrPending(p, nowMs))
            .map((p) => String(p.plan_id ?? p.planId ?? '').trim())
            .filter(Boolean));
        // Auto-activate and re-probe billing/preview once ONLY when nothing was discovered yet
        if (!previewNotDeployed &&
            !err1?.rateLimited &&
            rawPreviewPlans.length === 0 &&
            marketingPlans.length === 0 &&
            !opts?.skipAutoActivate) {
            await this.reportActivation(account, appVer);
            res = await queryPreview();
            const err2 = checkPreviewErr(res);
            if (err2?.error)
                return { plans: [], ownedPlans, appVersion: appVer, error: err2.error };
            if (err2?.notDeployed)
                previewNotDeployed = true;
            rawPreviewPlans = extractPreviewPlanArray(res.data);
        }
        const merged = [];
        const seenIds = new Set();
        for (const r of rawPreviewPlans) {
            const parsed = parseZCodePlan(r, 'billing_preview');
            if (parsed && !seenIds.has(parsed.planId)) {
                seenIds.add(parsed.planId);
                merged.push(parsed);
            }
        }
        for (const p of marketingPlans) {
            if (!seenIds.has(p.planId) && !activeOwnedIds.has(p.planId)) {
                seenIds.add(p.planId);
                merged.push(p);
            }
        }
        if (previewNotDeployed && merged.length === 0) {
            return { plans: [], ownedPlans, appVersion: appVer, notDeployed: true, ...(marketingRes.ok ? {} : { marketingError: marketingRes.error }) };
        }
        if (err1?.rateLimited && merged.length === 0) {
            return {
                plans: [],
                ownedPlans,
                appVersion: appVer,
                rateLimited: true,
                error: '上游 billing/preview 触发限流 (HTTP 429)，请稍后重试',
            };
        }
        return {
            plans: merged,
            ownedPlans,
            appVersion: appVer,
            ...(marketingRes.ok ? {} : { marketingError: marketingRes.error, marketingRateLimited: marketingRes.rateLimited }),
        };
    }
    async claimPlan(account, params) {
        const jwt = resolveZCodeJwtToken(account);
        if (!jwt)
            return { success: false, message: '领取套餐需要 JWT 凭证' };
        const appVer = await this.resolveAppVersion(account, params?.appVersion);
        const hasInlineCaptcha = Boolean((params?.captchaVerifyParam || '').trim());
        // Skip redundant activation report during immediate 3007 captcha retry (preserves single-use token TTL & avoids 429)
        let activationOk = false;
        if (!hasInlineCaptcha) {
            const actRes = await this.reportActivation(account, appVer);
            activationOk = Boolean(actRes?.ok);
        }
        const explicitPlanId = (params?.planId || '').trim();
        const explicitCampaignId = (params?.campaignId || '').trim();
        const activityIdTag = params?.periodFilter === 'weekly' ? 'weekly_claim' : 'daily_claim';
        let candidates = [];
        if (explicitPlanId) {
            candidates = [{ planId: explicitPlanId, name: explicitPlanId, description: '', priority: 100, startsAt: null, endsAt: null, period: params?.periodFilter || 'other', totalUnits: 0, source: 'manual', ...(explicitCampaignId ? { campaignId: explicitCampaignId } : {}) }];
        }
        else {
            const preview = await this.previewPlans(account, { skipAutoActivate: true, appVersion: appVer });
            if (preview.error)
                return { success: false, message: preview.error };
            if (preview.notDeployed) {
                return {
                    success: false,
                    message: `${activationOk ? '每日日活已上报；' : ''}上游当前未开放活动领取窗口（ZCode/${appVer}，HTTP 404）；如有专属活动码可在参数中手动指定 planId`,
                    data: { windowNotOpen: true, skipped: true, notDeployed: true, activationOk, appVersion: appVer },
                };
            }
            const sortedAll = [...preview.plans].sort((a, b) => b.priority - a.priority);
            if (params?.periodFilter === 'weekly') {
                // Prioritize weekly-tagged plans, then include marketing_touch campaign drops (e.g. Friday Weekend Build)
                const primary = sortedAll.filter((p) => p.period === 'weekly');
                const marketingFallback = sortedAll.filter((p) => p.period !== 'weekly' && p.source === 'marketing_touch');
                candidates = [...primary, ...marketingFallback];
            }
            else if (params?.periodFilter === 'daily') {
                // Prioritize daily/other plans, then include unclaimed weekly drops so open weekend packs are never missed
                const primary = sortedAll.filter((p) => p.period === 'daily' || p.period === 'other' || !p.period);
                const weeklyFallback = sortedAll.filter((p) => p.period === 'weekly');
                candidates = [...primary, ...weeklyFallback];
            }
            else {
                candidates = sortedAll;
            }
            if (candidates.length === 0) {
                const activeOwned = preview.ownedPlans.filter((p) => isOwnedPlanActiveOrPending(p, Date.now()));
                if (activeOwned.length > 0 && params?.periodFilter !== 'weekly') {
                    const names = activeOwned
                        .map((p) => String(p.name || p.plan_name || p.plan_id || 'Start Plan'))
                        .join('、');
                    return {
                        success: true,
                        alreadyCompleted: true,
                        message: `${activationOk ? '每日日活已上报；' : ''}当前暂无新的可领活动套餐（已拥有 ${activeOwned.length} 个生效中套餐：${names}）`,
                    };
                }
                const touchNote = preview.marketingError
                    ? `billing/preview 为空，marketing/touch 返回 ${preview.marketingError}`
                    : 'billing/preview 与 marketing/touch 均为空';
                return {
                    success: false,
                    message: params?.periodFilter === 'weekly'
                        ? `${activationOk ? '每日日活已上报；' : ''}智谱上游当前未开放新的每周活动套餐（已按 ZCode/${appVer} 探测：${touchNote}；如有活动 planId 可手动填写）`
                        : `${activationOk ? '每日日活已上报；' : ''}智谱上游当前未开放新的免费/活动领取套餐（已按 ZCode/${appVer} 探测：${touchNote}，账号生效套餐 0 个；待官方 19:00/19:30/20:00 等活动开窗后自动探测领取）`,
                    data: { windowNotOpen: true, skipped: true, activationOk, plans: preview.plans, ownedPlans: preview.ownedPlans, appVersion: appVer, ...(preview.marketingError ? { marketingError: preview.marketingError } : {}) },
                };
            }
        }

        const attemptQueue = candidates.slice(0, 6);
        let inlineCaptchaParam = (params?.captchaVerifyParam || '').trim();
        let inlineCaptchaRegion = (params?.captchaRegion || '').trim();
        const claimed = [];
        const alreadyClaimed = [];
        const skippedFailures = [];
        let captchaHit = null;
        let fatalFailure = null;

        for (let idx = 0; idx < attemptQueue.length; idx++) {
            const targetPlan = attemptQueue[idx];
            const targetPlanId = targetPlan.planId;
            if (idx > 0 && !this.isTestEnv) {
                await sleep(250);
            }
            const extraHeaders = {};
            let captchaParam = '';
            let captchaRegion = '';
            if (inlineCaptchaParam) {
                captchaParam = inlineCaptchaParam;
                captchaRegion = inlineCaptchaRegion;
                inlineCaptchaParam = ''; // Single-use token: consume once
            }
            else {
                const pooled = zcodeCaptchaPool.take(this.region);
                if (pooled) {
                    captchaParam = pooled.param;
                    captchaRegion = pooled.region;
                }
            }
            if (captchaParam) {
                const resolvedRegion = captchaRegion ||
                    zcodeCaptchaPool.getConfig(this.region)?.region ||
                    'sgp';
                extraHeaders['X-Aliyun-Captcha-Verify-Param'] = captchaParam;
                if (resolvedRegion) {
                    extraHeaders['X-Aliyun-Captcha-Verify-Region'] = resolvedRegion;
                }
            }
            const res = await this.requestJsonWith429Retry(account, {
                method: 'POST',
                url: `${this.bases.billingBase}/billing/claim`,
                headers: buildZCodeBillingHeaders(account, extraHeaders, appVer),
                body: { plan_id: targetPlanId },
                timeoutMs: 15_000,
            }, !captchaParam);
            const rawCode = res.data?.code;
            const code = typeof rawCode === 'number'
                ? rawCode
                : typeof rawCode === 'string' && /^\d+$/.test(rawCode)
                    ? Number(rawCode)
                    : res.status >= 200 && res.status < 300
                        ? 0
                        : res.status;
            const planResp = res.data?.data?.plan;
            // Match official ZCode 3.18.2+ claimManualPlan: success requires code === 0 AND data.plan present
            if (res.status >= 200 && res.status < 300 && code === 0 && planResp) {
                claimed.push({ plan: targetPlan, planResp, raw: res.data ?? undefined });
                zcodeCaptchaPool.resolvePendingClaim(account.channelId, targetPlanId, account.id);
                if (targetPlan.campaignId) {
                    void this.reportMarketingAction(account, targetPlan.campaignId, 'confirm', appVer);
                }
                continue;
            }
            if (code === 1003) {
                alreadyClaimed.push(targetPlan);
                zcodeCaptchaPool.resolvePendingClaim(account.channelId, targetPlanId, account.id);
                continue;
            }
            if (code === 3007) {
                zcodeCaptchaPool.noteChallenge(this.region, { forClaim: true });
                zcodeCaptchaPool.recordPendingClaim({
                    channelId: account.channelId,
                    region: this.region,
                    planId: targetPlanId,
                    planName: targetPlan?.name || targetPlanId,
                    activityId: activityIdTag,
                    campaignId: targetPlan?.campaignId || '',
                    accountId: account.id,
                });
                let captchaConfig = zcodeCaptchaPool.getConfig(this.region);
                if (!captchaConfig) {
                    try {
                        const cfgRes = await this.getCaptchaConfig(account);
                        if (cfgRes.data?.prefix && cfgRes.data?.sceneId) {
                            captchaConfig = {
                                enabled: Boolean(cfgRes.data.enabled),
                                prefix: String(cfgRes.data.prefix),
                                sceneId: String(cfgRes.data.sceneId),
                                region: String(cfgRes.data.region || 'sgp'),
                                skipModelRequest: Boolean(cfgRes.data.skipModelRequest),
                            };
                        }
                    }
                    catch {
                        // ignore
                    }
                }
                captchaHit = {
                    plan: targetPlan,
                    planId: targetPlanId,
                    activityId: activityIdTag,
                    campaignId: targetPlan?.campaignId || '',
                    captchaConfig,
                    raw: res.data ?? null,
                };
                break;
            }
            if (res.status === 429 || code === 3002) {
                fatalFailure = {
                    success: false,
                    message: `套餐领取受限 [${targetPlanId}] (HTTP ${res.status}): 请求过于频繁，请 5~10 秒后重试`,
                    data: res.data ?? undefined,
                };
                break;
            }
            if (res.status === 401 || res.status === 403 || code === 1006) {
                fatalFailure = {
                    success: false,
                    message: `套餐领取失败 [${targetPlanId}] (${code}): ${PLAN_FAIL_LABEL[code] || '登录状态已失效，请重新登录'}`,
                    data: res.data ?? undefined,
                };
                break;
            }
            const upstreamDetail = String(res.data?.data?.message || res.data?.msg || res.data?.message || '').trim();
            const label = PLAN_FAIL_LABEL[code] || upstreamDetail || (code === 0 ? '上游未返回有效套餐数据' : `code=${code}`);
            const detail = upstreamDetail && upstreamDetail !== label ? `${label} (${upstreamDetail})` : label;
            skippedFailures.push({ planId: targetPlanId, code, detail, raw: res.data ?? undefined });
            if (explicitPlanId)
                break;
        }

        if (claimed.length > 0) {
            const firstClaimed = claimed[0];
            const fallbackExpiry = parseTimestamp(firstClaimed.planResp?.ends_at) ??
                firstClaimed.plan?.endsAt ??
                (params?.periodFilter === 'weekly' ? Date.now() + 7 * 86400_000 : Date.now() + 24 * 3600_000);
            const packages = claimed.map(({ plan, planResp }) => ({
                id: plan.planId,
                name: plan.name || String(planResp?.name || plan.planId),
                total: plan.totalUnits || 100,
                remain: plan.totalUnits || 100,
                used: 0,
                expiresAt: parseTimestamp(planResp?.ends_at) ?? plan.endsAt ?? fallbackExpiry,
            }));
            const totalUnits = claimed.reduce((s, c) => s + (c.plan?.totalUnits || 0), 0);
            let mergedQuota = {
                nearestExpiryAt: fallbackExpiry,
                remainCredits: totalUnits || undefined,
                planName: claimed.map((c) => c.plan?.name || String(c.planResp?.plan_id || c.plan.planId)).join('、'),
                packages: packages.length > 0 ? packages : undefined,
                updatedAt: Date.now(),
            };
            try {
                const fullBal = await this.fetchBalance(account, { skipCodingPlanMonitor: true });
                if (fullBal?.success &&
                    fullBal.quotaUpdate &&
                    (fullBal.quotaUpdate.remainKnown || (fullBal.quotaUpdate.packages?.length ?? 0) > 0)) {
                    mergedQuota = fullBal.quotaUpdate;
                }
            }
            catch {
                // fall back to claimed plan metadata
            }
            const curMode = String(account.credentials.zcodePlan || account.credentials.zcode_plan || 'coding-plan');
            const modeTip = curMode !== 'start-plan'
                ? '（提示：若该号无付费 Coding Plan，请将账号「默认对话通道」切为 start-plan 以使用免费额度）'
                : '';
            const claimedNames = claimed.map((c) => c.plan?.name || c.plan.planId).join('、');
            const extraNote = captchaHit ? `；另有待验证套餐 [${captchaHit.plan?.name || captchaHit.planId}] 需滑块验证` : '';
            return {
                success: true,
                message: `成功领取套餐：${claimedNames}${extraNote}${modeTip}`,
                rewardSummary: claimedNames,
                quotaUpdate: mergedQuota,
                data: claimed.length === 1 && !captchaHit
                    ? firstClaimed.raw
                    : {
                        claimedPlanIds: claimed.map((c) => c.plan.planId),
                        ...(captchaHit ? { pendingCaptchaPlanId: captchaHit.planId, captchaConfig: captchaHit.captchaConfig } : {}),
                        raw: firstClaimed.raw,
                    },
            };
        }

        if (captchaHit) {
            return {
                success: false,
                message: `领取 [${captchaHit.plan?.name || captchaHit.planId}] 需要完成阿里云安全验证 (3007)`,
                data: {
                    code: 3007,
                    captchaRequired: true,
                    planId: captchaHit.planId,
                    planName: captchaHit.plan?.name || captchaHit.planId,
                    activityId: captchaHit.activityId || activityIdTag,
                    campaignId: captchaHit.campaignId || '',
                    captchaConfig: captchaHit.captchaConfig,
                    raw: captchaHit.raw,
                },
            };
        }

        if (alreadyClaimed.length > 0) {
            let quotaUpdate;
            try {
                const bal = await this.fetchBalance(account, { skipCodingPlanMonitor: true });
                if (bal.success && bal.quotaUpdate)
                    quotaUpdate = bal.quotaUpdate;
            }
            catch {
                // best-effort
            }
            const names = alreadyClaimed.map((p) => p.name || p.planId).join('、');
            return {
                success: true,
                alreadyCompleted: true,
                message: `套餐 [${names}] 已经领取过 (1003)`,
                quotaUpdate,
            };
        }

        if (fatalFailure) {
            return fatalFailure;
        }

        const primaryFail = skippedFailures[0];
        return {
            success: false,
            message: primaryFail
                ? `套餐领取失败 [${primaryFail.planId}] (${primaryFail.code}): ${primaryFail.detail}`
                : `套餐领取失败：未找到可领取套餐`,
            data: primaryFail?.raw ?? undefined,
        };
    }
    /** Queries real https://zcode.z.ai/api/v1/zcode-plan/billing/balance + optional coding-plan monitor quota enrichment */
    async fetchBalance(account, opts) {
        const jwt = String(account.credentials.jwt || '').trim();
        const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
        const now = Date.now();
        let billingResult = null;
        let billingHasActiveData = false;
        let billingError;
        if (jwt) {
            const balRes = await this.fetchBillingBalanceRaw(account);
            if (balRes.ok) {
                const balances = balRes.balances;
                const activePlans = balRes.plans.filter((p) => isOwnedPlanActiveOrPending(p, now));
                const packages = balances.map((b) => {
                    const total = Number(b.total_units ?? 0);
                    const used = Number(b.used_units ?? 0);
                    const remain = Number(b.available_units ?? b.remaining_units ?? Math.max(0, total - used));
                    return {
                        id: String(b.bucket_id ?? b.plan_id ?? ''),
                        name: String(b.show_name || b.plan_id || 'ZCode 额度包'),
                        total,
                        remain,
                        used,
                        unit: String(b.unit_type || 'tokens'),
                        expiresAt: parseTimestamp(b.expires_at ?? b.period_end),
                    };
                });
                // Surface active/pending plans even before their first balance bucket activates (matches ZCode 3.18.2 TUe)
                if (packages.length === 0 && activePlans.length > 0) {
                    const serverTimeMs = balRes.serverTime ?? now;
                    for (const p of activePlans) {
                        const ents = Array.isArray(p.entitlements) ? p.entitlements : [];
                        const effectiveMsList = ents
                            .map((e) => parseTimestamp(e.effective_at))
                            .filter((t) => t !== null);
                        const isPending = effectiveMsList.length > 0 && effectiveMsList.every((t) => t > serverTimeMs);
                        const effLabel = isPending
                            ? ` (待生效: ${new Date(Math.min(...effectiveMsList)).toLocaleString('zh-CN', { hour12: false })})`
                            : ` (${String(p.status || 'active')})`;
                        packages.push({
                            id: String(p.user_plan_id ?? p.plan_id ?? 'plan'),
                            name: `${String(p.name || p.plan_id || 'Start Plan')}${effLabel}`,
                            total: 0,
                            remain: 0,
                            used: 0,
                            unit: 'tokens',
                            expiresAt: parseTimestamp(p.ends_at),
                        });
                    }
                }
                const remain = packages.reduce((s, p) => s + p.remain, 0);
                const total = packages.reduce((s, p) => s + p.total, 0);
                const used = packages.reduce((s, p) => s + p.used, 0);
                const expiring = packages
                    .filter((p) => p.expiresAt && p.expiresAt > now)
                    .sort((a, b) => a.expiresAt - b.expiresAt);
                const planNames = activePlans
                    .map((p) => String(p.name || p.plan_id || 'Start Plan'))
                    .filter(Boolean);
                const hasMaterializedBalances = balances.length > 0;
                const zcodePlan = String(account.credentials.zcodePlan || account.credentials.zcode_plan || '').trim();
                const keepRoutableWithoutBucket = !hasMaterializedBalances && activePlans.length > 0;
                billingHasActiveData = hasMaterializedBalances || activePlans.length > 0;
                billingResult = {
                    success: true,
                    message: billingHasActiveData
                        ? hasMaterializedBalances
                            ? `ZCode 剩余额度 ${remain.toLocaleString()} / ${total.toLocaleString()}（${balances.length} 个额度桶${planNames.length ? ` · ${planNames.join('、')}` : ''}）`
                            : `已拥有 ${activePlans.length} 个 ZCode 套餐（${planNames.join('、')}），额度桶待生效或未消耗`
                        : balRes.plans.length > 0
                            ? `已查得 ${balRes.plans.length} 个历史/已过期套餐，当前账号暂无生效中的 ZCode 免费体验套餐`
                            : '已查询：当前账号暂无生效中的 ZCode 免费体验套餐，也未开通付费 Coding Plan',
                    rewardSummary: billingHasActiveData
                        ? hasMaterializedBalances
                            ? `剩余 ${remain.toLocaleString()}`
                            : `${activePlans.length} 个套餐`
                        : zcodePlan === 'start-plan'
                            ? 'Start Plan'
                            : '暂无生效套餐',
                    quotaUpdate: {
                        remain: hasMaterializedBalances ? remain : keepRoutableWithoutBucket ? null : 0,
                        remainKnown: hasMaterializedBalances ? true : !keepRoutableWithoutBucket,
                        total: hasMaterializedBalances ? total : keepRoutableWithoutBucket ? null : 0,
                        used: hasMaterializedBalances ? used : keepRoutableWithoutBucket ? null : 0,
                        planName: planNames[0] || (billingHasActiveData ? 'Start Plan' : zcodePlan === 'start-plan' ? 'Start Plan (按量/每日)' : '无生效套餐'),
                        nearestExpiryAt: expiring[0]?.expiresAt ?? null,
                        expiringRemain: expiring[0]?.remain ?? 0,
                        packages,
                        remainCredits: hasMaterializedBalances ? remain : keepRoutableWithoutBucket ? null : 0,
                        updatedAt: now,
                    },
                    data: balRes.data,
                };
                if (billingHasActiveData || !apiKey || opts?.skipCodingPlanMonitor) {
                    return billingResult;
                }
            }
            else {
                billingError = balRes.error;
                if (balRes.authFailed && !apiKey) {
                    return { success: false, message: balRes.error || 'JWT 登录态已失效，请重新登录' };
                }
            }
        }
        // Optional enrichment / fallback: paid coding-plan monitor quota endpoint
        if (!apiKey) {
            if (billingResult)
                return billingResult;
            return { success: false, message: billingError || '账号缺少 JWT 与 API Key，无法查询额度' };
        }
        const appVer = await this.resolveAppVersion(account);
        const monitorUrl = `${this.bases.monitorBase}/api/monitor/usage/quota/limit`;
        const monitorBaseHeaders = {
            Accept: 'application/json',
            'User-Agent': `ZCode/${appVer}`,
            'HTTP-Referer': 'https://zcode.z.ai',
        };
        let monRes = await this.transport.requestJson(account, {
            method: 'GET',
            url: monitorUrl,
            headers: { ...monitorBaseHeaders, Authorization: `Bearer ${apiKey}` },
            timeoutMs: 15_000,
        });
        if (monRes.status === 401 || monRes.status === 403) {
            monRes = await this.transport.requestJson(account, {
                method: 'GET',
                url: monitorUrl,
                headers: { ...monitorBaseHeaders, Authorization: apiKey },
                timeoutMs: 15_000,
            });
        }
        const monitorFailed = monRes.status < 200 ||
            monRes.status >= 300 ||
            monRes.data?.success === false ||
            (monRes.data?.code !== undefined && Number(monRes.data.code) !== 0 && Number(monRes.data.code) !== 200);
        if (monitorFailed) {
            // NEVER let paid coding-plan absence override an already successful billing/balance query!
            if (billingResult) {
                return billingResult;
            }
            const msg = String(monRes.data?.msg || monRes.data?.message || monRes.rawText.slice(0, 120));
            if (msg.includes('不存在coding plan') || msg.toLowerCase().includes('no coding plan')) {
                return {
                    success: false,
                    message: billingError
                        ? `未开通付费 Coding Plan，且 Start Plan 查询失败：${billingError}`
                        : '当前账号未开通付费 Coding Plan（且缺少 JWT，无法查询 Start Plan 免费额度）',
                };
            }
            return {
                success: false,
                message: `额度查询失败 (HTTP ${monRes.status}${monRes.data?.code !== undefined ? `, code=${monRes.data.code}` : ''}): ${msg}`,
            };
        }
        const d = monRes.data?.data ?? {};
        const limits = Array.isArray(d.limits) ? d.limits : [];
        const packages = limits.map((l, i) => {
            const hasExplicitNums = l.usage != null || l.remaining != null || l.currentValue != null;
            const total = hasExplicitNums ? Number(l.usage ?? 100) : 100;
            let remain;
            let used;
            if (!hasExplicitNums && l.percentage != null && Number.isFinite(Number(l.percentage))) {
                const pct = Math.min(100, Math.max(0, Number(l.percentage)));
                used = Math.round(pct * 100) / 100;
                remain = Math.max(0, Math.round((100 - pct) * 100) / 100);
            }
            else {
                remain = Number(l.remaining ?? Math.max(0, total - Number(l.currentValue ?? 0)));
                used = Number(l.currentValue ?? Math.max(0, total - remain));
            }
            return {
                id: `limit-${i}`,
                name: `${String(l.type || 'LIMIT')} (unit=${l.unit ?? ''})`,
                total,
                remain,
                used,
                unit: hasExplicitNums ? '次' : '%',
                expiresAt: parseTimestamp(l.nextResetTime),
            };
        });
        const remain = packages.reduce((s, p) => s + p.remain, 0);
        const total = packages.reduce((s, p) => s + p.total, 0);
        const expiring = packages
            .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
            .sort((a, b) => a.expiresAt - b.expiresAt);
        return {
            success: true,
            message: `Coding-Plan 配额查询成功（${String(d.planName || d.level || '套餐')}，${packages.length} 项限额）`,
            rewardSummary: packages.length > 0 ? `剩余 ${remain}` : '已查询',
            quotaUpdate: {
                remain: packages.length > 0 ? remain : null,
                remainKnown: packages.length > 0,
                total: packages.length > 0 ? total : null,
                used: packages.length > 0 ? Math.max(0, total - remain) : null,
                planName: String(d.planName || d.level || ''),
                nearestExpiryAt: expiring[0]?.expiresAt ?? null,
                expiringRemain: expiring[0]?.remain ?? 0,
                packages,
                remainCredits: packages.length > 0 ? remain : null,
                updatedAt: now,
            },
            data: d,
        };
    }
    /**
     * Syncs dynamic endpoint mapping (/api/v1/agent/configs) and remote builtin models
     * (/api/v1/client/configs + optional CDN builtin_provider_config_json).
     */
    async syncAgentConfigs(account) {
        const appVer = await this.resolveAppVersion(account);
        const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
        const headers = {
            ...buildZCodeIdentityHeaders(),
            'User-Agent': `ZCode/${appVer}`,
            'X-ZCode-App-Version': appVer,
            Accept: 'application/json',
        };
        if (apiKey)
            headers['x-api-key'] = apiKey;
        let mappingCount = 0;
        const rawModels = [];
        // 1. /api/v1/agent/configs -> proxyEndpoint.mapping
        try {
            const agentUrl = `${this.bases.oauthBase}/agent/configs?app_version=${encodeURIComponent(appVer)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
            const res = await this.transport.requestJson(account, {
                method: 'GET',
                url: this.mapUrl(agentUrl),
                headers,
                timeoutMs: 10_000,
            });
            if (res.status >= 200 && res.status < 300) {
                const d = res.data?.data ?? {};
                const rawMappings = Array.isArray(d?.proxyEndpoint?.mapping) ? d.proxyEndpoint.mapping : [];
                mappingCount = updateZCodeEndpointMapping(this.region, rawMappings);
                if (Array.isArray(d?.builtinModels)) {
                    rawModels.push(...d.builtinModels);
                }
            }
        }
        catch {
            // Continue to client/configs
        }
        // 2. /api/v1/client/configs -> builtinModels + providers + CDN builtin_provider_config_json
        const clientCfg = await this.fetchClientConfigsRaw(account, appVer);
        if (!clientCfg.ok && rawModels.length === 0) {
            throw new Error(`同步 ZCode client/configs 失败 (HTTP ${clientCfg.status})`);
        }
        if (Array.isArray(clientCfg.data?.builtinModels)) {
            rawModels.push(...clientCfg.data.builtinModels);
        }
        const expectedProviderId = this.region === 'intl' ? 'z-ai' : 'bigmodel';
        if (Array.isArray(clientCfg.data?.providers)) {
            for (const prov of clientCfg.data.providers) {
                if (String(prov?.id || '').toLowerCase() === expectedProviderId && Array.isArray(prov.models)) {
                    rawModels.push(...prov.models);
                }
            }
        }
        // 3. Fetch CDN builtin_provider_config_json for ZCode 4.0+ providerRules, templateRules & modelConfigRules
        let cdnModelRules = [];
        const cdnModelIds = new Set();
        const cdnUrl = String(clientCfg.data?.configs?.builtin_provider_config_json || '').trim();
        if (cdnUrl.startsWith('https://')) {
            try {
                const cdnRes = await this.transport.requestJson(account, {
                    method: 'GET',
                    url: cdnUrl,
                    headers: { Accept: 'application/json', 'User-Agent': `ZCode/${appVer}` },
                    timeoutMs: 10_000,
                });
                if (cdnRes.status >= 200 && cdnRes.status < 300) {
                    const cfg = cdnRes.data?.config || cdnRes.data || {};
                    const pcr = cfg.providerConfigRules || {};
                    const targetAccountGroup = this.region === 'intl' ? 'zai-family' : 'bigmodel-family';
                    const targetAccountPrefix = this.region === 'intl' ? 'account:zai-' : 'account:bigmodel-';
                    for (const rule of (Array.isArray(pcr.providerRules) ? pcr.providerRules : [])) {
                        const pid = String(rule?.providerId || '');
                        const grp = String(rule?.config?.group || '');
                        if (pid.startsWith(targetAccountPrefix) || grp === targetAccountGroup) {
                            for (const id of (rule?.config?.builtinModelIds || [])) {
                                if (String(id || '').trim())
                                    cdnModelIds.add(String(id).trim());
                            }
                        }
                    }
                    const targetTemplate = this.bases.providerModelId;
                    for (const rule of (Array.isArray(pcr.templateRules) ? pcr.templateRules : [])) {
                        if (String(rule?.templateId || '') === targetTemplate) {
                            for (const id of (rule?.config?.builtinModelIds || [])) {
                                if (String(id || '').trim())
                                    cdnModelIds.add(String(id).trim());
                            }
                        }
                    }
                    if (Array.isArray(cfg.modelConfigRules?.modelRules)) {
                        cdnModelRules = cfg.modelConfigRules.modelRules;
                    }
                }
            }
            catch {
                // Best-effort CDN merge
            }
        }
        const evaluateCdnModelRuleCaps = (modelName) => {
            const props = {
                contextWindow: undefined,
                maxOutputTokens: undefined,
                vision: undefined,
                tools: undefined,
                reasoningEfforts: undefined,
            };
            const fullName = `${this.bases.providerModelId}/${modelName}`;
            for (const rule of cdnModelRules) {
                const pat = String(rule?.modelMatch || '').trim();
                if (!pat)
                    continue;
                try {
                    const re = new RegExp(`^(?:${pat})$`, 'i');
                    if (!re.test(modelName) && !re.test(fullName))
                        continue;
                }
                catch {
                    continue;
                }
                const c = rule?.config;
                if (!c || typeof c !== 'object')
                    continue;
                if (typeof c.properties?.contextWindow === 'number')
                    props.contextWindow = c.properties.contextWindow;
                if (typeof c.properties?.inputFormat?.supportsImage === 'boolean')
                    props.vision = c.properties.inputFormat.supportsImage;
                if (typeof c.properties?.supportsToolCall === 'boolean')
                    props.tools = c.properties.supportsToolCall;
                if (typeof c.optionSpecs?.maxOutputTokens?.max === 'number')
                    props.maxOutputTokens = c.optionSpecs.maxOutputTokens.max;
                if (Array.isArray(c.optionSpecs?.reasoningLevel?.values) && c.optionSpecs.reasoningLevel.values.length > 0) {
                    props.reasoningEfforts = c.optionSpecs.reasoningLevel.values.map(String);
                }
            }
            return props;
        };
        const byKey = new Map();
        const mergeModelEntry = (m) => {
            const rawId = String(m.id || m.model || m.modelId || '').trim();
            if (!rawId)
                return;
            const normalizedId = rawId.toLowerCase();
            const ruleProps = evaluateCdnModelRuleCaps(rawId);
            const existing = byKey.get(normalizedId);
            const rawCredits = m.credits ?? m.multiplier ?? m.rate ?? m.costRatio;
            const credits = typeof rawCredits === 'string' && rawCredits.trim()
                ? rawCredits.trim()
                : typeof rawCredits === 'number' && Number.isFinite(rawCredits)
                    ? `x${rawCredits}`
                    : existing?.capabilities?.credits;
            const maxInputTokens = ruleProps.contextWindow ||
                Number(m.contextWindow ?? m.maxInputTokens ?? m.max_input_tokens ?? 0) ||
                existing?.capabilities?.maxInputTokens ||
                undefined;
            const maxOutputTokens = ruleProps.maxOutputTokens ||
                Number(m.maxOutputTokens ?? m.maxCompletionTokens ?? m.maxTokens ?? m.max_output_tokens ?? 0) ||
                existing?.capabilities?.maxOutputTokens ||
                undefined;
            const rawEfforts = parseReasoningLevels(m.reasoning);
            const reasoningEfforts = ruleProps.reasoningEfforts?.length
                ? ruleProps.reasoningEfforts
                : rawEfforts?.length
                    ? rawEfforts
                    : existing?.capabilities?.reasoningEfforts;
            const defaultEffort = (typeof m.reasoning?.defaultLevel === 'string' ? m.reasoning.defaultLevel : undefined) ||
                (typeof m.reasoning?.defaultEffort === 'string' ? m.reasoning.defaultEffort : undefined) ||
                (reasoningEfforts?.includes('max') ? 'max' : reasoningEfforts?.[reasoningEfforts.length - 1]) ||
                existing?.capabilities?.defaultEffort;
            const vision = ruleProps.vision !== undefined
                ? ruleProps.vision
                : m.capabilities?.vision !== undefined
                    ? Boolean(m.capabilities.vision)
                    : Boolean(existing?.capabilities?.vision);
            const canDisableThinking = Array.isArray(reasoningEfforts) && reasoningEfforts.length > 0
                ? reasoningEfforts.some((e) => ['disabled', 'none', 'off'].includes(String(e).toLowerCase()))
                : undefined;
            const reasoning = Boolean((Array.isArray(reasoningEfforts) && reasoningEfforts.length > 0) ||
                m.capabilities?.reasoning ||
                existing?.capabilities?.reasoning);
            const tools = ruleProps.tools !== undefined
                ? ruleProps.tools
                : m.capabilities?.tools !== false;
            const aliases = Array.from(new Set([...(existing?.aliases || []), ...(rawId !== normalizedId ? [rawId] : [])]));
            byKey.set(normalizedId, {
                modelId: normalizedId,
                upstreamId: normalizedId,
                displayName: String(existing?.displayName || m.name || m.displayName || rawId),
                aliases,
                capabilities: {
                    chat: true,
                    vision,
                    reasoning,
                    tools,
                    ...(canDisableThinking !== undefined ? { canDisableThinking } : {}),
                    ...(maxInputTokens ? { maxInputTokens } : {}),
                    ...(maxOutputTokens ? { maxOutputTokens } : {}),
                    ...(credits ? { credits } : {}),
                    ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
                    ...(defaultEffort ? { defaultEffort } : {}),
                    syncedAt: Date.now(),
                },
            });
        };
        for (const m of rawModels)
            mergeModelEntry(m);
        for (const id of cdnModelIds)
            mergeModelEntry({ modelId: id, name: id });
        return { mappingCount, models: Array.from(byKey.values()) };
    }
}
