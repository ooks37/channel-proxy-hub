import crypto from 'node:crypto';

export const BOHRIUM_GATEWAY_BASE = 'https://open.bohrium.com/openapi/model-gateway/v1';
export const BOHRIUM_PORTAL_BASE = 'https://token.bohrium.com';
export const BOHRIUM_PLATFORM_BASE = 'https://platform-gateway.dp.tech';
export const BOHRIUM_CLUB_BASE = 'https://club.bohrium.com';
export const BOHRIUM_SB_CLOUD_BASE = 'https://sb-cloud.dp.tech';
export const BOHRIUM_WEBSITE_BASE = 'https://www.bohrium.com';
export const BOHRIUM_PAPER_API_BASE = 'https://security.aisi.ac.cn';
export const BOHRIUM_PLATFORM_LOGIN_URL = 'https://platform.bohrium.com/login';

export const BOHRIUM_DESKTOP_LOGIN_URL = `${BOHRIUM_PLATFORM_LOGIN_URL}?business=Bohrium&channel=scix-desktop&parent_origin=http://tauri.localhost&redirect=${encodeURIComponent(`${BOHRIUM_WEBSITE_BASE}/`)}&client_capabilities=edu_org_login,carsi_login`;
export const BOHRIUM_INTL_LOGIN_URL = `${BOHRIUM_PLATFORM_LOGIN_URL}?business=Bohrium&channel=scix-desktop&lang=en-us&parent_origin=http://tauri.localhost&redirect=${encodeURIComponent(`${BOHRIUM_WEBSITE_BASE}/`)}&client_capabilities=edu_org_login,carsi_login`;

export const BOHRIUM_INVITE_ACTIVITY_ID = 2;
export const BOHRIUM_INVITE_PATH = '/bohrscience/invite';
export const BOHRIUM_NOVICE_SCENE = 'novice_task_membership';
export const BOHRIUM_ACADEMIC_WRITING_PHOTONS = 20000;

const NOVICE_PRO_TEAM_ID = 'AgK4D5B8Fdju';
const NOVICE_PRO_MODEL_OPTION = 'sigma/dspro-high';
const NOVICE_ASK_TEXT = '用一句话解释什么是质谱分析';
const NOVICE_PARAMS = Buffer.from(JSON.stringify({ loginSource: 'phone_code', utmSource: '' })).toString('base64');

const ALREADY_RECEIVED_RE = /已经领取|已领取|已发放|重复领取|already[ _-]?(?:received|claimed|granted)/i;
const INELIGIBLE_RE = /无资格|不符合|不可领取|not[ _-]?(?:eligible|claimable)|ineligible/i;
const ACTIVE_WORKFLOW_RE = /already has an active workflow ([0-9a-f-]{8,})/i;
const WORKFLOW_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'stopped', 'expired']);

export const BOHRIUM_DAILY_TASK_LABELS = Object.freeze({
    bohrium_science_space_web: 'Web 端对话',
    bohrium_science_space_client: '客户端',
    bohrium_literature_reading: '文献阅读',
    bohrium_academic_writing: '学术写作',
    bohrium_science_space_app: 'App 端',
});

export function sanitizeBohriumText(text, max = 300) {
    const cleaned = String(text ?? '')
        .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[token]')
        .replace(/cpa_[A-Za-z0-9_-]{8,}/g, '[key]')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function numOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

export function decodeBohriumJwt(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length < 2) return null;
    try {
        const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
        if (!payload || typeof payload !== 'object') return null;
        const identity = payload.identity && typeof payload.identity === 'object' ? payload.identity : payload;
        const exp = numOrNull(payload.exp);
        const iat = numOrNull(payload.iat);
        const userId = numOrNull(identity.userId ?? identity.user_id ?? payload.userId ?? payload.user_id);
        const orgId = numOrNull(identity.orgId ?? identity.org_id ?? payload.orgId ?? payload.org_id);
        return {
            payload,
            userId,
            orgId,
            expMs: exp !== null && exp > 0 ? (exp < 1e11 ? exp * 1000 : exp) : null,
            iatMs: iat !== null && iat > 0 ? (iat < 1e11 ? iat * 1000 : iat) : null,
        };
    } catch {
        return null;
    }
}

export function failureTextOf(payload, fallbackText = '') {
    for (const candidate of [
        payload?.error?.message,
        payload?.error?.msg,
        payload?.message,
        payload?.msg,
        payload?.error,
        payload?.error_description,
    ]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return sanitizeBohriumText(candidate, 240);
        }
    }
    return sanitizeBohriumText(fallbackText, 240);
}

export function failureCodeOf(payload) {
    for (const v of [payload?.error?.code, payload?.code, payload?.error?.type]) {
        if (v !== undefined && v !== null && v !== '') return String(v).trim();
    }
    return '';
}

export function isBusinessOk(res) {
    if (!res || res.status < 200 || res.status >= 300) return false;
    const payload = res.data;
    if (!payload || typeof payload !== 'object') return false;
    if (payload.code !== undefined && Number(payload.code) !== 0) return false;
    return true;
}

export function buildPlatformHeaders(token, extra = {}) {
    return {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'X-Bohrium-Platform': 'web',
        ...extra,
    };
}

export function buildBrowserHeaders(token, extra = {}) {
    return {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'x-bohrium-platform': 'web',
        'x-bohrium-params': NOVICE_PARAMS,
        'content-language': 'zh-cn',
        Cookie: `brmToken=${token}`,
        Origin: BOHRIUM_WEBSITE_BASE,
        Referer: `${BOHRIUM_WEBSITE_BASE}/`,
        ...extra,
    };
}

export function buildPortalHeaders(token, extra = {}) {
    return {
        'X-Bohrium-Token': token,
        Accept: 'application/json',
        ...extra,
    };
}

export function buildClubHeaders(token, extra = {}) {
    return {
        Accept: 'application/json',
        Cookie: `brmToken=${token}`,
        Origin: BOHRIUM_CLUB_BASE,
        Referer: `${BOHRIUM_CLUB_BASE}/`,
        'x-plaza-daily-task-gateway': 'production',
        ...extra,
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDateMs(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e11 ? raw * 1000 : raw;
    }
    const s = String(raw).trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n > 0 ? (n < 1e11 ? n * 1000 : n) : null;
    }
    const normalized = s.replace(/\./g, '-').replace(' ', 'T');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms) && ms > 0) return ms;
    const ms2 = Date.parse(s.replace(/\./g, '-'));
    return Number.isFinite(ms2) && ms2 > 0 ? ms2 : null;
}

