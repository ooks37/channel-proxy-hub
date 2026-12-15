export function beijingTodayStartMs(now = Date.now()) {
    const bj = new Date(now + 8 * 3600_000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bj.getUTCDate()).padStart(2, '0');
    return new Date(`${y}-${m}-${d}T00:00:00+08:00`).getTime();
}

export function msUntilBeijingMidnight(now = Date.now(), minFloorMs = 60_000, bufferMs = 5_000) {
    const nextMidnightMs = beijingTodayStartMs(now) + 86_400_000 + bufferMs;
    return Math.max(minFloorMs, nextMidnightMs - now);
}

export function extractErrorTextAndCode(body) {
    if (body == null) {
        return { code: 0, rawText: '', lowerText: '' };
    }
    if (typeof body === 'string') {
        let parsed = null;
        const trimmed = body.trim();
        if (trimmed.startsWith('{')) {
            try {
                parsed = JSON.parse(trimmed);
            }
            catch {
                parsed = null;
            }
        }
        if (!parsed) {
            return { code: 0, rawText: body, lowerText: body.toLowerCase() };
        }
        body = parsed;
    }
    const rec = typeof body === 'object' ? body : {};
    const rawCode = rec.code ?? rec.error?.code ?? rec.err_code ?? rec.status_code ?? 0;
    const numCode = typeof rawCode === 'number' ? rawCode : Number(rawCode);
    const code = Number.isFinite(numCode) ? numCode : 0;
    const codeStr = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : '';
    const parts = [
        rec.message,
        rec.msg,
        rec.detail,
        rec.error_msg,
        typeof rec.error === 'string' ? rec.error : rec.error?.message,
        rec.error?.msg,
        rec.error?.type,
        codeStr,
    ].filter((x) => typeof x === 'string' && x.trim());
    const rawText = parts.length > 0 ? parts.join(' | ') : JSON.stringify(rec);
    return {
        code,
        codeStr,
        rawText,
        lowerText: rawText.toLowerCase(),
    };
}

function normalizeTzOffset(rawTz) {
    if (!rawTz)
        return '+08:00';
    const s = rawTz.trim().toUpperCase();
    if (s === 'Z' || s === 'UTC' || s === 'GMT')
        return 'Z';
    const m = s.match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (m) {
        const sign = m[1];
        const hh = m[2].padStart(2, '0');
        const mm = (m[3] || '00').padStart(2, '0');
        return `${sign}${hh}:${mm}`;
    }
    return '+08:00';
}

export function parseResetTimestampMs(rawText, now = Date.now()) {
    const text = String(rawText || '');
    if (!text)
        return undefined;
    // 1. Explicit date-time e.g. "2026-11-27 18:41:20 UTC+8", "2026-11-27T10:41:20Z", "2026/11/27 18:41"
    const dtRe = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:\s*(Z|(?:UTC|GMT)\s*[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}))?/gi;
    let m;
    while ((m = dtRe.exec(text)) !== null) {
        const yyyy = m[1];
        const mo = m[2].padStart(2, '0');
        const dd = m[3].padStart(2, '0');
        const hh = m[4].padStart(2, '0');
        const mi = m[5].padStart(2, '0');
        const ss = (m[6] || '00').padStart(2, '0');
        const tz = normalizeTzOffset(m[7] || '+08:00');
        const ts = Date.parse(`${yyyy}-${mo}-${dd}T${hh}:${mi}:${ss}${tz}`);
        if (!Number.isNaN(ts)) {
            const delta = ts - now;
            if (delta > 2_000 && delta <= 7 * 86_400_000) {
                return delta + 3_000;
            }
        }
    }
    // 2. Relative reset duration e.g. "将在 3 小时 20 分钟后重置", "try again in 15m30s", "reset in 45 minutes"
    // Exclude generic "24 小时后" which is handled by Beijing midnight daily quota logic.
    const cnRel = text.match(/(?:将在|约|等待)?\s*(?:(\d{1,2})\s*小时)?\s*(?:(\d{1,3})\s*分(?:钟)?)?\s*(?:(\d{1,3})\s*秒)?\s*(?:后|之后)?\s*(?:重置|恢复|可继续|再试)/);
    if (cnRel && (cnRel[1] || cnRel[2] || cnRel[3])) {
        const h = Number(cnRel[1] || 0);
        const min = Number(cnRel[2] || 0);
        const sec = Number(cnRel[3] || 0);
        if (!(h === 24 && min === 0 && sec === 0)) {
            const totalMs = (h * 3600 + min * 60 + sec) * 1000;
            if (totalMs >= 5_000 && totalMs <= 48 * 3600_000) {
                return totalMs + 2_000;
            }
        }
    }
    const enRel = text.match(/(?:reset|retry|try again)\s+in\s+(?:(\d{1,2})\s*h(?:ours?|r)?)?\s*(?:(\d{1,3})\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d{1,4})\s*s(?:ec(?:ond)?s?)?)?/i);
    if (enRel && (enRel[1] || enRel[2] || enRel[3])) {
        const h = Number(enRel[1] || 0);
        const min = Number(enRel[2] || 0);
        const sec = Number(enRel[3] || 0);
        if (!(h === 24 && min === 0 && sec === 0)) {
            const totalMs = (h * 3600 + min * 60 + sec) * 1000;
            if (totalMs >= 5_000 && totalMs <= 48 * 3600_000) {
                return totalMs + 2_000;
            }
        }
    }
    return undefined;
}

