import crypto from 'node:crypto';
import type {
  AccountRecord,
  ChannelActivityResult,
  QuotaPackageItem,
  RemoteModelCatalogItem,
} from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import {
  buildZCodeBillingHeaders,
  buildZCodeIdentityHeaders,
  decodeJwtUserId,
  getEffectiveZCodeAppVersion,
  setResolvedZCodeAppVersion,
  updateZCodeEndpointMapping,
  ZCODE_CLIENT_PLATFORM,
  ZCODE_LANGUAGE,
  ZCODE_OS_CATEGORY,
  ZCODE_OS_VERSION,
  ZCODE_REGIONS,
  ZCODE_TIMEZONE,
} from './disguise.js';
import { zcodeCaptchaPool } from './captcha-pool.js';

const PLAN_FAIL_LABEL: Record<number, string> = {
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

export interface ZCodeParsedPlan {
  planId: string;
  name: string;
  description: string;
  priority: number;
  startsAt: number | null;
  endsAt: number | null;
  period: 'daily' | 'weekly' | 'other';
  totalUnits: number;
  source?: 'billing_preview' | 'marketing_touch' | 'start_plan_preview';
}

function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number' && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (!Number.isNaN(asNum) && asNum > 0) return asNum < 1e12 ? asNum * 1000 : asNum;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function classifyPlanPeriod(raw: Record<string, any>): 'daily' | 'weekly' | 'other' {
  const text = `${raw.name || ''} ${raw.description || ''} ${raw.plan_id || raw.planId || ''} ${JSON.stringify(raw.entitlements || [])}`.toLowerCase();
  if (text.includes('weekly') || text.includes('每周') || text.includes('周特惠') || text.includes('周套餐')) {
    return 'weekly';
  }
  if (
    text.includes('daily') ||
    text.includes('每日') ||
    text.includes('当日') ||
    text.includes('1亿') ||
    text.includes('start-plan') ||
    text.includes('start plan')
  ) {
    return 'daily';
  }
  return 'other';
}

export function parseZCodePlan(
  raw: Record<string, any>,
  source: ZCodeParsedPlan['source'] = 'billing_preview'
): ZCodeParsedPlan | null {
  const planId = String(raw.plan_id ?? raw.planId ?? '').trim();
  if (!planId) return null;
  const ents = Array.isArray(raw.entitlements) ? (raw.entitlements as Record<string, any>[]) : [];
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

function isOwnedPlanActiveOrPending(plan: Record<string, any>, nowMs: number): boolean {
  const status = String(plan.status || '').trim().toLowerCase();
  if (status === 'expired' || status === 'cancelled' || status === 'canceled' || status === 'revoked') {
    return false;
  }
  const endsAt = parseTimestamp(plan.ends_at ?? plan.endsAt);
  if (endsAt && endsAt <= nowMs) return false;
  return true;
}

function extractMarketingClaimPlans(root: unknown): ZCodeParsedPlan[] {
  const found: ZCodeParsedPlan[] = [];
  const seen = new Set<string>();

  const walk = (node: unknown, titleHint = ''): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, titleHint);
      return;
    }
    const obj = node as Record<string, any>;
    const nextTitle = String(obj.title || obj.headline || obj.name || titleHint || '').trim();
    const actionType = String(obj.type || obj.action_type || '').trim().toLowerCase();
    if (actionType === 'claim_plan' || actionType === 'claim_zcode_plan') {
      const pid = String(obj.planId ?? obj.plan_id ?? obj.args?.plan_id ?? obj.args?.planId ?? '').trim();
      if (pid && !seen.has(pid)) {
        seen.add(pid);
        const parsed = parseZCodePlan(
          {
            plan_id: pid,
            name: nextTitle || pid,
            description: String(obj.subtitle || obj.description || '营销弹窗可领取套餐'),
            priority: 100,
          },
          'marketing_touch'
        );
        if (parsed) found.push(parsed);
      }
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') walk(val, nextTitle);
    }
  };

  walk(root);
  return found;
}