export async function resolveBohriumIdentity(doReq, token, creds = {}) {
    const existingUid = numOrNull(creds.uid ?? creds.userId);
    const existingOrg = numOrNull(creds.orgId);
    if (existingUid !== null && existingOrg !== null) {
        return { userId: existingUid, orgId: existingOrg };
    }
    try {
        const res = await doReq({
            method: 'GET',
            url: `${BOHRIUM_PORTAL_BASE}/portal-api/overview`,
            headers: buildPortalHeaders(token),
            timeoutMs: 12_000,
        });
        if (isBusinessOk(res)) {
            const d = res.data?.data ?? res.data;
            const userId = numOrNull(d?.user_id ?? d?.userId);
            const orgId = numOrNull(d?.org_id ?? d?.orgId);
            if (userId !== null && orgId !== null) return { userId, orgId };
        }
    } catch {
        // fall through to JWT decode
    }
    const decoded = decodeBohriumJwt(token);
    if (decoded && decoded.userId !== null && decoded.orgId !== null) {
        return { userId: decoded.userId, orgId: decoded.orgId };
    }
    throw new Error('无法读取 Bohrium 账号的 userId / orgId，请检查 brmToken 是否有效');
}

export async function sendBohriumQueryEvent(doReq, { token, identity, taskKey = 'bohrium_science_space_web' }) {
    const queryId = crypto.randomUUID();
    const body = {
        userId: identity.userId,
        orgId: identity.orgId,
        queryId,
        queryTime: Math.floor(Date.now() / 1000),
        eventKey: `${identity.userId}:${identity.orgId}:${queryId}`,
        task_key: taskKey,
    };
    try {
        const res = await doReq({
            method: 'POST',
            url: `${BOHRIUM_SB_CLOUD_BASE}/api/v1/query-events`,
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Origin: BOHRIUM_WEBSITE_BASE,
                Accept: 'application/json',
            },
            body,
            timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300 && res.data?.ok === true) {
            return { ok: true, queryId };
        }
        const detail = failureTextOf(res.data, res.rawText);
        return { ok: false, reason: `query-events HTTP ${res.status}${detail ? ` ${detail}` : ''}` };
    } catch (err) {
        return { ok: false, reason: sanitizeBohriumText(`query-events ${err?.message || err}`, 140) };
    }
}

async function runClientTaskFallbackTurn(doReq, token) {
    try {
        const res = await doReq({
            method: 'POST',
            url: `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions`,
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                'X-SciX-Runtime': 'client',
            },
            body: {
                model: 'dsflash-high',
                messages: [{ role: 'user', content: '你好，请用一句话介绍你自己。' }],
                max_tokens: 16,
                stream: true,
                queryTaskKey: 'bohrium_science_space_client',
            },
            timeoutMs: 25_000,
        });
        if (res.status >= 200 && res.status < 300) return { ok: true };
        return { ok: false, reason: `客户端通道 HTTP ${res.status}` };
    } catch (err) {
        return { ok: false, reason: sanitizeBohriumText(`客户端通道 ${err?.message || err}`, 120) };
    }
}

