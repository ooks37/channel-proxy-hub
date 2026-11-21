import type { AccountRecord, ChannelActivityResult, ChannelPod, QuotaPackageItem } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { randomDigits } from '../../core/disguise/fingerprint-store.js';

export const TRAE_IDE_VERSION = '0.1.61';
export const TRAE_IDE_VERSION_CODE = '20260820';
export const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
export const TRAE_DEVICE_BRAND = '83DG';
export const TRAE_OS_VERSION = 'Windows 11 Pro';
export const TRAE_CLIENT_UA = 'Trae/0.1.61';
export const TRAE_CHAT_HOST = 'https://trae-api-cn.mchost.guru';
export const TRAE_UG_HOST = 'https://api.trae.cn';
export const TRAE_SOLO_CLIENT_ID = 'en1oxy7wnw8j9n';
export const TRAE_IDE_CLIENT_ID = 'ono9krqynydwx5';

export interface TraeHeaderIdentity {
  accessToken: string;
  uid?: string;
  machineId?: string;
  deviceId?: string;
}

/**
 * Exact 20260820 capture vector headers for Trae SOLO chat:
 * - Same accessToken carried in 3 headers (Authorization: Cloud-IDE-JWT, X-Cloudide-Token, X-Ide-Token)
 * - X-Uid / X-Machine-Id / X-Device-Id OMITTED when empty (never send blank values)
 */
export function buildTraeSoloHeaders(
  identity: TraeHeaderIdentity,
  stream: boolean
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': TRAE_CLIENT_UA,
    Authorization: `Cloud-IDE-JWT ${identity.accessToken}`,
    'X-Cloudide-Token': identity.accessToken,
    'X-Ide-Token': identity.accessToken,
    'X-App-Id': TRAE_APP_ID,
    'X-App-Version': 'default',
    'X-Ide-Version': TRAE_IDE_VERSION,
    'X-Ide-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-App-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'windows',
    'X-OS-Version': TRAE_OS_VERSION,
    'X-Device-Brand': TRAE_DEVICE_BRAND,
    'Request-Traffic-Type': 'prod',
  };
  if (identity.uid && identity.uid.trim()) {
    headers['X-Uid'] = identity.uid.trim();
  }
  if (identity.machineId && identity.machineId.trim()) {
    headers['X-Machine-Id'] = identity.machineId.trim();
  }
  if (identity.deviceId && identity.deviceId.trim()) {
    headers['X-Device-Id'] = identity.deviceId.trim();
  }
  return headers;
}

/**
 * Generates a fresh 16-digit uniform numeric device ID per check-in round
 * (rejection-sampled < 250 mod 10). Never reuse login hex32 deviceId or previous rounds.
 */
export function generateTraeCheckinDeviceId(): string {
  return randomDigits(16);
}

/**
 * Separate VSCode extension UG headers for api.trae.cn (usage & checkin_credits).
 * MUST NOT include X-Uid / X-Machine-Id / X-Cloudide-Token / X-Ide-Token or upstream rejects with code 1001.
 */