const DAILY_MODEL_QUOTA_HINTS = [
    '今日额度',
    '当日额度',
    '每日额度',
    '日额度',
    '今日免费',
    '免费额度已用完',
    '免费额度用完',
    '模型免费额度',
    '模型额度已用完',
    '权益已用完',
    '今日次数',
    '当日次数',
    '今日调用',
    '今日已用完',
    '当日已用完',
    '今日上限',
    '每日上限',
    '日限额',
    '已达今日',
    '超出今日',
    '今日配额',
    '明天再试',
    '明日再试',
    '次日重置',
    '次日恢复',
    'daily quota',
    'daily limit',
    'quota for today',
    'limit for today',
    'exceeded today',
    'free quota used up',
    'free quota exhausted',
    'daily request limit',
    'daily token limit',
    'per-day limit',
    'per day limit',
    'model quota exhausted',
];

const PACKAGE_OR_BALANCE_EXHAUSTED_HINTS = [
    '套餐额度已用完',
    '套餐已用完',
    '额度已用完',
    '额度不足',
    '积分不足',
    '积分已耗尽',
    '权益已耗尽',
    '已耗尽',
    'tm.00001050',
    'tm.000010051',
    '余额不足',
    '开通连续包月',
    '开通会员',
    'pay-view',
    'insufficient_quota',
    'insufficient quota',
    'insufficient points',
    'insufficient credits',
    'insufficient credit',
    'start plan balance',
    'insufficient start plan',
    'free usage limit',
    'usage limit reached',
    'exceeded your current quota',
    'exceed quota limit',
    'quota has been exhausted',
    'credit balance is too low',
    'insufficient balance',
];

const INSUFFICIENT_BALANCE_RE = /insufficient\s+(?:[a-z0-9_-]+\s+){0,4}(?:balance|points?|credits?|quota)/i;
const POOL_OR_CONCURRENCY_429_RE = /resource\s+pool(?:\s+instance)?\s+(?:tpm|rpm)\s+exhausted|overloaded_error|server\s+(?:is\s+)?(?:busy|overloaded)|model\s+is\s+busy|模型繁忙|访问量过大|too\s+many\s+requests\s+in\s+progress|进行中的请求过多/i;

export function isPoolOrConcurrencyRateLimitText(rawText) {
    const s = String(rawText || '');
    return Boolean(s && POOL_OR_CONCURRENCY_429_RE.test(s));
}

export function isDailyOrModelQuotaExhausted(code, lowerText) {
    if (code === 810000)
        return true;
    const s = String(lowerText || '');
    if (!s)
        return false;
    if (DAILY_MODEL_QUOTA_HINTS.some((h) => s.includes(h)))
        return true;
    if ((s.includes('免费额度') || s.includes('free quota')) && (s.includes('24') || s.includes('用完') || s.includes('exhaust') || s.includes('used up'))) {
        return true;
    }
    return false;
}

export function parseQuotaHeaderCooldownMs(headers, now = Date.now()) {
    if (!headers || typeof headers !== 'object')
        return undefined;
    const rawRetry = headers['retry-after'] ?? headers['Retry-After'];
    if (rawRetry != null) {
        const s = String(Array.isArray(rawRetry) ? rawRetry[0] : rawRetry).trim();
        if (s) {
            const secs = Number(s);
            if (Number.isFinite(secs) && secs > 0) {
                return Math.min(86_400_000, Math.max(5_000, Math.round(secs * 1000)));
            }
            const ts = Date.parse(s);
            if (!Number.isNaN(ts) && ts > now) {
                return Math.min(86_400_000, Math.max(5_000, ts - now));
            }
        }
    }
    return undefined;
}

/**
 * Unified per-model quota cooldown duration resolver.
 * - Exact reset timestamp in message (e.g. WorkBuddy "将在 2026-11-27 18:41:20 UTC+8 重置") -> cool down until reset + 3s
 * - Daily / free model quota exhausted (e.g. AutoClaw 810000, ModelScope daily limit) -> cool down this model until Beijing midnight 00:00:05 (min 2h floor if rolling 24h hint)
 * - Plan / balance quota exhausted without reset clock (e.g. ZCode 1005) -> cool down this model for 30 minutes
 */
export function parseUpstreamQuotaCooldownMs(_status, body, headers, now = Date.now()) {
    const headerMs = parseQuotaHeaderCooldownMs(headers, now);
    if (headerMs !== undefined)
        return headerMs;
    const { code, rawText, lowerText } = extractErrorTextAndCode(body);
    const explicitResetMs = parseResetTimestampMs(rawText, now);
    if (explicitResetMs !== undefined)
        return explicitResetMs;
    if (isDailyOrModelQuotaExhausted(code, lowerText)) {
        const has24hRollingHint = lowerText.includes('24 小时') || lowerText.includes('24小时') || lowerText.includes('24 hours') || lowerText.includes('24h');
        const floorMs = has24hRollingHint ? 4 * 3600_000 : 10 * 60_000;
        return msUntilBeijingMidnight(now, floorMs);
    }
    if (code === 1005 || code === 810001 || PACKAGE_OR_BALANCE_EXHAUSTED_HINTS.some((h) => lowerText.includes(h)) || INSUFFICIENT_BALANCE_RE.test(lowerText)) {
        return 30 * 60_000;
    }
    return undefined;
}
