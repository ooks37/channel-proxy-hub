// Unified Account Health, 401 Auth Failure, Risk-Control/Ban & Proxy Block Diagnosis Engine.
// Produces a single authoritative, human-readable `diagnosis` annotation for every account
// across backend APIs, Quarantine Manager, Channel Account tables, and Global Overview views.

export const RISK_OR_BAN_PATTERN =
    /risk[_\s-]?block|\b710022004\b|\b11140\b|access_rejected(?:\s*\[u\d+\])?|\bcode\b\s*[=:]\s*["']?4011["']?|verify_decision|account[_\s-]?(?:suspend|ban|disabled|deactivated|blocked|frozen|locked|restricted|terminated)|access_program_not_enabled|key\s+suspended|user\s+banned|forbidden_account|account\s+has\s+been\s+(?:disabled|suspended|banned|blocked|locked|terminated)|(?:触发|命中|遭遇|因|被|涉嫌)风控|风控(?:拦截|封禁|封控|限制|锁定|拒绝|校验失败|异常)|封控|封禁|封号|账号异常|账户受限|账号受限|异常行为|检测到异常操作|安全验证|反作弊|触发安全校验|已暂停该渠道的对话请求|禁止对话/i;

export const DEFINITIVE_RISK_CODE_PATTERN =
    /risk[_\s-]?block|\b710022004\b|\b11140\b|access_rejected(?:\s*\[u\d+\])?|\bcode\b\s*[=:]\s*["']?4011["']?|verify_decision|account[_\s-]?(?:suspend|ban|disabled|deactivated|frozen|terminated)|key\s+suspended|user\s+banned|forbidden_account|access_program_not_enabled|account\s+has\s+been\s+(?:disabled|suspended|banned|blocked|locked|terminated)|已暂停该渠道的对话请求/i;

export const TOKEN_REVOKED_PATTERN =
    /STS5\.1806|refresh token has been used|refresh_token_reused|invalid_grant|expiredrefreshtoken|token[_\s-]?revoked|refresh token.*(?:expired|invalid|revoked)|session_revoked|\bcode\b\s*[=:]\s*["']?12153["']?|刷新令牌已吊销|刷新令牌已失效|会话已吊销/i;

export const AUTH_REVOKED_CODE_PATTERN =
    /STS5\.180[46]|APIG\.030[13]|APIG\.0602|muse_auth_expired|TOKEN_INVALID|invalid_grant|expiredrefreshtoken|token[_\s-]?revoked|session_revoked|refresh token has been used|refresh_token_reused|authorization verify failed|\bcode\b\s*[=:]\s*["']?(?:10112|12153|200003|710012001|1001|1006)["']?|refused the sign-in|cli_auth_required/i;

export const STRICT_AUTH_401_PATTERN =
    /HTTP[\/\s:]*(?:1\.[01]\s+)?401\b|\bstatus(?:\s*code)?\s*[=:]\s*401\b|\(\s*401\s*\)|\b401\s+(?:Authorization\s+Required|Unauthorized|Unauthenticated|Authentication|invalid|error)\b|STS5\.180[46]|APIG\.030[13]|APIG\.0602|muse_auth_expired|TOKEN_INVALID|auth_required|invalid_grant|expiredrefreshtoken|token[_\s-]?revoked|session_revoked|refresh token has been used|refresh_token_reused|authorization verify failed|\bcode\b\s*[=:]\s*["']?(?:10112|12153|200003|710012001|1001|1006)["']?|refused the sign-in|cli_auth_required|refresh token.*(?:expired|invalid|revoked)|刷新令牌已吊销|刷新令牌已失效|会话已吊销|登录态已失效|登录已过期|登录已失效|凭证已过期|凭据已过期|凭证失效|凭据失效|令牌失效|令牌已过期|鉴权失效|鉴权拒绝|请重新登录|自动续期返回空令牌/i;

export const AUTH_401_PATTERN =
    new RegExp(`${STRICT_AUTH_401_PATTERN.source}|token_expired|unauthenticated|unauthorized|invalid[\\s_-]?token|token[\\s_-]?invalid|session[\\s_-]?expired|认证失败|未登录`, 'i');

export const CLOUDFLARE_OR_WAF_PATTERN =
    /just a moment|cloudflare|attention required|challenge-platform|cf-chl|web application firewall|request blocked by waf|waf\s+block/i;

export const HTML_GATEWAY_401_PATTERN =
    /(?:<(?:html|head|title|body|h1|center)\b[^>]*>[\s\S]*?401\s*Authorization\s*Required[\s\S]*?(?:openresty|nginx|cloudflare)|401\s*Authorization\s*Required\s*\((?:openresty|nginx|cloudflare)\))/i;

export function isCloudflareOrWafError(message) {
    return CLOUDFLARE_OR_WAF_PATTERN.test(String(message || ''));
}

export function isAmbiguousGateway401(message) {
    return HTML_GATEWAY_401_PATTERN.test(String(message || ''));
}

/**
 * Strict verifier used by the quarantine confirmation gate.
 * Returns true ONLY when an upstream response is an unambiguous account-level 401/revoked rejection
 * (never generic 403 WAF/Cloudflare/permission, 429, 5xx, 400/404 param/model errors, or proxy errors).
 */
export function isDefinitiveAuthRejection({ statusCode = 0, errKind = '', message = '', isProxyErr = false, allowGatewayHtml401 = false } = {}) {
    if (isProxyErr) return false;
    const status = Number(statusCode || 0);
    const kind = String(errKind || '').trim().toLowerCase();
    const msg = String(message || '').trim();
    if (kind === 'content_blocked' || kind === 'concurrency_limited' || kind === 'quota_limited' || kind === 'auth_unconfirmed' || kind === 'risk_blocked') {
        return false;
    }
    if (isCloudflareOrWafError(msg)) return false;
    if (status === 429 || status >= 500 || status === 408) return false;
    // Explicit upstream auth-revocation codes are definitive even on 400/403 (e.g. Huawei APIG.0602 / OAuth invalid_grant / WB 10112 & 12153)
    if (kind === 'session_revoked' || AUTH_REVOKED_CODE_PATTERN.test(msg) || TOKEN_REVOKED_PATTERN.test(msg)) {
        return true;
    }
    // Non-401 HTTP 400/403/404/413/422 without an explicit revocation code are NEVER confirmed 401 rejections
    if (status === 400 || status === 403 || status === 404 || status === 413 || status === 422) {
        return false;
    }
    if (status === 401) {
        if (!allowGatewayHtml401 && isAmbiguousGateway401(msg)) return false;
        return true;
    }
    return false;
}

export const CAPTCHA_PATTERN = /\b3007\b|captcha_required|captcha|滑块验证|人机验证|需人工验证|等待滑块/i;

export const PROXY_MISSING_PATTERN = /绑定的代理节点已被删除|Fail-Closed|防直连泄漏|防止直连泄漏/i;

export const LOCAL_ENGINE_PATTERN = /127\.0\.0\.1|opencode2api/i;

export const LIMIT_DISABLE_PATTERN = /触发声明式限额自动停用/i;

export const QUOTA_EXHAUSTED_PATTERN = /额度耗尽|余额不足|积分不足|insufficient[_\s-]?(?:quota|credits|balance)|out of credits/i;

export function sanitizeDiagnosticMessage(raw, maxLen = 180) {
    const text = String(raw || '').trim();
    if (!text) return '';
    // Strip raw HTML (e.g. openresty 401 Authorization Required error pages) cleanly into a concise readable string
    if (/<(?:html|head|title|body|h1|center)\b/i.test(text)) {
        const prefixMatch = text.match(/^([^<]{1,80})</);
        const titleMatch = text.match(/<title[^>]*>([^<]{1,120})<\/title>/i) || text.match(/<h1[^>]*>([^<]{1,120})<\/h1>/i);
        const serverMatch = text.match(/<center[^>]*>([a-z0-9._/-]{2,40})<\/center>/i);
        const prefix = prefixMatch ? prefixMatch[1].replace(/[:：\s]+$/, '').trim() : '';
        const title = titleMatch ? titleMatch[1].trim() : text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const server = serverMatch && serverMatch[1] !== title ? ` (${serverMatch[1].trim()})` : '';
        const combined = [prefix, title].filter(Boolean).join(': ') + server;
        return combined.replace(/\s+/g, ' ').trim().slice(0, maxLen);
    }
    return text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
}

/**
 * Extract the freshest diagnostic failure signal from an account across:
 * 1) Quarantine ledger entry
 * 2) account.lastError
 * 3) account.checkinState.lastMessage (only when lastSuccess === false AND newer than credentialsChangedAt)
 * 4) activity recovery journal entry (auth_required / captcha_required)
 */
export function extractAccountFailureEvidence(acc, { quarantineEntry = null, journalEntries = null, now = Date.now() } = {}) {
    const credsChangedAt = Number(acc?.checkinState?.credentialsChangedAt || 0);

    if (quarantineEntry) {
        return {
            source: 'quarantine',
            rawMessage: String(quarantineEntry.lastProbeMessage || quarantineEntry.reason || acc?.lastError || ''),
            category: quarantineEntry.category === 'risk_blocked' ? 'risk_blocked' : 'auth_401',
            detectedAt: Number(quarantineEntry.lastProbedAt || quarantineEntry.quarantinedAt || acc?.updatedAt || now),
        };
    }

    const lastErr = String(acc?.lastError || '').trim();
    if (lastErr) {
        return {
            source: 'last_error',
            rawMessage: lastErr,
            category: null,
            detectedAt: Number(acc?.updatedAt || now),
        };
    }

    // Check checkinState failure when newer than last credential change (or no cred change recorded)
    const cs = acc?.checkinState || {};
    const csAt = Number(cs.lastRunAt || 0);
    if (cs.lastSuccess === false && cs.lastMessage && (!credsChangedAt || !csAt || csAt >= credsChangedAt)) {
        return {
            source: 'checkin_state',
            rawMessage: String(cs.lastMessage),
            category: null,
            detectedAt: csAt || Number(acc?.updatedAt || now),
        };
    }

    // Check persisted activity recovery journal for auth_required / captcha_required
    if (Array.isArray(journalEntries) && journalEntries.length > 0) {
        const hit = journalEntries.find(
            (e) =>
                e &&
                e.accountId === acc?.id &&
                (e.state === 'auth_required' || e.state === 'captcha_required') &&
                (!credsChangedAt || !e.at || Number(e.at) >= credsChangedAt),
        );
        if (hit) {
            return {
                source: 'activity_journal',
                rawMessage:
                    hit.state === 'captcha_required'
                        ? `活动 ${hit.activityId || ''} 触发滑块/人机验证 (captcha_required)`
                        : `活动 ${hit.activityId || ''} 返回 401/鉴权失效 (auth_required)`,
                category: hit.state === 'captcha_required' ? 'captcha_required' : 'auth_401',
                detectedAt: Number(hit.at || acc?.updatedAt || now),
            };
        }
    }

    return null;
}

/**
 * Authoritative per-account status & annotation classifier.
 * Guarantees EVERY disabled, 401, risk-controlled, banned, proxy-blocked, captcha-gated,
 * quota-exhausted, or cooled-down account has an unambiguous, machine- and human-readable badge.
 */
export function diagnoseAccountStatus(
    acc,
    {
        quarantineEntry = null,
        liveStrike = null,
        proxy = null,
        proxyMissing = false,
        modelCooldowns = [],
        limitStatus = null,
        journalEntries = null,
        now = Date.now(),
    } = {},
) {
    const enabled = Boolean(acc?.enabled);
    const hasMissingProxy = Boolean(proxyMissing || (acc?.proxyMode === 'bound' && !acc?.proxyId));
    const proxyDown = Boolean(acc?.proxyMode === 'bound' && proxy && (proxy.probeOk === false || proxy.probeOk === 0));
    const activeModelCds = Array.isArray(modelCooldowns)
        ? modelCooldowns.filter((c) => Number(c?.cooldownUntil || 0) > now)
        : [];
    const inAccountCooldown = Boolean(acc?.cooldownUntil && Number(acc.cooldownUntil) > now);
    const evidence = extractAccountFailureEvidence(acc, { quarantineEntry, journalEntries, now });
    const rawMsg = evidence?.rawMessage || '';
    const cleanReason = sanitizeDiagnosticMessage(rawMsg);
    const strikes = Number(liveStrike?.count || 0);
    const probeCount = Number(quarantineEntry?.probeCount || 0);
    const nextProbeAt = quarantineEntry?.nextProbeAt ? Number(quarantineEntry.nextProbeAt) : null;

    const build = (fields) => ({
        quarantined: Boolean(quarantineEntry),
        quarantineCategory: quarantineEntry?.category || null,
        strikes,
        probeCount,
        nextProbeAt,
        source: evidence?.source || (enabled ? 'runtime' : 'manual'),
        detectedAt: evidence?.detectedAt || Number(acc?.updatedAt || 0) || null,
        rawDetail: rawMsg ? String(rawMsg).slice(0, 400) : '',
        ...fields,
    });

    // 1. Proxy Fail-Closed missing bound proxy
    if (hasMissingProxy || PROXY_MISSING_PATTERN.test(rawMsg)) {
        return build({
            code: 'proxy_missing',
            severity: 'danger',
            label: '代理缺失阻断',
            shortTag: '代理阻断',
            reason: cleanReason || '绑定的代理节点已被删除，已保持 Fail-Closed 停用防直连泄漏',
            recommendedAction: 'bind_proxy',
            actionLabel: '重新绑定代理',
            isAuthOrRisk: false,
        });
    }

    // 2. Risk-Control / Ban / Suspended (highest priority among auth/risk signals!)
    if (quarantineEntry?.category === 'risk_blocked' || RISK_OR_BAN_PATTERN.test(rawMsg)) {
        return build({
            code: 'risk_blocked',
            severity: 'danger',
            label: enabled ? '触发风控警告' : '风控封控',
            shortTag: '风控封控',
            reason: cleanReason || '上游触发风控/封禁或账号异常拦截，已自动隔断并保留凭据',
            recommendedAction: enabled ? 'check_official' : 'probe_recovery',
            actionLabel: enabled ? '核实账号状态' : '试探解封 / 重登',
            isAuthOrRisk: true,
        });
    }

    // 3. Refresh Token Permanently Revoked / Session Revoked
    if (TOKEN_REVOKED_PATTERN.test(rawMsg)) {
        return build({
            code: 'token_revoked',
            severity: 'danger',
            label: '令牌已吊销',
            shortTag: '令牌吊销',
            reason: cleanReason || '刷新令牌或会话已被上游吊销/失效，需重新登录恢复',
            recommendedAction: 'relogin',
            actionLabel: '重新登录',
            isAuthOrRisk: true,
        });
    }

    // 4. 401 Unauthorized / Auth Expired
    if (quarantineEntry?.category === 'auth_401' || evidence?.category === 'auth_401' || AUTH_401_PATTERN.test(rawMsg)) {
        return build({
            code: 'auth_401',
            severity: 'danger',
            label: enabled ? '401 鉴权异常' : '401 鉴权失效',
            shortTag: '401 失效',
            reason: cleanReason || '上游返回 HTTP 401 鉴权失效，请刷新凭证或重新登录',
            recommendedAction: enabled ? 'refresh_token' : 'probe_recovery',
            actionLabel: enabled ? '刷新凭证 / 重登' : '试探解封 / 重登',
            isAuthOrRisk: true,
        });
    }

    // 5. Captcha / Human Verification Required
    if (evidence?.category === 'captcha_required' || CAPTCHA_PATTERN.test(rawMsg)) {
        return build({
            code: 'captcha_required',
            severity: 'warn',
            label: '需人机验证',
            shortTag: '需验证码',
            reason: cleanReason || '触发上游滑块/人机校验，需人工完成验证',
            recommendedAction: 'solve_captcha',
            actionLabel: '完成人机验证',
            isAuthOrRisk: false,
        });
    }

    // 6. Disabled for non-auth reasons
    if (!enabled) {
        if (LIMIT_DISABLE_PATTERN.test(rawMsg)) {
            return build({
                code: 'limit_reached',
                severity: 'warn',
                label: '限额自动停用',
                shortTag: '限额停用',
                reason: cleanReason || '触发声明式限额已自动停用',
                recommendedAction: 'enable',
                actionLabel: '调整限额后启用',
                isAuthOrRisk: false,
            });
        }
        if (LOCAL_ENGINE_PATTERN.test(rawMsg)) {
            return build({
                code: 'engine_offline',
                severity: 'warn',
                label: '本地引擎未运行',
                shortTag: '引擎离线',
                reason: cleanReason,
                recommendedAction: 'enable',
                actionLabel: '启动引擎后启用',
                isAuthOrRisk: false,
            });
        }
        if (cleanReason) {
            return build({
                code: 'disabled_error',
                severity: 'danger',
                label: '异常停用',
                shortTag: '异常停用',
                reason: cleanReason,
                recommendedAction: 'relogin',
                actionLabel: '排查并重登',
                isAuthOrRisk: false,
            });
        }
        return build({
            code: 'manual_disabled',
            severity: 'info',
            label: '手动停用',
            shortTag: '手动停用',
            reason: '账号当前已手动停用（凭据与余额完整保留）',
            recommendedAction: 'enable',
            actionLabel: '启用账号',
            isAuthOrRisk: false,
        });
    }

    // 7. Enabled accounts with runtime issues
    if (proxyDown) {
        return build({
            code: 'proxy_down',
            severity: 'danger',
            label: '代理节点异常',
            shortTag: '代理异常',
            reason: sanitizeDiagnosticMessage(proxy?.lastError || `绑定代理「${proxy?.label || acc.proxyId}」探活失败`),
            recommendedAction: 'bind_proxy',
            actionLabel: '切换健康代理',
            isAuthOrRisk: false,
        });
    }

    if (acc?.remainCredits !== null && Number(acc?.remainCredits) <= 0 && !acc?.quotaDetail?.unlimited) {
        return build({
            code: 'quota_exhausted',
            severity: 'danger',
            label: '额度耗尽',
            shortTag: '额度耗尽',
            reason: '账号当前剩余额度为 0，已自动跳过路由',
            recommendedAction: 'topup',
            actionLabel: '签到/充值补充',
            isAuthOrRisk: false,
        });
    }

    if (limitStatus?.limited) {
        return build({
            code: 'limit_reached',
            severity: 'warn',
            label: limitStatus.action === 'auto-disable' ? '限额停用' : '限额跳过',
            shortTag: '限额保护',
            reason: sanitizeDiagnosticMessage(limitStatus.reason || '已触发账号配额保护上限'),
            recommendedAction: null,
            actionLabel: null,
            isAuthOrRisk: false,
        });
    }

    if (inAccountCooldown || activeModelCds.length > 0) {
        const firstReason = sanitizeDiagnosticMessage(activeModelCds[0]?.reason || rawMsg || '上游限流/临时退避冷却中');
        return build({
            code: 'cooldown',
            severity: 'warn',
            label: '限流冷却中',
            shortTag: '冷却中',
            reason: firstReason,
            recommendedAction: 'clear_cooldown',
            actionLabel: '立即解冻',
            isAuthOrRisk: false,
        });
    }

    if (cleanReason || QUOTA_EXHAUSTED_PATTERN.test(rawMsg)) {
        return build({
            code: 'error_active',
            severity: 'warn',
            label: '存在报错',
            shortTag: '有报错',
            reason: cleanReason,
            recommendedAction: 'refresh_token',
            actionLabel: '查看报错',
            isAuthOrRisk: false,
        });
    }

    return build({
        code: 'healthy',
        severity: 'ok',
        label: '运行中',
        shortTag: '正常',
        reason: '',
        recommendedAction: null,
        actionLabel: null,
        isAuthOrRisk: false,
    });
}

export function summarizeDiagnoses(diagnoses = []) {
    const counts = {
        totalIssues: 0,
        riskBlocked: 0,
        auth401: 0,
        tokenRevoked: 0,
        authOrRiskTotal: 0,
        captchaRequired: 0,
        proxyBlocked: 0,
        quotaExhausted: 0,
        cooldown: 0,
        manualDisabled: 0,
        otherError: 0,
    };
    for (const d of diagnoses) {
        if (!d || d.code === 'healthy') continue;
        if (d.code === 'manual_disabled') {
            counts.manualDisabled++;
            continue;
        }
        counts.totalIssues++;
        if (d.code === 'risk_blocked') {
            counts.riskBlocked++;
            counts.authOrRiskTotal++;
        } else if (d.code === 'auth_401') {
            counts.auth401++;
            counts.authOrRiskTotal++;
        } else if (d.code === 'token_revoked') {
            counts.tokenRevoked++;
            counts.authOrRiskTotal++;
        } else if (d.code === 'captcha_required') {
            counts.captchaRequired++;
        } else if (d.code === 'proxy_missing' || d.code === 'proxy_down') {
            counts.proxyBlocked++;
        } else if (d.code === 'quota_exhausted') {
            counts.quotaExhausted++;
        } else if (d.code === 'cooldown') {
            counts.cooldown++;
        } else {
            counts.otherError++;
        }
    }
    return counts;
}