function parseReasoningLevels(rawReasoning: any): string[] | undefined {
  if (!rawReasoning || typeof rawReasoning !== 'object') return undefined;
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const MANIFEST_VERSION_TTL_MS = 6 * 3600_000;
let lastManifestCheckAt = 0;

export class ZCodeActivityRunner {
  constructor(
    private readonly transport: AccountTransport,
    private readonly region: 'cn' | 'intl'
  ) {}

  private get bases() {
    return ZCODE_REGIONS[this.region];
  }

  private get isTestEnv(): boolean {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  }

  /**
   * Auto-discovers latest official ZCode desktop version from /api/v1/releases/electron/manifest
   * (cached 6h; env ZCODE_APP_VERSION or explicit override always takes precedence).
   */
  async resolveAppVersion(account: AccountRecord, override?: string): Promise<string> {
    const explicit = (override || '').trim();
    if (explicit && /^[0-9][0-9A-Za-z._-]{0,31}$/.test(explicit)) return explicit;
    if ((process.env.ZCODE_APP_VERSION || '').trim()) return getEffectiveZCodeAppVersion();
    const now = Date.now();
    if (!this.isTestEnv && now - lastManifestCheckAt > MANIFEST_VERSION_TTL_MS) {
      lastManifestCheckAt = now;
      try {
        const fp = ensureAccountFingerprint(account);
        const url = `${this.bases.oauthBase}/releases/electron/manifest?platform=windows-x86_64&device_mid=${encodeURIComponent(fp.deviceMid || '')}&channel=1`;
        const res = await this.transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url,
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
      } catch {
        // Best-effort; keep default 4.0.0
      }
    }
    return getEffectiveZCodeAppVersion();
  }

  private async requestJsonWith429Retry(
    account: AccountRecord,
    opts: Parameters<AccountTransport['requestJson']>[1],
    allowRetry429 = true
  ) {
    let res = await this.transport.requestJson<Record<string, any>>(account, opts);
    if (allowRetry429 && res.status === 429) {
      if (!this.isTestEnv) await sleep(1200);
      res = await this.transport.requestJson<Record<string, any>>(account, opts);
    }
    return res;
  }

  /**
   * Exact 1:1 activation.rs: POST https://zcode.z.ai/api/v1/event/report
   * NO auth headers, NO X-Device-Mid header; fires app_launch then app_daily_active.
   */
  async reportActivation(account: AccountRecord, appVersionOverride?: string): Promise<{ ok: boolean; error?: string }> {
    const jwt = String(account.credentials.jwt || '').trim();
    const userId = String(account.credentials.userId || decodeJwtUserId(jwt) || '').trim();
    if (!userId) return { ok: false, error: '账号缺少 userId（无法从 JWT 解出），无法上报设备日活' };
    const fp = ensureAccountFingerprint(account);
    const appVer = await this.resolveAppVersion(account, appVersionOverride);
    const url = `${this.bases.oauthBase}/event/report`;

    let lastErr: string | undefined;
    let anyOk = false;
    const clientTimezone = this.region === 'intl' ? 'America/Los_Angeles' : ZCODE_TIMEZONE;
    const clientLanguage = this.region === 'intl' ? 'en-US' : ZCODE_LANGUAGE;
    const screenResolution =
      typeof fp.screenResolution === 'string' && fp.screenResolution.trim()
        ? fp.screenResolution.trim()
        : '1920x1080';

    for (let idx = 0; idx < 2; idx++) {
      const ev = idx === 0 ? 'app_launch' : 'app_daily_active';
      if (idx > 0 && !this.isTestEnv) {
        await sleep(300 + crypto.randomInt(0, 500));
      }
      try {
        const res = await this.transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url,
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
            device_mid: fp.deviceMid!,
            mac_id: '',
            marketing_params: '{}',
          },
          timeoutMs: 10_000,
        });
        if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
          anyOk = true;
        } else {
          lastErr = String(res.data?.msg || `HTTP ${res.status}`);
        }
      } catch (err: any) {
        lastErr = err?.message || String(err);
      }
    }
    return anyOk ? { ok: true } : { ok: false, error: lastErr || '日活上报失败' };
  }

  /** Raw fetch of GET https://zcode.z.ai/api/v1/client/configs (captcha, startPlanPreview, builtinModels, CDN provider config) */
  private async fetchClientConfigsRaw(
    account: AccountRecord,
    appVersionOverride?: string
  ): Promise<{
    ok: boolean;
    status: number;
    data: Record<string, any>;
  }> {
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
      } else {
        zcodeCaptchaPool.setConfig({ enabled: false, prefix: '', sceneId: '', region, skipModelRequest }, this.region);
      }
    }
    return { ok, status: res.status, data };
  }

  /** GET https://zcode.z.ai/api/v1/client/configs?app_version=...&platform=... (anonymous) */
  async getCaptchaConfig(account: AccountRecord): Promise<ChannelActivityResult> {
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
  private async fetchBillingBalanceRaw(
    account: AccountRecord,
    appVersionOverride?: string
  ): Promise<{
    ok: boolean;
    status: number;
    code?: number;
    authFailed?: boolean;
    serverTime: number | null;
    plans: Record<string, any>[];
    balances: Record<string, any>[];
    data: Record<string, any>;
    error?: string;
  }> {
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

  /** Best-effort probe of GET https://zcode.z.ai/api/v1/marketing/touch?seq=1 for active campaign plan claims */
  private async fetchMarketingClaimPlans(
    account: AccountRecord,
    appVersionOverride?: string
  ): Promise<ZCodeParsedPlan[]> {
    try {
      const appVer = await this.resolveAppVersion(account, appVersionOverride);
      const res = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: `${this.bases.oauthBase}/marketing/touch?seq=1`,
        headers: buildZCodeBillingHeaders(account, undefined, appVer),
        timeoutMs: 10_000,
      });
      if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
        const deliveries = res.data?.data?.deliveries;
        if (Array.isArray(deliveries) && deliveries.length > 0) {
          return extractMarketingClaimPlans(deliveries);
        }
      }
    } catch {
      // Best-effort only
    }
    return [];
  }

  async previewPlans(
    account: AccountRecord,
    opts?: { skipAutoActivate?: boolean; appVersion?: string }
  ): Promise<{
    plans: ZCodeParsedPlan[];
    ownedPlans: Record<string, any>[];
    appVersion?: string;
    notDeployed?: boolean;
    error?: string;
  }> {
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { plans: [], ownedPlans: [], error: '缺少 JWT 凭证，无法探测套餐' };

    const appVer = await this.resolveAppVersion(account, opts?.appVersion);
    const nowMs = Date.now();
    // 1. Authoritative owned plans live on GET /api/v1/zcode-plan/billing/balance (data.plans)
    let ownedPlans: Record<string, any>[] = [];
    try {
      const bal = await this.fetchBillingBalanceRaw(account, appVer);
      if (bal.authFailed) {
        return { plans: [], ownedPlans: [], appVersion: appVer, error: bal.error };
      }
      if (bal.ok) {
        ownedPlans = bal.plans;
      }
    } catch {
      // Continue to preview/config probes
    }

    const headers = buildZCodeBillingHeaders(account, undefined, appVer);
    const url = `${this.bases.billingBase}/billing/preview?app_version=${encodeURIComponent(appVer)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;

    const checkPreviewErr = (r: { status: number; data: Record<string, any> | null; rawText: string }) => {
      if (r.status === 404) return { notDeployed: true };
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

    const queryPreview = () =>
      this.requestJsonWith429Retry(account, {
        method: 'GET',
        url,
        headers,
        timeoutMs: 15_000,
      });

    let res = await queryPreview();
    const err1 = checkPreviewErr(res);
    if (err1?.error) return { plans: [], ownedPlans, appVersion: appVer, error: err1.error };

    let previewNotDeployed = Boolean(err1?.notDeployed);
    let rawPreviewPlans: Record<string, any>[] = Array.isArray(res.data?.data?.plans) ? res.data.data.plans : [];
    if (Array.isArray(res.data?.data?.owned_plans) && res.data.data.owned_plans.length > 0 && ownedPlans.length === 0) {
      ownedPlans = res.data.data.owned_plans;
    }

    // 2. Also inspect ZCode 3.18+/4.0+ marketing/touch deliveries for real claim_plan campaigns
    // NOTE: Do NOT inject client/configs.startPlanPreview ("zcode-v3-start-plan") as a claimable plan:
    // upstream /billing/claim returns code=1001 ("套餐不存在或已下架") for zcode-v3-start-plan.
    const marketingPlans = await this.fetchMarketingClaimPlans(account, appVer);

    const activeOwnedIds = new Set(
      ownedPlans
        .filter((p) => isOwnedPlanActiveOrPending(p, nowMs))
        .map((p) => String(p.plan_id ?? p.planId ?? '').trim())
        .filter(Boolean)
    );

    // Auto-activate and re-probe billing/preview once ONLY when nothing was discovered yet
    if (
      !previewNotDeployed &&
      !err1?.rateLimited &&
      rawPreviewPlans.length === 0 &&
      marketingPlans.length === 0 &&
      !opts?.skipAutoActivate
    ) {
      await this.reportActivation(account, appVer);
      res = await queryPreview();
      const err2 = checkPreviewErr(res);
      if (err2?.error) return { plans: [], ownedPlans, appVersion: appVer, error: err2.error };
      if (err2?.notDeployed) previewNotDeployed = true;
      rawPreviewPlans = Array.isArray(res.data?.data?.plans) ? res.data.data.plans : [];
    }

    const merged: ZCodeParsedPlan[] = [];
    const seenIds = new Set<string>();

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
      return { plans: [], ownedPlans, appVersion: appVer, notDeployed: true };
    }
    return { plans: merged, ownedPlans, appVersion: appVer };
  }

  async claimPlan(
    account: AccountRecord,
    params?: {
      planId?: string;
      periodFilter?: 'daily' | 'weekly';
      captchaVerifyParam?: string;
      captchaRegion?: string;
      appVersion?: string;
    }
  ): Promise<ChannelActivityResult> {
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { success: false, message: '领取套餐需要 JWT 凭证' };

    const appVer = await this.resolveAppVersion(account, params?.appVersion);
    const hasInlineCaptcha = Boolean((params?.captchaVerifyParam || '').trim());
    // Skip redundant activation report during immediate 3007 captcha retry (preserves single-use token TTL & avoids 429)
    if (!hasInlineCaptcha) {
      await this.reportActivation(account, appVer);
    }

    let targetPlan: ZCodeParsedPlan | null = null;
    let targetPlanId = (params?.planId || '').trim();

    if (!targetPlanId) {
      const preview = await this.previewPlans(account, { skipAutoActivate: true, appVersion: appVer });
      if (preview.error) return { success: false, message: preview.error };
      if (preview.notDeployed) {
        return {
          success: false,
          message: `上游当前未开放活动领取窗口（ZCode/${appVer}，HTTP 404）；如有专属活动码可在参数中手动指定 planId`,
        };
      }
      const pool =
        params?.periodFilter === 'weekly'
          ? preview.plans.filter((p) => p.period === 'weekly')
          : params?.periodFilter === 'daily'
          ? preview.plans.filter((p) => p.period === 'daily' || p.period === 'other')
          : preview.plans;

      if (pool.length === 0) {
        const activeOwned = preview.ownedPlans.filter((p) => isOwnedPlanActiveOrPending(p, Date.now()));
        if (activeOwned.length > 0 && params?.periodFilter !== 'weekly') {
          const names = activeOwned
            .map((p) => String(p.name || p.plan_name || p.plan_id || 'Start Plan'))
            .join('、');
          return {
            success: true,
            alreadyCompleted: true,
            message: `当前暂无新的可领活动套餐（已拥有 ${activeOwned.length} 个生效中套餐：${names}）`,
          };
        }
        return {
          success: false,
          message:
            params?.periodFilter === 'weekly'
              ? `智谱上游当前未开放新的每周活动套餐（已按 ZCode/${appVer} 实测探测无投放；如有活动 planId 可手动填写）`
              : `智谱上游当前未开放新的免费/活动领取套餐（已按 ZCode/${appVer} 探测 billing/preview 与 marketing/touch 均为空，账号生效套餐 0 个；待官方开启新活动后即可一键领取）`,
          data: { plans: preview.plans, ownedPlans: preview.ownedPlans, appVersion: appVer },
        };
      }
      pool.sort((a, b) => b.priority - a.priority);
      targetPlan = pool[0];
      targetPlanId = targetPlan.planId;
    }

    const extraHeaders: Record<string, string> = {};
    let captchaParam = (params?.captchaVerifyParam || '').trim();
    let captchaRegion = (params?.captchaRegion || '').trim();
    if (!captchaParam) {
      const pooled = zcodeCaptchaPool.take(this.region);
      if (pooled) {
        captchaParam = pooled.param;
        captchaRegion = pooled.region;
      }
    }
    if (captchaParam) {
      const resolvedRegion =
        captchaRegion ||
        zcodeCaptchaPool.getConfig(this.region)?.region ||
        (this.region === 'intl' ? 'ga' : 'cn');
      extraHeaders['X-Aliyun-Captcha-Verify-Param'] = captchaParam;
      if (resolvedRegion) {
        extraHeaders['X-Aliyun-Captcha-Verify-Region'] = resolvedRegion;
      }
    }

    const res = await this.requestJsonWith429Retry(
      account,
      {
        method: 'POST',
        url: `${this.bases.billingBase}/billing/claim`,
        headers: buildZCodeBillingHeaders(account, extraHeaders, appVer),
        body: { plan_id: targetPlanId },
        timeoutMs: 15_000,
      },
      !captchaParam
    );

    const rawCode = res.data?.code;
    const code =
      typeof rawCode === 'number'
        ? rawCode
        : typeof rawCode === 'string' && /^\d+$/.test(rawCode)
        ? Number(rawCode)
        : res.status >= 200 && res.status < 300
        ? 0
        : res.status;

    const planResp = res.data?.data?.plan;
    // Match official ZCode 3.18.2 claimManualPlan: success requires code === 0 AND data.plan present
    if (res.status >= 200 && res.status < 300 && code === 0 && planResp) {
      const fallbackExpiry =
        parseTimestamp(planResp?.ends_at) ??
        targetPlan?.endsAt ??
        (params?.periodFilter === 'weekly' ? Date.now() + 7 * 86400_000 : Date.now() + 24 * 3600_000);
      const packages: QuotaPackageItem[] = targetPlan
        ? [
            {
              id: targetPlan.planId,
              name: targetPlan.name,
              total: targetPlan.totalUnits || 100,
              remain: targetPlan.totalUnits || 100,
              used: 0,
              expiresAt: fallbackExpiry,
            },
          ]
        : [];

      let mergedQuota: ChannelActivityResult['quotaUpdate'] = {
        nearestExpiryAt: fallbackExpiry,
        remainCredits: targetPlan?.totalUnits || undefined,
        planName: targetPlan?.name || String(planResp.plan_id || targetPlanId),
        packages: packages.length > 0 ? packages : undefined,
        updatedAt: Date.now(),
      };
      try {
        const fullBal = await this.fetchBalance(account, { skipCodingPlanMonitor: true });
        if (
          fullBal?.success &&
          fullBal.quotaUpdate &&
          (fullBal.quotaUpdate.remainKnown || (fullBal.quotaUpdate.packages?.length ?? 0) > 0)
        ) {
          mergedQuota = fullBal.quotaUpdate;
        }
      } catch {
        // fall back to claimed plan metadata
      }

      const curMode = String(account.credentials.zcodePlan || account.credentials.zcode_plan || 'coding-plan');
      const modeTip =
        curMode !== 'start-plan'
          ? '（提示：若该号无付费 Coding Plan，请将账号「默认对话通道」切为 start-plan 以使用免费额度）'
          : '';
      return {
        success: true,
        message: `成功领取套餐：${targetPlan?.name || targetPlanId}${modeTip}`,
        rewardSummary: targetPlan?.name || targetPlanId,
        quotaUpdate: mergedQuota,
        data: res.data ?? undefined,
      };
    }

    if (code === 1003) {
      let quotaUpdate: ChannelActivityResult['quotaUpdate'] | undefined;
      try {
        const bal = await this.fetchBalance(account, { skipCodingPlanMonitor: true });
        if (bal.success && bal.quotaUpdate) quotaUpdate = bal.quotaUpdate;
      } catch {
        // best-effort
      }
      return {
        success: true,
        alreadyCompleted: true,
        message: `套餐 [${targetPlan?.name || targetPlanId}] 已经领取过 (1003)`,
        quotaUpdate,
      };
    }

    if (code === 3007) {
      zcodeCaptchaPool.noteChallenge(this.region);
      let captchaConfig = zcodeCaptchaPool.getConfig(this.region);
      if (!captchaConfig) {
        try {
          const cfgRes = await this.getCaptchaConfig(account);
          if (cfgRes.data?.prefix && cfgRes.data?.sceneId) {
            captchaConfig = {
              enabled: Boolean(cfgRes.data.enabled),
              prefix: String(cfgRes.data.prefix),
              sceneId: String(cfgRes.data.sceneId),
              region: String(cfgRes.data.region || (this.region === 'intl' ? 'ga' : 'cn')),
              skipModelRequest: Boolean(cfgRes.data.skipModelRequest),
            };
          }
        } catch {
          // ignore
        }
      }
      return {
        success: false,
        message: `领取 [${targetPlan?.name || targetPlanId}] 需要完成阿里云滑块验证 (3007)`,
        data: {
          code: 3007,
          captchaRequired: true,
          planId: targetPlanId,
          captchaConfig,
          raw: res.data ?? null,
        },
      };
    }

    if (res.status === 429 || code === 3002) {
      return {
        success: false,
        message: `套餐领取受限 [${targetPlanId}] (HTTP ${res.status}): 请求过于频繁，请 5~10 秒后重试`,
        data: res.data ?? undefined,
      };
    }

    const upstreamDetail = String(res.data?.data?.message || res.data?.msg || res.data?.message || '').trim();
    const label = PLAN_FAIL_LABEL[code] || upstreamDetail || (code === 0 ? '上游未返回有效套餐数据' : `code=${code}`);
    const detail = upstreamDetail && upstreamDetail !== label ? `${label} (${upstreamDetail})` : label;
    return {
      success: false,
      message: `套餐领取失败 [${targetPlanId}] (${code}): ${detail}`,
      data: res.data ?? undefined,
    };
  }

  /** Queries real https://zcode.z.ai/api/v1/zcode-plan/billing/balance + optional coding-plan monitor quota enrichment */
  async fetchBalance(
    account: AccountRecord,
    opts?: { skipCodingPlanMonitor?: boolean }
  ): Promise<ChannelActivityResult> {
    const jwt = String(account.credentials.jwt || '').trim();
    const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
    const now = Date.now();

    let billingResult: ChannelActivityResult | null = null;
    let billingHasActiveData = false;
    let billingError: string | undefined;

    if (jwt) {
      const balRes = await this.fetchBillingBalanceRaw(account);
      if (balRes.ok) {
        const balances = balRes.balances;
        const activePlans = balRes.plans.filter((p) => isOwnedPlanActiveOrPending(p, now));
        const packages: QuotaPackageItem[] = balances.map((b) => {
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
            const ents: Record<string, any>[] = Array.isArray(p.entitlements) ? p.entitlements : [];
            const effectiveMsList = ents
              .map((e) => parseTimestamp(e.effective_at))
              .filter((t): t is number => t !== null);
            const isPending =
              effectiveMsList.length > 0 && effectiveMsList.every((t) => t > serverTimeMs);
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
          .sort((a, b) => a.expiresAt! - b.expiresAt!);
        const planNames = activePlans
          .map((p) => String(p.name || p.plan_id || 'Start Plan'))
          .filter(Boolean);
        billingHasActiveData = balances.length > 0 || activePlans.length > 0;

        billingResult = {
          success: true,
          message: billingHasActiveData
            ? balances.length > 0
              ? `ZCode 剩余额度 ${remain.toLocaleString()} / ${total.toLocaleString()}（${balances.length} 个额度桶${planNames.length ? ` · ${planNames.join('、')}` : ''}）`
              : `已拥有 ${activePlans.length} 个 ZCode 套餐（${planNames.join('、')}），额度桶待生效或未消耗`
            : '已查询：当前账号暂无生效中的 ZCode 免费体验套餐，也未开通付费 Coding Plan',
          rewardSummary: billingHasActiveData
            ? balances.length > 0
              ? `剩余 ${remain.toLocaleString()}`
              : `${activePlans.length} 个套餐`
            : '暂无生效套餐',
          quotaUpdate: {
            remain: balances.length > 0 ? remain : 0,
            remainKnown: true,
            total: balances.length > 0 ? total : 0,
            used: balances.length > 0 ? used : 0,
            planName: planNames[0] || (billingHasActiveData ? 'Start Plan' : '无生效套餐'),
            nearestExpiryAt: expiring[0]?.expiresAt ?? null,
            expiringRemain: expiring[0]?.remain ?? 0,
            packages,
            remainCredits: balances.length > 0 ? remain : 0,
            updatedAt: now,
          },
          data: balRes.data,
        };

        if (billingHasActiveData || !apiKey || opts?.skipCodingPlanMonitor) {
          return billingResult;
        }
      } else {
        billingError = balRes.error;
        if (balRes.authFailed && !apiKey) {
          return { success: false, message: balRes.error || 'JWT 登录态已失效，请重新登录' };
        }
      }
    }

    // Optional enrichment / fallback: paid coding-plan monitor quota endpoint
    if (!apiKey) {
      if (billingResult) return billingResult;
      return { success: false, message: billingError || '账号缺少 JWT 与 API Key，无法查询额度' };
    }

    const appVer = await this.resolveAppVersion(account);
    const monitorUrl = `${this.bases.monitorBase}/api/monitor/usage/quota/limit`;
    const monitorBaseHeaders = {
      Accept: 'application/json',
      'User-Agent': `ZCode/${appVer}`,
      'HTTP-Referer': 'https://zcode.z.ai',
    };
    let monRes = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url: monitorUrl,
      headers: { ...monitorBaseHeaders, Authorization: `Bearer ${apiKey}` },
      timeoutMs: 15_000,
    });
    if (monRes.status === 401 || monRes.status === 403) {
      monRes = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: monitorUrl,
        headers: { ...monitorBaseHeaders, Authorization: apiKey },
        timeoutMs: 15_000,
      });
    }

    const monitorFailed =
      monRes.status < 200 ||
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
    const limits: Record<string, any>[] = Array.isArray(d.limits) ? d.limits : [];
    const packages: QuotaPackageItem[] = limits.map((l, i) => {
      const hasExplicitNums = l.usage != null || l.remaining != null || l.currentValue != null;
      const total = hasExplicitNums ? Number(l.usage ?? 100) : 100;
      let remain: number;
      let used: number;
      if (!hasExplicitNums && l.percentage != null && Number.isFinite(Number(l.percentage))) {
        const pct = Math.min(100, Math.max(0, Number(l.percentage)));
        used = Math.round(pct * 100) / 100;
        remain = Math.max(0, Math.round((100 - pct) * 100) / 100);
      } else {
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
      .sort((a, b) => a.expiresAt! - b.expiresAt!);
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
  async syncAgentConfigs(account: AccountRecord): Promise<{
    mappingCount: number;
    models: RemoteModelCatalogItem[];
  }> {
    const appVer = await this.resolveAppVersion(account);
    const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
    const headers: Record<string, string> = {
      ...buildZCodeIdentityHeaders(),
      'User-Agent': `ZCode/${appVer}`,
      'X-ZCode-App-Version': appVer,
      Accept: 'application/json',
    };
    if (apiKey) headers['x-api-key'] = apiKey;

    let mappingCount = 0;
    const rawModels: Record<string, any>[] = [];

    // 1. /api/v1/agent/configs -> proxyEndpoint.mapping (and legacy builtinModels if ever present)
    try {
      const agentUrl = `${this.bases.oauthBase}/agent/configs?app_version=${encodeURIComponent(appVer)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
      const res = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: agentUrl,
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
    } catch {
      // Continue to client/configs
    }

    // 2. /api/v1/client/configs -> authoritative builtinModels + CDN builtin_provider_config_json
    const clientCfg = await this.fetchClientConfigsRaw(account, appVer);
    if (!clientCfg.ok && rawModels.length === 0) {
      throw new Error(`同步 ZCode client/configs 失败 (HTTP ${clientCfg.status})`);
    }
    if (Array.isArray(clientCfg.data?.builtinModels)) {
      rawModels.push(...clientCfg.data.builtinModels);
    }

    const byKey = new Map<string, RemoteModelCatalogItem>();
    const addParsedModel = (m: Record<string, any>) => {
      const rawId = String(m.id || m.model || m.modelId || '').trim();
      if (!rawId) return;
      const normalizedId = rawId.toLowerCase();
      if (byKey.has(normalizedId)) return;
      const rawCredits = m.credits ?? m.multiplier ?? m.rate ?? m.costRatio;
      const credits =
        typeof rawCredits === 'string' && rawCredits.trim()
          ? rawCredits.trim()
          : typeof rawCredits === 'number' && Number.isFinite(rawCredits)
          ? `x${rawCredits}`
          : undefined;
      const maxInputTokens = Number(m.contextWindow ?? m.maxInputTokens ?? m.max_input_tokens ?? 0) || undefined;
      const maxOutputTokens =
        Number(m.maxOutputTokens ?? m.maxCompletionTokens ?? m.maxTokens ?? m.max_output_tokens ?? 0) || undefined;
      const reasoningEfforts = parseReasoningLevels(m.reasoning);
      const defaultEffort =
        typeof m.reasoning?.defaultLevel === 'string'
          ? m.reasoning.defaultLevel
          : typeof m.reasoning?.defaultEffort === 'string'
          ? m.reasoning.defaultEffort
          : undefined;
      byKey.set(normalizedId, {
        modelId: normalizedId,
        upstreamId: normalizedId,
        displayName: String(m.name || m.displayName || rawId),
        aliases: rawId !== normalizedId ? [rawId] : [],
        capabilities: {
          chat: true,
          vision: Boolean(m.capabilities?.vision),
          reasoning: Boolean(reasoningEfforts?.length || m.capabilities?.reasoning),
          tools: m.capabilities?.tools !== false,
          ...(maxInputTokens ? { maxInputTokens } : {}),
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(credits ? { credits } : {}),
          ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
          syncedAt: Date.now(),
        },
      });
    };

    for (const m of rawModels) addParsedModel(m);

    // 3. Best-effort merge of CDN builtin_provider_config_json models (e.g. GLM-5.4)
    const cdnUrl = String(clientCfg.data?.configs?.builtin_provider_config_json || '').trim();
    if (cdnUrl.startsWith('https://')) {
      try {
        const cdnRes = await this.transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: cdnUrl,
          headers: { Accept: 'application/json', 'User-Agent': `ZCode/${appVer}` },
          timeoutMs: 10_000,
        });
        if (cdnRes.status >= 200 && cdnRes.status < 300) {
          const rules: Record<string, any>[] = Array.isArray(cdnRes.data?.config?.providerConfigRules?.templateRules)
            ? cdnRes.data.config.providerConfigRules.templateRules
            : [];
          const targetTemplate = this.bases.providerModelId;
          const matched = rules.find((r) => String(r?.templateId || '') === targetTemplate);
          const ids: string[] = Array.isArray(matched?.config?.builtinModelIds) ? matched.config.builtinModelIds : [];
          for (const rawId of ids) {
            const id = String(rawId || '').trim();
            if (!id) continue;
            addParsedModel({
              modelId: id,
              name: id,
              contextWindow: 1_000_000,
              maxCompletionTokens: 128_000,
              capabilities: { vision: true, tools: true, reasoning: true },
              reasoning: { levels: ['low', 'high', 'max'], defaultLevel: 'max' },
            });
          }
        }
      } catch {
        // Best-effort CDN merge
      }
    }

    return { mappingCount, models: Array.from(byKey.values()) };
  }
}