export async function fetchBohriumDailyTasks(doReq, token) {
    const res = await doReq({
        method: 'GET',
        url: `${BOHRIUM_CLUB_BASE}/api/plaza/tasks`,
        headers: buildClubHeaders(token),
        timeoutMs: 15_000,
    });
    if (!isBusinessOk(res)) {
        const err = new Error(`每日任务读取失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const data = res.data?.data ?? res.data;
    const list = Array.isArray(data?.list) ? data.list : [];
    return { taskDate: String(data?.taskDate ?? ''), list };
}

export async function completeBohriumDailyTasks(doReq, token, creds = {}, { wait = sleep } = {}) {
    const before = await fetchBohriumDailyTasks(doReq, token);
    const statusOf = (t) => {
        const n = numOrNull(t?.status);
        return n;
    };
    const labelOf = (t) => {
        const k = String(t?.taskKey ?? '');
        return BOHRIUM_DAILY_TASK_LABELS[k] || String(t?.titleZh ?? '').trim() || k;
    };

    if (before.list.length > 0 && before.list.every((t) => statusOf(t) === 1)) {
        return {
            ok: true,
            alreadyClaimed: true,
            claimed: false,
            claimedPhotons: 0,
            doneCount: before.list.length,
            totalCount: before.list.length,
            message: `今日 5 项每日任务已全部完成 (${before.list.length}/${before.list.length})`,
            tasks: before.list,
        };
    }

    const claimableList = before.list.filter((t) => statusOf(t) === -1);
    const claimablePhotons = claimableList.reduce((acc, t) => acc + (numOrNull(t?.rewardAmount) || 0), 0);
    const pending = before.list.filter((t) => {
        const st = statusOf(t);
        return st === -1 || st === 0;
    });

    const postClaim = async () => {
        const res = await doReq({
            method: 'POST',
            url: `${BOHRIUM_CLUB_BASE}/api/plaza/tasks/claim`,
            headers: buildClubHeaders(token, { 'Content-Type': 'application/json' }),
            body: { publisher: 'bohrium-user-community' },
            timeoutMs: 15_000,
        });
        if (!isBusinessOk(res)) {
            const detail = failureTextOf(res.data, res.rawText);
            if (!/已领取|already/i.test(detail)) {
                const err = new Error(`每日任务领取失败 (HTTP ${res.status}): ${detail}`);
                err.httpStatus = res.status;
                throw err;
            }
        }
    };

    const outcomes = new Map();
    if (pending.length > 0) {
        const [identity] = await Promise.all([
            resolveBohriumIdentity(doReq, token, creds),
            postClaim(),
        ]);
        const entries = await Promise.all(
            pending.map(async (task) => {
                const key = String(task?.taskKey ?? '');
                let outcome = await sendBohriumQueryEvent(doReq, { token, identity, taskKey: key });
                if (!outcome.ok && key === 'bohrium_science_space_client') {
                    const fallback = await runClientTaskFallbackTurn(doReq, token);
                    if (fallback.ok) outcome = { ok: true };
                    else outcome = { ok: false, reason: `${outcome.reason}；${fallback.reason}` };
                }
                return [key, outcome];
            }),
        );
        for (const [k, v] of entries) outcomes.set(k, v);
        await wait(process.env.NODE_ENV === 'test' ? 10 : 4000);
    } else {
        await postClaim();
    }

    const after = await fetchBohriumDailyTasks(doReq, token);
    const doneCount = after.list.filter((t) => statusOf(t) === 1).length;
    const beforeDoneCount = before.list.filter((t) => statusOf(t) === 1).length;
    const newlyCompletedPhotons = after.list
        .filter((t) => {
            const prev = before.list.find((b) => b.taskKey === t.taskKey);
            return statusOf(t) === 1 && statusOf(prev) !== 1;
        })
        .reduce((acc, t) => acc + (numOrNull(t?.rewardAmount) || 0), 0);

    const parts = [claimableList.length > 0 ? `已领取 ${claimableList.length} 项今日任务` : '今日任务此前已领取'];
    for (const task of after.list) {
        const key = String(task?.taskKey ?? '');
        const st = statusOf(task);
        const label = labelOf(task);
        if (st === 1) parts.push(`${label}✓`);
        else if (st === -1) parts.push(`${label}(未领)`);
        else if (st === 2) parts.push(`${label}(待领奖)`);
        else if (outcomes.has(key)) {
            const o = outcomes.get(key);
            parts.push(`${label}(${o.ok ? '已上报待确认' : sanitizeBohriumText(o.reason, 60)})`);
        } else {
            parts.push(`${label}(待完成)`);
        }
    }
    const gained = newlyCompletedPhotons || (claimableList.length > 0 && doneCount > beforeDoneCount ? claimablePhotons : 0);
    parts.push(`平台确认完成 ${doneCount}/${after.list.length}${gained > 0 ? ` (+${gained} 光子)` : ''}`);

    return {
        ok: true,
        alreadyClaimed: claimableList.length === 0 && doneCount === beforeDoneCount,
        claimed: claimableList.length > 0 || doneCount > beforeDoneCount,
        claimedPhotons: gained,
        doneCount,
        totalCount: after.list.length,
        message: parts.join(' · '),
        tasks: after.list,
    };
}

export async function claimBohriumAcademicWritingReward(doReq, token) {
    const url = `${BOHRIUM_WEBSITE_BASE}/api/academic-writing/upgrade-reward`;
    const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        Origin: BOHRIUM_WEBSITE_BASE,
        Referer: `${BOHRIUM_WEBSITE_BASE}/academic-writing`,
    };
    const statusRes = await doReq({ method: 'GET', url, headers, timeoutMs: 15_000 });
    if (statusRes.status === 401) {
        const err = new Error('学术写作升级赠送读取失败：登录已失效 (HTTP 401)');
        err.httpStatus = 401;
        throw err;
    }
    if (statusRes.status < 200 || statusRes.status >= 300) {
        const detail = failureTextOf(statusRes.data, statusRes.rawText);
        return {
            ok: false,
            outcome: 'failed',
            amount: 0,
            message: `学术写作升级赠送暂不可用 (HTTP ${statusRes.status})${detail ? `：${detail}` : ''}`,
        };
    }
    const received = typeof statusRes.data?.received === 'boolean'
        ? statusRes.data.received
        : (typeof statusRes.data?.data?.received === 'boolean' ? statusRes.data.data.received : null);
    if (received === true) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'done',
            amount: 0,
            message: '学术写作升级赠送（20,000 光子）此前已领取',
        };
    }

    const postRes = await doReq({
        method: 'POST',
        url,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: {},
        timeoutMs: 15_000,
    });
    if (postRes.status === 401) {
        const err = new Error('学术写作升级赠送领取失败：登录已失效 (HTTP 401)');
        err.httpStatus = 401;
        throw err;
    }
    const payload = postRes.data;
    const code = failureCodeOf(payload);
    const detail = failureTextOf(payload, postRes.rawText);
    const postReceived = typeof payload?.received === 'boolean'
        ? payload.received
        : (typeof payload?.data?.received === 'boolean' ? payload.data.data.received : null);
    const newlyGranted = payload?.newlyGranted ?? payload?.data?.newlyGranted;

    if (postReceived === true || (postRes.status >= 200 && postRes.status < 300 && code === '0')) {
        if (newlyGranted === false) {
            return { ok: true, alreadyClaimed: true, outcome: 'done', amount: 0, message: '学术写作升级赠送此前已领取' };
        }
        return {
            ok: true,
            alreadyClaimed: false,
            outcome: 'received',
            amount: BOHRIUM_ACADEMIC_WRITING_PHOTONS,
            message: `已成功领取学术写作升级赠送 +${BOHRIUM_ACADEMIC_WRITING_PHOTONS} 光子`,
        };
    }
    if (code === '100001' || ALREADY_RECEIVED_RE.test(detail)) {
        return { ok: true, alreadyClaimed: true, outcome: 'done', amount: 0, message: '学术写作升级赠送已领取（幂等跳过）' };
    }
    if (postRes.status === 403 || postReceived === false || INELIGIBLE_RE.test(detail)) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'ineligible',
            amount: 0,
            message: `学术写作升级赠送暂不满足资格${detail ? `：${detail}` : ''}`,
        };
    }
    return {
        ok: false,
        outcome: 'failed',
        amount: 0,
        message: `学术写作升级赠送领取失败 (HTTP ${postRes.status})${detail ? `：${detail}` : ''}`,
    };
}

export async function claimBohriumDesktopRegisterPhotons(doReq, token) {
    const actRes = await doReq({
        method: 'GET',
        url: `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/sigma-search/api/v1/scix/membership/client-activity?channel=scix-desktop`,
        headers: buildPlatformHeaders(token),
        timeoutMs: 15_000,
    });
    if (actRes.status === 401) {
        const err = new Error('桌面端首登状态读取失败：登录已失效 (HTTP 401)');
        err.httpStatus = 401;
        throw err;
    }
    if (!isBusinessOk(actRes)) {
        return {
            ok: false,
            outcome: 'failed',
            amount: 0,
            message: `桌面端首登状态读取失败 (HTTP ${actRes.status}): ${failureTextOf(actRes.data, actRes.rawText)}`,
        };
    }
    const actData = actRes.data?.data ?? actRes.data;
    if (actData?.hasOldActivityLogin === true) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'old-activity',
            amount: 0,
            message: '本账号属于旧活动用户，暂不满足客户端首登 10,000 光子赠送资格',
        };
    }
    if (actData?.newUserBenefitFirstLogin !== true) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'ineligible',
            amount: 0,
            message: '本账号尚未通过桌面客户端渠道首登或已领过，客户端注册赠送暂不可领',
        };
    }

    const readTotal = async () => {
        try {
            const qRes = await doReq({
                method: 'GET',
                url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/benefits/quota/info`,
                headers: buildPlatformHeaders(token),
                timeoutMs: 12_000,
            });
            if (!isBusinessOk(qRes)) return null;
            return numOrNull(qRes.data?.data?.total ?? qRes.data?.total);
        } catch {
            return null;
        }
    };

    const beforeTotal = await readTotal();
    const recRes = await doReq({
        method: 'POST',
        url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/membership/receive_photon`,
        headers: buildPlatformHeaders(token, { 'Content-Type': 'application/json' }),
        body: { eventSubject: 'client_register' },
        timeoutMs: 15_000,
    });
    const code = failureCodeOf(recRes.data);
    if (recRes.status >= 200 && recRes.status < 300 && Number(recRes.data?.code) === 0) {
        const afterTotal = await readTotal();
        if (beforeTotal !== null && afterTotal !== null) {
            const delta = Math.max(0, afterTotal - beforeTotal);
            if (delta > 0) {
                return {
                    ok: true,
                    alreadyClaimed: false,
                    outcome: 'received',
                    amount: delta,
                    message: `桌面端注册赠送领取成功 +${delta} 光子`,
                };
            }
            return {
                ok: true,
                alreadyClaimed: true,
                outcome: 'done',
                amount: 0,
                message: '桌面端注册赠送平台返回成功但光子余额未增加（按已领取处理）',
            };
        }
        return {
            ok: true,
            alreadyClaimed: false,
            outcome: 'received',
            amount: 10000,
            message: '桌面端注册赠送请求已受理（预计 +10,000 光子）',
        };
    }
    if (code === '100001' || ALREADY_RECEIVED_RE.test(failureTextOf(recRes.data, recRes.rawText))) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'done',
            amount: 0,
            message: '桌面端注册赠送已领取或不可重复领（code 100001）',
        };
    }
    return {
        ok: false,
        outcome: 'failed',
        amount: 0,
        message: `桌面端注册赠送领取失败 (HTTP ${recRes.status}): ${failureTextOf(recRes.data, recRes.rawText)}`,
    };
}

export async function listBohriumNoviceTasks(doReq, token, scene = BOHRIUM_NOVICE_SCENE) {
    const query = scene ? `?scene=${encodeURIComponent(scene)}` : '';
    const res = await doReq({
        method: 'GET',
        url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/novice_task/list${query}`,
        headers: buildPlatformHeaders(token),
        timeoutMs: 15_000,
    });
    if (!isBusinessOk(res)) {
        const err = new Error(`新手任务读取失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const data = res.data?.data ?? res.data;
    return {
        tasks: Array.isArray(data?.tasks) ? data.tasks : [],
        stages: Array.isArray(data?.stageStatus) ? data.stageStatus : [],
        taskDays: numOrNull(data?.taskDays) || 0,
    };
}

async function reportNoviceTaskAction(doReq, token, action, scene = BOHRIUM_NOVICE_SCENE) {
    const body = scene ? { action, scene } : { action };
    const res = await doReq({
        method: 'POST',
        url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/novice_task/done`,
        headers: buildBrowserHeaders(token, { 'Content-Type': 'application/json' }),
        body,
        timeoutMs: 15_000,
    });
    if (!isBusinessOk(res)) {
        const err = new Error(`新手任务动作上报失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const data = res.data?.data ?? res.data;
    const inner = data?.data && typeof data.data === 'object' ? data.data : data;
    return {
        completed: inner?.taskCompleted === true,
        stageReward: inner?.stageReward ?? null,
        currentStage: inner?.currentStage ?? null,
    };
}

async function siteJson(doReq, token, path, { method = 'GET', body } = {}, fallback = '接口失败') {
    const res = await doReq({
        method,
        url: `${BOHRIUM_WEBSITE_BASE}${path}`,
        headers: buildBrowserHeaders(token, body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        body,
        timeoutMs: 15_000,
    });
    if (!isBusinessOk(res)) {
        throw new Error(`${fallback}: ${failureTextOf(res.data, res.rawText) || `HTTP ${res.status}`}`);
    }
    return res.data?.data ?? res.data;
}

async function sbJson(doReq, token, path, { method = 'GET', body } = {}, fallback = 'Cloud Brain 接口失败') {
    const res = await doReq({
        method,
        url: `${BOHRIUM_SB_CLOUD_BASE}${path}`,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body,
        timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300 || res.data?.error) {
        throw new Error(`${fallback}: ${failureTextOf(res.data, res.rawText) || `HTTP ${res.status}`}`);
    }
    return res.data;
}

async function waitForWorkflow(doReq, token, workflowId, { wait = sleep, timeoutMs = 45_000, intervalMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const payload = await sbJson(doReq, token, `/api/v1/workflows/${encodeURIComponent(workflowId)}/status`, {}, '工作流状态读取失败');
        const status = String(payload?.status ?? '');
        if (WORKFLOW_TERMINAL.has(status)) return status;
        await wait(intervalMs);
    }
    return 'timeout';
}

async function askNoviceProModel(doReq, token, { sessionId = '', text = NOVICE_ASK_TEXT, wait = sleep } = {}) {
    const send = async () => {
        const body = {
            text,
            clientTimeZone: 'Asia/Shanghai',
            distributionAppId: 'web',
            queryId: crypto.randomUUID(),
            invocationRequestId: crypto.randomUUID(),
            target: { kind: 'team', teamId: NOVICE_PRO_TEAM_ID },
            modelSelectionOptionId: NOVICE_PRO_MODEL_OPTION,
            reasoningEffort: 'high',
        };
        if (sessionId) body.sessionId = sessionId;
        const payload = await sbJson(doReq, token, '/api/v1/chat?historyCapabilities=sessionForkHistoryV1', { method: 'POST', body }, '专业版提问失败');
        return {
            sessionId: String(payload?.sessionId ?? sessionId ?? ''),
            workflowId: String(payload?.workflowId ?? ''),
        };
    };
    try {
        return await send();
    } catch (err) {
        const m = ACTIVE_WORKFLOW_RE.exec(String(err?.message || ''));
        if (!m) throw err;
        await waitForWorkflow(doReq, token, m[1], { wait });
        return send();
    }
}

async function fallbackNoviceTask(doReq, token, taskKey, state, { wait = sleep } = {}) {
    if (taskKey === 'interest_tag_selection') {
        const cur = await siteJson(doReq, token, '/bohrapi/v1/paper/user_tags_v3', {}, '兴趣标签读取失败');
        if (cur?.hasSelection) return { changed: false, message: '已有兴趣标签' };
        const tax = await siteJson(doReq, token, '/bohrapi/v1/paper/interest_tags_v2', {}, '兴趣标签目录读取失败');
        const ids = [];
        for (const group of Array.isArray(tax?.list) ? tax.list : []) {
            for (const child of Array.isArray(group?.children) ? group.children : []) {
                if (child?.selectable === true && ids.length < 3) ids.push(child.id);
            }
        }
        if (ids.length === 0) return { skipped: '兴趣标签目录为空' };
        await siteJson(doReq, token, '/bohrapi/v1/paper/save_tag_v2', { method: 'POST', body: { interestIds: ids, customNames: [] } }, '兴趣标签保存失败');
        return { changed: true, message: `已保存兴趣标签 ${ids.join(',')}` };
    }
    if (taskKey === 'collect_paper' || taskKey === 'open_paper_detail') {
        const info = await siteJson(doReq, token, '/bohrapi/v1/account/user/info', {}, '账号信息读取失败');
        const userId = String(info?.userId ?? info?.user_id ?? '');
        const rec = await siteJson(doReq, token, '/bohrapi/v1/paper/homepage/recommend', {
            method: 'POST',
            body: { random: 0, page: 1, pageSize: 20, ...(userId ? { userId } : {}) },
        }, '推荐论文读取失败');
        const papers = (Array.isArray(rec?.papers) ? rec.papers : Array.isArray(rec?.list) ? rec.list : [])
            .map((p) => ({ paperId: String(p?.paperId ?? ''), publicationId: Number(p?.publicationId ?? 0), paperType: Number(p?.paperType ?? 0) || 0 }))
            .filter((p) => p.paperId && p.publicationId > 0);
        if (papers.length === 0) return { skipped: '推荐论文列表为空' };
        const item = papers[0];
        if (taskKey === 'open_paper_detail') {
            await doReq({
                method: 'POST',
                url: `${BOHRIUM_PAPER_API_BASE}/paper/auth/id`,
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
                body: { paperId: item.paperId, publicationId: item.publicationId },
                timeoutMs: 12_000,
            });
            return { changed: true, message: `已浏览文献 ${item.paperId}` };
        }
        const fld = await siteJson(doReq, token, '/bohrapi/v1/literature-sage/api/v1/favorite/paper/folders', { method: 'POST', body: item }, '默认收藏夹读取失败');
        const parentIds = Array.isArray(fld?.parentIds) ? fld.parentIds.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
        await siteJson(doReq, token, '/bohrapi/v1/literature-sage/api/v1/favorite/paper/set', {
            method: 'POST',
            body: { ...item, ...(parentIds.length > 0 ? { parentIds } : {}) },
        }, '收藏论文失败');
        return { changed: true, message: `已收藏论文 ${item.paperId}` };
    }
    if (taskKey === 'gpt_pro_asking' || taskKey === 'gpt_pro_asking_v2') {
        if (state.asked) return { changed: false, message: '复用本轮专业版提问' };
        const ans = await askNoviceProModel(doReq, token, { wait });
        state.asked = true;
        state.sessionId = ans.sessionId || state.sessionId;
        return { changed: true, message: `已发起专业版提问` };
    }
    if (taskKey === 'follow_up_guide') {
        if (!state.sessionId) return { skipped: '无可用追问会话' };
        await askNoviceProModel(doReq, token, { sessionId: state.sessionId, text: '请再补充一句关键结论', wait });
        return { changed: true, message: '已发起追问' };
    }
    if (taskKey === 'share_conversation') {
        if (!state.sessionId) return { skipped: '无可用分享会话' };
        const q = `?source=cloud&sessionId=${encodeURIComponent(state.sessionId)}&surface=web`;
        const active = await sbJson(doReq, token, `/api/v1/share-snapshots/active${q}`, {}, '查询分享失败');
        if (active?.share?.token) return { changed: false, message: '分享已存在' };
        const hist = await sbJson(doReq, token, `/api/v1/sessions/${encodeURIComponent(state.sessionId)}/workflows?limit=20&includeTitle=false`, {}, '读取会话失败');
        const workflowIds = Array.isArray(hist?.workflows) ? hist.workflows.map((w) => w.id) : [];
        if (workflowIds.length === 0) return { skipped: '会话暂无可分享内容' };
        const requestId = crypto.randomUUID();
        await sbJson(doReq, token, `/api/v1/share-snapshots/prepare${q}`, {
            method: 'POST',
            body: { revision: active?.revision, requestId, requestedAt: Date.now(), workflowIds, documents: [] },
        }, '准备分享失败');
        await sbJson(doReq, token, `/api/v1/share-snapshots/complete${q}`, {
            method: 'POST',
            body: { requestId, resources: [] },
        }, '完成分享失败');
        return { changed: true, message: '已创建对话分享' };
    }
    return { skipped: '无自动回退接口' };
}

export async function completeBohriumNoviceTasks(doReq, token, { wait = sleep } = {}) {
    const before = await listBohriumNoviceTasks(doReq, token, BOHRIUM_NOVICE_SCENE);
    if (before.tasks.length === 0) {
        return {
            ok: true,
            alreadyClaimed: true,
            completed: 0,
            total: 0,
            changed: 0,
            rewards: [],
            claimedPhotons: 0,
            message: '当前账号暂无开放中的新手任务',
        };
    }

    const state = { asked: false, sessionId: '' };
    const rewards = [];
    const rows = [];
    let attempted = false;

    for (const task of before.tasks) {
        const key = String(task?.taskKey ?? '');
        const stBefore = Number(task?.taskStatus) || 0;
        const row = { taskKey: key, name: String(task?.taskNameZh ?? key), statusBefore: stBefore, statusAfter: stBefore, action: '', message: '' };
        rows.push(row);
        if (stBefore >= 2) {
            row.action = stBefore >= 3 ? 'skip' : 'done';
            row.message = stBefore >= 3 ? '奖励已领取' : '已完成';
            continue;
        }
        attempted = true;
        try {
            const rep = await reportNoviceTaskAction(doReq, token, key, BOHRIUM_NOVICE_SCENE);
            if (rep.stageReward) rewards.push(rep.stageReward);
            row.action = rep.completed ? 'action' : 'pending';
            row.message = rep.completed ? '已上报动作' : '动作上报待确认';
        } catch (err) {
            row.action = 'error';
            row.message = sanitizeBohriumText(err?.message || err, 120);
        }
    }

    if (attempted) await wait(process.env.NODE_ENV === 'test' ? 10 : 1200);
    let after = attempted ? await listBohriumNoviceTasks(doReq, token, BOHRIUM_NOVICE_SCENE) : before;
    let statusMap = new Map(after.tasks.map((t) => [String(t.taskKey ?? ''), Number(t.taskStatus) || 0]));
    let fallbackRan = false;

    for (const row of rows) {
        row.statusAfter = statusMap.get(row.taskKey) ?? row.statusBefore;
        if (row.statusBefore < 2 && row.statusAfter < 2) {
            try {
                const outcome = await fallbackNoviceTask(doReq, token, row.taskKey, state, { wait });
                fallbackRan = true;
                if (outcome.skipped) {
                    row.action = 'skip';
                    row.message = outcome.skipped;
                } else {
                    row.action = 'run';
                    row.message = outcome.message || '';
                }
            } catch (err) {
                row.action = 'error';
                row.message = sanitizeBohriumText(err?.message || err, 120);
            }
        }
    }

    if (fallbackRan) {
        after = await listBohriumNoviceTasks(doReq, token, BOHRIUM_NOVICE_SCENE);
        statusMap = new Map(after.tasks.map((t) => [String(t.taskKey ?? ''), Number(t.taskStatus) || 0]));
        for (const row of rows) {
            row.statusAfter = statusMap.get(row.taskKey) ?? row.statusAfter;
        }
    }

    const total = rows.length;
    const completed = rows.filter((r) => r.statusAfter >= 2).length;
    const changed = rows.filter((r) => r.statusAfter !== r.statusBefore).length;
    const claimedPhotons = rewards.reduce((acc, r) => acc + (r?.rewardType === 'photon' ? (numOrNull(r?.rewardValue) || 0) : 0), 0);
    const rewardDescs = [...new Set(rewards.map((r) => r?.rewardDescZh).filter(Boolean))];
    const stagesDone = after.stages.filter((s) => s?.completed === true || s?.received === true).length;

    const parts = [`新手任务 ${completed}/${total} 已完成`];
    if (after.stages.length > 0) parts.push(`会员阶段 ${stagesDone}/${after.stages.length}`);
    if (rewardDescs.length > 0) parts.push(`阶段奖励 ${rewardDescs.join(' / ')}`);
    const unfinished = rows.filter((r) => r.statusAfter < 2 && r.message).slice(0, 3).map((r) => `${r.name}(${r.message})`);
    if (unfinished.length > 0) parts.push(...unfinished);

    return {
        ok: true,
        alreadyClaimed: changed === 0 && completed >= total,
        completed,
        total,
        changed,
        rewards,
        claimedPhotons,
        message: parts.join(' · '),
        tasks: rows,
        stages: after.stages,
    };
}

function milestoneDone(m) {
    if (m?.completed === true) return true;
    const st = String(m?.rewardStatus ?? m?.inviteeRewardStatus ?? '').toLowerCase();
    return st === 'success' || st === 'credited' || st === 'issued' || st === 'reached';
}

function normalizeInvitee(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const expireAt = numOrNull(raw.expireAt);
    const expired = raw.expired === true || (expireAt !== null && expireAt * 1000 <= Date.now());
    const milestones = Array.isArray(raw.milestones)
        ? raw.milestones
            .filter((e) => e && typeof e === 'object')
            .map((e) => ({
                count: numOrNull(e.count) ?? 0,
                completed: milestoneDone(e),
                rewardNum: numOrNull(e.rewardNum ?? e.inviteeRewardNum) ?? 0,
                rewardStatus: String(e.rewardStatus ?? e.inviteeRewardStatus ?? ''),
            }))
            .sort((a, b) => a.count - b.count)
        : [];
    return {
        status: String(raw.status ?? ''),
        completedCount: Math.max(0, numOrNull(raw.completedCount) ?? 0),
        needCount: numOrNull(raw.needCount),
        expired,
        expireAt,
        remainingDays: numOrNull(raw.remainingDays),
        rewardNum: numOrNull(raw.rewardNum) ?? 0,
        milestones,
        inviterRef: String(raw.inviterRef ?? ''),
    };
}

export async function fetchBohriumInviteDetail(doReq, token) {
    const res = await doReq({
        method: 'GET',
        url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/activity/invite/detail?activityId=${BOHRIUM_INVITE_ACTIVITY_ID}`,
        headers: buildPlatformHeaders(token),
        timeoutMs: 15_000,
    });
    if (!isBusinessOk(res)) {
        const err = new Error(`邀请活动读取失败 (HTTP ${res.status}): ${failureTextOf(res.data, res.rawText)}`);
        err.httpStatus = res.status;
        throw err;
    }
    const data = res.data?.data ?? res.data;
    return {
        invitedCount: numOrNull(data?.invitedCount) ?? 0,
        maxInvites: numOrNull(data?.maxInvites) ?? 200,
        totalInviteReward: numOrNull(data?.totalInviteReward) ?? 0,
        invitee: normalizeInvitee(data?.invitee),
        tasks: Array.isArray(data?.tasks) ? data.tasks : [],
    };
}

