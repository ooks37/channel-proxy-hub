import crypto from 'node:crypto';
import type {
  AccountRecord,
  ChannelActivityResult,
  ChannelPod,
  QuotaPackageItem,
  RemoteModelCatalogItem,
} from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';

export const RACCOON_ORIGIN = (process.env.RACCOON_MAIN_SITE_URL || 'https://xiaohuanxiong.com').replace(/\/+$/, '');
export const RACCOON_AUTH_BASE = (process.env.RACCOON_AUTH_API_BASE || `${RACCOON_ORIGIN}/api/web/auth/v1`).replace(/\/+$/, '');
export const RACCOON_CHAT_ENDPOINT = (process.env.RACCOON_LLM_BASE_URL || `${RACCOON_ORIGIN}/api/web/llm/v2`).replace(/\/+$/, '');
export const RACCOON_DESKTOP_UA = '@raccoon/office-desktop/1.1.3';
export const RACCOON_CLIENT_VERSION = '1.1.3';
export const RACCOON_PLATFORM = 'desktop-windows';
export const RACCOON_PHONE_AES_KEY = 'senseraccoon2023';

export function stripBearerPrefix(token: string): string {
  return token.trim().replace(/^bearer\s+/i, '').trim();
}

export function decodeRaccoonJwtClaims(accessToken: string): {
  expiresAt?: number;
  userId?: string;
  displayName?: string;
} {
  const parts = stripBearerPrefix(accessToken).split('.');
  if (parts.length < 2) return {};
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<string, unknown>;
    const exp = Number(p.exp ?? 0);
    const expiresAt = exp > 0 ? (exp < 1e11 ? exp * 1000 : exp) : undefined;
    let userId: string | undefined;
    const rawHex = String(p.sid || p.iss || '').trim();
    if (/^[0-9a-f]+$/i.test(rawHex)) {
      try {
        userId = BigInt(`0x${rawHex}`).toString(10);
      } catch {
        // fallback below
      }
    }
    if (!userId) {
      userId = String(p.sub || p.id || p.user_id || '').trim() || undefined;
    }
    const displayName = String(p.name || '').trim() || undefined;
    return { expiresAt, userId, displayName };
  } catch {
    return {};
  }
}

export function encryptRaccoonPhone(phone: string, key = RACCOON_PHONE_AES_KEY): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cfb', Buffer.from(key, 'utf-8'), iv);
  const encrypted = Buffer.concat([cipher.update(phone.trim(), 'utf-8'), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('hex');
}

export function buildRaccoonHeaders(
  account: Pick<AccountRecord, 'id' | 'channelId' | 'credentials' | 'fingerprint'>
): Record<string, string> {
  const fp = ensureAccountFingerprint(account);
  const token = stripBearerPrefix(
    String(account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || '')
  );
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
    'User-Agent': RACCOON_DESKTOP_UA,
    'x-device-id': fp.deviceId!,
    'x-client-version': RACCOON_CLIENT_VERSION,
    'x-platform': RACCOON_PLATFORM,
    'x-channel': 'official',
  };
}

