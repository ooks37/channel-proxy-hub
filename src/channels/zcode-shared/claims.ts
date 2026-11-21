import crypto from 'node:crypto';
import type { AccountRecord, ChannelActivityResult, QuotaPackageItem } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';
import {
  buildZCodeBillingHeaders,
  decodeJwtUserId,
  ZCODE_APP_VERSION,
  ZCODE_CLIENT_PLATFORM,
  ZCODE_LANGUAGE,
  ZCODE_OS_CATEGORY,
  ZCODE_OS_VERSION,
  ZCODE_REGIONS,
  ZCODE_TIMEZONE,
} from './disguise.js';

const PLAN_FAIL_LABEL: Record<number, string> = {
  1001: '套餐不存在',
  1002: '活动已结束或暂不可领取',
  1003: '已经领取过',
  1004: '不符合领取条件（账号或客户端版本不达标）',
  1005: '今日名额已用完',
  3001: '参数错误（缺少设备标识）',
  3007: '验证码校验未通过',
  401: '请先登录（JWT 已失效）',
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
}

function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number' && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function classifyPlanPeriod(raw: Record<string, any>): 'daily' | 'weekly' | 'other' {
  const text = `${raw.name || ''} ${raw.description || ''} ${JSON.stringify(raw.entitlements || [])}`.toLowerCase();
  if (text.includes('daily') || text.includes('每日') || text.includes('当日') || text.includes('1亿')) {
    return 'daily';
  }
  if (text.includes('weekly') || text.includes('每周') || text.includes('周')) {
    return 'weekly';
  }
  return 'other';
}

export function parseZCodePlan(raw: Record<string, any>): ZCodeParsedPlan | null {
  const planId = String(raw.plan_id ?? raw.planId ?? '').trim();
  if (!planId) return null;
  const ents = Array.isArray(raw.entitlements) ? (raw.entitlements as Record<string, any>[]) : [];
  const totalUnits = ents.reduce((s, e) => s + Number(e.grant_units ?? e.grantUnits ?? 0), 0);
  return {
    planId,
    name: String(raw.name || planId),
    description: String(raw.description || ''),
    priority: Number(raw.priority ?? 0),
    startsAt: parseTimestamp(raw.starts_at ?? raw.startsAt),
    endsAt: parseTimestamp(raw.ends_at ?? raw.endsAt),
    period: classifyPlanPeriod(raw),
    totalUnits,
  };
}

export class ZCodeActivityRunner {
  constructor(
    private readonly transport: AccountTransport,
    private readonly region: 'cn' | 'intl'
  ) {}

  private get bases() {
    return ZCODE_REGIONS[this.region];
  }

