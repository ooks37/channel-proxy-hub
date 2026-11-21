import crypto from 'node:crypto';
import type { AccountRecord, ChannelActivityResult, ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { ensureAccountFingerprint } from '../../core/disguise/fingerprint-store.js';

export const RACCOON_ORIGIN = 'https://xiaohuanxiong.com';
export const RACCOON_CHAT_ENDPOINT = 'https://xiaohuanxiong.com/api/web/llm/v2';
export const RACCOON_DESKTOP_UA = '@raccoon/office-desktop/1.1.3';
export const RACCOON_CLIENT_VERSION = '1.1.3';
export const RACCOON_PLATFORM = 'desktop-windows';
export const RACCOON_PHONE_AES_KEY = 'senseraccoon2023';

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
  const token = String(
    account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''
  ).trim();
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
      description: '商汤小浣熊桌面端 1.1.3 防封独立专区：每账号独立 UUID 设备指纹、AES-128-CFB 手机号远程登录、setting_info 隐形日活签到与积分流水核对',
      defaultEndpoint: RACCOON_CHAT_ENDPOINT,
      defaultMaxConcurrency: 2,
      defaultCheckinCron: '15 9 * * *',
      defaultClaimCron: '20 9 * * *',
      loginModes: [
        { id: 'phone', label: '手机号 + 密码/验证码面板直登（推荐）', description: 'Linux 后端使用 AES-128-CFB 官方密钥加密并通过所选代理直登' },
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
        { id: 'checkin', name: '每日隐形日活签到（含流水核验）', description: '先触发 setting_info 桌面隐形发放，再拉取积分账单流水核对今日真实入账', category: 'checkin', supportsBatch: true },
        { id: 'get_quota', name: '查询积分余额', description: '查询账号最新可用积分并同步到全局路由器', category: 'quota', supportsBatch: true },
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
      if (['deepseek-v4-flash-1017', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek v4 flash 1017'].includes(canonicalModel.toLowerCase())) {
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
      const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
      if (!token) return { success: false, message: '账号缺少 accessToken' };
      const fp = ensureAccountFingerprint(account);
      const origin = RACCOON_ORIGIN;
      const officeHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': RACCOON_DESKTOP_UA,
        'X-Client-Platform': RACCOON_PLATFORM,
        'X-Client-Version': RACCOON_CLIENT_VERSION,
        'X-Device-Id': fp.deviceId!,
        'X-Raccoon-Language': 'zh',
      };

      const fetchBills = async (limit = 20) => {
        const res = await transport.requestJson<Record<string, any>>(account, {
          method: 'GET',
          url: `${origin}/api/web/points/v1/bills?limit=${limit}`,
          headers: officeHeaders,
          timeoutMs: 20_000,
        });
        const items: Record<string, any>[] =
          res.data?.data?.list ?? res.data?.data?.items ?? (Array.isArray(res.data?.data) ? res.data.data : []);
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
        if (setRes.status >= 400 || (setRes.data?.code !== undefined && setRes.data?.code !== 0)) {
          settingErr = String(setRes.data?.msg || setRes.data?.message || `HTTP ${setRes.status}`);
        }

        const bills = await fetchBills(20);
        const today = beijingTodayStr();
        let grantedToday = 0;
        for (const item of bills.items) {
          const pts = Number(item.points ?? 0);
          const created = String(item.created_at ?? '');
          if (pts > 0 && created.startsWith(today)) {
            grantedToday += pts;
          }
        }
        const latestBalance = bills.items[0]?.balance != null ? Number(bills.items[0].balance) : null;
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
                  nearestExpiryAt: grantedToday > 0 ? beijingEndOfTodayMs() : undefined,
                  updatedAt: Date.now(),
                }
              : undefined,
          data: { grantedToday, latestBalance, billsCount: bills.items.length },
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
        const bills = await fetchBills(5);
        const bal = bills.items[0]?.balance != null ? Number(bills.items[0].balance) : null;
        return {
          success: bills.ok,
          message: bal !== null ? `当前剩余积分：${bal}` : `查询完成 (HTTP ${bills.status})`,
          rewardSummary: bal !== null ? `剩余 ${bal}` : undefined,
          quotaUpdate: bal !== null ? { remain: bal, remainKnown: true, remainCredits: bal, updatedAt: Date.now() } : undefined,
          data: { balance: bal },
        };
      }

      return { success: false, message: `小浣熊不支持动作: ${activityId}` };
    },
  };
}
