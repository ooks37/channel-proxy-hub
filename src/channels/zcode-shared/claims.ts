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
  updateZCodeEndpointMapping,
  ZCODE_APP_VERSION,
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
  3001: '参数错误（缺少有效 UUID 格式 X-Device-Mid）',
  3007: '验证码校验未通过（请完成阿里云滑块验证后重试）',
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
    const asNum = Number(raw);
    if (!Number.isNaN(asNum) && asNum > 0) return asNum < 1e12 ? asNum * 1000 : asNum;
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

  /**
   * Exact 1:1 activation.rs: POST https://zcode.z.ai/api/v1/event/report
   * NO auth headers, NO X-Device-Mid header; fires app_launch then app_daily_active.
   */
  async reportActivation(account: AccountRecord): Promise<{ ok: boolean; error?: string }> {
    const jwt = String(account.credentials.jwt || '').trim();
    const userId = String(account.credentials.userId || decodeJwtUserId(jwt) || '').trim();
    if (!userId) return { ok: false, error: '账号缺少 userId（无法从 JWT 解出），无法上报设备日活' };
    const fp = ensureAccountFingerprint(account);
    const url = `${this.bases.oauthBase}/event/report`;

    let lastErr: string | undefined;
    let anyOk = false;
    for (const ev of ['app_launch', 'app_daily_active']) {
      try {
        const res = await this.transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url,
          headers: { 'Content-Type': 'application/json' },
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

  /** GET https://zcode.z.ai/api/v1/client/configs?app_version=...&platform=... (anonymous) */
  async getCaptchaConfig(account: AccountRecord): Promise<ChannelActivityResult> {
    const url = `${this.bases.oauthBase}/client/configs?app_version=${encodeURIComponent(ZCODE_APP_VERSION)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url,
      headers: { Accept: 'application/json' },
      timeoutMs: 15_000,
    });
    const raw = res.data?.data?.configs?.captcha ?? {};
    const prefix = String(raw.prefix || '').trim();
    const sceneId = String(raw.sceneId || '').trim();
    const region = String(raw.region || 'ga').trim() || 'ga';
    const skipModelRequest = Boolean(raw.skip_model_request);
    const enabled = Boolean(prefix && sceneId && raw.enabled !== false);

    if (res.status >= 200 && res.status < 300 && prefix && sceneId) {
      zcodeCaptchaPool.setConfig({ enabled, prefix, sceneId, region, skipModelRequest });
    }

    return {
      success: res.status >= 200 && res.status < 300,
      message: enabled
        ? `验证码已开启 (prefix=${prefix}, sceneId=${sceneId}, region=${region}${skipModelRequest ? ', 对话免验' : ''})`
        : '当前区域无需验证码或未开启',
      data: {
        enabled,
        prefix,
        sceneId,
        region,
        skipModelRequest,
        poolStats: zcodeCaptchaPool.getStats(),
      },
    };
  }

  async previewPlans(account: AccountRecord): Promise<{
    plans: ZCodeParsedPlan[];
    ownedPlans: Record<string, any>[];
    notDeployed?: boolean;
    error?: string;
  }> {
    const jwt = String(account.credentials.jwt || '').trim();
    if (!jwt) return { plans: [], ownedPlans: [], error: '缺少 JWT 凭证，无法探测套餐' };

    const headers = buildZCodeBillingHeaders(account);
    const url = `${this.bases.billingBase}/billing/preview?app_version=${encodeURIComponent(ZCODE_APP_VERSION)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;

    const query = async () =>
      this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url,
        headers,
        timeoutMs: 15_000,
      });

    let res = await query();
    if (res.status === 404) {
      return { plans: [], ownedPlans: [], notDeployed: true };
    }
    if (res.status === 401 || res.status === 403) {
      return { plans: [], ownedPlans: [], error: 'JWT 登录态已失效，请重新登录' };
    }

    let rawPlans = Array.isArray(res.data?.data?.plans) ? res.data.data.plans : [];
    let ownedPlans = Array.isArray(res.data?.data?.owned_plans) ? res.data.data.owned_plans : [];

    // Auto-activate and re-probe once if plans list is empty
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
      if (preview.notDeployed) {
        return { success: true, alreadyCompleted: true, message: '当前暂无开放领取的活动套餐（未开窗）' };
      }
      const candidates = params?.periodFilter
        ? preview.plans.filter((p) => p.period === params.periodFilter || p.period === 'other')
        : preview.plans;
      const pool = candidates.length > 0 ? candidates : preview.plans;
      if (pool.length === 0) {
        return {
          success: false,
          message: `当前没有可领取的${params?.periodFilter === 'weekly' ? '每周' : '每日/活动'}套餐`,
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
      const pooled = zcodeCaptchaPool.take();
      if (pooled) {
        captchaParam = pooled.param;
        if (!captchaRegion) captchaRegion = pooled.region;
      }
    }
    if (captchaParam) {
      extraHeaders['X-Aliyun-Captcha-Verify-Param'] = captchaParam;
      if (captchaRegion) {
        extraHeaders['X-Aliyun-Captcha-Verify-Region'] = captchaRegion;
      }
    }

    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'POST',
      url: `${this.bases.billingBase}/billing/claim`,
      headers: buildZCodeBillingHeaders(account, extraHeaders),
      body: { plan_id: targetPlanId },
      timeoutMs: 15_000,
    });

    const code = Number(res.data?.code ?? (res.status >= 200 && res.status < 300 ? 0 : res.status));
    if (res.status >= 200 && res.status < 300 && code === 0) {
      const planResp = res.data?.data?.plan;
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

    if (code === 3007) {
      zcodeCaptchaPool.noteChallenge();
      let captchaConfig = zcodeCaptchaPool.getConfig();
      if (!captchaConfig) {
        try {
          const cfgRes = await this.getCaptchaConfig(account);
          if (cfgRes.data?.prefix && cfgRes.data?.sceneId) {
            captchaConfig = {
              enabled: Boolean(cfgRes.data.enabled),
              prefix: String(cfgRes.data.prefix),
              sceneId: String(cfgRes.data.sceneId),
              region: String(cfgRes.data.region || 'ga'),
              skipModelRequest: Boolean(cfgRes.data.skipModelRequest),
            };
          }
        } catch {
          // ignore
        }
      }
      return {
        success: false,
        message: `套餐领取失败 (3007): ${PLAN_FAIL_LABEL[3007]}`,
        data: {
          code: 3007,
          captchaRequired: true,
          planId: targetPlanId,
          captchaConfig,
          raw: res.data ?? null,
        },
      };
    }

    const label = PLAN_FAIL_LABEL[code] || String(res.data?.msg || res.data?.message || `code=${code}`);
    return { success: false, message: `套餐领取失败 (${code}): ${label}`, data: res.data ?? undefined };
  }

  /** Queries real https://zcode.z.ai/api/v1/zcode-plan/billing/balance + fallback coding-plan monitor quota */
  async fetchBalance(account: AccountRecord): Promise<ChannelActivityResult> {
    const jwt = String(account.credentials.jwt || '').trim();
    const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
    const now = Date.now();

    if (jwt) {
      const res = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: `${this.bases.billingBase}/billing/balance?app_version=${encodeURIComponent(ZCODE_APP_VERSION)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`,
        headers: buildZCodeBillingHeaders(account),
        timeoutMs: 15_000,
      });
      if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
        const balances: Record<string, any>[] = Array.isArray(res.data?.data?.balances) ? res.data.data.balances : [];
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
        if (packages.length > 0 || !apiKey) {
          const remain = packages.reduce((s, p) => s + p.remain, 0);
          const total = packages.reduce((s, p) => s + p.total, 0);
          const used = packages.reduce((s, p) => s + p.used, 0);
          const expiring = packages
            .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
            .sort((a, b) => a.expiresAt! - b.expiresAt!);
          return {
            success: true,
            message: `ZCode 剩余额度 ${remain.toLocaleString()} / ${total.toLocaleString()}（${packages.length} 个额度桶）`,
            rewardSummary: `剩余 ${remain.toLocaleString()}`,
            quotaUpdate: {
              remain,
              remainKnown: packages.length > 0,
              total,
              used,
              nearestExpiryAt: expiring[0]?.expiresAt ?? null,
              expiringRemain: expiring[0]?.remain ?? 0,
              packages,
              remainCredits: packages.length > 0 ? remain : null,
              updatedAt: now,
            },
            data: res.data?.data ?? { packages },
          };
        }
      }
    }

    // Fallback: coding-plan monitor quota endpoint
    if (!apiKey) {
      return { success: false, message: '账号缺少 JWT 与 API Key，无法查询额度' };
    }
    const monitorUrl = `${this.bases.monitorBase}/api/monitor/usage/quota/limit`;
    let monRes = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url: monitorUrl,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      timeoutMs: 15_000,
    });
    if (monRes.status === 401 || monRes.status === 403) {
      monRes = await this.transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: monitorUrl,
        headers: { Authorization: apiKey, Accept: 'application/json' },
        timeoutMs: 15_000,
      });
    }
    if (monRes.status < 200 || monRes.status >= 300) {
      return { success: false, message: `额度查询失败 (HTTP ${monRes.status})` };
    }
    const d = monRes.data?.data ?? {};
    const limits: Record<string, any>[] = Array.isArray(d.limits) ? d.limits : [];
    const packages: QuotaPackageItem[] = limits.map((l, i) => {
      const total = Number(l.usage ?? 100);
      const remain = Number(l.remaining ?? Math.max(0, total - Number(l.currentValue ?? 0)));
      const used = Number(l.currentValue ?? Math.max(0, total - remain));
      return {
        id: `limit-${i}`,
        name: `${String(l.type || 'LIMIT')} (unit=${l.unit ?? ''})`,
        total,
        remain,
        used,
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

  /** Syncs dynamic endpoint mapping and remote builtinModels from GET https://zcode.z.ai/api/v1/agent/configs */
  async syncAgentConfigs(account: AccountRecord): Promise<{
    mappingCount: number;
    models: RemoteModelCatalogItem[];
  }> {
    const apiKey = String(account.credentials.apiKey || account.credentials.accessToken || '').trim();
    const headers: Record<string, string> = {
      ...buildZCodeIdentityHeaders(),
      Accept: 'application/json',
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    const url = `${this.bases.oauthBase}/agent/configs?app_version=${encodeURIComponent(ZCODE_APP_VERSION)}&platform=${encodeURIComponent(ZCODE_CLIENT_PLATFORM)}`;
    const res = await this.transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url,
      headers,
      timeoutMs: 10_000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`同步 ZCode agent/configs 失败 (HTTP ${res.status})`);
    }
    const d = res.data?.data ?? {};
    const rawMappings = Array.isArray(d?.proxyEndpoint?.mapping) ? d.proxyEndpoint.mapping : [];
    const mappingCount = updateZCodeEndpointMapping(this.region, rawMappings);

    const rawModels: Record<string, any>[] = Array.isArray(d?.builtinModels) ? d.builtinModels : [];
    const models: RemoteModelCatalogItem[] = [];
    for (const m of rawModels) {
      const id = String(m.id || m.model || m.modelId || '').trim();
      if (!id) continue;
      models.push({
        modelId: id,
        upstreamId: id,
        displayName: String(m.name || m.displayName || id),
        aliases: [],
        capabilities: {
          chat: true,
          vision: Boolean(m.capabilities?.vision),
          reasoning: Boolean(m.reasoning?.levels?.length || m.capabilities?.reasoning),
        },
      });
    }
    return { mappingCount, models };
  }
}