  async reportActivation(account: AccountRecord): Promise<{ ok: boolean; error?: string }> {
    const jwt = String(account.credentials.jwt || '').trim();
    const userId = String(account.credentials.userId || decodeJwtUserId(jwt) || '').trim();
    if (!userId) return { ok: false, error: '账号缺少 userId（无法从 JWT 解出），无法上报设备日活' };
    const fp = ensureAccountFingerprint(account);
    const url = `${this.bases.oauthBase}/event/report`;

    for (const ev of ['app_launch', 'app_daily_active']) {
      const res = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json', 'User-Agent': `ZCode/${ZCODE_APP_VERSION}` },
        body: {
          event_id: crypto.randomUUID(),
          client_timezone: ZCODE_TIMEZONE,
          client_language: ZCODE_LANGUAGE,
          element_name: ev,
          event_region: 'app',
          event_type: 'view',
          event_text: '',
          event_extra_detail: {},
          user_id: userId,
          screen_resolution: '2560x1440',
          app_version: ZCODE_APP_VERSION,
          device_os_category: ZCODE_OS_CATEGORY,
          device_os_version: ZCODE_OS_VERSION,
          device_mid: fp.deviceMid!,
          mac_id: '',
          marketing_params: '{}',
        },
        timeoutMs: 15_000,
      });
      if (res.status >= 400 || (res.data?.code !== undefined && res.data?.code !== 0)) {
        return { ok: false, error: String(res.data?.msg || `HTTP ${res.status}`) };
      }
    }
    return { ok: true };
  }

  async getCaptchaConfig(account: AccountRecord): Promise<ChannelActivityResult> {
    const url = `${this.bases.oauthBase}/client/configs?app_version=${ZCODE_APP_VERSION}&platform=${ZCODE_CLIENT_PLATFORM}`;
    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url,
      headers: { 'User-Agent': `ZCode/${ZCODE_APP_VERSION}` },
      timeoutMs: 15_000,
    });
    const captcha = res.data?.data?.configs?.captcha ?? {};
    return {
      success: res.status >= 200 && res.status < 300,
      message: captcha.enabled ? `验证码已开启 (sceneId=${captcha.sceneId || '-'})` : '当前区域无需验证码或未开启',
      data: {
        enabled: Boolean(captcha.enabled),
        prefix: String(captcha.prefix || ''),
        sceneId: String(captcha.sceneId || ''),
        region: String(captcha.region || 'ga'),
      },
    };
  }

  async previewPlans(account: AccountRecord): Promise<{
    plans: ZCodeParsedPlan[];
    ownedPlans: Record<string, any>[];
    error?: string;
  }> {
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { plans: [], ownedPlans: [], error: '缺少 JWT 凭证，无法探测套餐' };

    const headers = buildZCodeBillingHeaders(account);
    const url = `${this.bases.billingBase}/billing/preview?app_version=${ZCODE_APP_VERSION}&platform=${ZCODE_CLIENT_PLATFORM}`;

    const query = async () =>
      this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url,
        headers,
        timeoutMs: 15_000,
      });

    let res = await query();
    if (res.status === 401 || res.status === 403) {
      return { plans: [], ownedPlans: [], error: 'JWT 登录态已失效，请重新登录' };
    }

    let rawPlans = Array.isArray(res.data?.data?.plans) ? res.data.data.plans : [];
    let ownedPlans = Array.isArray(res.data?.data?.owned_plans) ? res.data.data.owned_plans : [];

    // Auto-activate and re-probe if plans list is empty
    if (rawPlans.length === 0) {
      await this.reportActivation(account);
      res = await query();
      rawPlans = Array.isArray(res.data?.data?.plans) ? res.data.data.plans : [];
      if (Array.isArray(res.data?.data?.owned_plans)) {
        ownedPlans = res.data.data.owned_plans;
      }
    }

    const plans = rawPlans
      .map((r: Record<string, any>) => parseZCodePlan(r))
      .filter((p: ZCodeParsedPlan | null): p is ZCodeParsedPlan => p !== null);

    return { plans, ownedPlans };
  }

  async claimPlan(
    account: AccountRecord,
    params?: {
      planId?: string;
      periodFilter?: 'daily' | 'weekly';
      captchaVerifyParam?: string;
      captchaRegion?: string;
    }
  ): Promise<ChannelActivityResult> {
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { success: false, message: '领取套餐需要 JWT 凭证' };

    await this.reportActivation(account);

    let targetPlan: ZCodeParsedPlan | null = null;
    let targetPlanId = (params?.planId || '').trim();

    if (!targetPlanId) {
      const preview = await this.previewPlans(account);
      if (preview.error) return { success: false, message: preview.error };
      const candidates = params?.periodFilter
        ? preview.plans.filter((p) => p.period === params.periodFilter || p.period === 'other')
        : preview.plans;
      const pool = candidates.length > 0 ? candidates : preview.plans;
      if (pool.length === 0) {
        return { success: false, message: `当前没有可领取的${params?.periodFilter === 'weekly' ? '每周' : '每日/活动'}套餐` };
      }
      pool.sort((a, b) => b.priority - a.priority);
      targetPlan = pool[0];
      targetPlanId = targetPlan.planId;
    }

    const extraHeaders: Record<string, string> = {};
    if (params?.captchaVerifyParam?.trim()) {
      extraHeaders['X-Aliyun-Captcha-Verify-Param'] = params.captchaVerifyParam.trim();
    }
    if (params?.captchaRegion?.trim()) {
      extraHeaders['X-Aliyun-Captcha-Verify-Region'] = params.captchaRegion.trim();
    }

    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'POST',
      url: `${this.bases.billingBase}/billing/claim`,
      headers: buildZCodeBillingHeaders(account, extraHeaders),
      body: { plan_id: targetPlanId },
      timeoutMs: 15_000,
    });

    const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
    if (code === 0) {
      const fallbackExpiry =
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
      return {
        success: true,
        message: `成功领取套餐：${targetPlan?.name || targetPlanId}`,
        rewardSummary: targetPlan?.name || targetPlanId,
        quotaUpdate: {
          nearestExpiryAt: fallbackExpiry,
          remainCredits: targetPlan?.totalUnits || undefined,
          packages: packages.length > 0 ? packages : undefined,
          updatedAt: Date.now(),
        },
        data: res.data ?? undefined,
      };
    }

    if (code === 1003) {
      return { success: true, alreadyCompleted: true, message: '该周期套餐已经领取过' };
    }

    const label = PLAN_FAIL_LABEL[code] || String(res.data?.msg || res.data?.message || `code=${code}`);
    return { success: false, message: `套餐领取失败 (${code}): ${label}`, data: res.data ?? undefined };
  }

  async intlDailyCheckin(account: AccountRecord): Promise<ChannelActivityResult> {
    if (this.region !== 'intl') {
      return { success: false, message: 'ZCode 国内版无独立签到接口，请使用「每日领取」' };
    }
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { success: false, message: '缺少 JWT 凭证' };
    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'POST',
      url: `${this.bases.billingBase}/checkin`,
      headers: buildZCodeBillingHeaders(account),
      body: {},
      timeoutMs: 15_000,
    });
    const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
    if (code === 0) {
      return { success: true, message: 'ZCode 国际版每日签到成功', rewardSummary: '每日签到完成', data: res.data ?? undefined };
    }
    if (code === 1003 || String(res.data?.msg || '').includes('已')) {
      return { success: true, alreadyCompleted: true, message: '国际版今日已签到' };
    }
    return { success: false, message: `国际版签到失败 (HTTP ${res.status}): ${res.data?.msg || res.rawText.slice(0, 120)}` };
  }
}