export function buildTraeUgHeaders(
  accessToken: string,
  authScheme: 'jwt' | 'bearer' = 'jwt',
  checkinDeviceId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Trae/${TRAE_IDE_VERSION} Chrome/128.0.0.0 Electron/32.0.0 Safari/537.36`,
    Authorization:
      authScheme === 'jwt' ? `Cloud-IDE-JWT ${accessToken}` : `Bearer ${accessToken}`,
    'Package-Type': 'stable',
    'X-User-Region': 'CN',
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
  if (checkinDeviceId) {
    headers['X-Device-Id'] = checkinDeviceId;
  }
  return headers;
}

export function createTraeChannel(transport: AccountTransport): ChannelPod {
  return {
    meta: {
      id: 'trae',
      name: 'Trae',
      shortName: 'Trae',
      region: 'cn',
      badge: 'trae.cn',
      description: 'Trae SOLO 独立专区：20260820 向量级三头 JWT 伪装、UG 域一次性 16 位数字设备号三步防封签到、双接口权益包到期读数与远程回调粘贴登录',
      defaultEndpoint: TRAE_CHAT_HOST,
      defaultMaxConcurrency: 8,
      defaultCheckinCron: '20 9 * * *',
      defaultClaimCron: '25 9 * * *',
      loginModes: [
        { id: 'paste_callback', label: '远程网页 PKCE 授权 + 回调网址粘贴（推荐）', description: 'Linux 后端生成 EC P-256 密钥与 PKCE 链接，你在本地浏览器授权后复制地址栏 http://127.0.0.1:... 粘回面板由后端走代理换证' },
        { id: 'token', label: '手动粘贴 Session / Access Token', description: '直接录入 accessToken / refreshToken / uid / machineId' },
      ],
      authFields: [
        { key: 'accessToken', label: 'Access Token (Cloud-IDE-JWT)', type: 'password', required: true },
        { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false },
        { key: 'uid', label: 'UID (可留空，留空不发头)', type: 'text', required: false },
        { key: 'machineId', label: 'Machine ID (可留空)', type: 'text', required: false },
        { key: 'deviceId', label: 'Device ID (可留空)', type: 'text', required: false },
      ],
      activities: [
        { id: 'checkin', name: 'SOLO 每日赠送点数签到（防封三步曲）', description: '生成一次性 16 位数字设备号：查状态 → 领取 → 同号回查确认翻转，撞 9074 立即止损不重试', category: 'checkin', supportsBatch: true },
        { id: 'usage', name: '双接口额度与积分包到期查询', description: '合并读取 ide_user_ent_usage (含 expire_time) 与 ide_user_pay_status 并同步至全局 FEFO 路由', category: 'quota', supportsBatch: true },
      ],
      defaultModels: [
        { modelId: 'trae-claude-3-7-sonnet', upstreamId: 'claude-3-7-sonnet', displayName: 'Trae Claude 3.7 Sonnet', aliases: ['claude-3-7-sonnet'] },
        { modelId: 'trae-deepseek-v4.1-flash', upstreamId: 'deepseek-v4.1-flash', displayName: 'Trae DeepSeek V4.1 Flash', aliases: ['deepseek-v4.1-flash'] },
        { modelId: 'trae-glm-5.3', upstreamId: 'glm-5.3', displayName: 'Trae GLM-5.3', aliases: ['glm-5.3'] },
        { modelId: 'trae-gpt-4o', upstreamId: 'gpt-4o', displayName: 'Trae GPT-4o', aliases: [] },
      ],
    },

    prepareChatRequest(account, req) {
      const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
      const headers = buildTraeSoloHeaders(
        {
          accessToken: token,
          uid: String(account.credentials.uid || ''),
          machineId: String(account.credentials.machineId || ''),
          deviceId: String(account.credentials.deviceId || ''),
        },
        req.stream
      );
      const base = String(account.credentials.apiHost || TRAE_CHAT_HOST).replace(/\/+$/, '');
      return {
        url: `${base}/v1/chat/completions`,
        method: 'POST',
        headers,
        body: { ...req.body, model: req.upstreamModel, stream: req.stream },
        disguiseReport: `Trae/${TRAE_IDE_VERSION} (${TRAE_IDE_VERSION_CODE}) 三头 JWT 原生伪装`,
      };
    },

    classifyUpstreamError(status, body) {
      const code = Number((body as any)?.code ?? 0);
      if (status === 429) return 'quota_limited';
      if (status === 401 || status === 403 || code === 1001) return 'token_expired';
      if (status === 451) return 'content_blocked';
      return 'fatal';
    },

    async executeActivity(activityId, account): Promise<ChannelActivityResult> {
      const token = String(account.credentials.accessToken || account.credentials.apiKey || '').trim();
      if (!token) return { success: false, message: '账号缺少 accessToken' };

      if (activityId === 'checkin') {
        // Fresh 16-digit numeric device ID used consistently across status -> claim -> re-check status
        const roundDeviceId = generateTraeCheckinDeviceId();
        const ugHeaders = buildTraeUgHeaders(token, 'jwt', roundDeviceId);

        const status1 = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/status`,
          headers: ugHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const code1 = Number(status1.data?.code ?? -1);
        if (code1 === 9074) {
          return { success: false, message: '触发上游 9074 限流，按防封策略立即停止（不重试）' };
        }
        if (code1 === 1001 || status1.status === 401) {
          return { success: false, message: '服务端已作废该 JWT (code=1001)，请先刷新令牌或重新登录' };
        }
        if (status1.status < 200 || status1.status >= 300 || (status1.data?.code !== undefined && code1 !== 0)) {
          return {
            success: false,
            message: `签到状态探测失败 (HTTP ${status1.status}, code=${code1})，为防风控已中止领取`,
          };
        }
        const already1 = Boolean(status1.data?.data?.checked_in || status1.data?.data?.did_checked_in);
        if (already1) {
          return { success: true, alreadyCompleted: true, message: 'Trae SOLO 今日已签到' };
        }

        // Step 2: Claim (body strictly {})
        const claimRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/claim`,
          headers: ugHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const claimCode = Number(claimRes.data?.code ?? -1);
        if (claimCode === 9074) {
          return { success: false, message: '领取时触发上游 9074，按防封策略立即止损' };
        }

        // Step 3: Re-check status with the SAME 16-digit deviceId to defeat false-positive code:0 trap
        const status2 = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${TRAE_UG_HOST}/trae/api/v2/ug/checkin_credits/status`,
          headers: ugHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        const flipped = Boolean(status2.data?.data?.checked_in || status2.data?.data?.did_checked_in);
        if (!flipped) {
          return {
            success: false,
            message: `claim 返回 code=${claimCode}，但同设备号回查未确认签到翻转（已拦截假成功）`,
            data: { claim: claimRes.data, status2: status2.data },
          };
        }
        const checkinCredits = Number(claimRes.data?.data?.checkin_credits ?? claimRes.data?.data?.credits ?? 0);
        const extraCredits = Number(claimRes.data?.data?.extra_credits ?? 0);
        return {
          success: true,
          message: `Trae SOLO 签到回查确认成功（名义奖励 ${checkinCredits}${extraCredits > 0 ? `+${extraCredits}` : ''} 点）`,
          rewardSummary: checkinCredits > 0 ? `+${checkinCredits} 点` : 'SOLO 已签到',
          data: { checkinCredits, extraCredits, roundDeviceId },
        };
      }

      if (activityId === 'usage') {
        const ugHeaders = buildTraeUgHeaders(token, 'jwt');
        const entRes = await transport.requestJson<Record<string, any>>(account, {
          method: 'POST',
          url: `${TRAE_UG_HOST}/trae/api/v2/pay/ide_user_ent_usage`,
          headers: ugHeaders,
          body: {},
          timeoutMs: 20_000,
        });
        // Best-effort pay_status read
        let payStatus: Record<string, any> | null = null;
        try {
          const payRes = await transport.requestJson<Record<string, any>>(account, {
            method: 'POST',
            url: `${TRAE_UG_HOST}/trae/api/v1/pay/ide_user_pay_status`,
            headers: ugHeaders,
            body: {},
            timeoutMs: 20_000,
          });
          payStatus = payRes.data;
        } catch {
          // best effort
        }

        if (entRes.status < 200 || entRes.status >= 300) {
          return { success: false, message: `Trae 额度查询失败 (HTTP ${entRes.status})` };
        }

        const packs = Array.isArray(entRes.data?.data?.user_entitlement_pack_list)
          ? (entRes.data.data.user_entitlement_pack_list as Record<string, any>[])
          : [];
        const now = Date.now();
        let remainKnown = false;
        let unlimited = false;
        let remainSum = 0;
        let totalSum = 0;
        const packages: QuotaPackageItem[] = [];

        for (const p of packs) {
          const rawLimit = p.entitlement_base_info?.quota?.credits_limit ?? p.quota?.credits_limit;
          const rawUsed = p.usage?.credits_usage ?? 0;
          const expireRaw = p.entitlement_base_info?.expire_time ?? p.expire_time;
          const expiresAt = typeof expireRaw === 'number' && expireRaw > 0 ? (expireRaw < 1e12 ? expireRaw * 1000 : expireRaw) : null;
          if (rawLimit !== undefined && rawLimit !== null) {
            const limitNum = Math.trunc(Number(rawLimit));
            if (limitNum === -1) {
              unlimited = true;
              remainKnown = true;
            } else if (!Number.isNaN(limitNum)) {
              const usedNum = Math.trunc(Number(rawUsed || 0));
              const rem = Math.max(0, limitNum - usedNum);
              remainKnown = true;
              totalSum += limitNum;
              remainSum += rem;
              packages.push({
                id: String(p.entitlement_base_info?.entitlement_id ?? ''),
                name: String(p.entitlement_base_info?.product_name ?? 'Trae 积分包'),
                total: limitNum,
                remain: rem,
                used: usedNum,
                expiresAt,
              });
            }
          }
        }

        const expiring = packages
          .filter((p) => p.remain > 0 && p.expiresAt && p.expiresAt > now)
          .sort((a, b) => a.expiresAt! - b.expiresAt!);

        return {
          success: true,
          message: unlimited
            ? '当前额度：不限'
            : remainKnown
            ? `剩余积分 ${remainSum} / ${totalSum}（共 ${packages.length} 个权益包）`
            : '查询成功（上游未返回显式积分上限，按未知处理不标 0）',
          rewardSummary: unlimited ? '不限' : remainKnown ? `剩余 ${remainSum}` : '—',
          quotaUpdate: {
            remain: unlimited ? null : remainKnown ? remainSum : null,
            remainKnown,
            unlimited,
            total: remainKnown ? totalSum : null,
            used: remainKnown ? Math.max(0, totalSum - remainSum) : null,
            nearestExpiryAt: expiring[0]?.expiresAt ?? null,
            expiringRemain: expiring[0]?.remain ?? 0,
            packages,
            remainCredits: unlimited ? null : remainKnown ? remainSum : null,
            updatedAt: now,
          },
          data: { packages, payStatus },
        };
      }

      return { success: false, message: `Trae 不支持动作: ${activityId}` };
    },
  };
}
