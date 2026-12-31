import { parseCreditMultiplier } from './stats-repo.js';

export const CHANNEL_BILLING_PROFILES = {
    'workbuddy-cn': {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '腾讯云 WorkBuddy 国内版：按模型倍率 (x0.00~x1.62) 与缓存/输出加权扣减积分包；支持每日签到与猫猫旅行回血',
    },
    'workbuddy-intl': {
        billingKind: 'credits_tiered',
        billingUnit: 'Credits',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'WorkBuddy 国际版：按模型倍率 (x0.00~x6.67) 与缓存/输出加权扣减积分包',
    },
    'autoclaw-cn': {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.65,
        outputWeight: 3,
        note: '智谱 AutoClaw 国内版：按模型档位扣减积分；高缓存实测约 4,300~4,500 Tokens/积分，无缓存约 3,000 Tokens/积分',
    },
    'autoclaw-intl': {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.65,
        outputWeight: 3,
        note: '智谱 AutoClaw 国际版：按模型档位扣减积分；高缓存实测约 4,200~4,400 Tokens/积分，无缓存约 3,011 Tokens/积分',
    },
    'zcode-cn': {
        billingKind: 'token_1to1',
        billingUnit: 'Tokens (1:1)',
        cacheWeight: 1,
        outputWeight: 1,
        fixedTokensPerCredit: 1,
        note: 'ZCode 国内版：套餐额度直接按 Token 计价（1 积分 = 1 Token，input + output 精确 1:1 扣减）',
    },
    'zcode-intl': {
        billingKind: 'token_1to1',
        billingUnit: 'Tokens (1:1)',
        cacheWeight: 1,
        outputWeight: 1,
        fixedTokensPerCredit: 1,
        note: 'ZCode 国际版：套餐额度直接按 Token 计价（1 积分 = 1 Token，input + output 精确 1:1 扣减）',
    },
    codearts: {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '华为码道 CodeArts：按模型倍率 (0.08x~1.63x) 扣减积分包；暂无代理调用样本时可手动校准或先跑一批请求采样',
    },
    raccoon: {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 1,
        outputWeight: 1,
        note: '商汤小浣熊：按四钱包可用积分扣减；小样本期建议跑真实长对话后以实测校准值覆盖',
    },
    'qoder-cn': {
        billingKind: 'credits_tiered',
        billingUnit: '额度',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Qoder 国内版：按账号额度扣减；暂无代理采样，可先用实测校准器反推',
    },
    'qoder-intl': {
        billingKind: 'credits_tiered',
        billingUnit: 'Credits',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Qoder 国际版：按账号额度扣减；暂无代理采样，可先用实测校准器反推',
    },
    trae: {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Trae SOLO：按快速额度/积分包扣减；暂无代理采样，可先用实测校准器反推',
    },
    loomy: {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '讯飞 Loomy：按个人/团队积分扣减；暂无代理采样，可先用实测校准器反推',
    },
    'modelscope-cn': {
        billingKind: 'free_quota',
        billingUnit: '每日免费额度',
        cacheWeight: 1,
        outputWeight: 1,
        isFree: true,
        note: '魔搭社区 ModelScope 国内版：每日免费推理额度，不扣积分比例',
    },
    'modelscope-intl': {
        billingKind: 'free_quota',
        billingUnit: '每日免费额度',
        cacheWeight: 1,
        outputWeight: 1,
        isFree: true,
        note: 'ModelScope 国际版：每日免费推理额度，不扣积分比例',
    },
    opencode: {
        billingKind: 'free_quota',
        billingUnit: '免费模型',
        cacheWeight: 1,
        outputWeight: 1,
        isFree: true,
        note: 'OpenCode Zen：匿名/免费模型直连，0 积分消耗',
    },
    officeace: {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '华为云果办 OfficeAce：按套餐桶+活动奖励桶积分与模型倍率扣减，支持每日签到回血与 30 天免费体验版',
    },
    doubao: {
        billingKind: 'free_quota',
        billingUnit: '免费对话额度',
        cacheWeight: 1,
        outputWeight: 1,
        isFree: true,
        note: '字节豆包网页版：免费日常对话额度（受频控/风控约束），不按积分倍率扣费',
    },
    'doubao-work': {
        billingKind: 'credits_tiered',
        billingUnit: '积分/窗口额度',
        cacheWeight: 0.2,
        outputWeight: 3,
        note: '字节豆包工作桌面模式：按 5h/7d/月度订阅窗口与奖励积分池计费，支持桌面端每日签到回血',
    },
    stepcode: {
        billingKind: 'credits_tiered',
        billingUnit: '积分/余额',
        cacheWeight: 0.2,
        outputWeight: 3,
        note: '阶跃星辰 StepCode：Step Plan 按 5h/7d 窗口及活动赠送积分扣减，按量模式按余额计费',
    },
    'kimi-work': {
        billingKind: 'credits_tiered',
        billingUnit: '月度额度(%)',
        cacheWeight: 0.2,
        outputWeight: 3,
        note: '月之暗面 Kimi Work：按会员月度共享额度百分比（0~100%）计费，Fast 极速模式约 2x+ 消耗',
    },
    kiro: {
        billingKind: 'credits_tiered',
        billingUnit: 'Credits',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'AWS Kiro IDE：按免费/订阅 Credits 额度及模型倍率扣减，支持 AWS SSO / IdC 凭证自动续期',
    },
    'aws-quick': {
        billingKind: 'credits_tiered',
        billingUnit: 'Credits',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Amazon Quick Suite：按工作区配额积分与 Claude/Amazon 模型档位扣减',
    },
    'phanthy-work': {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '第四范式 PhanthyWork：按模型倍率 (0x~1.67x) 扣减钱包积分；支持每日开工签到 +300 积分与体验版每月 3,000 积分',
    },
    bohrium: {
        billingKind: 'credits_tiered',
        billingUnit: '光子',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '深势科技 玻尔·科学空间（Bohrium）：通过仅光子 cpa_ Key 调用原生 Chat/Responses/Messages 模型网关，按模型光子倍率扣减本月套餐光子与额外光子；支持每日 5 项社区任务、学术写作 +20,000 光子、桌面首登 +10,000 光子、新手 7 项礼包与邀请有礼',
    },
    codex: {
        billingKind: 'credits_tiered',
        billingUnit: 'ChatGPT 订阅',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'OpenAI Codex CLI（ChatGPT Plus/Pro/Business 订阅）：经 chatgpt.com/backend-api/codex Responses 协议调用，按 ChatGPT 订阅 5h/周限额计费，支持 OAuth refresh_token 自动轮转续期',
    },
    gemini: {
        billingKind: 'credits_tiered',
        billingUnit: 'Gemini Web',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Google Gemini 网页客户端（gemini.google.com）：Cookie 会话（__Secure-1PSID / __Secure-1PSIDTS），经 StreamGenerate 协议调用并按 5 小时/每周用量与模型配额计费，支持 __Secure-1PSIDTS 自动轮换与页面令牌刷新',
    },
    antigravity: {
        billingKind: 'credits_tiered',
        billingUnit: 'Google Cloud Code',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Google Antigravity CLI（agy，daily-cloudcode-pa v1internal）：Google 账号 OAuth 登录，Gemini 4 / Claude 5.5 多档位模型，按配额桶扣减，支持 refresh_token 自动续期',
    },
    muse: {
        billingKind: 'credits_tiered',
        billingUnit: 'Muse 订阅窗口',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Meta One / Muse Code：通过 Meta OIDC 设备码签发 LLM| Key 直连 api.meta.ai/v1/responses，按 5h / 7d 订阅窗口计费',
    },
    'github-copilot': {
        billingKind: 'credits_tiered',
        billingUnit: 'Premium 请求',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'GitHub Copilot（GitHub.com & Enterprise）：按月度 Premium 请求或积分额度计费，自动换取推理短令牌',
    },
    'minimax-code-cn': {
        billingKind: 'credits_tiered',
        billingUnit: 'MiniMax 积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'MiniMax Code 国内版：支持免费积分、每日签到领积分与 M Plan 周期窗口，经 Anthropic Messages 协议直连',
    },
    'minimax-code-intl': {
        billingKind: 'credits_tiered',
        billingUnit: 'MiniMax Credits',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'MiniMax Code 国际版：支持积分池与 M Plan 周期窗口，经 Anthropic Messages 协议直连',
    },
    mobook: {
        billingKind: 'credits_tiered',
        billingUnit: '墨滴',
        cacheWeight: 0.2,
        outputWeight: 3,
        note: '书灵墨宝 MoBook：按模型墨滴倍率 (0.03x~1.56x) 扣减墨滴余额，支持每日签到领墨滴与原生生图',
    },
    meoo: {
        billingKind: 'credits_tiered',
        billingUnit: '秒悟积分',
        cacheWeight: 0.2,
        outputWeight: 3,
        note: '秒悟 Meoo：通过项目 AK 调用 OpenAI 兼容网关，支持每日登录积分（7 天有效期）与订阅积分批次追踪',
    },
    bailucode: {
        billingKind: 'token_1to1',
        billingUnit: 'Tokens',
        cacheWeight: 1,
        outputWeight: 1,
        fixedTokensPerCredit: 1,
        note: '白鹿 BAILU Open Platform：单 Key 支持 Chat/Messages/Responses/Embeddings，按通行证 Token 总额与定向包扣减',
    },
    opendesign: {
        billingKind: 'credits_tiered',
        billingUnit: 'Design 积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Open Design Cloud：按 Design Plan 5h/7d 信用窗口与美元钱包余额计费',
    },
    cline: {
        billingKind: 'credits_tiered',
        billingUnit: 'USD / ClinePass',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Cline：支持 cline-free/* 免费模型、ClinePass 订阅与按量 USD 余额扣减',
    },
    factory: {
        billingKind: 'credits_tiered',
        billingUnit: 'Factory 订阅窗口',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Factory Droid：按 Standard（5h/7d/30d）、Droid Core 开源窗口及 Extra Usage 美元余额计费',
    },
    nous: {
        billingKind: 'credits_tiered',
        billingUnit: 'Nous 订阅',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Nous Research Portal（Hermes OAuth 设备码）：原生 OpenAI 兼容推理与轮换 JWT 自动续期',
    },
    jimeng: {
        billingKind: 'free_quota',
        billingUnit: '即梦积分',
        isFree: true,
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '即梦 AI（jimeng.jianying.com）：每日签到赠送免费积分，支持 Seedream 4.0/3.1 文生图与 Seedance 3.0 文生视频',
    },
    'muse-ai': {
        billingKind: 'free_quota',
        billingUnit: 'Muse 额度',
        isFree: true,
        cacheWeight: 0.1,
        outputWeight: 4,
        note: 'Meta Muse Web（muse.ai）：纯协议 Noise 隧道支持 Muse Image 2 文生图/改图、Muse Video 2.0 音画视频与多模态对话',
    },
    'custom-api': {
        billingKind: 'custom',
        billingUnit: '自定义/余额',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '自定义 API 直连：按上游接口单价计费，可在计算器中填写本地单价/校准系数对比',
    },
};

export const RATIO_OVERRIDES_META_KEY = 'credit_ratio_overrides_v1';

function normalizeOverrideEntry(raw) {
    if (!raw || typeof raw !== 'object')
        return null;
    const tpcRaw = raw.tokensPerCredit;
    const tpc = tpcRaw !== null && tpcRaw !== undefined && tpcRaw !== '' && Number.isFinite(Number(tpcRaw)) && Number(tpcRaw) > 0
        ? roundTo(Number(tpcRaw), 2)
        : null;
    const wtpcRaw = raw.weightedTokensPerCredit;
    const wtpc = wtpcRaw !== null && wtpcRaw !== undefined && wtpcRaw !== '' && Number.isFinite(Number(wtpcRaw)) && Number(wtpcRaw) > 0
        ? roundTo(Number(wtpcRaw), 2)
        : tpc;
    const priceRaw = raw.pricePer1KCredits;
    const pricePer1KCredits = priceRaw !== null && priceRaw !== undefined && priceRaw !== '' && Number.isFinite(Number(priceRaw)) && Number(priceRaw) >= 0
        ? roundTo(Number(priceRaw), 4)
        : null;
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 240) : '';
    if (tpc == null && pricePer1KCredits == null && !note)
        return null;
    return {
        tokensPerCredit: tpc,
        weightedTokensPerCredit: wtpc,
        pricePer1KCredits,
        note,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : Date.now(),
    };
}

export function loadRatioOverrides(db) {
    if (!db)
        return {};
    try {
        const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(RATIO_OVERRIDES_META_KEY);
        const parsed = safeJsonParse(row?.value, {});
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const out = {};
        for (const [cid, val] of Object.entries(parsed)) {
            const norm = normalizeOverrideEntry(val);
            if (norm)
                out[String(cid)] = norm;
        }
        return out;
    }
    catch {
        return {};
    }
}

export function saveRatioOverride(db, channelId, patch) {
    const cid = String(channelId || '').trim();
    if (!cid || !/^[a-z0-9_-]{1,64}$/i.test(cid)) {
        throw new Error('无效的渠道 ID');
    }
    const current = loadRatioOverrides(db);
    const prev = current[cid] || {};
    const merged = {
        tokensPerCredit: patch && Object.prototype.hasOwnProperty.call(patch, 'tokensPerCredit') ? patch.tokensPerCredit : prev.tokensPerCredit ?? null,
        weightedTokensPerCredit: patch && Object.prototype.hasOwnProperty.call(patch, 'weightedTokensPerCredit') ? patch.weightedTokensPerCredit : prev.weightedTokensPerCredit ?? null,
        pricePer1KCredits: patch && Object.prototype.hasOwnProperty.call(patch, 'pricePer1KCredits') ? patch.pricePer1KCredits : prev.pricePer1KCredits ?? null,
        note: patch && Object.prototype.hasOwnProperty.call(patch, 'note') ? patch.note : prev.note ?? '',
        updatedAt: Date.now(),
    };
    const norm = normalizeOverrideEntry(merged);
    if (!norm) {
        delete current[cid];
    }
    else {
        current[cid] = norm;
    }
    db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(RATIO_OVERRIDES_META_KEY, JSON.stringify(current));
    return { ok: true, channelId: cid, entry: current[cid] || null, overrides: current };
}

export function deleteRatioOverride(db, channelId) {
    const cid = String(channelId || '').trim();
    const current = loadRatioOverrides(db);
    if (cid && Object.prototype.hasOwnProperty.call(current, cid)) {
        delete current[cid];
        db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(RATIO_OVERRIDES_META_KEY, JSON.stringify(current));
    }
    return { ok: true, channelId: cid, overrides: current };
}

export function getBillingProfile(channelId) {
    return CHANNEL_BILLING_PROFILES[channelId] || {
        billingKind: 'credits_tiered',
        billingUnit: '积分',
        cacheWeight: 0.1,
        outputWeight: 4,
        note: '按上游积分与模型倍率计费',
    };
}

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

export function parseRewardCredits(summary) {
    if (!summary)
        return 0;
    const m = String(summary).match(/\+\s*([\d,]+(?:\.\d+)?)\s*(?:积分|点|魔粒|额度)?/);
    if (!m)
        return 0;
    const v = Number(m[1].replace(/,/g, ''));
    return Number.isFinite(v) && v > 0 ? v : 0;
}

function median(values) {
    if (!values.length)
        return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function roundTo(val, digits) {
    const f = 10 ** digits;
    return Math.round(val * f) / f;
}

/**
 * Align consecutive account credit snapshots with proxy request logs & reward check-ins
 * to derive verified per-client credit-to-token conversion ratios.
 */
export function computeCreditTokenRatios(db) {
    const accountRows = db
        .prepare('SELECT id, channel_id, name, enabled, remain_credits, quota_detail_json FROM channel_accounts')
        .all();
    const snapRows = db
        .prepare('SELECT channel_id, account_id, remain_credits, used_credits, created_at FROM account_credit_snapshots ORDER BY account_id, created_at ASC')
        .all();
    const actRows = db
        .prepare("SELECT channel_id, account_id, activity_id, reward_summary, created_at FROM channel_activity_logs WHERE success = 1 AND reward_summary IS NOT NULL AND reward_summary != '' ORDER BY account_id, created_at ASC")
        .all();

    const nowMs = Date.now();
    const cutoff14d = nowMs - 14 * 86400_000;
    const rewardStatsByCh = new Map();
    const bjDayKey = (ms) => {
        const d = new Date(Number(ms) + 8 * 3600_000);
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    };

    const snapsByAcc = new Map();
    for (const s of snapRows) {
        const aid = String(s.account_id);
        let list = snapsByAcc.get(aid);
        if (!list) {
            list = [];
            snapsByAcc.set(aid, list);
        }
        list.push({
            remainCredits: s.remain_credits != null ? Number(s.remain_credits) : null,
            usedCredits: s.used_credits != null ? Number(s.used_credits) : null,
            createdAt: Number(s.created_at),
        });
    }

    const actsByAcc = new Map();
    for (const a of actRows) {
        const pts = parseRewardCredits(a.reward_summary);
        if (pts <= 0)
            continue;
        const aid = String(a.account_id);
        const cid = String(a.channel_id || '');
        const createdAt = Number(a.created_at);
        let list = actsByAcc.get(aid);
        if (!list) {
            list = [];
            actsByAcc.set(aid, list);
        }
        list.push({ createdAt, points: pts, activityId: String(a.activity_id) });
        if (cid && createdAt >= cutoff14d) {
            let rs = rewardStatsByCh.get(cid);
            if (!rs) {
                rs = { credits14d: 0, events14d: 0, days: new Set() };
                rewardStatsByCh.set(cid, rs);
            }
            rs.credits14d += pts;
            rs.events14d += 1;
            rs.days.add(bjDayKey(createdAt));
        }
    }

    const intervalLogStmt = db.prepare(`SELECT COUNT(*) as reqs,
                COALESCE(SUM(input_tokens), 0) as inp,
                COALESCE(SUM(output_tokens), 0) as outp,
                COALESCE(SUM(cached_tokens), 0) as cac,
                COALESCE(SUM(credits_cost), 0) as est
         FROM channel_request_logs
         WHERE account_id = ? AND is_test = 0 AND created_at > ? AND created_at <= ?`);

    const rawSamplesByCh = new Map();
    for (const acc of accountRows) {
        const aid = String(acc.id);
        const cid = String(acc.channel_id);
        const snaps = snapsByAcc.get(aid) || [];
        if (snaps.length < 2)
            continue;
        const acts = actsByAcc.get(aid) || [];
        for (let i = 1; i < snaps.length; i++) {
            const s0 = snaps[i - 1];
            const s1 = snaps[i];
            if (s1.createdAt <= s0.createdAt)
                continue;
            const lg = intervalLogStmt.get(aid, s0.createdAt, s1.createdAt);
            const reqs = Number(lg?.reqs ?? 0);
            const inTok = Number(lg?.inp ?? 0);
            const outTok = Number(lg?.outp ?? 0);
            const cacheTok = Number(lg?.cac ?? 0);
            const totalTok = inTok + outTok;
            if (reqs <= 0 || totalTok <= 0)
                continue;

            let rewardSum = 0;
            for (const a of acts) {
                if (a.createdAt > s0.createdAt + 2000 && a.createdAt <= s1.createdAt + 2000) {
                    rewardSum += a.points;
                }
            }

            let actualCredits = null;
            let source = null;
            let tier = 2;
            if (s0.usedCredits != null && s1.usedCredits != null && s1.usedCredits > s0.usedCredits) {
                actualCredits = s1.usedCredits - s0.usedCredits;
                source = 'used_delta';
                tier = 1;
            }
            else if (s0.remainCredits != null && s1.remainCredits != null && s0.remainCredits > 0) {
                const grossDrop = (s0.remainCredits - s1.remainCredits) + rewardSum;
                if (grossDrop > 0) {
                    actualCredits = grossDrop;
                    source = rewardSum === 0 ? 'remain_delta_clean' : 'remain_delta_reward_adj';
                    tier = rewardSum === 0 ? 1 : 2;
                }
            }
            if (actualCredits == null || !Number.isFinite(actualCredits) || actualCredits <= 0)
                continue;

            let list = rawSamplesByCh.get(cid);
            if (!list) {
                list = [];
                rawSamplesByCh.set(cid, list);
            }
            list.push({
                accountId: aid,
                accountName: String(acc.name || aid),
                startAt: s0.createdAt,
                endAt: s1.createdAt,
                requests: reqs,
                inputTokens: inTok,
                uncachedInputTokens: Math.max(0, inTok - cacheTok),
                cachedTokens: cacheTok,
                outputTokens: outTok,
                totalTokens: totalTok,
                cacheHitRate: inTok > 0 ? Math.min(1, cacheTok / inTok) : 0,
                actualCredits: roundTo(actualCredits, 3),
                gatewayEstCredits: roundTo(Number(lg?.est ?? 0), 3),
                rewardOffset: roundTo(rewardSum, 2),
                tokensPerCredit: roundTo(totalTok / actualCredits, 1),
                creditsPer1MTokens: roundTo((actualCredits / totalTok) * 1_000_000, 2),
                source,
                tier,
            });
        }
    }

    const chLogRows = db
        .prepare(`SELECT channel_id,
                COUNT(*) as reqs,
                SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
                COALESCE(SUM(input_tokens), 0) as in_tok,
                COALESCE(SUM(output_tokens), 0) as out_tok,
                COALESCE(SUM(cached_tokens), 0) as cache_tok,
                COALESCE(SUM(credits_cost), 0) as est_credits
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY channel_id`)
        .all();
    const chLogMap = new Map();
    for (const r of chLogRows) {
        const inTok = Number(r.in_tok ?? 0);
        const outTok = Number(r.out_tok ?? 0);
        chLogMap.set(String(r.channel_id), {
            requests: Number(r.reqs ?? 0),
            successRequests: Number(r.ok_reqs ?? 0),
            inputTokens: inTok,
            outputTokens: outTok,
            cachedTokens: Number(r.cache_tok ?? 0),
            totalTokens: inTok + outTok,
            gatewayEstCredits: roundTo(Number(r.est_credits ?? 0), 3),
        });
    }

    const modelLogRows = db
        .prepare(`SELECT channel_id, model,
                COUNT(*) as reqs,
                COALESCE(SUM(input_tokens), 0) as in_tok,
                COALESCE(SUM(output_tokens), 0) as out_tok,
                COALESCE(SUM(cached_tokens), 0) as cache_tok,
                COALESCE(SUM(credits_cost), 0) as est_credits
         FROM channel_request_logs
         WHERE is_test = 0
         GROUP BY channel_id, model`)
        .all();
    const modelLogMap = new Map();
    for (const r of modelLogRows) {
        const inTok = Number(r.in_tok ?? 0);
        const outTok = Number(r.out_tok ?? 0);
        modelLogMap.set(`${String(r.channel_id)}::${String(r.model).toLowerCase()}`, {
            requests: Number(r.reqs ?? 0),
            inputTokens: inTok,
            outputTokens: outTok,
            cachedTokens: Number(r.cache_tok ?? 0),
            totalTokens: inTok + outTok,
            gatewayEstCredits: roundTo(Number(r.est_credits ?? 0), 3),
        });
    }

    const modelMetaRows = db
        .prepare('SELECT channel_id, model_id, upstream_id, display_name, enabled, capabilities_json FROM channel_models ORDER BY channel_id, model_id')
        .all();
    const modelsByCh = new Map();
    for (const mr of modelMetaRows) {
        const cid = String(mr.channel_id);
        const caps = safeJsonParse(mr.capabilities_json, {});
        const rawTag = caps?.credits ?? caps?.creditRatio ?? null;
        const mult = parseCreditMultiplier(rawTag);
        const lg = modelLogMap.get(`${cid}::${String(mr.model_id).toLowerCase()}`) ||
            (mr.upstream_id ? modelLogMap.get(`${cid}::${String(mr.upstream_id).toLowerCase()}`) : null);
        let list = modelsByCh.get(cid);
        if (!list) {
            list = [];
            modelsByCh.set(cid, list);
        }
        list.push({
            modelId: String(mr.model_id),
            displayName: String(mr.display_name || mr.model_id),
            enabled: Number(mr.enabled ?? 1) === 1,
            creditsTag: rawTag != null ? String(rawTag).trim() : '',
            creditMultiplier: mult,
            requests: lg?.requests ?? 0,
            inputTokens: lg?.inputTokens ?? 0,
            cachedTokens: lg?.cachedTokens ?? 0,
            outputTokens: lg?.outputTokens ?? 0,
            totalTokens: lg?.totalTokens ?? 0,
            gatewayEstCredits: lg?.gatewayEstCredits ?? 0,
        });
    }

    const overrides = loadRatioOverrides(db);
    const perChannel = {};
    const allCids = new Set([
        ...Object.keys(CHANNEL_BILLING_PROFILES),
        ...accountRows.map((a) => String(a.channel_id)),
        ...rawSamplesByCh.keys(),
        ...chLogMap.keys(),
        ...modelsByCh.keys(),
        ...Object.keys(overrides),
    ]);

    for (const cid of allCids) {
        const profile = getBillingProfile(cid);
        const rawList = rawSamplesByCh.get(cid) || [];
        const tier1 = rawList.filter((s) => s.tier === 1 && s.totalTokens >= 5000);
        const refPool = tier1.length >= 2 ? tier1 : rawList.filter((s) => s.totalTokens >= 5000);
        const refMed = median((refPool.length ? refPool : rawList).map((s) => s.tokensPerCredit));

        const cleanSamples = [];
        const outlierSamples = [];
        for (const s of rawList) {
            let isOutlier = false;
            if (refMed > 0 && rawList.length >= 3) {
                if (s.tier === 2 && (s.tokensPerCredit > refMed * 2.2 || s.tokensPerCredit < refMed * 0.45)) {
                    isOutlier = true;
                }
                else if (s.source === 'remain_delta_clean' && (s.tokensPerCredit > refMed * 4.0 || s.tokensPerCredit < refMed * 0.25)) {
                    isOutlier = true;
                }
                else if (s.source === 'used_delta' && rawList.length >= 4 && (s.tokensPerCredit > refMed * 10.0 || s.tokensPerCredit < refMed * 0.1)) {
                    isOutlier = true;
                }
            }
            if (isOutlier) {
                outlierSamples.push({ ...s, outlier: true });
            }
            else {
                cleanSamples.push({ ...s, outlier: false });
            }
        }
        const usedSamples = cleanSamples.length > 0 ? cleanSamples : rawList;

        let matchedReqs = 0;
        let matchedIn = 0;
        let matchedUncached = 0;
        let matchedCached = 0;
        let matchedOut = 0;
        let matchedTokens = 0;
        let matchedActualCredits = 0;
        let matchedEstCredits = 0;
        for (const s of usedSamples) {
            matchedReqs += s.requests;
            matchedIn += s.inputTokens;
            matchedUncached += s.uncachedInputTokens;
            matchedCached += s.cachedTokens;
            matchedOut += s.outputTokens;
            matchedTokens += s.totalTokens;
            matchedActualCredits += s.actualCredits;
            matchedEstCredits += s.gatewayEstCredits;
        }

        const wC = Number(profile.cacheWeight ?? 0.1);
        const wO = Number(profile.outputWeight ?? 4);
        const matchedWeightedTokens = matchedUncached + wC * matchedCached + wO * matchedOut;

        let tokensPerCredit = matchedActualCredits > 0 && matchedTokens > 0
            ? roundTo(matchedTokens / matchedActualCredits, 1)
            : null;
        let weightedTokensPerCredit = matchedActualCredits > 0 && matchedWeightedTokens > 0
            ? roundTo(matchedWeightedTokens / matchedActualCredits, 1)
            : null;
        let creditsPer1MTokens = matchedActualCredits > 0 && matchedTokens > 0
            ? roundTo((matchedActualCredits / matchedTokens) * 1_000_000, 2)
            : null;
        let creditsPer1KTokens = matchedActualCredits > 0 && matchedTokens > 0
            ? roundTo((matchedActualCredits / matchedTokens) * 1_000, 4)
            : null;

        // Exact protocol rule (e.g. ZCode 1:1 Token billing) ALWAYS takes precedence over noisy package-expiry snapshots
        if (profile.fixedTokensPerCredit != null) {
            tokensPerCredit = profile.fixedTokensPerCredit;
            weightedTokensPerCredit = profile.fixedTokensPerCredit;
            creditsPer1MTokens = roundTo(1_000_000 / profile.fixedTokensPerCredit, 2);
            creditsPer1KTokens = roundTo(1_000 / profile.fixedTokensPerCredit, 4);
        }

        let ratioStatus = 'unmeasured';
        if (profile.isFree) {
            ratioStatus = 'free';
        }
        else if (profile.fixedTokensPerCredit != null) {
            ratioStatus = 'rule_exact';
        }
        else if (usedSamples.length > 0 && matchedTokens >= 10_000 && tokensPerCredit != null) {
            ratioStatus = 'verified';
        }
        else if (usedSamples.length > 0 && tokensPerCredit != null) {
            ratioStatus = 'low_sample';
        }

        let confidence = 'none';
        if (profile.isFree) {
            confidence = 'free';
        }
        else if (profile.fixedTokensPerCredit != null) {
            confidence = 'exact';
        }
        else if (usedSamples.length >= 3 && matchedTokens >= 1_000_000) {
            confidence = 'high';
        }
        else if ((usedSamples.length >= 2 && matchedTokens >= 100_000) || (usedSamples.length >= 1 && matchedTokens >= 5_000_000)) {
            confidence = 'medium';
        }
        else if (usedSamples.length >= 1 && tokensPerCredit != null) {
            confidence = 'low';
        }

        const logs = chLogMap.get(cid) || {
            requests: 0,
            successRequests: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            totalTokens: 0,
            gatewayEstCredits: 0,
        };
        const models = modelsByCh.get(cid) || [];
        const sortedModelsByTok = [...models].filter((m) => m.totalTokens > 0).sort((a, b) => b.totalTokens - a.totalTokens);
        const dominantModel = sortedModelsByTok[0] || null;
        const dominantShare = dominantModel && logs.totalTokens > 0 ? dominantModel.totalTokens / logs.totalTokens : 0;
        const rsRaw = rewardStatsByCh.get(cid);
        const rewardStats = rsRaw
            ? {
                credits14d: roundTo(rsRaw.credits14d, 2),
                events14d: rsRaw.events14d,
                activeDays14d: rsRaw.days.size,
                dailyAvgActive: roundTo(rsRaw.credits14d / Math.max(1, rsRaw.days.size), 2),
                dailyAvg14d: roundTo(rsRaw.credits14d / 14, 2),
            }
            : { credits14d: 0, events14d: 0, activeDays14d: 0, dailyAvgActive: 0, dailyAvg14d: 0 };
        const override = overrides[cid] || null;

        perChannel[cid] = {
            channelId: cid,
            billingKind: profile.billingKind,
            billingUnit: profile.billingUnit,
            isFree: Boolean(profile.isFree),
            cacheWeight: wC,
            outputWeight: wO,
            note: profile.note,
            ratioStatus,
            confidence,
            override,
            rewardStats,
            sampleCount: usedSamples.length,
            outlierCount: outlierSamples.length,
            matchedRequests: matchedReqs,
            matchedInputTokens: matchedIn,
            matchedUncachedTokens: matchedUncached,
            matchedCachedTokens: matchedCached,
            matchedOutputTokens: matchedOut,
            matchedTokens,
            matchedCacheHitRate: matchedIn > 0 ? Math.min(1, matchedCached / matchedIn) : 0,
            matchedActualCredits: roundTo(matchedActualCredits, 2),
            matchedGatewayEstCredits: roundTo(matchedEstCredits, 2),
            tokensPerCredit,
            weightedTokensPerCredit,
            creditsPer1MTokens,
            creditsPer1KTokens,
            gatewayScaleFactor: matchedEstCredits > 0 && matchedActualCredits > 0
                ? roundTo(matchedActualCredits / matchedEstCredits, 4)
                : null,
            dominantModelId: dominantShare >= 0.6 ? dominantModel.modelId : null,
            dominantModelMultiplier: dominantShare >= 0.6 ? dominantModel.creditMultiplier : null,
            logs,
            models,
            samples: [...usedSamples, ...outlierSamples].sort((a, b) => b.endAt - a.endAt).slice(0, 30),
        };
    }

    return {
        generatedAt: Date.now(),
        overrides,
        perChannel,
    };
}