function beijingTodayStr(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

function beijingEndOfTodayMs(): number {
  const today = beijingTodayStr();
  return new Date(`${today}T23:59:59+08:00`).getTime();
}

export function createRaccoonChannel(transport: AccountTransport): ChannelPod {
  return {
    meta: {
      id: 'raccoon',
      name: '商汤小浣熊',
      shortName: '小浣熊',
      region: 'cn',
      badge: 'xiaohuanxiong.com',
      description: '商汤小浣熊桌面端 1.1.3 防封独立专区：独立 UUID 设备指纹、/points/v1/balance 四钱包读数、双端首登 3000+3000 积分礼包、自动续期与 setting_info 隐形日活签到',
      defaultEndpoint: RACCOON_CHAT_ENDPOINT,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: '15 9 * * *',
      defaultClaimCron: '20 9 * * *',
      loginModes: [
        { id: 'phone', label: '手机号 + 密码面板直登（推荐）', description: 'Linux 后端使用 AES-128-CFB 官方密钥加密并通过所选代理直登' },
        { id: 'paste_callback', label: '网页授权链接粘贴换证', description: '本地浏览器登录后将 office-raccoon://auth/callback?... 粘回面板由后端走代理换证' },
        { id: 'token', label: '手动粘贴 Access Token', description: '录入小浣熊 Bearer Token 与 refreshToken' },
      ],
      authFields: [
        { key: 'accessToken', label: 'Access Token', type: 'password', required: true, placeholder: '小浣熊 Bearer Token' },
        { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
        { key: 'phone', label: '绑定手机号 (可选)', type: 'text', required: false },
        { key: 'endpoint', label: '接口地址 (可选)', type: 'text', required: false, default: RACCOON_CHAT_ENDPOINT },
      ],
      activities: [
        { id: 'checkin', name: '每日隐形日活签到（含流水核验）', description: '触发 setting_info 桌面隐形发放，拉取账单核对今日入账并同步真实余额', category: 'checkin', supportsBatch: true },
        { id: 'first_login_grant', name: '新手双端首登礼包 (3000+3000 积分)', description: '一次性幂等领取桌面端 (desktop-windows) + 移动端 (app-android) 各 3000 积分', category: 'claim', supportsBatch: true },
        { id: 'get_quota', name: '查询积分余额（四钱包明细）', description: '调用真实 GET /api/web/points/v1/balance 读取可用积分与每日/月度/奖励/充值四钱包', category: 'quota', supportsBatch: true },
        { id: 'get_bills', name: '查看积分账单流水', description: '拉取最近 20 条积分入账/消耗明细', category: 'quota', supportsBatch: false },
      ],
      defaultModels: [
        {
          modelId: 'deepseek-v4-flash-1017',
          upstreamId: 'sn-deepseek-v4-1-flash-1017',
          displayName: 'DeepSeek V4 Flash 1017 (商汤小浣熊)',
          aliases: ['deepseek-v4.1-flash', 'deepseek-v4-flash', 'raccoon/deepseek-v4-flash-1017', 'sn-deepseek-v4-1-flash-1017'],
        },
      ],
    },

    prepareChatRequest(account, req) {
      const headers = buildRaccoonHeaders(account);
      let canonicalModel = req.upstreamModel;
      if (canonicalModel.startsWith('raccoon/')) {
        canonicalModel = canonicalModel.slice('raccoon/'.length);
      }
      if (
        ['deepseek-v4-flash-1017', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek v4 flash 1017'].includes(
          canonicalModel.toLowerCase()
        )
      ) {
        canonicalModel = 'sn-deepseek-v4-1-flash-1017';
      }
      const body: Record<string, unknown> = { ...req.body, model: canonicalModel, stream: req.stream };
      for (const drop of [
        'user_id',
        'upstream_model',
        'channel',
        'account_id',
        'metadata',
        'prompt_cache_key',
        'max_completion_tokens',
        'reasoning_effort',
      ]) {
        delete body[drop];
      }
      const base = String(account.credentials.endpoint || RACCOON_CHAT_ENDPOINT).replace(/\/+$/, '');
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      return {
        url,
        method: 'POST',
        headers,
        body,
        disguiseReport: `@raccoon/office-desktop/1.1.3 (deviceId=${headers['x-device-id'].slice(0, 8)}...)`,
      };
    },

    classifyUpstreamError(status) {
      if (status === 429) return 'quota_limited';
      if (status === 401 || status === 403) return 'token_expired';
      return 'fatal';
    },

    async executeActivity(activityId, account): Promise<ChannelActivityResult> {
      const token = stripBearerPrefix(
        String(account.credentials.accessToken || account.credentials.apiKey || '')
      );
      if (!token) return { success: false, message: '账号缺少 accessToken' };
      const fp = ensureAccountFingerprint(account);
      const origin = RACCOON_ORIGIN;
      const bearerHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      const officeHeaders = {
        ...bearerHeaders,
        'User-Agent': RACCOON_DESKTOP_UA,
        'X-Client-Platform': RACCOON_PLATFORM,
        'X-Client-Version': RACCOON_CLIENT_VERSION,
        'X-Device-Id': fp.deviceId!,
        'X-Raccoon-Language': 'zh',
      };

      const fetchBalance = async () => {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${origin}/api/web/points/v1/balance`,
          headers: bearerHeaders,
          timeoutMs: 20_000,
        });
        const ok = res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0);
        const d = res.data?.data ?? res.data ?? {};
        const floorNum = (v: unknown) => {
          const n = Number(v);
          return Number.isFinite(n) ? Math.floor(n) : 0;
        };
        const available = d.available_points != null ? floorNum(d.available_points) : null;
        const daily = floorNum(d.daily_points);
        const monthly = floorNum(d.monthly_points);
        const reward = floorNum(d.reward_points);
        const topup = floorNum(d.topup_points);
        const packages: QuotaPackageItem[] = [
          { id: 'daily_points', name: '每日积分', total: daily, remain: daily, used: 0, unit: '积分', expiresAt: daily > 0 ? beijingEndOfTodayMs() : null },
          { id: 'monthly_points', name: '每月会员积分', total: monthly, remain: monthly, used: 0, unit: '积分', expiresAt: null, isPaid: true },
          { id: 'reward_points', name: '奖励积分', total: reward, remain: reward, used: 0, unit: '积分', expiresAt: null },
          { id: 'topup_points', name: '充值积分', total: topup, remain: topup, used: 0, unit: '积分', expiresAt: null, isPaid: true },
        ].filter((p) => p.remain > 0);
        return { ok, status: res.status, available, daily, monthly, reward, topup, packages, raw: d };
      };

      const fetchBills = async (limit = 20) => {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${origin}/api/web/points/v1/bills?paging.limit=${limit}&paging.offset=0`,
          headers: officeHeaders,
          timeoutMs: 25_000,
        });
        const items: Record<string, any>[] =
          res.data?.data?.items ?? res.data?.data?.list ?? (Array.isArray(res.data?.data) ? res.data.data : []);
        return { ok: res.status >= 200 && res.status < 300, items, status: res.status };
      };

      if (activityId === 'checkin') {
        let settingErr = '';
        const setRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${origin}/api/web/office/v3/setting_info`,
          headers: officeHeaders,
          timeoutMs: 20_000,
        });
        if (setRes.status >= 400 || (setRes.data?.code !== undefined && Number(setRes.data.code) !== 0)) {
          settingErr = String(setRes.data?.msg || setRes.data?.message || `HTTP ${setRes.status}`);
        }

        const [bills, bal] = await Promise.all([
          fetchBills(20),
          fetchBalance().catch(() => null),
        ]);
        const today = beijingTodayStr();
        let grantedToday = 0;
        for (const item of bills.items) {
          const pts = Number(item.points ?? 0);
          const created = String(item.created_at ?? '');
          if (pts > 0 && created.startsWith(today)) {
            grantedToday += pts;
          }
        }
        const latestBalance =
          bal?.ok && bal.available !== null
            ? bal.available
            : bills.items[0]?.balance != null
            ? Number(bills.items[0].balance)
            : null;
        const ok = grantedToday > 0 || (bills.ok && !settingErr);
        return {
          success: ok,
          alreadyCompleted: ok && grantedToday === 0,
          message:
            grantedToday > 0
              ? `今日积分入账 +${grantedToday}${latestBalance !== null ? `（当前余额 ${latestBalance}）` : ''}`
              : settingErr
              ? `触发日活异常: ${settingErr}`
              : `今日积分已到账${latestBalance !== null ? `（余额 ${latestBalance}）` : ''}`,
          rewardSummary: grantedToday > 0 ? `+${grantedToday} 积分` : undefined,
          quotaUpdate:
            latestBalance !== null
              ? {
                  remain: latestBalance,
                  remainKnown: true,
                  remainCredits: latestBalance,
                  packages: bal?.packages?.length ? bal.packages : undefined,
                  nearestExpiryAt: grantedToday > 0 || (bal?.daily ?? 0) > 0 ? beijingEndOfTodayMs() : undefined,
                  updatedAt: Date.now(),
                }
              : undefined,
          data: { grantedToday, latestBalance, billsCount: bills.items.length, wallets: bal?.raw },
        };
      }

      if (activityId === 'first_login_grant') {
        const grants = [
          {
            key: 'desktop',
            label: '桌面端首登礼包',
            url: `${origin}/api/web/desktop/v1/login/points/grant`,
            headers: {
              ...bearerHeaders,
              'X-Client-Platform': 'desktop-windows',
              'X-Client-Version': 'v1.0.0',
            },
          },
          {
            key: 'mobile',
            label: '移动端首登礼包',
            url: `${origin}/api/web/mobile/v1/login/points/grant`,
            headers: {
              ...bearerHeaders,
              'X-Client-Platform': 'app-android',
              'X-Client-Version': 'v1.0.3',
            },
          },
        ];
        let totalPoints = 0;
        let newlyGranted = 0;
        let okCount = 0;
        const details: Record<string, any> = {};
        const notes: string[] = [];

        for (const g of grants) {
          const res = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: g.url,
            headers: g.headers,
            timeoutMs: 20_000,
          });
          const d = res.data?.data ?? res.data ?? {};
          details[g.key] = { status: res.status, data: res.data };
          if (res.status >= 200 && res.status < 300 && (res.data?.code === undefined || Number(res.data.code) === 0)) {
            okCount++;
            if (d.granted === true) {
              newlyGranted++;
              const pts = Number(d.popup?.points ?? 0) > 0 ? Number(d.popup.points) : 3000;
              totalPoints += pts;
              notes.push(`${g.label}+${pts}`);
            } else {
              notes.push(`${g.label}已领过`);
            }
          } else {
            notes.push(`${g.label}失败(HTTP ${res.status})`);
          }
        }

        return {
          success: okCount > 0,
          alreadyCompleted: okCount === grants.length && newlyGranted === 0,
          message: `双端首登礼包：${notes.join('，')}`,
          rewardSummary: totalPoints > 0 ? `+${totalPoints} 积分` : newlyGranted === 0 && okCount > 0 ? '已领取' : undefined,
          data: { totalPoints, newlyGranted, details },
        };
      }

      if (activityId === 'get_bills') {
        const bills = await fetchBills(20);
        return {
          success: bills.ok,
          message: bills.ok ? `获取到 ${bills.items.length} 条积分账单流水` : `账单查询失败 (HTTP ${bills.status})`,
          data: { items: bills.items },
        };
      }

      if (activityId === 'get_quota') {
        const bal = await fetchBalance();
        if (!bal.ok || bal.available === null) {
          return { success: false, message: `积分余额查询失败 (HTTP ${bal.status})` };
        }
        return {
          success: true,
          message: `可用积分 ${bal.available}（每日 ${bal.daily} / 月度 ${bal.monthly} / 奖励 ${bal.reward} / 充值 ${bal.topup}）`,
          rewardSummary: `剩余 ${bal.available}`,
          quotaUpdate: {
            remain: bal.available,
            remainKnown: true,
            total: bal.available,
            used: 0,
            remainCredits: bal.available,
            nearestExpiryAt: bal.daily > 0 ? beijingEndOfTodayMs() : null,
            expiringRemain: bal.daily,
            packages: bal.packages,
            updatedAt: Date.now(),
          },
          data: {
            available_points: bal.available,
            daily_points: bal.daily,
            monthly_points: bal.monthly,
            reward_points: bal.reward,
            topup_points: bal.topup,
          },
        };
      }

      return { success: false, message: `小浣熊不支持动作: ${activityId}` };
    },

    /** Exact 1:1 POST https://xiaohuanxiong.com/api/web/auth/v1/refresh */
    async refreshCredentials(account) {
      const refreshToken = stripBearerPrefix(String(account.credentials.refreshToken || ''));
      if (!refreshToken) return null;
      const res = await transport.requestJson<Record<string, any>>(account, {
        method: 'POST',
        url: `${RACCOON_AUTH_BASE}/refresh`,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: { refresh_token: refreshToken },
        timeoutMs: 30_000,
      });
      if (res.status < 200 || res.status >= 300 || (res.data?.code !== undefined && Number(res.data.code) !== 0)) {
        return null;
      }
      const d = res.data?.data ?? res.data ?? {};
      const nextAccess = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
      if (!nextAccess) return null;
      const nextRefresh = stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')) || refreshToken;
      const claims = decodeRaccoonJwtClaims(nextAccess);
      return {
        credentials: {
          ...account.credentials,
          accessToken: nextAccess,
          refreshToken: nextRefresh,
          ...(claims.userId ? { userId: claims.userId } : {}),
          ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
        },
        expiresAt: claims.expiresAt,
      };
    },

    /** Exact 1:1 GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog */
    async syncModels(account): Promise<RemoteModelCatalogItem[]> {
      const token = stripBearerPrefix(String(account.credentials.accessToken || account.credentials.apiKey || ''));
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await transport.requestJson<Record<string, any>>(account, {
        method: 'GET',
        url: `${RACCOON_CHAT_ENDPOINT}/model_catalog`,
        headers,
        timeoutMs: 15_000,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`同步小浣熊模型目录失败 (HTTP ${res.status})`);
      }
      const root = res.data?.data && typeof res.data.data === 'object' ? res.data.data : res.data ?? {};
      const categories: Record<string, any>[] = Array.isArray(root.categories) ? root.categories : [];
      const seen = new Set<string>();
      const out: RemoteModelCatalogItem[] = [];

      for (const cat of categories) {
        const models: Record<string, any>[] = Array.isArray(cat?.models) ? cat.models : [];
        for (const entry of models) {
          const id = String(entry?.name || entry?.model_name || '').trim();
          if (!id || seen.has(id)) continue;
          if (entry?.visible === false) continue;
          seen.add(id);
          const descCandidate = String(entry.description || '').trim();
          const displayName =
            String(entry.display_name || '').trim() ||
            (descCandidate && descCandidate.length <= 64 ? descCandidate : '') ||
            id;
          const tags: string[] = Array.isArray(entry.tags)
            ? entry.tags.map((t: unknown) => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
          const supportsImages = tags.some((t) => ['vision', 'image', 'image-understanding'].includes(t));
          const maxInput = Number(
            entry.context_window ?? entry.params?.context_window ?? entry.contextWindow ?? entry.params?.contextWindow ?? 0
          );
          const maxOutput = Number(
            entry.max_tokens ?? entry.params?.max_tokens ?? entry.maxTokens ?? entry.params?.maxTokens ?? 0
          );
          out.push({
            modelId: id,
            upstreamId: id,
            displayName,
            aliases: [],
            capabilities: {
              chat: true,
              vision: supportsImages,
              reasoning: true,
              maxInputTokens: Number.isFinite(maxInput) && maxInput > 0 ? Math.floor(maxInput) : undefined,
              maxOutputTokens: Number.isFinite(maxOutput) && maxOutput > 0 ? Math.floor(maxOutput) : undefined,
            },
          });
        }
      }
      return out;
    },
  };
}