export async function fetchBohriumInviteRef(doReq, token) {
    const [refRes, detail] = await Promise.all([
        doReq({
            method: 'GET',
            url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/activity/invite/ref?activityId=${BOHRIUM_INVITE_ACTIVITY_ID}`,
            headers: buildPlatformHeaders(token),
            timeoutMs: 15_000,
        }),
        fetchBohriumInviteDetail(doReq, token).catch(() => null),
    ]);
    if (!isBusinessOk(refRes)) {
        const err = new Error(`邀请码读取失败 (HTTP ${refRes.status}): ${failureTextOf(refRes.data, refRes.rawText)}`);
        err.httpStatus = refRes.status;
        throw err;
    }
    const refData = refRes.data?.data ?? refRes.data;
    const inviteCode = String(refData?.ref ?? '').trim();
    const shareUrl = inviteCode
        ? `${BOHRIUM_WEBSITE_BASE}${BOHRIUM_INVITE_PATH}?activityId=${BOHRIUM_INVITE_ACTIVITY_ID}&ref=${encodeURIComponent(inviteCode)}`
        : '';
    return {
        inviteCode,
        shareUrl,
        invitedCount: detail?.invitedCount ?? 0,
        maxInvites: detail?.maxInvites ?? 200,
        totalInviteReward: detail?.totalInviteReward ?? 0,
        invitee: detail?.invitee ?? null,
    };
}

export async function bindBohriumInviteRef(doReq, token, ref) {
    const cleanRef = String(ref || '').trim();
    if (!token || !cleanRef) return { ok: false, skipped: true };
    try {
        const res = await doReq({
            method: 'POST',
            url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/activity/invite/bind`,
            headers: buildPlatformHeaders(token, { 'Content-Type': 'application/json' }),
            body: { ref: cleanRef },
            timeoutMs: 12_000,
        });
        return { ok: isBusinessOk(res), status: res.status, message: failureTextOf(res.data, res.rawText) };
    } catch (err) {
        return { ok: false, message: sanitizeBohriumText(err?.message || err, 140) };
    }
}

export async function completeBohriumInviteActivity(doReq, token, creds = {}) {
    const detail = await fetchBohriumInviteDetail(doReq, token);
    const invitee = detail.invitee;
    if (!invitee || invitee.status !== 'bound') {
        const reason = !invitee || invitee.status === 'not_eligible' || !invitee.status
            ? '当前账号未绑定邀请人，跳过受邀活跃档补齐'
            : `当前邀请状态为 ${invitee.status}，跳过补齐`;
        return { ok: true, alreadyClaimed: true, outcome: 'ineligible', sent: 0, claimedPhotons: 0, message: reason, detail };
    }
    if (invitee.expired) {
        return { ok: true, alreadyClaimed: true, outcome: 'ineligible', sent: 0, claimedPhotons: 0, message: '邀请活跃奖励窗口已过期', detail };
    }
    const before = invitee.completedCount;
    const need = invitee.needCount ?? 0;
    if (need <= 0 || before >= need) {
        return {
            ok: true,
            alreadyClaimed: true,
            outcome: 'done',
            sent: 0,
            claimedPhotons: 0,
            message: `邀请活跃档已达成 (${before}/${need || before} · 受邀累计 +${invitee.rewardNum} 光子)`,
            detail,
        };
    }

    const identity = await resolveBohriumIdentity(doReq, token, creds);
    const missing = Math.min(need - before, 10);
    let after = before;
    let sent = 0;
    let latestInvitee = invitee;
    let failure = '';

    while (after < need && sent < missing) {
        const ev = await sendBohriumQueryEvent(doReq, { token, identity, taskKey: 'bohrium_science_space_web' });
        if (!ev.ok) {
            failure = ev.reason || 'query-events 上报失败';
            break;
        }
        sent += 1;
        try {
            const refreshed = await fetchBohriumInviteDetail(doReq, token);
            latestInvitee = refreshed.invitee ?? latestInvitee;
            const nextCount = latestInvitee?.completedCount ?? after;
            if (nextCount <= after) {
                failure = `上报暂未计数 (${after}/${need})`;
                break;
            }
            after = nextCount;
        } catch (err) {
            failure = sanitizeBohriumText(err?.message || err, 120);
            break;
        }
    }

    const rewardDelta = Math.max(0, (latestInvitee?.rewardNum ?? 0) - (invitee.rewardNum ?? 0));
    if (after >= need) {
        return {
            ok: true,
            alreadyClaimed: false,
            outcome: 'triggered',
            sent,
            claimedPhotons: rewardDelta,
            message: `邀请活跃档达成（补报 ${sent} 次 → ${after}/${need}${rewardDelta > 0 ? `，到账 +${rewardDelta} 光子` : ''}）`,
            detail: { ...detail, invitee: latestInvitee },
        };
    }
    return {
        ok: true,
        alreadyClaimed: false,
        outcome: 'partial',
        sent,
        claimedPhotons: rewardDelta,
        message: `邀请活跃档已补报 ${sent} 次（进度 ${after}/${need}${failure ? `：${failure}` : ''}）`,
        detail: { ...detail, invitee: latestInvitee },
    };
}

export async function fetchBohriumQuotaSnapshot(doReq, token) {
    const [quotaRes, memberRes, integralRes, packsRes, inviteRes, refRes] = await Promise.allSettled([
        doReq({
            method: 'GET',
            url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/benefits/quota/info`,
            headers: buildPlatformHeaders(token),
            timeoutMs: 12_000,
        }),
        doReq({
            method: 'GET',
            url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/membership/info`,
            headers: buildPlatformHeaders(token),
            timeoutMs: 12_000,
        }),
        doReq({
            method: 'GET',
            url: `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/account/user/integral`,
            headers: buildPlatformHeaders(token),
            timeoutMs: 12_000,
        }),
        doReq({
            method: 'POST',
            url: `${BOHRIUM_WEBSITE_BASE}/bohrapi/v1/account/user/integral_page`,
            headers: buildPlatformHeaders(token, { 'Content-Type': 'application/json' }),
            body: { page: 1, pageSize: 100, productLine: 'Bohrium' },
            timeoutMs: 12_000,
        }),
        fetchBohriumInviteDetail(doReq, token),
        doReq({
            method: 'GET',
            url: `${BOHRIUM_PLATFORM_BASE}/platform-gateway/v1/activity/invite/ref?activityId=${BOHRIUM_INVITE_ACTIVITY_ID}`,
            headers: buildPlatformHeaders(token),
            timeoutMs: 10_000,
        }),
    ]);

    const quotaOk = quotaRes.status === 'fulfilled' && isBusinessOk(quotaRes.value);
    const integralOk = integralRes.status === 'fulfilled' && isBusinessOk(integralRes.value);
    if (!quotaOk && !integralOk) {
        const failed = quotaRes.status === 'fulfilled' ? quotaRes.value : (integralRes.status === 'fulfilled' ? integralRes.value : null);
        const status = failed?.status || 502;
        const err = new Error(`Bohrium 光子余额查询失败 (HTTP ${status}): ${failureTextOf(failed?.data, failed?.rawText)}`);
        err.httpStatus = status;
        throw err;
    }

    const q = quotaOk ? (quotaRes.value.data?.data ?? quotaRes.value.data ?? {}) : {};
    const mem = memberRes.status === 'fulfilled' && isBusinessOk(memberRes.value)
        ? (memberRes.value.data?.data ?? memberRes.value.data ?? {})
        : {};
    const integ = integralOk ? (integralRes.value.data?.data ?? integralRes.value.data ?? {}) : {};
    const packsData = packsRes.status === 'fulfilled' && isBusinessOk(packsRes.value)
        ? (packsRes.value.data?.data ?? packsRes.value.data ?? {})
        : {};
    const invite = inviteRes.status === 'fulfilled' ? inviteRes.value : null;
    const inviteRefRaw = refRes.status === 'fulfilled' && isBusinessOk(refRes.value)
        ? String((refRes.value.data?.data ?? refRes.value.data)?.ref ?? '').trim()
        : '';

    const quotaTotal = numOrNull(q.quotaTotal);
    const quotaAvailable = numOrNull(q.quotaAvailable);
    const extraTotal = numOrNull(q.extraTotal);
    const qTotalField = numOrNull(q.total);
    const integralBalance = numOrNull(integ.balance);

    const remain = qTotalField ?? integralBalance ?? ((quotaAvailable ?? 0) + (extraTotal ?? 0));
    const total = quotaTotal !== null && quotaTotal > 0
        ? quotaTotal + (extraTotal ?? 0)
        : Math.max(remain ?? 0, 0);
    const used = quotaTotal !== null && quotaAvailable !== null
        ? Math.max(0, quotaTotal - quotaAvailable)
        : 0;

    const packages = [];
    const nextResetMs = parseDateMs(q.nextResetDate ?? q.resetTime ?? mem.expireDate);
    if (quotaTotal !== null && quotaTotal > 0) {
        packages.push({
            id: 'bohrium-monthly-plan',
            name: mem.level ? `${mem.level} 本月套餐光子` : '本月套餐光子',
            remain: quotaAvailable ?? quotaTotal,
            total: quotaTotal,
            used: Math.max(0, quotaTotal - (quotaAvailable ?? quotaTotal)),
            unit: '光子',
            expireAt: nextResetMs,
        });
    }

    const rawPackItems = Array.isArray(packsData?.items)
        ? packsData.items
        : Array.isArray(packsData?.list)
            ? packsData.list
            : Array.isArray(packsData?.records)
                ? packsData.records
                : [];
    const now = Date.now();
    for (let i = 0; i < rawPackItems.length; i++) {
        const row = rawPackItems[i];
        if (!row || typeof row !== 'object') continue;
        const rRem = numOrNull(row.remaining ?? row.remain ?? row.available ?? row.balance ?? row.leftAmount ?? row.amount);
        if (rRem === null || rRem <= 0) continue;
        const expMs = parseDateMs(row.expireTime ?? row.expireAt ?? row.expiredAt ?? row.expireDate ?? row.endTime);
        if (expMs !== null && expMs <= now) continue;
        packages.push({
            id: String(row.id ?? row.packId ?? `bohrium-pack-${i}`),
            name: String(row.name ?? row.title ?? row.sourceName ?? row.remark ?? '光子包').trim() || '光子包',
            remain: rRem,
            total: numOrNull(row.total ?? row.originalAmount ?? row.grantAmount) ?? rRem,
            used: numOrNull(row.used ?? row.usedAmount) ?? 0,
            unit: '光子',
            expireAt: expMs,
        });
    }
    if (packages.length === 0 && extraTotal !== null && extraTotal > 0) {
        packages.push({
            id: 'bohrium-extra-photons',
            name: '额外光子',
            remain: extraTotal,
            total: extraTotal,
            used: 0,
            unit: '光子',
            expireAt: null,
        });
    } else if (packages.length === 0 && remain !== null) {
        packages.push({
            id: 'bohrium-photons',
            name: '光子余额',
            remain,
            total: remain,
            used: 0,
            unit: '光子',
            expireAt: null,
        });
    }

    let nearestExpiryAt = null;
    for (const pkg of packages) {
        if (pkg.remain > 0 && pkg.expireAt && pkg.expireAt > now) {
            if (nearestExpiryAt === null || pkg.expireAt < nearestExpiryAt) {
                nearestExpiryAt = pkg.expireAt;
            }
        }
    }

    const membershipLevel = String(mem.level ?? mem.levelName ?? '').trim();
    const membershipExpireAt = parseDateMs(mem.expireDate ?? mem.expireTime);

    return {
        quotaUpdate: {
            remain: remain ?? 0,
            remainKnown: remain !== null,
            total,
            used,
            unit: '光子',
            nearestExpiryAt,
            packages,
            extra: {
                quotaTotal,
                quotaAvailable,
                extraTotal,
                integralBalance,
                membershipLevel: membershipLevel || null,
                membershipExpireAt,
                invitedCount: invite?.invitedCount ?? null,
                maxInvites: invite?.maxInvites ?? null,
                totalInviteReward: invite?.totalInviteReward ?? null,
                inviteeStatus: invite?.invitee?.status ?? null,
            },
        },
        membership: { level: membershipLevel, expireAt: membershipExpireAt },
        invite,
        inviteCode: inviteRefRaw,
        shareUrl: inviteRefRaw
            ? `${BOHRIUM_WEBSITE_BASE}${BOHRIUM_INVITE_PATH}?activityId=${BOHRIUM_INVITE_ACTIVITY_ID}&ref=${encodeURIComponent(inviteRefRaw)}`
            : '',
    };
}
